import { describe, expect, it } from "vitest";

import { BrokerRejectedError } from "../src/errors.js";
import { connectTrading } from "../src/orders.js";
import { actionHash, orderAction, positionTpslAction, signL1Action } from "../src/orders/hyperliquid-signing.js";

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
const stub = (calls: Call[], exchange: (action: any) => unknown, mid = "100000") =>
  ((url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    const info: Record<string, unknown> = { meta, spotMeta, allMids: { BTC: mid, "@7": "100000" } };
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

  it("from 100000 up, the market order's limit, the triggers and their limits go out as whole dollars", async () => {
    const calls: Call[] = [];
    const fetch = stub(calls, () => ok([{ resting: { oid: 5 } }]), "101234");
    await connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch })
      .placeOrder({ symbol: "BTC", side: "buy", type: "market", quantity: 0.01, takeProfit: 108653.3, stopLoss: 100567.8 });
    // 5 significant figures would send 106300, 108650, 103220 and 100570.
    expect(exchangeActions(calls)).toEqual([
      {
        type: "order",
        orders: [
          // 101234 x 1.05 = 106295.7
          { a: 0, b: true, p: "106296", s: "0.01", r: false, t: { limit: { tif: "Ioc" } } },
          // 108653.3 x 0.95 = 103220.6
          { a: 0, b: false, p: "103221", s: "0.01", r: true, t: { trigger: { isMarket: true, triggerPx: "108653", tpsl: "tp" } } },
          // 100567.8 x 0.95 = 95539.4: below 100000, still 5 significant figures
          { a: 0, b: false, p: "95539", s: "0.01", r: true, t: { trigger: { isMarket: true, triggerPx: "100568", tpsl: "sl" } } },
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

// KVN fork: a TP or SL on an open perp Position, one reduce-only trigger sent alone with grouping positionTpsl.
// Vectors from the official Python SDK 0.24.1: sign_l1_action(wallet, action, None, 1700000000000, None, is_mainnet) on
// order_wires_to_order_action([order_request_to_order_wire(...)], None, "positionTpsl"), as its bulk_orders(..., grouping=...) builds it.
describe("Hyperliquid position TP/SL", () => {
  const KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
  const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;
  const NONCE = 1700000000000;
  const C1 = "0x0123456789abcdef0123456789abcdef";
  const C2 = "0xfedcba9876543210fedcba9876543210";
  const tp = positionTpslAction({ asset: 1, isBuy: false, price: 104500, size: 0.01, triggerPx: 110000, tpsl: "tp", cloid: C1 });

  it("builds the positionTpsl wire format and signs it like the official SDK", () => {
    expect(tp).toEqual({
      type: "order",
      orders: [{ a: 1, b: false, p: "104500", s: "0.01", r: true, t: { trigger: { isMarket: true, triggerPx: "110000", tpsl: "tp" } }, c: C1 }],
      grouping: "positionTpsl",
    });
    expect(hex(actionHash(tp, NONCE))).toBe("0x886c792b7e6c05655c0bbc25b6d33490768c451cb4196e26972b02435f3df82a");
    expect(signL1Action(KEY, tp, NONCE, "demo")).toEqual({
      r: "0x4dffa43abc9ca809affeeb3a6440df1eaac1c7ba3d90cdbeb8e9a854ac0d9e72",
      s: "0x442ac07091e88ba1cbfe1d43768c2274e4339e3ae995a2e1ff3bc06f9e1ab040",
      v: 28,
    });
    expect(signL1Action(KEY, tp, NONCE, "live")).toEqual({
      r: "0xecc247f1a7862c5952a27b4f9a8d7ac1709f0374f189238740a25db5518d9a17",
      s: "0x6fed005eba94bbea8ab29247d4178c80c36d14a216d46637fd2712b93d540903",
      v: 27,
    });
  });

  it("puts a TP/SL leg's own cloid after t, like the official SDK, so its order can be told apart once it rests", () => {
    const action = orderAction({ asset: 1, isBuy: true, price: 100000, size: 0.01, reduceOnly: false, tif: "Gtc" }, [
      { asset: 1, isBuy: false, price: 90250, size: 0.01, triggerPx: 95000, tpsl: "sl", cloid: C2 },
    ]);
    expect(Object.keys(action.orders[1]!)).toEqual(["a", "b", "p", "s", "r", "t", "c"]);
    expect(hex(actionHash(action, NONCE))).toBe("0x368c44ce3558e333ddac759e74401085a8641de00a9a17f7ed0983bd4c6b5449");
    expect(signL1Action(KEY, action, NONCE, "demo")).toEqual({
      r: "0x7a2a05cff665b438767a1ff387517d4f76828bb55513b3f9b8d090ca97e8ef02",
      s: "0x6fea80ad14a0836a89d284cf50d5535a7fd08f49089eedaf2f019b0069f7d55d",
      v: 28,
    });
  });

  it("placeOrder sends the takeProfitCloid and stopLossCloid on their legs, and refuses a malformed one before sending", async () => {
    const calls: Call[] = [];
    const trading = connect(calls);
    await trading.placeOrder({
      symbol: "BTC", side: "buy", type: "limit", quantity: 0.01, limitPrice: 100000,
      takeProfit: 110000, stopLoss: 95000, takeProfitCloid: C1, stopLossCloid: C2,
    });
    const [action] = exchangeActions(calls);
    expect(action.orders.map((o: { c?: string }) => o.c)).toEqual([undefined, C1, C2]);
    await expect(
      trading.placeOrder({ symbol: "BTC", side: "buy", type: "limit", quantity: 0.01, limitPrice: 100000, stopLoss: 95000, stopLossCloid: "0x1" }),
    ).rejects.toBeInstanceOf(BrokerRejectedError);
    expect(exchangeActions(calls)).toHaveLength(1);
  });

  const position = (calls: Call[], statuses: unknown[] = [{ resting: { oid: 31 } }]) =>
    connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY }, fetch: stub(calls, () => ok(statuses)) });

  it("places a long's take profit as one reduce-only market trigger sized as asked, 5% slippage, grouping positionTpsl", async () => {
    const calls: Call[] = [];
    const placed = await position(calls).placePositionTpsl({
      symbol: "BTC", side: "sell", size: 0.01, tpsl: "tp", triggerPrice: 110000, cloid: C1,
    });
    // This file's meta lists BTC first: asset 0.
    expect(exchangeActions(calls)).toEqual([positionTpslAction({ asset: 0, isBuy: false, price: 104500, size: 0.01, triggerPx: 110000, tpsl: "tp", cloid: C1 })]);
    const [sent] = calls.filter((c) => c.url.endsWith("/exchange"));
    expect(sent!.body.signature).toEqual(signL1Action(API_KEY, sent!.body.action, sent!.body.nonce, "demo"));
    expect(placed).toEqual({ id: "BTC:31" });
  });

  it("places a short's stop loss above the price; an answer without an oid leaves the id out", async () => {
    const calls: Call[] = [];
    const placed = await position(calls, ["waitingForTrigger"]).placePositionTpsl({
      symbol: "BTC", side: "buy", size: 0.012345678, tpsl: "sl", triggerPrice: 104000.4,
    });
    expect(exchangeActions(calls)).toEqual([
      positionTpslAction({ asset: 0, isBuy: true, price: 109200, size: 0.01234, triggerPx: 104000, tpsl: "sl" }),
    ]);
    expect(placed).toEqual({});
  });

  it("refuses with nothing sent: a trigger on the wrong side of the price, spot, a bad size or cloid", async () => {
    const calls: Call[] = [];
    const trading = position(calls);
    const base = { symbol: "BTC", side: "sell", size: 0.01, tpsl: "tp", triggerPrice: 110000 } as const;
    for (const [request, message] of [
      [{ ...base, triggerPrice: 99000 }, "Take profit must be above the current price for a long"],
      [{ ...base, tpsl: "sl" }, "Stop loss must be below the current price for a long"],
      [{ ...base, side: "buy" }, "Take profit must be below the current price for a short"],
      [{ ...base, side: "buy", tpsl: "sl", triggerPrice: 99000 }, "Stop loss must be above the current price for a short"],
      [{ ...base, symbol: "@7" }, "No @7 perp market"],
      [{ ...base, size: 0.000001 }, "Size is below"],
      [{ ...base, cloid: "0x1" }, "cloid"],
    ] as const) {
      await expect(trading.placePositionTpsl(request)).rejects.toThrow(message);
      await expect(trading.placePositionTpsl(request)).rejects.toBeInstanceOf(BrokerRejectedError);
    }
    expect(exchangeActions(calls)).toEqual([]);
  });

  it("raises Hyperliquid's refusal as a BrokerRejectedError", async () => {
    const calls: Call[] = [];
    const err = await position(calls, [{ error: "Reduce only order would increase position." }])
      .placePositionTpsl({ symbol: "BTC", side: "sell", size: 0.01, tpsl: "sl", triggerPrice: 95000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BrokerRejectedError);
    expect(err.message).toBe("Reduce only order would increase position.");
  });
});
