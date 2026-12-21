import { describe, expect, it } from "vitest";

import { BrokerError } from "../src/errors.js";
import { connectTrading, LIVE_TRADING_ACKNOWLEDGEMENT } from "../src/orders.js";

// KVN fork: the price on the connection's own network, so a demo order form counts from the test network, not mainnet's chart.

const API_KEY = `0x${"11".repeat(32)}`;
const SPOT_META = {
  tokens: [{ name: "USDC", szDecimals: 8, index: 0 }, { name: "UETH", szDecimals: 4, index: 5 }],
  universe: [{ name: "@9", tokens: [5, 0], index: 9 }],
};

const hyperliquid = (calls: { url: string; type: string }[]) =>
  ((url: string | URL, init?: RequestInit) => {
    const { type } = JSON.parse(String(init?.body));
    calls.push({ url: String(url), type });
    const replies: Record<string, unknown> = { allMids: { BTC: "44522.5", "@9": "2101.3" }, spotMeta: SPOT_META };
    return Promise.resolve(new Response(JSON.stringify(replies[type]), { status: 200 }));
  }) as typeof fetch;

describe("Hyperliquid price", () => {
  it("demo reads a perp's mid from testnet's allMids alone", async () => {
    const calls: { url: string; type: string }[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: hyperliquid(calls) });
    expect(await trading.price({ symbol: "BTC" })).toBe(44522.5);
    expect(calls).toEqual([{ url: "https://api.hyperliquid-testnet.xyz/info", type: "allMids" }]);
  });

  it("finds a spot pair's coin on the connection's network, and live reads mainnet", async () => {
    const calls: { url: string; type: string }[] = [];
    const trading = connectTrading({
      broker: "hyperliquid", mode: "live", acknowledgeLiveTrading: LIVE_TRADING_ACKNOWLEDGEMENT,
      credentials: { apiWalletKey: API_KEY }, fetch: hyperliquid(calls),
    });
    expect(await trading.price({ symbol: "UETH/USDC", marketType: "spot" })).toBe(2101.3);
    expect(calls.map((c) => c.type).sort()).toEqual(["allMids", "spotMeta"]);
    expect(new Set(calls.map((c) => c.url))).toEqual(new Set(["https://api.hyperliquid.xyz/info"]));
  });

  it("throws when the network has no mid for the market", async () => {
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: hyperliquid([]) });
    await expect(trading.price({ symbol: "ETH" })).rejects.toThrow(new BrokerError("hyperliquid", "No ETH perp price on Hyperliquid"));
    await expect(trading.price({ symbol: "UBTC/USDC", marketType: "spot" })).rejects.toThrow("No UBTC/USDC spot market");
  });
});

const binance = (seen: { url: string; key: string | null }[], price: unknown = "45101.40000000", status = 200) =>
  ((input: string | URL, init?: RequestInit) => {
    seen.push({ url: String(input), key: new Headers(init?.headers).get("X-MBX-APIKEY") });
    return Promise.resolve(new Response(JSON.stringify({ symbol: "BTCUSDT", price }), { status }));
  }) as typeof fetch;

const KEYS = { apiKey: "k", apiSecret: "s" };

describe("Binance price", () => {
  it("spot demo reads the Spot Testnet's public ticker, unsigned", async () => {
    const seen: { url: string; key: string | null }[] = [];
    const trading = connectTrading({ broker: "binance", credentials: KEYS, fetch: binance(seen) });
    expect(await trading.price!({ symbol: "btcusdt" })).toBe(45101.4);
    expect(seen).toEqual([{ url: "https://testnet.binance.vision/api/v3/ticker/price?symbol=BTCUSDT", key: null }]);
  });

  it("futures demo reads the futures testnet's ticker", async () => {
    const seen: { url: string; key: string | null }[] = [];
    const trading = connectTrading({ broker: "binance", market: "futures", credentials: KEYS, fetch: binance(seen, "45073.90") });
    expect(await trading.price!({ symbol: "BTCUSDT" })).toBe(45073.9);
    expect(seen.map((s) => s.url)).toEqual(["https://testnet.binancefuture.com/fapi/v1/ticker/price?symbol=BTCUSDT"]);
  });

  it("a refused read or a missing price throws", async () => {
    const refused = connectTrading({ broker: "binance", credentials: KEYS, fetch: binance([], undefined, 400) });
    await expect(refused.price!({ symbol: "NOPE" })).rejects.toThrow("Binance testnet rejected the request (400)");
    const empty = connectTrading({ broker: "binance", credentials: KEYS, fetch: binance([], null) });
    await expect(empty.price!({ symbol: "BTCUSDT" })).rejects.toThrow("No BTCUSDT price on Binance");
  });
});
