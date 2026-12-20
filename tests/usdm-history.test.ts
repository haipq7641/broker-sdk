import { expect, test } from "vitest";
import { usdmHistory } from "../src/adapters/binance.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const END = 200 * DAY;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fill = (id: number, time: number, extra: Record<string, unknown> = {}) => ({
  id,
  orderId: 7,
  symbol: "BTCUSDT",
  side: "BUY",
  positionSide: "BOTH",
  price: "60000.10",
  qty: "0.002",
  realizedPnl: "0",
  commission: "0.048",
  commissionAsset: "USDT",
  time,
  ...extra,
});
type Routes = Record<string, (query: URLSearchParams) => Response>;
function fake(routes: Routes = {}) {
  const calls: { path: string; query: URLSearchParams }[] = [];
  const fetch = (async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    calls.push({ path: pathname, query: searchParams });
    if (routes[pathname]) return routes[pathname](searchParams);
    if (pathname === "/fapi/v1/exchangeInfo")
      return json({ symbols: [{ symbol: "BTCUSDT", marginAsset: "USDT" }, { symbol: "ETHUSDC", marginAsset: "USDC" }] });
    if (pathname === "/api/v3/klines") return json([]);
    return json([]);
  }) as typeof globalThis.fetch;
  return { fetch, calls, to: (path: string) => calls.filter((c) => c.path === path) };
}
const credentials = { apiKey: "k", apiSecret: "s" };
const inWindow = (rows: ReturnType<typeof fill>[]) => (q: URLSearchParams) =>
  json(rows.filter((r) => r.symbol === q.get("symbol") && r.time >= Number(q.get("startTime")) && r.time <= Number(q.get("endTime"))));

test("keeps hedge legs, raw fees, settlement and conversion evidence per contract fill ID", async () => {
  const t = END - DAY;
  const rows = [
    fill(1, t, { positionSide: "LONG", orderId: 9 }),
    fill(2, t, { positionSide: "SHORT", side: "SELL", orderId: 9 }),
    fill(3, t + HOUR, { positionSide: "LONG", side: "SELL", commission: "0.0001", commissionAsset: "BNB", realizedPnl: "1.5" }),
    fill(4, t + 2 * HOUR, { positionSide: "SHORT", commission: "0.0002", commissionAsset: "BNB" }),
    fill(1, t, { symbol: "ETHUSDC", commission: "-0.01", commissionAsset: "USDC" }),
  ];
  const gateway = fake({
    "/fapi/v2/positionRisk": () =>
      json([
        { symbol: "BTCUSDT", positionSide: "LONG", positionAmt: "0.000", updateTime: t + HOUR },
        { symbol: "BTCUSDT", positionSide: "SHORT", positionAmt: "0.000", updateTime: t + 3 * HOUR },
        { symbol: "ETHUSDC", positionSide: "BOTH", positionAmt: "0.002", updateTime: t },
      ]),
    "/fapi/v1/userTrades": inWindow(rows),
    // Only the first BNB fee's hour has a price.
    "/api/v3/klines": () => json([[Math.floor((t + HOUR) / HOUR) * HOUR, "612.34000000"]]),
  });
  const result = await usdmHistory(credentials, END, { fetch: gateway.fetch, mode: "live" });
  expect(result.fills.map((f) => [f.asset, f.id, f.orderId, f.positionSide, f.effect, f.startPosition])).toEqual([
    ["BTCUSDT", "1", "9", "LONG", "open", "0.000"],
    ["BTCUSDT", "2", "9", "SHORT", "open", null],
    ["ETHUSDC", "1", "7", "BOTH", "open", "0.000"],
    ["BTCUSDT", "3", "7", "LONG", "close", "0.002"],
    ["BTCUSDT", "4", "7", "SHORT", "close", null],
  ]);
  expect(result.fills[3]).toMatchObject({ fee: "0.0001", feeCurrency: "BNB", settlement: "USDT", gross: "1.5", conversion: { source: "BNBUSDT 1h open", rate: "612.34" } });
  expect(result.fills[4]!.conversion).toEqual({ source: "BNBUSDT 1h open", rate: null });
  expect(result.fills[2]).toMatchObject({ price: "60000.10", fee: "-0.01", settlement: "USDC", conversion: null });
  expect(result).toMatchObject({ exhausted: true, coverage: "partial", floor: END - 89 * DAY, startTime: END - 89 * DAY });
  expect(result.positions).toHaveLength(3);
});

