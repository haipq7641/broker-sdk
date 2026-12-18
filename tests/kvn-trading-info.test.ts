import { describe, expect, it } from "vitest";

import { connectTrading } from "../src/orders.js";

// KVN fork: max leverage, current leverage and fee rates for the Order Panel.

const ADDRESS = `0x${"ab".repeat(20)}`;
const API_KEY = `0x${"11".repeat(32)}`;

const hyperliquidInfo = (calls: unknown[], replies: Record<string, unknown>) =>
  ((_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    return Promise.resolve(new Response(JSON.stringify(replies[body.type]), { status: 200 }));
  }) as typeof fetch;

const HL_REPLIES = {
  meta: { universe: [{ name: "ETH", szDecimals: 4, maxLeverage: 25 }, { name: "BTC", szDecimals: 5, maxLeverage: 40 }] },
  spotMeta: {
    tokens: [{ name: "USDC", szDecimals: 8, index: 0 }, { name: "UETH", szDecimals: 4, index: 5 }],
    universe: [{ name: "@9", tokens: [5, 0], index: 9 }],
  },
  // Shape seen on testnet: the coin's setting, with or without a position.
  activeAssetData: { user: ADDRESS, coin: "BTC", leverage: { type: "isolated", value: 20, rawUsd: "0.0" }, markPx: "45345.0" },
  userFees: { userCrossRate: "0.00045", userAddRate: "0.00015", userSpotCrossRate: "0.0007", userSpotAddRate: "0.0004" },
};

describe("Hyperliquid trading info", () => {
  it("reads a perp's max leverage, the coin's leverage and margin mode, and perp fee rates", async () => {
    const calls: unknown[] = [];
    const trading = connectTrading({
      broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: ADDRESS }, fetch: hyperliquidInfo(calls, HL_REPLIES),
    });
    expect(await trading.tradingInfo({ symbol: "BTC" })).toEqual({ maxLeverage: 40, leverage: 20, marginMode: "isolated", takerFee: 0.00045, makerFee: 0.00015 });
    expect(calls).toContainEqual({ type: "activeAssetData", user: ADDRESS, coin: "BTC" });
    expect(calls).toContainEqual({ type: "userFees", user: ADDRESS });
  });

  it("leaves leverage and margin mode undefined when the coin reports none, and on spot reports only spot fees", async () => {
    const calls: { type: string }[] = [];
    const trading = connectTrading({
      broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: ADDRESS },
      fetch: hyperliquidInfo(calls, { ...HL_REPLIES, activeAssetData: {} }),
    });
    expect(await trading.tradingInfo({ symbol: "ETH" })).toEqual({ maxLeverage: 25, takerFee: 0.00045, makerFee: 0.00015 });
    expect(await trading.tradingInfo({ symbol: "UETH/USDC", marketType: "spot" })).toEqual({ takerFee: 0.0007, makerFee: 0.0004 });
    expect(calls.filter((c) => c.type === "activeAssetData")).toHaveLength(1);
  });

  it("without the main wallet address, gives only the max leverage", async () => {
    const calls: { type: string }[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: hyperliquidInfo(calls, HL_REPLIES) });
    expect(await trading.tradingInfo({ symbol: "BTC" })).toEqual({ maxLeverage: 40 });
    expect(calls.map((c) => c.type).sort()).toEqual(["meta", "spotMeta"]);
  });
});

const binanceRest = (seen: string[], replies: Record<string, unknown>) =>
  ((input: string | URL) => {
    const url = new URL(String(input));
    seen.push(`${url.host}${url.pathname}?symbol=${url.searchParams.get("symbol")}`);
    return Promise.resolve(new Response(JSON.stringify(replies[url.pathname]), { status: 200 }));
  }) as typeof fetch;

const KEYS = { apiKey: "k", apiSecret: "s" };

describe("Binance trading info", () => {
  it("futures: max leverage from the brackets, leverage from position risk, commission rates", async () => {
    const seen: string[] = [];
    const fetch = binanceRest(seen, {
      "/fapi/v1/leverageBracket": [{ symbol: "BTCUSDT", brackets: [{ bracket: 1, initialLeverage: 125 }, { bracket: 2, initialLeverage: 100 }] }],
      "/fapi/v2/positionRisk": [{ symbol: "BTCUSDT", positionAmt: "0.000", leverage: "20" }],
      "/fapi/v1/commissionRate": { symbol: "BTCUSDT", makerCommissionRate: "0.000200", takerCommissionRate: "0.000500" },
    });
    const trading = connectTrading({ broker: "binance", market: "futures", credentials: KEYS, fetch });
    expect(await trading.tradingInfo!({ symbol: "btcusdt" })).toEqual({ maxLeverage: 125, leverage: 20, takerFee: 0.0005, makerFee: 0.0002 });
    expect(seen.sort()).toEqual([
      "testnet.binancefuture.com/fapi/v1/commissionRate?symbol=BTCUSDT",
      "testnet.binancefuture.com/fapi/v1/leverageBracket?symbol=BTCUSDT",
      "testnet.binancefuture.com/fapi/v2/positionRisk?symbol=BTCUSDT",
    ]);
  });

  it("futures: a missing value stays undefined", async () => {
    const fetch = binanceRest([], { "/fapi/v1/leverageBracket": [], "/fapi/v2/positionRisk": [], "/fapi/v1/commissionRate": {} });
    const trading = connectTrading({ broker: "binance", market: "futures", credentials: KEYS, fetch });
    expect(await trading.tradingInfo!({ symbol: "BTCUSDT" })).toEqual({});
  });

  it("futures: a refused read leaves only its own value undefined", async () => {
    const replies: Record<string, unknown> = {
      "/fapi/v1/leverageBracket": [{ symbol: "BTCUSDT", brackets: [{ initialLeverage: 125 }] }],
      "/fapi/v1/commissionRate": { symbol: "BTCUSDT", makerCommissionRate: "0.0002", takerCommissionRate: "0.0005" },
    };
    const fetch: typeof globalThis.fetch = ((input: string | URL) => {
      const { pathname } = new URL(String(input));
      return Promise.resolve(
        pathname in replies
          ? new Response(JSON.stringify(replies[pathname]), { status: 200 })
          : new Response(JSON.stringify({ code: -2015, msg: "Invalid API-key" }), { status: 400 }),
      );
    }) as typeof fetch;
    const trading = connectTrading({ broker: "binance", market: "futures", credentials: KEYS, fetch });
    expect(await trading.tradingInfo!({ symbol: "BTCUSDT" })).toEqual({ maxLeverage: 125, takerFee: 0.0005, makerFee: 0.0002 });
  });

  it("spot: commission rates only, no leverage", async () => {
    const seen: string[] = [];
    const fetch = binanceRest(seen, {
      "/api/v3/account/commission": {
        symbol: "BTCUSDT",
        standardCommission: { maker: "0.00100000", taker: "0.00100000", buyer: "0", seller: "0" },
        taxCommission: { maker: "0", taker: "0.00010000", buyer: "0", seller: "0" },
      },
    });
    const trading = connectTrading({ broker: "binance", credentials: KEYS, fetch });
    expect(await trading.tradingInfo!({ symbol: "BTCUSDT" })).toEqual({ takerFee: 0.0011, makerFee: 0.001 });
    expect(seen).toEqual(["testnet.binance.vision/api/v3/account/commission?symbol=BTCUSDT"]);
  });
});
