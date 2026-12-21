import { createHmac } from "node:crypto";

import { asFiniteNumber, rejectResponse } from "../adapters/http.js";
import { BrokerAuthError, BrokerError, BrokerRequestError, MissingCredentialsError } from "../errors.js";
import { hostFor } from "../modes.js";
import { connectBinanceFuturesTrading } from "./binance-futures.js";
import { listBinanceOrders } from "./binance-history.js";
import { assertLiveAcknowledged, type TradingModeOptions } from "./mode.js";
import { validateOrderRequest, type Order, type OrderStatus, type TradingConnection } from "./types.js";

/*
  Binance order placement. KVN fork: `mode` "demo" (the default) pins the
  connection to the Spot Testnet (testnet.binance.vision), which only accepts
  testnet keys; "live" uses api.binance.com and connects only with the exact
  LIVE_TRADING_ACKNOWLEDGEMENT (assertLiveAcknowledged). No option overrides
  the host.

  Spot market and limit orders only, quantity-sized. Two Binance quirks are
  surfaced honestly rather than papered over:

  - Binance addresses an order by (symbol, orderId), never orderId alone, so
    the normalized Order.id is the composite "SYMBOL:orderId" (e.g.
    "BTCUSDT:12345") and getOrder/cancelOrder take that composite back. A
    non-numeric id part is sent as origClientOrderId instead of orderId.
  - Binance spot has no "day" time-in-force (only GTC/IOC/FOK). An omitted
    timeInForce on a limit order becomes gtc — a documented deviation from
    the OrderRequest "day" default — and an explicit "day" is rejected
    rather than silently upgraded to an order that never expires.
*/

type BinanceOrderRow = {
  symbol?: string;
  orderId?: number | string;
  clientOrderId?: string;
  /** Present on cancel/query responses; the order's original client id. */
  origClientOrderId?: string;
  side?: string;
  type?: string;
  status?: string;
  price?: string;
  origQty?: string;
  executedQty?: string;
  cummulativeQuoteQty?: string;
  /** Epoch ms — `time` on queries, `transactTime` on placements. */
  time?: number;
  transactTime?: number;
};

const BINANCE_STATUSES: Record<string, OrderStatus> = {
  NEW: "open",
  PARTIALLY_FILLED: "partially_filled",
  FILLED: "filled",
  CANCELED: "canceled",
  PENDING_CANCEL: "open",
  REJECTED: "rejected",
  EXPIRED: "expired",
  EXPIRED_IN_MATCH: "expired",
};

/** Pure mapper from a Binance order payload to the normalized Order. */
export const normalizeBinanceOrder = (raw: BinanceOrderRow): Order => {
  const quantity = asFiniteNumber(raw.origQty);
  // Binance reports price "0.00000000" on market orders — a limit price only exists on LIMIT.
  const limitPrice = raw.type === "LIMIT" ? asFiniteNumber(raw.price) : undefined;
  const filledQuantity = asFiniteNumber(raw.executedQty) ?? 0;
  const quoteQty = asFiniteNumber(raw.cummulativeQuoteQty);
  const filledAvgPrice = filledQuantity > 0 && quoteQty !== undefined && quoteQty > 0 ? quoteQty / filledQuantity : undefined;
  const submittedAtMs = raw.time ?? raw.transactTime;
  const clientOrderId = raw.origClientOrderId ?? raw.clientOrderId;
  return {
    id: `${raw.symbol ?? ""}:${raw.orderId ?? ""}`,
    ...(clientOrderId ? { clientOrderId } : {}),
    symbol: raw.symbol ?? "",
    side: raw.side === "SELL" ? "sell" : "buy",
    type: raw.type === "LIMIT" ? "limit" : "market",
    status: (raw.status ? BINANCE_STATUSES[raw.status] : undefined) ?? "pending",
    ...(quantity !== undefined ? { quantity } : {}),
    ...(limitPrice !== undefined && limitPrice > 0 ? { limitPrice } : {}),
    filledQuantity,
    ...(filledAvgPrice !== undefined ? { filledAvgPrice } : {}),
    ...(submittedAtMs ? { submittedAt: new Date(submittedAtMs).toISOString() } : {}),
  };
};