test("a one-way reversal is proven only from a same-cutoff position", async () => {
  const t = END - DAY;
  const rows = [fill(1, t, { qty: "2" }), fill(2, t + 1, { side: "SELL", qty: "3" })];
  const read = (updateTime: number) =>
    usdmHistory(credentials, END, {
      fetch: fake({
        "/fapi/v2/positionRisk": () => json([{ symbol: "BTCUSDT", positionSide: "BOTH", positionAmt: "-1", updateTime }]),
        "/fapi/v1/userTrades": inWindow(rows),
      }).fetch,
    });
  expect((await read(t + 1)).fills.map((f) => [f.startPosition, f.effect])).toEqual([["0", "open"], ["2", "reverse"]]);
  expect((await read(t + 2)).fills.map((f) => [f.startPosition, f.effect])).toEqual([[null, null], [null, null]]);
});

test("an empty window, the 89-day head and a repeated boundary fill", async () => {
  const empty = fake();
  const none = await usdmHistory(credentials, END, { fetch: empty.fetch });
  expect(none).toMatchObject({ fills: [], coverage: "empty", exhausted: true });
  expect(empty.to("/fapi/v1/income")[0]!.query.get("startTime")).toBe(String(END - 89 * DAY));
  const from = END - 10 * DAY;
  const boundary = fill(5, from + 7 * DAY, { positionSide: "LONG" });
  const gateway = fake({ "/fapi/v1/income": () => json([{ symbol: "BTCUSDT" }]), "/fapi/v1/userTrades": () => json([boundary]) });
  const result = await usdmHistory(credentials, END, { fetch: gateway.fetch }, from);
  expect(gateway.to("/fapi/v1/userTrades")).toHaveLength(2);
  expect(result.fills.map((f) => f.id)).toEqual(["5"]);
  expect(result.startTime).toBe(from);
});

test("permission errors throw, unreadable pages stay incomplete", async () => {
  const denied = (status: number, code: number) => fake({ "/fapi/v2/positionRisk": () => json({ code }, status) }).fetch;
  await expect(usdmHistory(credentials, END, { fetch: denied(401, -2015) })).rejects.toMatchObject({ name: "BrokerAuthError" });
  await expect(usdmHistory(credentials, END, { fetch: denied(400, -4109) })).rejects.toMatchObject({ name: "BrokerAuthError" });
  let pages = 0;
  const lost = fake({
    "/fapi/v1/income": () => json([{ symbol: "BTCUSDT" }]),
    "/fapi/v1/userTrades": () => (++pages === 2 ? json({ code: -2015 }, 401) : json([])),
  });
  await expect(usdmHistory(credentials, END, { fetch: lost.fetch })).rejects.toMatchObject({ name: "BrokerAuthError" });
  const saturated = fake({ "/fapi/v1/income": () => json(Array(1000).fill({ symbol: "BTCUSDT" })) });
  expect(await usdmHistory(credentials, END, { fetch: saturated.fetch }, END - 5)).toMatchObject({ exhausted: false, coverage: "partial" });
  const gone = fake({
    "/fapi/v1/income": () => json([{ symbol: "GONEUSDT" }]),
    "/fapi/v1/userTrades": () => json({ code: -1121 }, 400),
  });
  expect(await usdmHistory(credentials, END, { fetch: gone.fetch })).toMatchObject({ unlisted: ["GONEUSDT"], exhausted: false });
  await expect(
    usdmHistory(credentials, END, {
      fetch: fake({ "/fapi/v1/income": () => json([{ symbol: "BTCUSDT" }]), "/fapi/v1/userTrades": (q) => json([fill(1, END - DAY, { price: q.get("startTime") })]) }).fetch,
    }),
  ).rejects.toThrow();
});
