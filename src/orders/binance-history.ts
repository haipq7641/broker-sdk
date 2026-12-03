import { BrokerError } from "../errors.js";
import type { Order, TradingConnection } from "./types.js";

/*
  KVN fork: Binance closed orders. Binance keeps order history per symbol
  (spot GET /api/v3/allOrders needs `symbol`), so "closed" and "all" need
  listOptions.symbol. allOrders returns the most recent `limit` orders (default
  500, max 1000) oldest first; they come back most recent first, like
  Hyperliquid's. Futures allOrders drops canceled or expired orders with no
  fill after 3 days, and every order after 90 days.
*/

const STILL_OPEN = new Set<Order["status"]>(["open", "partially_filled", "pending"]);

export const listBinanceOrders = async <Row>(
  call: <T>(method: "GET", path: string, params: Record<string, string>) => Promise<T>,
  prefix: "/api/v3" | "/fapi/v1",
  normalize: (row: Row) => Order,
  listOptions: Parameters<TradingConnection["listOrders"]>[0],
): Promise<Order[]> => {
  const status = listOptions?.status ?? "open";
  const limit = listOptions?.limit ?? 100;
  if (status === "open") {
    const raw = await call<Row[]>("GET", `${prefix}/openOrders`, {});
    return (Array.isArray(raw) ? raw : []).map(normalize).slice(0, limit);
  }
  const symbol = listOptions?.symbol?.trim().toUpperCase();
  if (!symbol) throw new BrokerError("binance", "Binance closed orders need a symbol: Binance keeps order history per symbol");
  const raw = await call<Row[]>("GET", `${prefix}/allOrders`, { symbol, limit: String(Math.min(limit, 1000)) });
  const orders = (Array.isArray(raw) ? raw : []).map(normalize).reverse();
  return status === "closed" ? orders.filter((o) => !STILL_OPEN.has(o.status)) : orders;
};
