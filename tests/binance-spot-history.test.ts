import { expect, test } from "vitest";
import { binanceSpotHistory } from "../src/adapters/binance.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Midday on day 200; the read reaches back to the start of day 172.
const END = 200 * DAY + 12 * HOUR;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const trade = (symbol: string, id: number, time: number, isBuyer: boolean, qty: string, commission: string, commissionAsset: string) => ({
  symbol,
  id,
  orderId: id * 10,
  price: "100.5",
  qty,
  quoteQty: "0",
  commission,
  commissionAsset,
  time,
  isBuyer,
  isMaker: false,
  isBestMatch: true,
});
const pair = (symbol: string, baseAsset: string, quoteAsset: string, stepSize: string) => ({
  symbol,
  baseAsset,
  quoteAsset,
  filters: [{ filterType: "PRICE_FILTER", tickSize: "0.01" }, { filterType: "LOT_SIZE", stepSize }],
});
const balance = (asset: string, free: string, locked = "0.00000000") => ({ asset, free, locked });
// A day's snapshot is taken at its last second, UTC.
const snapshot = (day: number, balances: ReturnType<typeof balance>[]) => ({ type: "spot", updateTime: (day + 1) * DAY - 1000, data: { balances } });

type Trade = ReturnType<typeof trade>;
/** A synthetic Binance Spot: myTrades answers by symbol, by fromId, by a time window, or its most recent rows. */
function fake(trades: Trade[], options: { account?: object; snapshots?: object[]; klines?: unknown[][]; fail?: (path: string) => Response | undefined } = {}) {
  const calls: { path: string; query: URLSearchParams }[] = [];
  const fetch = (async (url: string) => {
    const { pathname, searchParams: q } = new URL(url);
    calls.push({ path: pathname, query: q });
    const failed = options.fail?.(pathname);
    if (failed) return failed;
    if (pathname === "/api/v3/account")
      return json(options.account ?? { balances: [balance("BTC", "0.29900000", "0.20000000"), balance("ADA", "15"), balance("XYZ", "5"), balance("USDT", "900")] });
    if (pathname === "/api/v3/exchangeInfo")
      return json({
        symbols: [
          pair("BTCUSDT", "BTC", "USDT", "0.00001000"),
          pair("ETHUSDT", "ETH", "USDT", "0.00010000"),
          pair("ADAUSDT", "ADA", "USDT", "0.10000000"),
          pair("SOLUSDT", "SOL", "USDT", "0.00100000"),
          pair("BTCUSDC", "BTC", "USDC", "0.00001000"),
        ],
      });
    if (pathname === "/sapi/v1/accountSnapshot") return json({ code: 200, msg: "", snapshotVos: options.snapshots ?? [] });
    if (pathname === "/api/v3/klines") return json(options.klines ?? []);
    if (pathname === "/api/v3/myTrades") {
      if (!q.get("signature")) return json({ code: -2014 }, 401);
      const limit = Number(q.get("limit") ?? 500);
      const rows = trades.filter((t) => t.symbol === q.get("symbol")).sort((a, b) => a.id - b.id);
      if (q.has("fromId")) return json(rows.filter((t) => t.id >= Number(q.get("fromId"))).slice(0, limit));
      if (q.has("startTime")) {
        if (Number(q.get("endTime")) - Number(q.get("startTime")) >= DAY) return json({ code: -1127 }, 400);
        return json(rows.filter((t) => t.time >= Number(q.get("startTime")) && t.time <= Number(q.get("endTime"))).slice(0, limit));
      }
      return json(rows.slice(-limit));
    }
    return json({ code: -1 }, 404);
  }) as typeof globalThis.fetch;
  return { fetch, calls, to: (path: string) => calls.filter((c) => c.path === path) };
}
const credentials = { apiKey: "k", apiSecret: "s" };

const rows = [
  // Before the read floor.
  trade("BTCUSDT", 5, 150 * DAY, true, "0.1", "0.0001", "BTC"),
  // A round trip on day 180, before the first daily snapshot: no balance proves it.
  trade("BTCUSDT", 10, 180 * DAY, true, "0.1", "0.0001", "BTC"),
  trade("BTCUSDT", 11, 180 * DAY + HOUR, false, "0.0999", "0.01", "USDT"),
  // ETH was held at the end of day 197 and sold out on day 198: only the snapshot finds it.
  trade("ETHUSDT", 30, 198 * DAY + HOUR, false, "2", "1.5", "USDT"),
  // BTC bought on day 199 paying the fee in BTC, half sold today paying it in BNB.
  trade("BTCUSDT", 20, 199 * DAY + 10 * HOUR, true, "1", "0.001", "BTC"),
  trade("BTCUSDT", 21, 200 * DAY + HOUR, false, "0.5", "0.01", "BNB"),
  // ADA bought on day 199, the same day 5 ADA arrived by transfer; the hour has no BNB price.
  trade("ADAUSDT", 40, 199 * DAY + 11 * HOUR, true, "10", "0.002", "BNB"),
  // SOL bought and sold within day 199, never held at a day's end or now.
  trade("SOLUSDT", 50, 199 * DAY + HOUR, true, "1", "0.001", "SOL"),
  trade("SOLUSDT", 51, 199 * DAY + 2 * HOUR, false, "0.999", "0.1", "USDT"),
];
const snapshots = [
  snapshot(197, [balance("ETH", "2.00000000"), balance("USDT", "100")]),
  snapshot(198, [balance("USDT", "300")]),
  snapshot(199, [balance("BTC", "0.99900000"), balance("ADA", "15.00000000")]),
];

