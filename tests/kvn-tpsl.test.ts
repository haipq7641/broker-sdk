import { describe, expect, it } from "vitest";

import { BrokerRejectedError } from "../src/errors.js";
import { connectTrading } from "../src/orders.js";
import { signL1Action } from "../src/orders/hyperliquid-signing.js";

// KVN fork: TP/SL attached to a Hyperliquid perp order, sent as one normalTpsl action.

const meta = { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] };
const spotMeta = {
  tokens: [
    { name: "USDC", szDecimals: 8, index: 0 },
    { name: "UBTC", szDecimals: 5, index: 3 },
  ],
  universe: [{ name: "@7", tokens: [3, 0], index: 7 }],
};

type Call = { url: string; body: any };
const stub = (calls: Call[], exchange: (action: any) => unknown) =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    const info: Record<string, unknown> = { meta, spotMeta, allMids: { BTC: "100000", "@7": "100000" } };
    const json = String(url).endsWith("/info") ? info[body.type] : exchange(body.action);
    return Promise.resolve(new Response(JSON.stringify(json), { status: 200 }));
  }) as typeof fetch;
const ok = (statuses: unknown[]) => ({ status: "ok", response: { type: "order", data: { statuses } } });
const API_KEY = `0x${"11".repeat(32)}`;
const connect = (calls: Call[], statuses: unknown[] = [{ resting: { oid: 5 } }, "waitingForFill", "waitingForFill"]) =>
  connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stub(calls, () => ok(statuses)) });
const exchangeActions = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/exchange")).map((c) => c.body.action);

describe("Hyperliquid TP/SL", () => {
  it("sends a long limit entry with a reduce-only market TP and SL in one normalTpsl action", async () => {
    const calls: Call[] = [];
    const order = await connect(calls).placeOrder({
      symbol: "BTC", side: "buy", type: "limit", quantity: 0.01, limitPrice: 100000, takeProfit: 110000, stopLoss: 95000,
    });

    const [action] = exchangeActions(calls);
    expect(action).toEqual({
      type: "order",
      orders: [
        { a: 0, b: true, p: "100000", s: "0.01", r: false, t: { limit: { tif: "Gtc" } } },
        // A market trigger's limit is 5% through the trigger price, like a market order's.
        { a: 0, b: false, p: "104500", s: "0.01", r: true, t: { trigger: { isMarket: true, triggerPx: "110000", tpsl: "tp" } } },
        { a: 0, b: false, p: "90250", s: "0.01", r: true, t: { trigger: { isMarket: true, triggerPx: "95000", tpsl: "sl" } } },
      ],
      grouping: "normalTpsl",
    });
    // msgpack hashes keys in insertion order, so the signature depends on it.
    expect(Object.keys(action)).toEqual(["type", "orders", "grouping"]);
    expect(Object.keys(action.orders[1])).toEqual(["a", "b", "p", "s", "r", "t"]);
    expect(Object.keys(action.orders[1].t.trigger)).toEqual(["isMarket", "triggerPx", "tpsl"]);
    const body = calls.at(-1)!.body;
    expect(body.signature).toEqual(signL1Action(API_KEY, action, body.nonce, "demo"));
    expect(order).toMatchObject({ id: "BTC:5", status: "open", quantity: 0.01, limitPrice: 100000 });
  });

  it("a short market entry with only a stop loss buys back through the stop", async () => {
    const calls: Call[] = [];
    await connect(calls).placeOrder({ symbol: "BTC", side: "sell", type: "market", quantity: 0.01, stopLoss: 105000 });
    expect(exchangeActions(calls)).toEqual([
      {
        type: "order",
        orders: [
          { a: 0, b: false, p: "95000", s: "0.01", r: false, t: { limit: { tif: "Ioc" } } },
          { a: 0, b: true, p: "110250", s: "0.01", r: true, t: { trigger: { isMarket: true, triggerPx: "105000", tpsl: "sl" } } },
        ],
        grouping: "normalTpsl",
      },
    ]);
  });

  it("an order without TP/SL keeps grouping na", async () => {
    const calls: Call[] = [];
    await connect(calls, [{ resting: { oid: 1 } }]).placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 0.01, limitPrice: 100000 });
    expect(exchangeActions(calls)[0]).toMatchObject({ grouping: "na" });
    expect(exchangeActions(calls)[0].orders).toHaveLength(1);
  });

  it("rejects TP/SL on spot and on the wrong side of the entry before sending", async () => {
    const calls: Call[] = [];
    const trading = connect(calls);
    const cases = [
      [{ marketType: "spot" as const, side: "buy" as const, type: "limit" as const, limitPrice: 100000, takeProfit: 110000 }, "perp"],
      [{ side: "buy" as const, type: "limit" as const, limitPrice: 100000, takeProfit: 100000 }, "Take profit"],
      [{ side: "buy" as const, type: "market" as const, stopLoss: 100500 }, "Stop loss"],
      [{ side: "sell" as const, type: "limit" as const, limitPrice: 100000, takeProfit: 101000 }, "Take profit"],
      [{ side: "sell" as const, type: "limit" as const, limitPrice: 100000, stopLoss: 99000 }, "Stop loss"],
    ] as const;
    for (const [request, message] of cases) {
      const err = await trading.placeOrder({ symbol: "BTC", quantity: 0.01, ...request }).catch((e) => e);
      expect(err).toBeInstanceOf(BrokerRejectedError);
      expect(err.message).toContain(message);
    }
    expect(exchangeActions(calls)).toEqual([]);
  });

  it("a refused trigger after an accepted entry returns the live entry with a warning", async () => {
    const order = await connect([], [{ resting: { oid: 5 } }, { error: "Invalid TP/SL price." }])
      .placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 0.01, limitPrice: 100000, takeProfit: 110000 });
    expect(order).toMatchObject({ id: "BTC:5", status: "open", quantity: 0.01 });
    expect(order.warning).toBe("Take profit / stop loss refused: Invalid TP/SL price.");
  });

  it("an order without a refused trigger has no warning", async () => {
    const order = await connect([]).placeOrder({
      symbol: "BTC", side: "buy", type: "limit", quantity: 0.01, limitPrice: 100000, takeProfit: 110000,
    });
    expect(order.warning).toBeUndefined();
  });
});
