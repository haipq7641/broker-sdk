import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { canWithdraw, connectTrading, LIVE_TRADING_ACKNOWLEDGEMENT, LiveTradingBlockedError, type BinanceFuturesOrderRequest } from "../src/orders.js";

type Call = { url: URL; method?: string | undefined; apiKey?: string | undefined };

/** Records every request; answers each with `body(url)`. */
const captureFetch = (calls: Call[], body: (url: URL) => unknown = () => ({})) =>
  ((input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method, apiKey: (init?.headers as Record<string, string>)["X-MBX-APIKEY"] });
    return Promise.resolve(new Response(JSON.stringify(body(url)), { status: 200 }));
  }) as typeof fetch;

const credentials = { apiKey: "futures-key", apiSecret: "futures-secret" };

const filledShort = {
  symbol: "BTCUSDT",
  orderId: 777,
  clientOrderId: "idem-1",
  side: "SELL",
  type: "MARKET",
  status: "FILLED",
  price: "0",
  avgPrice: "60000.0",
  origQty: "0.002",
  executedQty: "0.002",
  cumQuote: "120.0",
  updateTime: 1756339200000,
};

describe("placing Binance USDⓈ-M futures orders", () => {
  it("demo sends a signed reduce-only market order to the futures testnet", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "binance", market: "futures", credentials, fetch: captureFetch(calls, () => filledShort) });
    expect(trading.environment).toBe("sandbox");

    const request: BinanceFuturesOrderRequest = { symbol: "btcusdt", side: "sell", type: "market", quantity: 0.002, reduceOnly: true, clientOrderId: "idem-1" };
    const order = await trading.placeOrder(request);

    expect(calls).toHaveLength(1);
    const { url, method, apiKey } = calls[0]!;
    expect(`${url.origin}${url.pathname}`).toBe("https://testnet.binancefuture.com/fapi/v1/order");
    expect(method).toBe("POST");
    expect(apiKey).toBe("futures-key");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      symbol: "BTCUSDT",
      side: "SELL",
      type: "MARKET",
      quantity: "0.002",
      reduceOnly: "true",
      newClientOrderId: "idem-1",
    });
    expect(url.searchParams.get("timeInForce")).toBeNull();
    const match = /^\?(.+)&signature=([0-9a-f]{64})$/.exec(url.search);
    expect(match![2]).toBe(createHmac("sha256", "futures-secret").update(match![1]!).digest("hex"));

    expect(order).toEqual({
      id: "BTCUSDT:777",
      clientOrderId: "idem-1",
      symbol: "BTCUSDT",
      side: "sell",
      type: "market",
      status: "filled",
      quantity: 0.002,
      filledQuantity: 0.002,
      filledAvgPrice: 60000,
      submittedAt: "2025-08-28T00:00:00.000Z",
    });
  });

  it("sets leverage before a GTC limit order", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "binance", market: "futures", credentials, fetch: captureFetch(calls) });
    const request: BinanceFuturesOrderRequest = { symbol: "ETHUSDT", side: "buy", type: "limit", quantity: 0.1, limitPrice: 2500, leverage: 5 };
    await trading.placeOrder(request);

    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(["POST /fapi/v1/leverage", "POST /fapi/v1/order"]);
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ symbol: "ETHUSDT", leverage: "5" });
    const order = Object.fromEntries(calls[1]!.url.searchParams);
    expect(order).toMatchObject({ type: "LIMIT", timeInForce: "GTC", price: "2500", quantity: "0.1" });
    expect(order.reduceOnly).toBeUndefined();
  });

  it("rejects bad leverage and day orders before any request", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "binance", market: "futures", credentials, fetch: captureFetch(calls) });
    const base = { symbol: "BTCUSDT", side: "buy", type: "limit", quantity: 1, limitPrice: 1 } as const;
    await expect(trading.placeOrder({ ...base, leverage: 0 } as BinanceFuturesOrderRequest)).rejects.toThrow(/leverage/);
    await expect(trading.placeOrder({ ...base, leverage: 2.5 } as BinanceFuturesOrderRequest)).rejects.toThrow(/leverage/);
    await expect(trading.placeOrder({ ...base, timeInForce: "day" })).rejects.toThrow(/time-in-force/);
    expect(calls).toHaveLength(0);
  });

  it("cancels by the SYMBOL:orderId composite", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "binance", market: "futures", credentials, fetch: captureFetch(calls) });
    await trading.cancelOrder("BTCUSDT:777");
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url.pathname).toBe("/fapi/v1/order");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toMatchObject({ symbol: "BTCUSDT", orderId: "777" });
  });

  it("live needs the acknowledgement, then trades on fapi.binance.com", async () => {
    const calls: Call[] = [];
    expect(() => connectTrading({ broker: "binance", market: "futures", mode: "live", credentials, fetch: captureFetch(calls) })).toThrow(
      LiveTradingBlockedError,
    );
    const trading = connectTrading({
      broker: "binance",
      market: "futures",
      mode: "live",
      acknowledgeLiveTrading: LIVE_TRADING_ACKNOWLEDGEMENT,
      credentials,
      fetch: captureFetch(calls, () => filledShort),
    });
    expect(trading.environment).toBe("live");
    await trading.placeOrder({ symbol: "BTCUSDT", side: "sell", type: "market", quantity: 0.002 });
    expect(calls.map((c) => c.url.host)).toEqual(["fapi.binance.com"]);
  });

  it("spot stays the default market", async () => {
    const calls: Call[] = [];
    await connectTrading({ broker: "binance", credentials, fetch: captureFetch(calls) }).cancelOrder("BTCUSDT:1");
    expect(`${calls[0]!.url.host}${calls[0]!.url.pathname}`).toBe("testnet.binance.vision/api/v3/order");
  });
});

describe("canWithdraw", () => {
  it("reads the live key's API restrictions", async () => {
    for (const enableWithdrawals of [true, false]) {
      const calls: Call[] = [];
      expect(await canWithdraw(credentials, { fetch: captureFetch(calls, () => ({ ipRestrict: false, enableWithdrawals })) })).toBe(
        enableWithdrawals,
      );
      expect(`${calls[0]!.method} ${calls[0]!.url.origin}${calls[0]!.url.pathname}`).toBe(
        "GET https://api.binance.com/sapi/v1/account/apiRestrictions",
      );
      expect(calls[0]!.url.searchParams.get("signature")).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("treats a missing flag as withdraw-enabled (fail closed)", async () => {
    expect(await canWithdraw(credentials, { fetch: captureFetch([], () => ({})) })).toBe(true);
  });
});