/** Split the composite "SYMBOL:orderId" back into Binance's addressing pair. */
export const splitOrderId = (compositeId: string): { symbol: string; idPart: string } => {
  const separator = compositeId.indexOf(":");
  const symbol = separator > 0 ? compositeId.slice(0, separator) : "";
  const idPart = separator > 0 ? compositeId.slice(separator + 1) : "";
  if (!symbol || !idPart) {
    throw new BrokerError("binance", `Binance order ids are "SYMBOL:orderId" composites (got "${compositeId}")`);
  }
  return { symbol, idPart };
};

export const idParam = (idPart: string): Record<string, string> =>
  /^\d+$/.test(idPart) ? { orderId: idPart } : { origClientOrderId: idPart };

export type BinanceTradingOptions = TradingModeOptions & {
  credentials: {
    /** Keys for the mode's host: Spot Testnet keys in demo (testnet.binance.vision), production keys in live. */
    apiKey: string;
    apiSecret: string;
    /** KVN fork: futures-testnet keys, used instead of the main pair only for demo futures. */
    futuresApiKey?: string;
    futuresApiSecret?: string;
  };
  /** "spot" (default) or "futures" (USDⓈ-M perpetuals, see ./binance-futures.ts). Testnet keys differ per market. */
  market?: "spot" | "futures";
  fetch?: typeof globalThis.fetch;
};

/**
 * A signed Binance REST caller: hex HMAC-SHA256 over the full query string
 * (timestamp included), appended as the trailing signature param.
 */
export const binanceSignedCall = (config: {
  apiKey: string;
  apiSecret: string;
  host: string;
  mode?: TradingModeOptions["mode"] | undefined;
  fetch?: typeof globalThis.fetch | undefined;
}) => {
  const fetchImpl = config.fetch ?? globalThis.fetch;
  return async <T>(method: "GET" | "POST" | "DELETE", path: string, params: Record<string, string>): Promise<T> => {
    const query = new URLSearchParams({ ...params, recvWindow: "10000", timestamp: String(Date.now()) }).toString();
    const signature = createHmac("sha256", config.apiSecret).update(query).digest("hex");
    const response = await fetchImpl(`${config.host}${path}?${query}&signature=${signature}`, {
      method,
      headers: { "X-MBX-APIKEY": config.apiKey },
    });
    if (!response.ok) {
      const name = config.mode === "live" ? "Binance" : "Binance testnet";
      // KVN fork: keep Binance's own reason (margin, lot size, …) so the trader can act on it.
      const msg = await response.clone().json().then((b: { msg?: unknown }) => b?.msg, () => undefined);
      if (typeof msg !== "string") rejectResponse("binance", name, response);
      const text = `${name} rejected the ${response.status === 401 || response.status === 403 ? "credentials" : "request"} (${response.status}): ${msg}`;
      throw response.status === 401 || response.status === 403
        ? new BrokerAuthError("binance", text)
        : new BrokerRequestError("binance", text, response.status);
    }
    return (await response.json()) as T;
  };
};

/** KVN fork: the last price of `symbol` from Binance's public ticker at `url`, unsigned: it reads no account. */
export const binanceTickerPrice = async (
  url: string,
  symbol: string,
  { mode, fetch = globalThis.fetch }: Pick<BinanceTradingOptions, "mode" | "fetch">,
): Promise<number> => {
  const response = await fetch(`${url}?symbol=${encodeURIComponent(symbol.toUpperCase())}`);
  if (!response.ok) rejectResponse("binance", mode === "live" ? "Binance" : "Binance testnet", response);
  const price = asFiniteNumber(((await response.json()) as { price?: string }).price);
  if (price === undefined || !(price > 0)) throw new BrokerError("binance", `No ${symbol} price on Binance`);
  return price;
};

