import { describe, expect, it } from "vitest";

import { parseBinanceFuturesTrades } from "../src/adapters/binance.js";
import { connect } from "../src/index.js";
import { connectTrading } from "../src/orders.js";

// KVN fork: closed orders and the order id on each fill, for KVN's Trading Panel.

const ADDRESS = `0x${"ab".repeat(20)}`;
const API_KEY = `0x${"11".repeat(32)}`;

const stubInfo = (replies: Record<string, unknown>, bodies: unknown[] = []) =>
  ((_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    return Promise.resolve(new Response(JSON.stringify(replies[body.type] ?? {}), { status: 200 }));
  }) as typeof fetch;

describe("Hyperliquid fills", () => {
  it("carry the id of the order they filled, as the composite Order.id", async () => {
    const fetch = stubInfo({
      userFills: [
        { coin: "BTC", px: "90000", sz: "0.001", side: "B", time: 1756339200000, fee: "0.5", oid: 42 },
        { coin: "@7", px: "1", sz: "2", side: "A", time: 1756339200000, fee: "0", oid: 43 },
      ],
    });
    const snapshot = await connect({ broker: "hyperliquid", credentials: { walletAddress: ADDRESS }, fetch }).fetchSnapshot();
    expect(snapshot.accounts.flatMap((a) => a.trades).map((t) => t.orderId)).toEqual(["BTC:42", "@7:43"]);
  });
});

describe("Hyperliquid perp positions", () => {
  it("carry the entry price Hyperliquid reports", async () => {
    const fetch = stubInfo({
      clearinghouseState: { assetPositions: [{ position: { coin: "BTC", szi: "-0.01", positionValue: "900", entryPx: "95000.0" } }] },
    });
    const snapshot = await connect({ broker: "hyperliquid", credentials: { walletAddress: ADDRESS }, fetch }).fetchSnapshot();
    expect(snapshot.accounts[0]?.positions).toEqual([
      { symbol: "BTC", quantity: -0.01, marketValue: 900, averageEntryPrice: 95000, assetClass: "futures" },
    ]);
  });
});

describe("Binance futures fills", () => {
  it("carry the id of the order they filled, as the composite Order.id", () => {
    const trades = parseBinanceFuturesTrades(
      [{ id: 7, orderId: 9001, symbol: "BTCUSDT", side: "BUY", price: "90000", qty: "0.01", time: 1756339200000 }],
      {},
    );
    expect(trades.map((t) => t.orderId)).toEqual(["BTCUSDT:9001"]);
  });
});

describe("Hyperliquid closed orders", () => {
  const order = (oid: number, sz: string) => ({
    coin: "BTC", side: "B", limitPx: "90000.0", sz, origSz: "0.003", oid, timestamp: 1756339200000,
  });
  const replies = {
    frontendOpenOrders: [order(1, "0.003")],
    historicalOrders: [
      { order: order(1, "0.003"), status: "open", statusTimestamp: 1756339200000 },
      { order: order(2, "0.0"), status: "filled", statusTimestamp: 1756339200000 },
      { order: order(3, "0.002"), status: "canceled", statusTimestamp: 1756339200000 },
      { order: order(4, "0.003"), status: "marginCanceled", statusTimestamp: 1756339200000 },
      { order: order(5, "0.003"), status: "rejected", statusTimestamp: 1756339200000 },
    ],
  };
  const trading = (bodies: unknown[] = []) =>
    connectTrading({ broker: "hyperliquid", credentials: { apiWalletKey: API_KEY, walletAddress: ADDRESS }, fetch: stubInfo(replies, bodies) });

  it("come from the historical orders request, without the open ones", async () => {
    const bodies: unknown[] = [];
    const orders = await trading(bodies).listOrders({ status: "closed" });
    expect(bodies).toEqual([{ type: "historicalOrders", user: ADDRESS }]);
    expect(orders.map((o) => [o.id, o.status, o.filledQuantity])).toEqual([
      ["BTC:2", "filled", 0.003],
      ["BTC:3", "canceled", 0.001],
      ["BTC:4", "canceled", 0],
      ["BTC:5", "rejected", 0],
    ]);
    expect(orders[0]).toEqual({
      id: "BTC:2", symbol: "BTC", side: "buy", type: "limit", status: "filled",
      quantity: 0.003, limitPrice: 90000, filledQuantity: 0.003, submittedAt: "2025-08-28T00:00:00.000Z",
    });
  });

  it("read market for Hyperliquid market orders and IOC orders, without their slippage limit as a price", async () => {
    const row = (oid: number, orderType: string, tif: string) => ({
      order: { ...order(oid, "0.0"), orderType, tif }, status: "filled", statusTimestamp: 1756339200000,
    });
    const orders = await connectTrading({
      broker: "hyperliquid",
      credentials: { apiWalletKey: API_KEY, walletAddress: ADDRESS },
      fetch: stubInfo({ historicalOrders: [row(6, "Market", "FrontendMarket"), row(7, "Limit", "Ioc"), row(8, "Limit", "Gtc")] }),
    }).listOrders({ status: "closed" });
    expect(orders.map((o) => [o.id, o.type, o.limitPrice])).toEqual([
      ["BTC:6", "market", undefined],
      ["BTC:7", "market", undefined],
      ["BTC:8", "limit", 90000],
    ]);
  });

  it("all lists the open orders, then the closed ones", async () => {
    const orders = await trading().listOrders({ status: "all" });
    expect(orders.map((o) => [o.id, o.status])).toEqual([
      ["BTC:1", "open"], ["BTC:2", "filled"], ["BTC:3", "canceled"], ["BTC:4", "canceled"], ["BTC:5", "rejected"],
    ]);
  });
});

