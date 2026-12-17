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
  orderType?: string; // historicalOrders only: "Limit", "Market", "Stop Market", …
  tif?: string | null; // historicalOrders only: "Gtc", "Ioc", "Alo", "FrontendMarket"
};

export type HyperliquidHistoricalOrder = { order: HyperliquidOrderRow; status: string };

export const toHyperliquidOrder = (o: HyperliquidOrderRow, status?: OrderStatus): Order => {
  const quantity = Number(o.origSz ?? o.sz);
  const filledQuantity = Math.round((quantity - Number(o.sz)) * 1e8) / 1e8;
  // The SDK sends market orders as IOC limits; their limitPx is only the slippage bound.
  const market = /market/i.test(o.orderType ?? "") || o.tif === "Ioc" || o.tif === "FrontendMarket";
  return {
    id: `${o.coin}:${o.oid}`,
    symbol: o.coin,
    side: o.side === "B" ? "buy" : "sell",
    type: market ? "market" : "limit",
    status: status ?? (filledQuantity > 0 ? "partially_filled" : "open"),
    quantity,
    ...(market ? {} : { limitPrice: Number(o.limitPx) }),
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
