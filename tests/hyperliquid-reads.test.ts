import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hyperliquidCandles,
  hyperliquidInfo,
  hyperliquidPost,
  hyperliquidReads,
  hyperliquidSubscriptions,
  parseHyperliquidAccount,
  parseHyperliquidAccountExtras,
  parseHyperliquidAssetData,
  parseHyperliquidMessage,
  subscribeHyperliquidStream,
  withAccountExtras,
} from "../src/hyperliquid-reads";
import { BrokerRequestError } from "../src/errors";

type Call = { url: string; body: any };
const fakeFetch = (calls: Call[], answer: (body: any) => unknown = () => ({}), status = 200) =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    return Promise.resolve(new Response(JSON.stringify(answer(body)), { status }));
  }) as typeof fetch;

describe("hyperliquidInfo", () => {
  it("posts to the testnet on demo and when no mode is given, the main host on live", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch(calls, () => ({ ok: 1 }));
    expect(await hyperliquidInfo({ type: "allMids" }, { mode: "demo", fetch })).toEqual({ ok: 1 });
    await hyperliquidInfo({ type: "allMids" }, { mode: "live", fetch });
    await hyperliquidInfo({ type: "allMids" }, { fetch });
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.hyperliquid-testnet.xyz/info",
      "https://api.hyperliquid.xyz/info",
      "https://api.hyperliquid-testnet.xyz/info",
    ]);
    expect(calls[0]!.body).toEqual({ type: "allMids" });
  });

  it("a non-OK reply throws the SDK's BrokerRequestError with its status", async () => {
    const fetch = (() => Promise.resolve(new Response("bad user", { status: 422 }))) as unknown as typeof globalThis.fetch;
    const error = await hyperliquidInfo({ type: "userRole" }, { fetch }).catch((e) => e);
    expect(error).toBeInstanceOf(BrokerRequestError);
    expect(error).toMatchObject({ status: 422, message: "Hyperliquid testnet rejected the request (422)" });
  });

  it("fills and funding are read page by page: a full page that ends within one time loses nothing and repeats nothing", async () => {
    const calls: Call[] = [];
    // Three coins paid at each of 200 hours: page 1 (500 rows) ends after two of the three rows of hour 167.
    const funding = Array.from({ length: 600 }, (_, i) => ({ time: Math.floor(i / 3), delta: { coin: `C${i % 3}`, usdc: "-0.1" } }));
    // The user on both sides of one trade: one tid, two orders.
    const fills = Array.from({ length: 2600 }, (_, i) => ({ time: Math.floor(i / 7), tid: Math.floor(i / 2), oid: i % 2 }));
    const server = (rows: { time: number }[], limit: number) => (body: any) =>
      rows.filter((r) => r.time >= body.startTime && r.time <= (body.endTime ?? 1e9)).slice(0, limit);
    const r = hyperliquidReads({ fetch: fakeFetch(calls, (b) => (b.type === "userFunding" ? server(funding, 500)(b) : server(fills, 2000)(b))) });
    expect(await r.userFunding("0xu", 0, 180)).toEqual(funding.slice(0, 543));
    expect(await r.userFillsByTime("0xu", 0)).toEqual(fills);
    expect(calls.map((c) => c.body)).toEqual([
      { type: "userFunding", user: "0xu", startTime: 0, endTime: 180 },
      { type: "userFunding", user: "0xu", startTime: 166, endTime: 180 },
      { type: "userFillsByTime", user: "0xu", startTime: 0, aggregateByTime: false },
      { type: "userFillsByTime", user: "0xu", startTime: 285, aggregateByTime: false },
    ]);
  });

  it("a page full of rows of one time is an error, never a silent gap or an endless loop", async () => {
    const page = Array.from({ length: 500 }, (_, i) => ({ time: 5, delta: { coin: `C${i}` } }));
    await expect(hyperliquidReads({ fetch: fakeFetch([], () => page) }).userFunding("0xu", 5, 9)).rejects.toThrow("more than 500");
  });

  it("named reads send the Hyperliquid request bodies", async () => {
    const calls: Call[] = [];
    const r = hyperliquidReads({ fetch: fakeFetch(calls, (b) => (b.type === "userFillsByTime" ? [] : {})) });
    await r.clearinghouseState("0xu");
    await r.spotClearinghouseState("0xu");
    await r.activeAssetData("0xu", "BTC");
    await r.userFillsByTime("0xu", 5);
    await r.userRole("0xu");
    await r.extraAgents("0xu");
    await r.allMids();
    expect(calls.map((c) => c.body)).toEqual([
      { type: "clearinghouseState", user: "0xu" },
      { type: "spotClearinghouseState", user: "0xu" },
      { type: "activeAssetData", user: "0xu", coin: "BTC" },
      { type: "userFillsByTime", user: "0xu", startTime: 5, aggregateByTime: false },
      { type: "userRole", user: "0xu" },
      { type: "extraAgents", user: "0xu" },
      { type: "allMids" },
    ]);
  });

  it("a request with no answer rejects at the deadline, on /info and /exchange", async () => {
    // Never answers, but stops at its signal as fetch does.
    const silent = ((_url: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
    for (const path of ["info", "exchange"] as const) {
      await expect(hyperliquidPost(path, {}, { fetch: silent, timeoutMs: 10 })).rejects.toMatchObject({ name: "TimeoutError" });
    }
  });
});