describe("Binance closed orders", () => {
  // allOrders rows come oldest first.
  const rows = [
    { symbol: "BTCUSDT", orderId: 1, side: "BUY", type: "LIMIT", status: "CANCELED", price: "80000", origQty: "0.01", executedQty: "0", time: 1756339200000 },
    { symbol: "BTCUSDT", orderId: 2, side: "SELL", type: "MARKET", status: "FILLED", origQty: "0.01", executedQty: "0.01", cummulativeQuoteQty: "900", cumQuote: "900", time: 1756339260000 },
    { symbol: "BTCUSDT", orderId: 3, side: "BUY", type: "LIMIT", status: "NEW", price: "85000", origQty: "0.01", executedQty: "0", time: 1756339320000 },
  ];
  const stub = (seen: URL[]) =>
    ((input: string | URL) => {
      seen.push(new URL(String(input)));
      return Promise.resolve(new Response(JSON.stringify(rows), { status: 200 }));
    }) as typeof fetch;
  const keys = { apiKey: "k", apiSecret: "s" };

  it.each([
    ["spot", "testnet.binance.vision/api/v3/allOrders"],
    ["futures", "testnet.binancefuture.com/fapi/v1/allOrders"],
  ] as const)("%s: come from allOrders for one symbol, most recent first, without the open ones", async (market, path) => {
    const seen: URL[] = [];
    const trading = connectTrading({ broker: "binance", market, credentials: keys, fetch: stub(seen) });
    const orders = await trading.listOrders({ status: "closed", symbol: "btcusdt", limit: 50 });
    expect(seen.map((u) => `${u.host}${u.pathname}`)).toEqual([path]);
    expect(seen[0]!.searchParams.get("symbol")).toBe("BTCUSDT");
    expect(seen[0]!.searchParams.get("limit")).toBe("50");
    expect(orders.map((o) => [o.id, o.status, o.filledAvgPrice])).toEqual([
      ["BTCUSDT:2", "filled", 90000],
      ["BTCUSDT:1", "canceled", undefined],
    ]);
    const all = await trading.listOrders({ status: "all", symbol: "BTCUSDT" });
    expect(all.map((o) => o.id)).toEqual(["BTCUSDT:3", "BTCUSDT:2", "BTCUSDT:1"]);
  });

  it("need a symbol, because Binance keeps order history per symbol", async () => {
    const trading = connectTrading({ broker: "binance", credentials: keys, fetch: stub([]) });
    await expect(trading.listOrders({ status: "closed" })).rejects.toThrow("symbol");
  });
});
