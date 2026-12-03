import type { Order, OrderStatus } from "./types.js";

/*
  KVN fork: Hyperliquid order rows (openOrders, historicalOrders) as normalized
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
};

export type HyperliquidHistoricalOrder = { order: HyperliquidOrderRow; status: string };

export const toHyperliquidOrder = (o: HyperliquidOrderRow, status?: OrderStatus): Order => {
  const quantity = Number(o.origSz ?? o.sz);
  const filledQuantity = Math.round((quantity - Number(o.sz)) * 1e8) / 1e8;
  return {
    id: `${o.coin}:${o.oid}`,
    symbol: o.coin,
    side: o.side === "B" ? "buy" : "sell",
    type: "limit",
    status: status ?? (filledQuantity > 0 ? "partially_filled" : "open"),
    quantity,
    limitPrice: Number(o.limitPx),
    filledQuantity,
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

/** The closed orders among historicalOrders rows, most recent first as Hyperliquid sends them. */
export const closedHyperliquidOrders = (rows: HyperliquidHistoricalOrder[]): Order[] =>
  rows.filter((r) => r.status !== "open").map((r) => toHyperliquidOrder(r.order, closedStatus(r.status)));
