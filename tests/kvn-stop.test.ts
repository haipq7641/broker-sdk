import { describe, expect, it } from "vitest";

import { BrokerError, BrokerRejectedError } from "../src/errors.js";
import { connectTrading } from "../src/orders.js";
import { toHyperliquidOrder } from "../src/orders/hyperliquid-history.js";
import { batchModifyAction, signL1Action } from "../src/orders/hyperliquid-signing.js";
import { validateOrderRequest } from "../src/orders/types.js";

// KVN fork: a Hyperliquid perp stop-market entry, sent as a market "sl" trigger that does not reduce.

const meta = { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] };
const spotMeta = {
  tokens: [
    { name: "USDC", szDecimals: 8, index: 0 },
    { name: "UBTC", szDecimals: 5, index: 3 },
  ],
  universe: [{ name: "@7", tokens: [3, 0], index: 7 }],
};
const CLOID = `0x${"ab".repeat(16)}`;
const TP_CLOID = `0x${"cd".repeat(16)}`;
const SL_CLOID = `0x${"ef".repeat(16)}`;
const stopRow = { coin: "BTC", side: "B", limitPx: "105000", sz: "0.0002", origSz: "0.0002", oid: 7, orderType: "Stop Market", triggerPx: "100000", reduceOnly: false, cloid: CLOID, tif: null } as const;

type Call = { url: string; body: any };
const stub = (calls: Call[], exchange: (action: any) => unknown) =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    const info: Record<string, unknown> = { meta, spotMeta, allMids: { BTC: "98000", "@7": "98000" }, frontendOpenOrders: [stopRow] };
    const json = String(url).endsWith("/info") ? info[body.type] : exchange(body.action);
    return Promise.resolve(new Response(JSON.stringify(json), { status: 200 }));
  }) as typeof fetch;
const ok = (statuses: unknown[]) => ({ status: "ok", response: { type: "order", data: { statuses } } });
const API_KEY = `0x${"11".repeat(32)}`;
const connect = (calls: Call[], statuses: unknown[] = [{ resting: { oid: 7 } }]) =>
  connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: "0xmain" }, fetch: stub(calls, () => ok(statuses)) });
const exchange = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/exchange"));