test("finds pairs from balances now and at each day's end, and proves balances only where a snapshot reconciles the day", async () => {
  const gateway = fake(rows, { snapshots, klines: [[200 * DAY + HOUR, "600.10000000"]] });
  const result = await binanceSpotHistory(credentials, END, { fetch: gateway.fetch, mode: "live", quote: "USDT" });
  expect([...new Set(gateway.to("/api/v3/myTrades").map((c) => c.query.get("symbol")))]).toEqual(["ADAUSDT", "BTCUSDT", "ETHUSDT"]);
  expect(result).toMatchObject({ pairs: ["ADAUSDT", "BTCUSDT", "ETHUSDT"], floor: 172 * DAY, startTime: 172 * DAY, endTime: END, exhausted: true, coverage: "partial" });
  expect(result.fills.map((f) => [f.pair, f.id, f.side, f.units, f.startPosition])).toEqual([
    ["BTCUSDT", "10", "Buy", "0.0999", null],
    ["BTCUSDT", "11", "Sell", "0.0999", null],
    ["ETHUSDT", "30", "Sell", "2", "2"],
    ["BTCUSDT", "20", "Buy", "0.999", "0"],
    ["ADAUSDT", "40", "Buy", "10", null],
    ["BTCUSDT", "21", "Sell", "0.5", "0.999"],
  ]);
  expect(result.fills[3]).toMatchObject({ asset: "BTC", quote: "USDT", lot: "0.00001", orderId: "200", fee: "0.001", feeCurrency: "BTC", conversion: null, gross: null });
  expect(result.fills[5]!.conversion).toEqual({ source: "BNBUSDT 1h open", rate: "600.1" });
  // A BNB fee whose hour has no price keeps a null rate, never 0.
  expect(result.fills[4]!.conversion).toEqual({ source: "BNBUSDT 1h open", rate: null });
  // The snapshot read covers the day before the window.
  expect(Number(gateway.to("/sapi/v1/accountSnapshot")[0]!.query.get("startTime"))).toBeLessThan(172 * DAY - 1000);
});

test("an incremental read starts at its UTC day, pages past a full page by ID, and the testnet reads no snapshots", async () => {
  // 1,500 fills today: the most recent page is full, so the read finds the window's first ID and pages forward.
  const busy = Array.from({ length: 1500 }, (_, i) => trade("BTCUSDT", 1000 + i, 200 * DAY + i * 1000, i % 2 === 0, "0.001", "0.1", "USDT"));
  const gateway = fake(busy, { account: { balances: [balance("BTC", "0")] }, snapshots: [snapshot(199, [balance("BTC", "1")])] });
  const result = await binanceSpotHistory(credentials, END, { fetch: gateway.fetch, mode: "live", quote: "USDT" }, 200 * DAY + 5 * HOUR);
  expect(result.startTime).toBe(200 * DAY);
  expect(result.fills.map((f) => f.id)).toEqual(busy.map((t) => String(t.id)));
  expect(result.exhausted).toBe(true);
  // Today's net is zero against a balance of 1 → 0: the day does not reconcile.
  expect(result.fills.every((f) => f.startPosition === null)).toBe(true);

  const testnet = fake([trade("BTCUSDT", 1, END - HOUR, true, "1", "0.1", "USDT")], { account: { balances: [balance("BTC", "1")] } });
  const demo = await binanceSpotHistory(credentials, END, { fetch: testnet.fetch, mode: "demo", quote: "USDT" });
  expect(testnet.to("/sapi/v1/accountSnapshot")).toHaveLength(0);
  expect(demo.fills.map((f) => f.startPosition)).toEqual([null]);
});

test("a key without Spot reading throws, a conflicting record or a stalled page is never kept", async () => {
  const denied = fake([], { fail: (path) => (path === "/api/v3/account" ? json({ code: -2015 }, 401) : undefined) });
  await expect(binanceSpotHistory(credentials, END, { fetch: denied.fetch, quote: "USDT" })).rejects.toMatchObject({ name: "BrokerAuthError" });
  await expect(binanceSpotHistory({}, END, { quote: "USDT" })).rejects.toMatchObject({ name: "MissingCredentialsError" });
  const twice = [trade("BTCUSDT", 1, END - HOUR, true, "1", "0.1", "USDT"), { ...trade("BTCUSDT", 1, END - HOUR, true, "2", "0.1", "USDT") }];
  await expect(binanceSpotHistory(credentials, END, { fetch: fake(twice).fetch, mode: "live", quote: "USDT" })).rejects.toMatchObject({ name: "FillConflictError" });
  // An empty window is still partial: a pair bought and sold out between snapshots is never found.
  const none = await binanceSpotHistory(credentials, END, { fetch: fake([], { account: { balances: [] } }).fetch, mode: "live", quote: "USDT" });
  expect(none).toMatchObject({ fills: [], pairs: [], exhausted: true, coverage: "partial" });
});
