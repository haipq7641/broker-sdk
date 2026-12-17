import { describe, expect, it } from "vitest";

import { requiredFields } from "../src/connect/core.js";
import { connect, listBrokers } from "../src/index.js";
import { connectTrading, LIVE_TRADING_ACKNOWLEDGEMENT, resolveMarket } from "../src/orders.js";

// KVN fork: what KVN's Order panel needs on top of placing orders.

type Call = { url: string; body: any };
const ADDRESS = `0x${"ab".repeat(20)}`;
const API_KEY = `0x${"11".repeat(32)}`;

const stubInfo = (calls: Call[], replies: Record<string, unknown>) =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    return Promise.resolve(new Response(JSON.stringify(replies[body.type]), { status: 200 }));
  }) as typeof fetch;

describe("Hyperliquid open orders", () => {
  it("lists the main wallet's open orders from testnet with cancellable ids", async () => {
    const calls: Call[] = [];
    const fetch = stubInfo(calls, {
      frontendOpenOrders: [
        { coin: "BTC", side: "B", limitPx: "90000.0", sz: "0.002", oid: 42, timestamp: 1756339200000, origSz: "0.003" },
        { coin: "@7", side: "A", limitPx: "120000", sz: "0.5", oid: 43, timestamp: 1756339200000, origSz: "0.5" },
      ],
    });
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: ADDRESS }, fetch });

    const orders = await trading.listOrders();

    expect(calls).toEqual([{ url: "https://api.hyperliquid-testnet.xyz/info", body: { type: "frontendOpenOrders", user: ADDRESS } }]);
    expect(orders).toEqual([
      {
        id: "BTC:42", symbol: "BTC", side: "buy", type: "limit", status: "partially_filled",
        quantity: 0.003, limitPrice: 90000, filledQuantity: 0.001, submittedAt: "2025-08-28T00:00:00.000Z",
      },
      {
        id: "@7:43", symbol: "@7", side: "sell", type: "limit", status: "open",
        quantity: 0.5, limitPrice: 120000, filledQuantity: 0, submittedAt: "2025-08-28T00:00:00.000Z",
      },
    ]);
  });

  it("tells a Position's TP and SL legs apart and keeps cloid and reduce-only", async () => {
    const fetch = stubInfo([], {
      frontendOpenOrders: [
        { coin: "BTC", side: "A", limitPx: "85000", sz: "0.01", origSz: "0.01", oid: 1, reduceOnly: true, orderType: "Stop Market", isTrigger: true, triggerPx: "90000" },
        { coin: "BTC", side: "A", limitPx: "114000", sz: "0.01", origSz: "0.01", oid: 2, reduceOnly: true, orderType: "Take Profit Limit", isTrigger: true, triggerPx: "120000" },
        { coin: "BTC", side: "B", limitPx: "80000", sz: "0.02", origSz: "0.02", oid: 3, cloid: "0xabc", reduceOnly: false, orderType: "Limit", isTrigger: false, triggerPx: "0.0" },
      ],
    });
    const orders = await connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: ADDRESS }, fetch }).listOrders();
    expect(orders.map((o) => [o.id, o.clientOrderId, o.reduceOnly, o.trigger])).toEqual([
      ["BTC:1", undefined, true, { kind: "sl", price: 90000 }],
      ["BTC:2", undefined, true, { kind: "tp", price: 120000 }],
      ["BTC:3", "0xabc", false, undefined],
    ]);
  });

  it("needs the main wallet address", async () => {
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubInfo([], {}) });
    await expect(trading.listOrders()).rejects.toThrow("walletAddress");
    await expect(trading.listOrders({ status: "closed" })).rejects.toThrow("walletAddress");
  });
});

