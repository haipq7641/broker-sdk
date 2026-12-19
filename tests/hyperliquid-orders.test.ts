import { describe, expect, it } from "vitest";

import { requiredFields } from "../src/connect/core.js";
import { BrokerError, BrokerRejectedError } from "../src/errors.js";
import { listBrokers } from "../src/index.js";
import { connectTrading, LIVE_TRADING_ACKNOWLEDGEMENT, LiveTradingBlockedError } from "../src/orders.js";
import { resolveMarket, toOrderInput } from "../src/orders/hyperliquid.js";
import { actionHash, addressOfPrivateKey, orderAction, signL1Action } from "../src/orders/hyperliquid-signing.js";

// Vectors from hyperliquid-dex/hyperliquid-python-sdk tests/signing_test.py.
const KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;

describe("Hyperliquid signing", () => {
  it("hashes an action like the official SDK", () => {
    const action = orderAction({ asset: 4, isBuy: true, price: 1670.1, size: 0.0147, reduceOnly: false, tif: "Ioc" });
    expect(hex(actionHash(action, 1677777606040))).toBe(
      "0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908",
    );
  });

  const action = orderAction({ asset: 1, isBuy: true, price: 100, size: 100, reduceOnly: false, tif: "Gtc" });

  it("builds the order wire format", () => {
    expect(action).toEqual({
      type: "order",
      orders: [{ a: 1, b: true, p: "100", s: "100", r: false, t: { limit: { tif: "Gtc" } } }],
      grouping: "na",
    });
  });

  it("signs for live with source a", () => {
    expect(signL1Action(KEY, action, 0, "live")).toEqual({
      r: "0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e",
      s: "0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e",
      v: 28,
    });
  });

  it("signs for demo (testnet) with source b", () => {
    expect(signL1Action(KEY, action, 0, "demo")).toEqual({
      r: "0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54",
      s: "0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5",
      v: 27,
    });
  });
});

// Trimmed shapes of testnet `meta` and `spotMeta` responses.
const meta = {
  universe: [
    { name: "SOL", szDecimals: 2, maxLeverage: 20 },
    { name: "BTC", szDecimals: 5, maxLeverage: 40 },
  ],
};
const spotMeta = {
  tokens: [
    { name: "USDC", szDecimals: 8, index: 0 },
    { name: "UBTC", szDecimals: 5, index: 3 },
  ],
  universe: [{ name: "@7", tokens: [3, 0], index: 7 }],
};

describe("Hyperliquid markets and rounding", () => {
  it("a perp's asset id is its index in meta; a spot pair's is 10000 + its index", () => {
    expect(resolveMarket("BTC", "perp", meta, spotMeta)).toEqual({
      asset: 1, coin: "BTC", szDecimals: 5, maxLeverage: 40, spot: false,
    });
    expect(resolveMarket("BTC", "spot", meta, spotMeta)).toEqual({
      asset: 10007, coin: "@7", szDecimals: 5, maxLeverage: 1, spot: true,
    });
    expect(() => resolveMarket("ETH", "spot", meta, spotMeta)).toThrow("No ETH spot market");
  });

  const btcPerp = resolveMarket("BTC", "perp", meta, spotMeta);
  const btcSpot = resolveMarket("BTC", "spot", meta, spotMeta);

  it("rounds a limit order to Hyperliquid's tick and lot size", () => {
    expect(
      toOrderInput(btcPerp, { side: "buy", type: "limit", size: 0.0012345, price: 97123.4, tif: "Alo", reduceOnly: true }),
    ).toEqual({
      asset: 1,
      isBuy: true,
      price: 97123, // 5 significant figures
      size: 0.00123, // 5 size decimals
      reduceOnly: true,
      tif: "Alo",
    });
  });

  it.each([
    [101234.4, 101234], // from 100000 up, any whole number: 5 significant figures would give 101230
    [101234.6, 101235],
    [99999.7, 100000], // rounding up across 100000 still gives a whole number
    [97123.45, 97123], // 5 significant figures
    [12.3456, 12.3], // at most 6 − szDecimals 5 = 1 decimal
  ])("rounds a BTC perp price %d to %d", (price, out) => {
    expect(toOrderInput(btcPerp, { side: "buy", type: "limit", size: 1, price, tif: "Gtc", reduceOnly: false }).price).toBe(out);
  });

  it("makes a market order an IOC limit 5% through the mid; spot is never reduce-only", () => {
    expect(
      toOrderInput(btcSpot, { side: "sell", type: "market", size: 0.5, mid: 100000, tif: "Gtc", reduceOnly: true }),
    ).toEqual({ asset: 10007, isBuy: false, price: 95000, size: 0.5, reduceOnly: false, tif: "Ioc" });
  });

  it("rejects a size that rounds to zero", () => {
    expect(() =>
      toOrderInput(btcPerp, { side: "buy", type: "limit", size: 0.000001, price: 1, tif: "Gtc", reduceOnly: false }),
    ).toThrow("Size is below");
  });
});