describe("hyperliquidCandles", () => {
  const row = (t: number) => ({ t, T: t + 59_999, s: "BTC", i: "1m", o: "1", c: "1", h: "1", l: "1", v: "1", n: 1 });

  it("pages forward from the last candle until the range is covered", async () => {
    const calls: Call[] = [];
    const pages = [[row(0), row(60_000)], [row(120_000)]];
    const fetch = fakeFetch(calls, () => pages.shift() ?? []);
    const rows = await hyperliquidCandles("BTC", "1m", 0, 180_000, { fetch });
    expect(rows.map((r) => r.t)).toEqual([0, 60_000, 120_000]);
    expect(calls.map((c) => c.body.req)).toEqual([
      { coin: "BTC", interval: "1m", startTime: 0, endTime: 179_999 },
      { coin: "BTC", interval: "1m", startTime: 120_000, endTime: 179_999 },
    ]);
  });

  it("stops when a page is empty or does not move forward", async () => {
    const calls: Call[] = [];
    const pages = [[row(0)], [row(0)]];
    const rows = await hyperliquidCandles("BTC", "1m", 0, 600_000, { fetch: fakeFetch(calls, () => pages.shift() ?? []) });
    expect(rows.map((r) => r.t)).toEqual([0]);
    expect(calls).toHaveLength(2);
    expect(await hyperliquidCandles("BTC", "1m", 0, 600_000, { fetch: fakeFetch([], () => []) })).toEqual([]);
  });
});

