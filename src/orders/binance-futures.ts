import { BrokerError } from "../errors.js";
import { hostFor } from "../modes.js";
import { binanceSignedCall, idParam, normalizeBinanceOrder, splitOrderId, type BinanceTradingOptions } from "./binance.js";
import { validateOrderRequest, type Order, type OrderRequest, type TradingConnection } from "./types.js";

/*
  KVN fork: Binance USDⓈ-M futures (perpetuals) order placement, reached via
  connectTrading({ broker: "binance", market: "futures" }). Demo trades on
  testnet.binancefuture.com (futures-testnet keys, not the spot testnet's);
  live on fapi.binance.com behind the acknowledgement (checked by the caller,
  connectBinanceTrading). Ids are the same "SYMBOL:orderId" composites as spot.
*/

/** A futures order request: the shared OrderRequest plus perp-only fields. */
export type BinanceFuturesOrderRequest = OrderRequest & {
  /** Only reduce an open position, never open or flip one. */
  reduceOnly?: boolean;
  /** Set the symbol's leverage (1-125) before placing the order. */
  leverage?: number;
};

type FuturesOrderRow = Parameters<typeof normalizeBinanceOrder>[0] & {
  cumQuote?: string;
  updateTime?: number;
};

const normalize = (raw: FuturesOrderRow): Order =>
  normalizeBinanceOrder({
    ...raw,
    ...(raw.cumQuote !== undefined ? { cummulativeQuoteQty: raw.cumQuote } : {}),
    ...(raw.updateTime !== undefined ? { transactTime: raw.updateTime } : {}),
  });

export const connectBinanceFuturesTrading = (
  options: BinanceTradingOptions & { apiKey: string; apiSecret: string },
): TradingConnection => {
  const call = binanceSignedCall({ ...options, host: hostFor("binance", "futures", options.mode) });

  return {
    broker: "binance",
    environment: options.mode === "live" ? "live" : "sandbox",
    placeOrder: async (request: BinanceFuturesOrderRequest) => {
      validateOrderRequest("binance", request, { notional: false });
      const timeInForce = request.timeInForce ?? "gtc"; // Binance futures has no day orders either
      if (request.type === "limit" && timeInForce === "day") {
        throw new BrokerError("binance", "Binance futures supports only gtc, ioc, and fok time-in-force");
      }
      const { leverage } = request;
      if (leverage !== undefined && !(Number.isInteger(leverage) && leverage >= 1 && leverage <= 125)) {
        throw new BrokerError("binance", "leverage must be an integer from 1 to 125");
      }
      const symbol = request.symbol.toUpperCase();
      if (leverage !== undefined) {
        await call("POST", "/fapi/v1/leverage", { symbol, leverage: String(leverage) });
      }
      const raw = await call<FuturesOrderRow>("POST", "/fapi/v1/order", {
        symbol,
        side: request.side.toUpperCase(),
        type: request.type.toUpperCase(),
        quantity: String(request.quantity),
        ...(request.type === "limit" ? { timeInForce: timeInForce.toUpperCase(), price: String(request.limitPrice) } : {}),
        ...(request.reduceOnly ? { reduceOnly: "true" } : {}),
        ...(request.clientOrderId ? { newClientOrderId: request.clientOrderId } : {}),
      });
      return normalize(raw);
    },
    getOrder: async (orderId) => {
      const { symbol, idPart } = splitOrderId(orderId);
      return normalize(await call<FuturesOrderRow>("GET", "/fapi/v1/order", { symbol, ...idParam(idPart) }));
    },
    listOrders: async (listOptions) => {
      if ((listOptions?.status ?? "open") !== "open") {
        throw new BrokerError("binance", "Binance futures lists only open orders across all symbols");
      }
      const raw = await call<FuturesOrderRow[]>("GET", "/fapi/v1/openOrders", {});
      return (Array.isArray(raw) ? raw : []).map(normalize).slice(0, listOptions?.limit ?? 100);
    },
    cancelOrder: async (orderId) => {
      const { symbol, idPart } = splitOrderId(orderId);
      await call<unknown>("DELETE", "/fapi/v1/order", { symbol, ...idParam(idPart) });
    },
  };
};