type Call = { url: string; body: any };

/** Stands in for Hyperliquid: answers info requests from `meta`/`spotMeta` and each exchange action with `exchange`. */
const stubHyperliquid = (calls: Call[], exchange: (action: any) => unknown) =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    const info: Record<string, unknown> = { meta, spotMeta, allMids: { BTC: "100000", "@7": "100000" } };
    const json = String(url).endsWith("/info") ? info[body.type] : exchange(body.action);
    return Promise.resolve(new Response(JSON.stringify(json), { status: 200 }));
  }) as typeof fetch;

const ok = (statuses: unknown[]) => ({ status: "ok", response: { type: "order", data: { statuses } } });
const API_KEY = `0x${"11".repeat(32)}`;

describe("connectTrading hyperliquid", () => {
  it("demo sends a perp market order to testnet, signed with source b", async () => {
    const calls: Call[] = [];
    const fetch = stubHyperliquid(calls, (action) =>
      action.type === "order" ? ok([{ filled: { oid: 42, totalSz: "0.001", avgPx: "100100" } }]) : { status: "ok", response: { type: "default" } },
    );
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch });
    expect(trading.environment).toBe("sandbox");

    const order = await trading.placeOrder({ symbol: "BTC", side: "buy", type: "market", quantity: 0.001 });

    expect([...new Set(calls.map((c) => new URL(c.url).host))]).toEqual(["api.hyperliquid-testnet.xyz"]);
    const exchange = calls.filter((c) => c.url.endsWith("/exchange"));
    expect(exchange.map((c) => c.body.action)).toEqual([
      orderAction({ asset: 1, isBuy: true, price: 105000, size: 0.001, reduceOnly: false, tif: "Ioc" }),
    ]);
    for (const { body } of exchange) {
      expect(body.vaultAddress).toBeNull();
      expect(body.signature).toEqual(signL1Action(API_KEY, body.action, body.nonce, "demo"));
      expect(body.signature).not.toEqual(signL1Action(API_KEY, body.action, body.nonce, "live"));
    }
    expect(order).toMatchObject({ id: "BTC:42", symbol: "BTC", side: "buy", type: "market", status: "filled", filledQuantity: 0.001, filledAvgPrice: 100100 });
  });

  it("places a resting spot limit order (Alo) and cancels it by id", async () => {
    const calls: Call[] = [];
    const fetch = stubHyperliquid(calls, (action) =>
      action.type === "order" ? ok([{ resting: { oid: 43 } }]) : { status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } },
    );
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch });

    const order = await trading.placeOrder({
      symbol: "BTC", marketType: "spot", side: "sell", type: "limit", quantity: 0.5, limitPrice: 123456.7, timeInForce: "alo",
    });
    expect(order).toMatchObject({ id: "@7:43", status: "open", quantity: 0.5, limitPrice: 123457, filledQuantity: 0 });
    expect(calls.at(-1)!.body.action.orders[0]).toMatchObject({ a: 10007, b: false, p: "123457", r: false, t: { limit: { tif: "Alo" } } });

    await trading.cancelOrder(order.id);
    expect(calls.at(-1)!.body.action).toEqual({ type: "cancel", cancels: [{ a: 10007, o: 43 }] });
  });

  it("passes reduce-only and defaults a limit order to Gtc", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid(calls, () => ok([{ resting: { oid: 1 } }])) });
    await trading.placeOrder({ symbol: "BTC", side: "sell", type: "limit", quantity: 0.01, limitPrice: 99000, reduceOnly: true });
    expect(calls.at(-1)!.body.action.orders[0]).toMatchObject({ r: true, t: { limit: { tif: "Gtc" } } });
  });

  it("raises Hyperliquid's rejection as a BrokerRejectedError", async () => {
    for (const reply of [ok([{ error: "Insufficient margin to place order." }]), { status: "err", response: "Insufficient margin to place order." }]) {
      const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid([], () => reply) });
      const err = await trading.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 1, limitPrice: 1 }).catch((e) => e);
      expect(err).toBeInstanceOf(BrokerRejectedError);
      expect(err.message).toBe("Insufficient margin to place order.");
    }
  });

  it("a failure before the order action is a rejection; a bad answer after it is not", async () => {
    const down = (() => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    const offline = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: down });
    await expect(offline.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 1, limitPrice: 1 })).rejects.toBeInstanceOf(BrokerRejectedError);

    const noId = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid([], () => ok([])) });
    const err = await noId.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 1, limitPrice: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(BrokerError);
    expect(err).not.toBeInstanceOf(BrokerRejectedError);
  });

  it("rejects day/fok and a missing key before any order is sent", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid(calls, () => ok([])) });
    await expect(trading.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 1, limitPrice: 1, timeInForce: "day" })).rejects.toBeInstanceOf(BrokerRejectedError);
    expect(calls.filter((c) => c.url.endsWith("/exchange"))).toEqual([]);
    expect(() => connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: "" } })).toThrow("API Wallet key");
  });

  it("live needs the acknowledgement, then reaches mainnet signed with source a", async () => {
    const calls: Call[] = [];
    const fetch = stubHyperliquid(calls, () => ok([{ resting: { oid: 7 } }]));
    expect(() => connectTrading({ broker: "hyperliquid", mode: "live", credentials: { apiWalletKey: API_KEY }, fetch })).toThrow(LiveTradingBlockedError);
    expect(calls).toEqual([]);

    const trading = connectTrading({
      broker: "hyperliquid", mode: "live", acknowledgeLiveTrading: LIVE_TRADING_ACKNOWLEDGEMENT, credentials: { apiWalletKey: API_KEY }, fetch,
    });
    expect(trading.environment).toBe("live");
    await trading.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 0.001, limitPrice: 90000 });
    expect([...new Set(calls.map((c) => new URL(c.url).host))]).toEqual(["api.hyperliquid.xyz"]);
    const { body } = calls.at(-1)!;
    expect(body.signature).toEqual(signL1Action(API_KEY, body.action, body.nonce, "live"));
  });
});