describe("Binance Demo futures keys", () => {
  const keys = { apiKey: "spot-key", apiSecret: "spot-secret", futuresApiKey: "fut-key", futuresApiSecret: "fut-secret" };
  const capture = (seen: { host: string; apiKey: string }[], body: (url: URL) => unknown = () => []) =>
    ((input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ host: `${url.host}${url.pathname}`, apiKey: (init?.headers as Record<string, string> | undefined)?.["X-MBX-APIKEY"] ?? "" });
      return Promise.resolve(new Response(JSON.stringify(body(url)), { status: 200 }));
    }) as typeof fetch;

  it("are optional credential fields next to the main pair", () => {
    const binance = listBrokers().find((b) => b.id === "binance")!;
    expect(binance.credentials.map(({ key, secret }) => ({ key, secret }))).toEqual([
      { key: "apiKey", secret: false },
      { key: "apiSecret", secret: true },
      { key: "futuresApiKey", secret: false },
      { key: "futuresApiSecret", secret: true },
    ]);
    expect(requiredFields(binance).map((f) => f.key)).toEqual(["apiKey", "apiSecret"]);
  });

  it("sign Demo futures orders; spot and Live futures keep the main pair", async () => {
    const seen: { host: string; apiKey: string }[] = [];
    const fetch = capture(seen);
    await connectTrading({ broker: "binance", market: "futures", credentials: keys, fetch }).listOrders();
    await connectTrading({ broker: "binance", credentials: keys, fetch }).listOrders();
    await connectTrading({
      broker: "binance", market: "futures", mode: "live", acknowledgeLiveTrading: LIVE_TRADING_ACKNOWLEDGEMENT, credentials: keys, fetch,
    }).listOrders();
    expect(seen).toEqual([
      { host: "testnet.binancefuture.com/fapi/v1/openOrders", apiKey: "fut-key" },
      { host: "testnet.binance.vision/api/v3/openOrders", apiKey: "spot-key" },
      { host: "fapi.binance.com/fapi/v1/openOrders", apiKey: "spot-key" },
    ]);
  });

  it("read Demo futures positions with the futures pair", async () => {
    const seen: { host: string; apiKey: string }[] = [];
    const fetch = capture(seen, (url) =>
      url.pathname === "/api/v3/account" ? { balances: [] }
        : url.pathname === "/fapi/v3/account" ? { assets: [], totalWalletBalance: "0" }
          : []);
    await connect({ broker: "binance", credentials: keys, fetch, historySince: new Date().toISOString() }).fetchSnapshot();
    const futures = seen.filter((s) => s.host.startsWith("testnet.binancefuture.com"));
    expect(futures.length).toBeGreaterThan(0);
    expect(new Set(futures.map((s) => s.apiKey))).toEqual(new Set(["fut-key"]));
    expect(seen.find((s) => s.host === "testnet.binance.vision/api/v3/account")!.apiKey).toBe("spot-key");
  });
});

describe("Hyperliquid spot pairs by token names", () => {
  const meta = { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] };
  const spotMeta = {
    tokens: [
      { name: "USDC", szDecimals: 8, index: 0 },
      { name: "UETH", szDecimals: 4, index: 5 },
      { name: "USDH", szDecimals: 2, index: 6 },
    ],
    universe: [
      { name: "@9", tokens: [5, 0], index: 9 },
      { name: "@11", tokens: [5, 6], index: 11 },
    ],
  };
  it("finds BASE/QUOTE by token names, so non-USDC quotes work", () => {
    expect(resolveMarket("UETH/USDC", "spot", meta, spotMeta)).toMatchObject({ asset: 10009, coin: "@9", spot: true });
    expect(resolveMarket("UETH/USDH", "spot", meta, spotMeta)).toMatchObject({ asset: 10011, coin: "@11", szDecimals: 4 });
    expect(() => resolveMarket("UETH/USDT", "spot", meta, spotMeta)).toThrow("No UETH/USDT spot market");
  });
});

describe("Binance order errors", () => {
  it("carry Binance's own message", async () => {
    const fetch = (() =>
      Promise.resolve(new Response(JSON.stringify({ code: -2019, msg: "Margin is insufficient." }), { status: 400 }))) as unknown as typeof globalThis.fetch;
    const trading = connectTrading({ broker: "binance", market: "futures", credentials: { apiKey: "k", apiSecret: "s" }, fetch });
    await expect(trading.placeOrder({ symbol: "BTCUSDT", side: "buy", type: "market", quantity: 1 })).rejects.toThrow(
      "Binance testnet rejected the request (400): Margin is insufficient.",
    );
  });
});
