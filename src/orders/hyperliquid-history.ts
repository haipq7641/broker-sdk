import type { Order, OrderStatus } from "./types.js";

/*
  KVN fork: Hyperliquid order rows (frontendOpenOrders, historicalOrders) as normalized
  Orders. historicalOrders returns at most the 2000 most recent orders, one row
  per order with its latest status; `sz` is what is left unfilled.
*/

export type HyperliquidOrderRow = {
  coin: string;
  side: "B" | "A";
  limitPx: string;
  sz: string;
  origSz?: string;
  oid: number;
  timestamp?: number;
  orderType?: string; // "Limit", "Market", "Stop Market", "Take Profit Limit", …
  tif?: string | null; // historicalOrders only: "Gtc", "Ioc", "Alo", "FrontendMarket"
  cloid?: string | null;
  reduceOnly?: boolean;
  triggerPx?: string;
};

// A Position's TP and SL legs are trigger orders told apart by their order type.
const triggerOf = (o: HyperliquidOrderRow): Order["trigger"] => {
  const kind = /^Take Profit/.test(o.orderType ?? "") ? "tp" : /^Stop/.test(o.orderType ?? "") ? "sl" : undefined;
  return kind && { kind, price: Number(o.triggerPx) };
};

export type HyperliquidHistoricalOrder = { order: HyperliquidOrderRow; status: string };

export const toHyperliquidOrder = (o: HyperliquidOrderRow, status?: OrderStatus): Order => {
  const quantity = Number(o.origSz ?? o.sz);
  const filledQuantity = Math.round((quantity - Number(o.sz)) * 1e8) / 1e8;
  // The SDK sends market orders as IOC limits; their limitPx is only the slippage bound.
  const trigger = triggerOf(o);
  // KVN fork: a trigger that does not reduce is a stop entry ("Stop Market"), not a TP/SL leg.
  const stop = trigger !== undefined && o.reduceOnly === false;
  const market = !stop && (/market/i.test(o.orderType ?? "") || o.tif === "Ioc" || o.tif === "FrontendMarket");
  return {
    id: `${o.coin}:${o.oid}`,
    ...(o.cloid ? { clientOrderId: o.cloid } : {}),
    symbol: o.coin,
    side: o.side === "B" ? "buy" : "sell",
    type: stop ? "stop" : market ? "market" : "limit",
    status: status ?? (filledQuantity > 0 ? "partially_filled" : "open"),
    quantity,
    ...(stop ? { stopPrice: Number(o.triggerPx) } : market ? {} : { limitPrice: Number(o.limitPx) }),
    filledQuantity,
    ...(o.reduceOnly !== undefined ? { reduceOnly: o.reduceOnly } : {}),
    ...(trigger && !stop ? { trigger } : {}),
    ...(o.timestamp ? { submittedAt: new Date(o.timestamp).toISOString() } : {}),
  };
};

// "marginCanceled", "scheduledCancel", "perpMarginRejected", … end in their outcome.
const closedStatus = (status: string): OrderStatus =>
  status === "filled" ? "filled"
    : /rejected$/i.test(status) ? "rejected"
      : /cancel/i.test(status) ? "canceled"
        // shortcut: "triggered" and unknown terminal states read as expired; map them if KVN shows them apart.
        : "expired";

export type HyperliquidOrderStatus = "open" | "filled" | "cancelled" | "rejected" | "unknown";

/** orderStatus's answer in five words; a "triggered" TP/SL is now a working market order, so open. */
export const orderStatusOf = (status: string): HyperliquidOrderStatus =>
  status === "open" || status === "triggered" ? "open"
    : status === "filled" ? "filled"
      : /rejected$/i.test(status) ? "rejected"
        : /cancel/i.test(status) ? "cancelled"
          : "unknown";

/** The closed orders among historicalOrders rows, most recent first as Hyperliquid sends them. */
export const closedHyperliquidOrders = (rows: HyperliquidHistoricalOrder[]): Order[] =>
  rows.filter((r) => r.status !== "open").map((r) => toHyperliquidOrder(r.order, closedStatus(r.status)));