describe("Hyperliquid leverage, cloid and order status", () => {
  const exchangeActions = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/exchange"));
  const done = { status: "ok", response: { type: "default" } };

  it("updateLeverage sets isolated or cross leverage on its own, signed like any action", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid(calls, () => done) });
    await trading.updateLeverage({ symbol: "BTC", leverage: 3, isCross: false });
    await trading.updateLeverage({ symbol: "SOL", leverage: 10, isCross: true });
    const exchange = exchangeActions(calls);
    expect(exchange.map((c) => c.body.action)).toEqual([
      { type: "updateLeverage", asset: 1, isCross: false, leverage: 3 },
      { type: "updateLeverage", asset: 0, isCross: true, leverage: 10 },
    ]);
    expect(exchange[1]!.body.nonce).toBeGreaterThan(exchange[0]!.body.nonce);
    for (const { body } of exchange) expect(body.signature).toEqual(signL1Action(API_KEY, body.action, body.nonce, "demo"));
  });

  it("updateLeverage refuses a non-integer, below 1 or above the max, and a refusal is a BrokerRejectedError", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid(calls, () => done) });
    await expect(trading.updateLeverage({ symbol: "BTC", leverage: 41, isCross: true })).rejects.toThrow("Max leverage for BTC is 40x");
    await expect(trading.updateLeverage({ symbol: "BTC", leverage: 2.5, isCross: true })).rejects.toBeInstanceOf(BrokerRejectedError);
    await expect(trading.updateLeverage({ symbol: "BTC", leverage: 0, isCross: true })).rejects.toThrow("whole number");
    expect(exchangeActions(calls)).toEqual([]);

    const refusing = connectTrading({
      broker: "hyperliquid", credentials: { apiWalletKey: API_KEY },
      fetch: stubHyperliquid([], () => ({ status: "err", response: "Cannot switch leverage type with open position." })),
    });
    const err = await refusing.updateLeverage({ symbol: "BTC", leverage: 3, isCross: false }).catch((e) => e);
    expect(err).toBeInstanceOf(BrokerRejectedError);
    expect(err.message).toBe("Cannot switch leverage type with open position.");
  });

  const CLOID = "0x0123456789abcdef0123456789abcdef";

  it("orderAction puts a cloid on the entry only, after t like the official SDK", () => {
    const entry = { asset: 1, isBuy: true, price: 100, size: 1, reduceOnly: false, tif: "Gtc" as const, cloid: CLOID };
    const action = orderAction(entry, [{ asset: 1, isBuy: false, price: 90, size: 1, triggerPx: 95, tpsl: "sl" }]);
    expect(Object.keys(action.orders[0]!)).toEqual(["a", "b", "p", "s", "r", "t", "c"]);
    expect(action.orders[0]).toMatchObject({ c: CLOID });
    expect(action.orders[1]).not.toHaveProperty("c");
    // The Python SDK's order_wire with a cloid: `c` (Cloid.to_raw()) last.
    expect(orderAction(entry)).toEqual({
      type: "order", orders: [{ a: 1, b: true, p: "100", s: "1", r: false, t: { limit: { tif: "Gtc" } }, c: CLOID }], grouping: "na",
    });
  });

  it("placeOrder sends the cloid with the entry, and refuses a malformed one before sending", async () => {
    const calls: Call[] = [];
    const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid(calls, () => ok([{ resting: { oid: 5 } }, "waitingForFill"])) });
    await trading.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 0.001, limitPrice: 90000, cloid: CLOID, stopLoss: 85000 });
    const { body } = exchangeActions(calls).at(-1)!;
    expect(body.action.orders[0].c).toBe(CLOID);
    expect(body.action.orders[1]).not.toHaveProperty("c");
    expect(body.signature).toEqual(signL1Action(API_KEY, body.action, body.nonce, "demo"));

    calls.length = 0;
    for (const cloid of ["0x123", "0123456789abcdef0123456789abcdef", `0x${"g".repeat(32)}`]) {
      await expect(trading.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 0.001, limitPrice: 90000, cloid })).rejects.toThrow("cloid");
    }
    expect(exchangeActions(calls)).toEqual([]);
  });

  it("orderStatus reads a cloid's status from the main wallet as open, filled, cancelled, rejected or unknown", async () => {
    const row = { coin: "BTC", side: "B", limitPx: "90000", sz: "0.0", origSz: "0.001", oid: 5, timestamp: 1, tif: "Gtc", orderType: "Limit", cloid: CLOID };
    const cases: [unknown, string][] = [
      [{ status: "order", order: { order: { ...row, sz: "0.001" }, status: "open" } }, "open"],
      [{ status: "order", order: { order: row, status: "filled" } }, "filled"],
      [{ status: "order", order: { order: row, status: "marginCanceled" } }, "cancelled"],
      [{ status: "order", order: { order: row, status: "perpMarginRejected" } }, "rejected"],
      [{ status: "unknownOid" }, "unknown"],
    ];
    for (const [answer, status] of cases) {
      const calls: Call[] = [];
      const fetch = ((url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
      }) as typeof globalThis.fetch;
      const trading = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: "0xmain" }, fetch });
      const result = await trading.orderStatus(CLOID);
      expect(result.status).toBe(status);
      expect(calls[0]!.body).toEqual({ type: "orderStatus", user: "0xmain", oid: CLOID });
      if (status === "unknown") expect(result.order).toBeUndefined();
      else expect(result.order).toMatchObject({ id: "BTC:5", symbol: "BTC", side: "buy", quantity: 0.001 });
    }
    const noWallet = connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stubHyperliquid([], () => done) });
    await expect(noWallet.orderStatus(CLOID)).rejects.toThrow("walletAddress");
  });
});

describe("Hyperliquid credentials", () => {
  it("offer an optional secret API Wallet key next to the address", () => {
    const broker = listBrokers().find((b) => b.id === "hyperliquid")!;
    expect(broker.credentials.map(({ key, secret }) => ({ key, secret }))).toEqual([
      { key: "walletAddress", secret: false },
      { key: "apiWalletKey", secret: true },
    ]);
    expect(requiredFields(broker).map((f) => f.key)).toEqual(["walletAddress"]);
  });
});

describe("addressOfPrivateKey", () => {
  it("derives the Ethereum address of a key, with or without 0x", () => {
    // Private key 1: the well-known secp256k1 test key.
    expect(addressOfPrivateKey(`0x${"0".repeat(63)}1`)).toBe("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    expect(addressOfPrivateKey(`${"0".repeat(63)}1`)).toBe("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  });
});
