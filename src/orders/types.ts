import { BrokerError } from "../errors.js";

/*
  Shared write-layer contract. Every broker's trading connection normalizes
  into these shapes, mirroring how the read side works. See docs/orders-rfc.md
  for the safety posture and per-broker rollout.
*/

export type OrderSide = "buy" | "sell";
/** KVN fork: "stop" is a stop-market entry, Hyperliquid perp only; other brokers refuse it. */
export type OrderType = "market" | "limit" | "stop";
export type TimeInForce = "day" | "gtc" | "ioc" | "fok";
export type OrderStatus =
  | "open"
  | "partially_filled"
  | "filled"
  | "canceled"
  | "expired"
  | "rejected"
  | "pending";

/** Which environment a trading connection reaches. Never inferred, always proven. */
export type TradingEnvironment = "paper" | "sandbox" | "live";

export type OrderRequest = {
  symbol: string;
  side: OrderSide;
  type: OrderType;
  /** Units to trade. Exactly one of `quantity` or `notional` is required. */
  quantity?: number;
  /** Currency amount to trade (market orders only, where the broker supports it). */
  notional?: number;
  /** Required for limit orders. */
  limitPrice?: number;
  /** KVN fork: required for stop orders, which take no limitPrice: the price that triggers a market order. */
  stopPrice?: number;
  /** Defaults to "day". */
  timeInForce?: TimeInForce;
  /**
   * Idempotency key: resubmitting with the same id must not create a second
   * order. Strongly recommended for anything automated.
   */
  clientOrderId?: string;
};

export type Order = {
  id: string;
  clientOrderId?: string;
  symbol: string;
  side: OrderSide;
  type: OrderType;
  status: OrderStatus;
  quantity?: number;
  notional?: number;
  limitPrice?: number;
  /** KVN fork: a stop order's trigger price. */
  stopPrice?: number;
  filledQuantity: number;
  filledAvgPrice?: number;
  submittedAt?: string;
  /** KVN fork: the order is live, but something sent with it was refused (a Hyperliquid TP/SL leg). */
  warning?: string;
  /** KVN fork: set when the broker reports it (Hyperliquid). */
  reduceOnly?: boolean;
  /** KVN fork: a Position's take-profit or stop-loss leg and its trigger price (Hyperliquid). */
  trigger?: { kind: "tp" | "sl"; price: number };
};

/**
 * KVN fork: what an order form needs about one market for this account. Fee rates are fractions
 * (0.00045 = 0.045%). A value the broker does not report is undefined, never guessed.
 */
export type TradingInfo = {
  /** The market's max leverage; undefined on spot. */
  maxLeverage?: number | undefined;
  /** The account's current leverage on the market; undefined when the broker reports none. */
  leverage?: number | undefined;
  /** KVN fork: the account's margin mode on the market (Hyperliquid perps). */
  marginMode?: "cross" | "isolated" | undefined;
  takerFee?: number | undefined;
  makerFee?: number | undefined;
};

export type TradingConnection = {
  readonly broker: string;
  readonly environment: TradingEnvironment;
  placeOrder: (request: OrderRequest) => Promise<Order>;
  getOrder: (orderId: string) => Promise<Order>;
  listOrders: (options?: {
    status?: "open" | "closed" | "all";
    limit?: number;
    /** KVN fork: Binance keeps closed orders per symbol, so its "closed" and "all" need one. */
    symbol?: string;
  }) => Promise<Order[]>;
  cancelOrder: (orderId: string) => Promise<void>;
  /** KVN fork: Binance and Hyperliquid only. */
  tradingInfo?: (target: { symbol: string }) => Promise<TradingInfo>;
  /** KVN fork: the symbol's current price on this connection's network (a demo connection's is its test network's); Binance and Hyperliquid only. */
  price?: (target: { symbol: string }) => Promise<number>;
};

/** Raised when credentials would reach a live account without the explicit acknowledgement. */
export class LiveTradingBlockedError extends BrokerError {
  constructor(broker: string, message: string) {
    super(broker, message);
    this.name = "LiveTradingBlockedError";
  }
}

/** Validate before any network call; broker capabilities differ only in notional support. */
export const validateOrderRequest = (
  broker: string,
  request: OrderRequest,
  capabilities: { notional: boolean; stop?: boolean },
): void => {
  if (request.type === "stop") {
    if (!capabilities.stop) throw new BrokerError(broker, `${broker} does not support stop orders`);
    if (request.stopPrice === undefined || !(request.stopPrice > 0) || !Number.isFinite(request.stopPrice))
      throw new BrokerError(broker, "stop orders need a positive stopPrice");
    if (request.limitPrice !== undefined) throw new BrokerError(broker, "stop orders take a stopPrice, not a limitPrice");
  }
  const hasQuantity = request.quantity !== undefined;
  const hasNotional = request.notional !== undefined;
  if (hasNotional && !capabilities.notional) {
    throw new BrokerError(broker, `${broker} does not support notional sizing — use quantity`);
  }
  if (hasQuantity === hasNotional) {
    throw new BrokerError(broker, "Provide exactly one of quantity or notional");
  }
  if (hasQuantity && (!Number.isFinite(request.quantity) || request.quantity! <= 0)) {
    throw new BrokerError(broker, "quantity must be a positive finite number");
  }
  if (hasNotional && (!Number.isFinite(request.notional) || request.notional! <= 0)) {
    throw new BrokerError(broker, "notional must be a positive finite number");
  }
  if (request.type === "limit" && (request.limitPrice === undefined || !(request.limitPrice > 0))) {
    throw new BrokerError(broker, "limit orders need a positive limitPrice");
  }
  if (hasNotional && request.type !== "market") {
    throw new BrokerError(broker, "notional sizing is only supported for market orders");
  }
  if (!request.symbol) {
    throw new BrokerError(broker, "symbol is required");
  }
};