describe("Hyperliquid stop orders", () => {
  it("sends a buy stop as a market sl trigger, not reduce-only, its limit 5% through the stop price", async () => {
    const calls: Call[] = [];
    const order = await connect(calls).placeOrder({ symbol: "BTC", side: "buy", type: "stop", quantity: 0.0002, stopPrice: 100000.4, cloid: CLOID });
    const [call] = exchange(calls);
    expect(call!.body.action).toEqual({
      type: "order",
      orders: [{ a: 0, b: true, p: "105000", s: "0.0002", r: false, t: { trigger: { isMarket: true, triggerPx: "100000", tpsl: "sl" } }, c: CLOID }],
      grouping: "na",
    });
    expect(Object.keys(call!.body.action.orders[0])).toEqual(["a", "b", "p", "s", "r", "t", "c"]);
    expect(Object.keys(call!.body.action.orders[0].t.trigger)).toEqual(["isMarket", "triggerPx", "tpsl"]);
    expect(call!.body.signature).toEqual(signL1Action(API_KEY, call!.body.action, call!.body.nonce, "demo"));
    expect(order).toMatchObject({ id: "BTC:7", type: "stop", status: "open", stopPrice: 100000, quantity: 0.0002 });
    expect(order).not.toHaveProperty("limitPrice");
  });

  it("refuses a stop with TP or SL legs before sending: Hyperliquid answers \"Main order cannot be trigger order.\"", async () => {
    const calls: Call[] = [];
    const trading = connect(calls);
    const stop = { symbol: "BTC", side: "sell", type: "stop", quantity: 0.01, stopPrice: 90000 } as const;
    await expect(trading.placeOrder({ ...stop, takeProfit: 85000, takeProfitCloid: TP_CLOID })).rejects.toThrow("no take profit or stop loss with a stop order");
    await expect(trading.placeOrder({ ...stop, stopLoss: 92000, stopLossCloid: SL_CLOID })).rejects.toBeInstanceOf(BrokerRejectedError);
    expect(exchange(calls)).toEqual([]);
  });

  it("refuses a stop without a positive stopPrice, with a limitPrice or notional, or on spot, before sending", async () => {
    const calls: Call[] = [];
    const trading = connect(calls);
    const base = { symbol: "BTC", side: "buy", type: "stop", quantity: 0.01 } as const;
    await expect(trading.placeOrder(base)).rejects.toThrow("stop orders need a positive stopPrice");
    await expect(trading.placeOrder({ ...base, stopPrice: -1 })).rejects.toThrow("stop orders need a positive stopPrice");
    await expect(trading.placeOrder({ ...base, stopPrice: 100000, limitPrice: 100000 })).rejects.toThrow("not a limitPrice");
    await expect(trading.placeOrder({ ...base, stopPrice: 100000, marketType: "spot" })).rejects.toThrow("perp markets only");
    await expect(trading.placeOrder({ ...base, stopPrice: 100000 })).resolves.toBeDefined();
    await expect(trading.placeOrder({ ...base, stopPrice: 0 })).rejects.toBeInstanceOf(BrokerRejectedError);
    expect(() => validateOrderRequest("hyperliquid", { ...base, quantity: undefined, notional: 10, stopPrice: 1 }, { notional: true, stop: true })).toThrow(
      "notional sizing is only supported for market orders",
    );
    expect(exchange(calls)).toHaveLength(1);
  });

  it("reads a non-reduce-only Stop Market as a stop with its stopPrice; a reduce-only trigger stays a TP/SL leg", () => {
    expect(toHyperliquidOrder(stopRow)).toEqual({
      id: "BTC:7", clientOrderId: CLOID, symbol: "BTC", side: "buy", type: "stop", status: "open", quantity: 0.0002, stopPrice: 100000, filledQuantity: 0, reduceOnly: false,
    });
    expect(toHyperliquidOrder({ ...stopRow, side: "A", reduceOnly: true })).toMatchObject({ type: "market", trigger: { kind: "sl", price: 100000 } });
  });

  it("modifyOrder moves a stop's trigger price with its 5% limit, still not reduce-only, cloid kept", async () => {
    const calls: Call[] = [];
    const result = await connect(calls, [{ resting: { oid: 8 } }]).modifyOrder("BTC:7", { price: 101000 });
    expect(exchange(calls).map((c) => c.body.action)).toEqual([
      batchModifyAction([
        { oid: 7, asset: 0, isBuy: true, price: 106050, size: 0.0002, reduceOnly: false, type: { trigger: { isMarket: true, triggerPx: 101000, tpsl: "sl" } }, cloid: CLOID },
      ]),
    ]);
    expect(result).toEqual({ id: "BTC:8" });
  });
});

describe("other brokers refuse stop orders", () => {
  it("with a BrokerError before any request", async () => {
    for (const broker of ["binance", "alpaca", "tradier"]) expect(() => validateOrderRequest(broker, { symbol: "X", side: "buy", type: "stop", quantity: 1, stopPrice: 1 }, { notional: false })).toThrow(BrokerError);
    const calls: string[] = [];
    const fetch = ((url: string | URL) => {
      calls.push(String(url));
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof globalThis.fetch;
    const binance = connectTrading({ broker: "binance", credentials: { apiKey: "k", apiSecret: "s" }, fetch });
    const futures = connectTrading({ broker: "binance", market: "futures", credentials: { apiKey: "k", apiSecret: "s" }, fetch });
    for (const trading of [binance, futures])
      await expect(trading.placeOrder({ symbol: "BTCUSDT", side: "buy", type: "stop", quantity: 1, stopPrice: 1 })).rejects.toThrow("binance does not support stop orders");
    expect(calls).toEqual([]);
  });
});