class Wire extends EventTarget {
  readyState: WebSocket["readyState"] = 0;
  send = vi.fn<(data: string) => void>();
  close = vi.fn(() => {
    this.readyState = 3;
  });
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  receive(message: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  drop() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  sent() {
    return this.send.mock.calls.map(([text]) => JSON.parse(text));
  }
}

describe("subscribeHyperliquidStream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("subscribes on open, pings every 30 s, closes a stale socket at 75 s, reconnects with backoff and stops on abort", () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const wires = [new Wire(), new Wire(), new Wire(), new Wire()];
    const connect = vi.fn(() => wires[connect.mock.calls.length - 1]!);
    const onStatus = vi.fn();
    const onMessage = vi.fn();
    const subscriptions = [{ type: "candle", coin: "BTC", interval: "15m" }, { type: "userFills", user: "0xu" }];
    subscribeHyperliquidStream({ mode: "live", subscriptions, signal: abort.signal, onStatus, onMessage, connect });

    expect(connect).toHaveBeenLastCalledWith("wss://api.hyperliquid.xyz/ws");
    expect(onStatus).toHaveBeenLastCalledWith("connecting");
    const [first, second, third, fourth] = wires as [Wire, Wire, Wire, Wire];
    first.open();
    expect(first.sent()).toEqual(subscriptions.map((subscription) => ({ method: "subscribe", subscription })));
    expect(onStatus).toHaveBeenLastCalledWith("subscribed");
    first.receive({ channel: "candle", data: { s: "BTC" } });
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ channel: "candle", data: { s: "BTC" } });

    vi.advanceTimersByTime(30_000);
    expect(first.sent().at(-1)).toEqual({ method: "ping" });
    vi.advanceTimersByTime(30_000);
    expect(first.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30_000); // 90 s since the last message
    expect(first.close).toHaveBeenCalledOnce();
    expect(onStatus).toHaveBeenLastCalledWith("reconnecting");

    vi.advanceTimersByTime(999);
    expect(connect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(connect).toHaveBeenCalledTimes(2);
    second.drop(); // fails before opening: next try waits 2 s
    vi.advanceTimersByTime(1_999);
    expect(connect).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(connect).toHaveBeenCalledTimes(3);
    third.open(); // an open alone does not reset the backoff
    third.drop();
    vi.advanceTimersByTime(3_999);
    expect(connect).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(connect).toHaveBeenCalledTimes(4);
    first.receive({ channel: "late" });
    expect(onMessage).toHaveBeenCalledTimes(1);

    fourth.open();
    abort.abort();
    expect(fourth.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    fourth.receive({ channel: "after abort" });
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("caps the backoff at 30 s and uses the mode's host", () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const delays: number[] = [];
    let last = Date.now();
    const connect = vi.fn(() => {
      delays.push(Date.now() - last);
      const wire = new Wire();
      setTimeout(() => {
        last = Date.now();
        wire.drop(); // every try fails before opening
      }, 0);
      return wire;
    });
    subscribeHyperliquidStream({ mode: "demo", subscriptions: [], signal: abort.signal, onStatus: () => {}, onMessage: () => {}, connect });
    vi.advanceTimersByTime(200_000);
    abort.abort();
    expect(connect).toHaveBeenCalledWith("wss://api.hyperliquid-testnet.xyz/ws");
    expect(delays.slice(1, 8)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  it("a server that accepts then closes at once is retried at 1, 2, 4 s and on up to 30 s; a connection that stayed up 75 s resets the delay to 1 s", () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const delays: number[] = [];
    let last = Date.now();
    const connect = vi.fn(() => {
      delays.push(Date.now() - last);
      const wire = new Wire();
      const stay = connect.mock.calls.length === 8 ? 75_000 : 0; // the 8th socket stays up 75 s
      setTimeout(() => {
        wire.open();
        setTimeout(() => {
          last = Date.now();
          wire.drop();
        }, stay);
      }, 0);
      return wire;
    });
    subscribeHyperliquidStream({ mode: "demo", subscriptions: [], signal: abort.signal, onStatus: () => {}, onMessage: () => {}, connect });
    vi.advanceTimersByTime(200_000);
    abort.abort();
    expect(delays.slice(1)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 1_000, 2_000, 4_000, 8_000, 16_000]);
  });

  it("a message whose handler throws leaves the stream running: the message goes to onError, the next one is read", () => {
    const abort = new AbortController();
    const wire = new Wire();
    const onStatus = vi.fn();
    const onError = vi.fn();
    const boom = new TypeError("d.fills is undefined");
    const onMessage = vi.fn((message: unknown) => {
      if ((message as { channel: string }).channel === "userFills") throw boom;
    });
    subscribeHyperliquidStream({ mode: "demo", subscriptions: [], signal: abort.signal, onStatus, onMessage, onError, connect: () => wire });
    wire.open();
    wire.receive({ channel: "userFills", data: { user: "0xu" } });
    wire.dispatchEvent(new MessageEvent("message", { data: "not json" }));
    wire.receive({ channel: "candle", data: { s: "BTC" } });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenNthCalledWith(1, boom, '{"channel":"userFills","data":{"user":"0xu"}}');
    expect(onError).toHaveBeenNthCalledWith(2, expect.any(SyntaxError), "not json");
    expect(onMessage).toHaveBeenLastCalledWith({ channel: "candle", data: { s: "BTC" } });
    expect(onStatus).toHaveBeenLastCalledWith("subscribed");
    expect(wire.close).not.toHaveBeenCalled();
    abort.abort();
  });
});

