import { afterEach, describe, expect, it, vi } from "vitest";
import { hyperliquidCandles, hyperliquidInfo, hyperliquidReads, subscribeHyperliquidStream } from "../src/hyperliquid-reads";

type Call = { url: string; body: any };
const fakeFetch = (calls: Call[], answer: (body: any) => unknown = () => ({}), status = 200) =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    return Promise.resolve(new Response(JSON.stringify(answer(body)), { status }));
  }) as typeof fetch;

describe("hyperliquidInfo", () => {
  it("posts to the testnet on demo, the main host on live, and an explicit host over the mode", async () => {
    const calls: Call[] = [];
    const fetch = fakeFetch(calls, () => ({ ok: 1 }));
    expect(await hyperliquidInfo({ type: "allMids" }, { mode: "demo", fetch })).toEqual({ ok: 1 });
    await hyperliquidInfo({ type: "allMids" }, { mode: "live", fetch });
    await hyperliquidInfo({ type: "allMids" }, { mode: "demo", host: "https://example.test", fetch });
    await hyperliquidInfo({ type: "allMids" }, { fetch });
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.hyperliquid-testnet.xyz/info",
      "https://api.hyperliquid.xyz/info",
      "https://example.test/info",
      "https://api.hyperliquid-testnet.xyz/info",
    ]);
    expect(calls[0]!.body).toEqual({ type: "allMids" });
  });

  it("throws the status and body on a non-OK reply", async () => {
    const fetch = (() => Promise.resolve(new Response("bad user", { status: 422 }))) as unknown as typeof globalThis.fetch;
    await expect(hyperliquidInfo({ type: "userRole" }, { fetch })).rejects.toThrow("Hyperliquid 422: bad user");
  });

  it("named reads send the Hyperliquid request bodies", async () => {
    const calls: Call[] = [];
    const r = hyperliquidReads({ host: "https://h", fetch: fakeFetch(calls) });
    await r.clearinghouseState("0xu");
    await r.spotClearinghouseState("0xu");
    await r.activeAssetData("0xu", "BTC");
    await r.frontendOpenOrders("0xu");
    await r.userFillsByTime("0xu", 5);
    await r.userRole("0xu");
    await r.extraAgents("0xu");
    await r.allMids();
    expect(calls.map((c) => c.body)).toEqual([
      { type: "clearinghouseState", user: "0xu" },
      { type: "spotClearinghouseState", user: "0xu" },
      { type: "activeAssetData", user: "0xu", coin: "BTC" },
      { type: "frontendOpenOrders", user: "0xu" },
      { type: "userFillsByTime", user: "0xu", startTime: 5, aggregateByTime: false },
      { type: "userRole", user: "0xu" },
      { type: "extraAgents", user: "0xu" },
      { type: "allMids" },
    ]);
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
    third.open(); // an open resets the backoff
    third.drop();
    vi.advanceTimersByTime(1_000);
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

  it("caps the backoff at 30 s and uses an explicit host", () => {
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
    subscribeHyperliquidStream({ host: "https://api.hyperliquid-testnet.xyz", subscriptions: [], signal: abort.signal, onStatus: () => {}, onMessage: () => {}, connect });
    vi.advanceTimersByTime(200_000);
    abort.abort();
    expect(connect).toHaveBeenCalledWith("wss://api.hyperliquid-testnet.xyz/ws");
    expect(delays.slice(1, 8)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });
});