export const connectBinanceTrading = (options: BinanceTradingOptions): TradingConnection => {
  const apiKey = options.credentials.apiKey?.trim();
  const apiSecret = options.credentials.apiSecret?.trim();
  if (!apiKey || !apiSecret) {
    throw new MissingCredentialsError("binance", "Binance trading connection is missing its API key or secret");
  }
  assertLiveAcknowledged("binance", options);
  if (options.market === "futures") {
    const { futuresApiKey, futuresApiSecret } = options.credentials;
    const demoPair = options.mode !== "live" && futuresApiKey?.trim() && futuresApiSecret?.trim();
    return connectBinanceFuturesTrading(
      demoPair ? { ...options, apiKey: futuresApiKey!.trim(), apiSecret: futuresApiSecret!.trim() } : { ...options, apiKey, apiSecret },
    );
  }
  const host = hostFor("binance", "spot", options.mode);

  const call = binanceSignedCall({ apiKey, apiSecret, host, mode: options.mode, fetch: options.fetch });

  return {
    broker: "binance",
    environment: options.mode === "live" ? "live" : "sandbox",
    placeOrder: async (request) => {
      validateOrderRequest("binance", request, { notional: false });
      const timeInForce = request.timeInForce ?? "gtc"; // see header: Binance spot has no day orders
      if (request.type === "limit" && timeInForce === "day") {
        throw new BrokerError("binance", "Binance spot supports only gtc, ioc, and fok time-in-force");
      }
      const raw = await call<BinanceOrderRow>("POST", "/api/v3/order", {
        symbol: request.symbol.toUpperCase(),
        side: request.side.toUpperCase(),
        type: request.type.toUpperCase(),
        quantity: String(request.quantity),
        // MARKET orders take no timeInForce or price on Binance.
        ...(request.type === "limit"
          ? { timeInForce: timeInForce.toUpperCase(), price: String(request.limitPrice) }
          : {}),
        ...(request.clientOrderId ? { newClientOrderId: request.clientOrderId } : {}),
      });
      return normalizeBinanceOrder(raw);
    },
    getOrder: async (orderId) => {
      const { symbol, idPart } = splitOrderId(orderId);
      return normalizeBinanceOrder(await call<BinanceOrderRow>("GET", "/api/v3/order", { symbol, ...idParam(idPart) }));
    },
    listOrders: (listOptions) => listBinanceOrders(call, "/api/v3", normalizeBinanceOrder, listOptions),
    tradingInfo: async (target) => {
      type Rates = { maker?: string; taker?: string };
      const fees = await call<{ standardCommission?: Rates; taxCommission?: Rates }>("GET", "/api/v3/account/commission", {
        symbol: target.symbol.toUpperCase(),
      });
      // The tax commission is charged on top of the standard one.
      const rate = (side: keyof Rates) => {
        const standard = asFiniteNumber(fees.standardCommission?.[side]);
        return standard === undefined ? undefined : standard + (asFiniteNumber(fees.taxCommission?.[side]) ?? 0);
      };
      return { takerFee: rate("taker"), makerFee: rate("maker") };
    },
    price: ({ symbol }) => binanceTickerPrice(`${host}/api/v3/ticker/price`, symbol, options),
    cancelOrder: async (orderId) => {
      const { symbol, idPart } = splitOrderId(orderId);
      await call<unknown>("DELETE", "/api/v3/order", { symbol, ...idParam(idPart) });
    },
  };
};

/**
 * KVN fork: whether a production Binance key may withdraw funds
 * (/sapi/v1/account/apiRestrictions), so callers can refuse such keys. Live
 * only: the testnets have no withdrawals and no /sapi. A response without the
 * flag counts as withdraw-enabled, so a refusal check fails closed.
 */
export const canWithdraw = async (
  credentials: BinanceTradingOptions["credentials"],
  options: { fetch?: typeof globalThis.fetch } = {},
): Promise<boolean> => {
  const call = binanceSignedCall({
    apiKey: credentials.apiKey.trim(),
    apiSecret: credentials.apiSecret.trim(),
    host: hostFor("binance", "spot", "live"),
    mode: "live",
    fetch: options.fetch,
  });
  const restrictions = await call<{ enableWithdrawals?: boolean }>("GET", "/sapi/v1/account/apiRestrictions", {});
  return restrictions.enableWithdrawals !== false;
};