describe("parsing", () => {
  const coin = "BTC";

  it("the five subscriptions use the main wallet address", () => {
    expect(hyperliquidSubscriptions({ coin, interval: "15m", user: "0xmain" })).toEqual([
      { type: "candle", coin, interval: "15m" },
      { type: "activeAssetCtx", coin },
      { type: "clearinghouseState", user: "0xmain" },
      { type: "orderUpdates", user: "0xmain" },
      { type: "userFills", user: "0xmain" },
    ]);
  });

  it("stream messages become events of the Asset only", () => {
    expect(parseHyperliquidMessage({ channel: "candle", data: { t: 1, T: 60000, s: "BTC", i: "1m", o: "1", c: "2", h: "3", l: "0.5", v: "10", n: 4 } }, coin)).toEqual([
      { type: "candle", candle: { time: 1, open: 1, high: 3, low: 0.5, close: 2, volume: 10 } },
    ]);
    expect(parseHyperliquidMessage({ channel: "activeAssetCtx", data: { coin: "BTC", ctx: { markPx: "97123.5", funding: "0.0001" } } }, coin)).toEqual([{ type: "mark", price: 97123.5 }]);
    const state = {
      marginSummary: { accountValue: "1234.5" },
      withdrawable: "1000",
      assetPositions: [
        { position: { coin: "ETH", szi: "1", entryPx: "3000", unrealizedPnl: "1", liquidationPx: null } },
        { position: { coin: "BTC", szi: "-0.01", entryPx: "97000", unrealizedPnl: "-1.5", liquidationPx: "105000" } },
      ],
    };
    expect(parseHyperliquidMessage({ channel: "clearinghouseState", data: { user: "0xmain", clearinghouseState: state } }, coin)).toEqual([
      { type: "account", account: { equity: 1234.5, unrealizedPnl: -0.5, available: 1000, position: { size: -0.01, entryPrice: 97000, unrealizedPnl: -1.5, liquidationPrice: 105000 } } },
    ]);
    expect(
      parseHyperliquidMessage(
        { channel: "orderUpdates", data: [{ order: { coin: "BTC", side: "A", limitPx: "98000", sz: "0.01", oid: 7, cloid: "0xab" }, status: "open" }, { order: { coin: "ETH", side: "B", limitPx: "1", sz: "1", oid: 8 }, status: "open" }] },
        coin,
      ),
    ).toEqual([{ type: "order", order: { coin: "BTC", oid: 7, cloid: "0xab", status: "open", side: "sell", price: 98000, size: 0.01 } }]);
    const fill = { coin: "BTC", side: "B", px: "97000", sz: "0.01", oid: 7, time: 5, fee: "0.4", closedPnl: "0" };
    expect(parseHyperliquidMessage({ channel: "userFills", data: { user: "0xmain", fills: [fill, { ...fill, coin: "ETH" }] } }, coin)).toEqual([
      { type: "fill", fill: { coin: "BTC", side: "buy", price: 97000, size: 0.01, oid: 7, time: 5, fee: 0.4, closedPnl: 0 } },
    ]);
  });

  it("the fills snapshot on subscribe, pongs and replies to subscribe make no events", () => {
    expect(parseHyperliquidMessage({ channel: "userFills", data: { isSnapshot: true, user: "0xmain", fills: [{ coin: "BTC" }] } }, coin)).toEqual([]);
    expect(parseHyperliquidMessage({ channel: "pong" }, coin)).toEqual([]);
    expect(parseHyperliquidMessage({ channel: "subscriptionResponse", data: {} }, coin)).toEqual([]);
  });

  it("an error channel message is an error event with Hyperliquid's text", () => {
    expect(parseHyperliquidMessage({ channel: "error", data: "Too many connections" }, coin)).toEqual([{ type: "error", message: "Too many connections" }]);
    expect(parseHyperliquidMessage({ channel: "error", data: { reason: "x" } }, coin)).toEqual([{ type: "error", message: '{"reason":"x"}' }]);
  });

  it("activeAssetData gives margin mode, leverage and Available to Trade per side", () => {
    expect(parseHyperliquidAssetData({ coin: "BTC", leverage: { type: "isolated", value: 10, rawUsd: "-1" }, availableToTrade: ["120.5", "99"] })).toEqual({
      mode: "isolated",
      leverage: 10,
      available: { buy: 120.5, sell: 99 },
    });
  });

  it("a flat unified account's equity is its spot USDC, and Available to Trade comes from activeAssetData", () => {
    // Testnet 2026-12-17: the USDC sits in spot, so the perp state reads 0.
    const perp = { marginSummary: { accountValue: "0.0" }, withdrawable: "0.0", assetPositions: [] };
    const spot = { balances: [{ coin: "USDC", token: 0, total: "999.0", hold: "0.0" }] };
    const assetData = { leverage: { type: "cross", value: 5 }, availableToTrade: ["998.9", "998.9"] };
    expect(withAccountExtras(parseHyperliquidAccount(perp, coin), parseHyperliquidAccountExtras(spot, assetData, "unifiedAccount"))).toEqual({ equity: 999, unrealizedPnl: 0, available: 998.9 });
  });

  it("a unified account with a Position counts its margin once: spot USDC holds it, the perp side adds only the PnL", () => {
    // Testnet 2026-12-18, 0.002 BTC isolated 10x: the margin is both spot's hold and the perp accountValue.
    const perp = {
      marginSummary: { accountValue: "9.029548", totalMarginUsed: "9.029548" },
      withdrawable: "0.0",
      assetPositions: [{ position: { coin: "BTC", szi: "0.002", entryPx: "45393.5", unrealizedPnl: "-0.08278", liquidationPx: "41350.1", marginUsed: "9.029548" } }],
    };
    const spot = { balances: [{ coin: "USDC", token: 0, total: "902.219136", hold: "9.029548" }] };
    // Available to Trade: buy is the free cash, sell also counts closing the long.
    const assetData = { leverage: { type: "isolated", value: 10 }, availableToTrade: ["893.1", "911.2"] };
    const account = withAccountExtras(parseHyperliquidAccount(perp, coin), parseHyperliquidAccountExtras(spot, assetData, "unifiedAccount"));
    expect(account.equity).toBeCloseTo(902.136356, 6);
    expect(account.available).toBe(893.1);
  });

  it("a standard account keeps perp and spot apart, so its equity is both", () => {
    const perp = { marginSummary: { accountValue: "50" }, withdrawable: "40", assetPositions: [] };
    const spot = { balances: [{ coin: "USDC", total: "10" }] };
    expect(withAccountExtras(parseHyperliquidAccount(perp, coin), parseHyperliquidAccountExtras(spot, { availableToTrade: ["40", "40"] }, "default"))).toEqual({ equity: 60, unrealizedPnl: 0, available: 40 });
  });
});
