import { hyperliquidPost } from "../hyperliquid-reads.js";
import { BrokerError, BrokerRejectedError, MissingCredentialsError } from "../errors.js";
import {
  batchModifyAction,
  cancelAction,
  orderAction,
  positionTpslAction,
  signL1Action,
  updateLeverageAction,
  type HyperliquidModifyInput,
  type HyperliquidOrderInput,
  type HyperliquidTif,
  type HyperliquidTriggerInput,
} from "./hyperliquid-signing.js";
import {
  closedHyperliquidOrders,
  orderStatusOf,
  toHyperliquidOrder,
  type HyperliquidOrderStatus,
  type HyperliquidHistoricalOrder,
  type HyperliquidOrderRow,
} from "./hyperliquid-history.js";
import { assertLiveAcknowledged, type TradingModeOptions } from "./mode.js";
import { asFiniteNumber } from "../adapters/http.js";
import {
  validateOrderRequest,
  type Order,
  type OrderRequest,
  type TimeInForce,
  type TradingConnection,
  type TradingInfo,
} from "./types.js";

/*
  KVN fork: Hyperliquid order placement, signed with an API Wallet (agent)
  key. `mode` "demo" (the default) trades on testnet and signs with source
  "b"; "live" trades on mainnet, signs with source "a", and connects only with
  the exact LIVE_TRADING_ACKNOWLEDGEMENT. Market and rounding rules are
  ported from KVN's src/lib/manual-order.ts.

  - `symbol` is the coin ("BTC"); `marketType` picks perp (default) or spot.
  - A market order is an IOC limit 5% through the mid, as Hyperliquid's own SDK does.
  - Time-in-force is gtc (default), ioc or alo; Hyperliquid has no day or fok.
  - Order.id is the composite "COIN:oid" with Hyperliquid's coin key ("BTC"
    perp, "@7" spot), which is what cancelOrder and modifyOrder take back.
*/

export type HyperliquidMarketType = "perp" | "spot";

export type HyperliquidMeta = {
  universe: { name: string; szDecimals: number; maxLeverage: number }[];
};
export type HyperliquidSpotMeta = {
  tokens: { name: string; szDecimals: number; index: number }[];
  universe: { name: string; tokens: number[]; index: number }[];
};
export type HyperliquidMarket = {
  asset: number;
  /** The name Hyperliquid's info endpoints key this market by ("BTC" perp, "@7" spot). */
  coin: string;
  szDecimals: number;
  maxLeverage: number;
  spot: boolean;
};

export const resolveMarket = (
  coin: string,
  marketType: HyperliquidMarketType,
  meta: HyperliquidMeta,
  spotMeta: HyperliquidSpotMeta,
): HyperliquidMarket => {
  if (marketType === "perp") {
    const i = meta.universe.findIndex((u) => u.name === coin);
    if (i < 0) throw new BrokerError("hyperliquid", `No ${coin} perp market`);
    const { szDecimals, maxLeverage } = meta.universe[i]!;
    return { asset: i, coin, szDecimals, maxLeverage, spot: false };
  }
  // KVN fork: "BASE/QUOTE" names both tokens exactly. A bare coin is quoted in USDC (token 0), and
  // Hyperliquid wraps bridged coins as U<coin> (UBTC, UETH, USOL).
  const [baseName, quoteName] = coin.split("/");
  const base = spotMeta.tokens.find((t) => t.name === baseName || (!quoteName && t.name === `U${coin}`));
  const quote = quoteName ? spotMeta.tokens.find((t) => t.name === quoteName)?.index : 0;
  const pair = base && quote !== undefined && spotMeta.universe.find((u) => u.tokens[0] === base.index && u.tokens[1] === quote);
  if (!base || !pair) throw new BrokerError("hyperliquid", `No ${coin} spot market`);
  return { asset: 10000 + pair.index, coin: pair.name, szDecimals: base.szDecimals, maxLeverage: 1, spot: true };
};

/** The market an order id's coin key names: a perp's name ("BTC") or a spot pair's ("@7"). */
export const marketOfCoin = (coin: string, meta: HyperliquidMeta, spotMeta: HyperliquidSpotMeta): HyperliquidMarket => {
  const perp = meta.universe.findIndex((u) => u.name === coin);
  if (perp >= 0) return resolveMarket(coin, "perp", meta, spotMeta);
  const pair = spotMeta.universe.find((u) => u.name === coin);
  const base = pair && spotMeta.tokens.find((t) => t.index === pair.tokens[0]);
  if (!pair || !base) throw new BrokerError("hyperliquid", `No Hyperliquid market ${coin}`);
  return { asset: 10000 + pair.index, coin, szDecimals: base.szDecimals, maxLeverage: 1, spot: true };
};

export type HyperliquidOrderForm = {
  side: "buy" | "sell";
  type: "limit" | "market" | "stop";
  size: number;
  /** Limit: the limit price. Stop: the trigger price. */
  price?: number | undefined;
  /** Market only: the mid the 5% slippage is applied to. */
  mid?: number | undefined;
  tif: HyperliquidTif;
  reduceOnly: boolean;
  cloid?: string | undefined;
};

const SLIPPAGE = 0.05;

/** Hyperliquid prices: 5 significant figures, at most (6 perp | 8 spot) − szDecimals decimals; any integer is valid too. */
export const maxPriceDecimals = (spot: boolean, szDecimals: number): number => (spot ? 8 : 6) - szDecimals;

// KVN fork: from 100000 up, 5 significant figures would drop whole dollars that an integer price keeps.
const roundPrice = (px: number, m: HyperliquidMarket) =>
  px >= 100_000 ? Math.round(px) : Number(Number(px.toPrecision(5)).toFixed(maxPriceDecimals(m.spot, m.szDecimals)));

export const toOrderInput = (m: HyperliquidMarket, f: HyperliquidOrderForm): HyperliquidOrderInput => {
  const isBuy = f.side === "buy";
  const stop = f.type === "stop";
  if (stop && m.spot) throw new BrokerError("hyperliquid", "Stop orders are for perp markets only");
  if (stop && !(f.price! > 0)) throw new BrokerError("hyperliquid", "Price must be positive");
  // A stop triggers a market order: its limit is 5% through the trigger price, like a market order's through the mid.
  const through = f.type === "market" ? f.mid : stop ? f.price : undefined;
  const raw = through !== undefined ? through * (isBuy ? 1 + SLIPPAGE : 1 - SLIPPAGE) : (f.price ?? Number.NaN);
  if (!(raw > 0)) throw new BrokerError("hyperliquid", "Price must be positive");
  // Round size down so the order never exceeds what was asked.
  const lot = 10 ** m.szDecimals;
  const size = Math.floor(f.size * lot + 1e-9) / lot;
  if (!(size > 0)) throw new BrokerError("hyperliquid", `Size is below ${1 / lot}`);
  return {
    asset: m.asset,
    isBuy,
    price: roundPrice(raw, m),
    size,
    reduceOnly: !m.spot && f.reduceOnly,
    tif: f.type === "market" ? "Ioc" : f.tif,
    ...(f.cloid === undefined ? {} : { cloid: f.cloid }),
    ...(stop ? { triggerPx: roundPrice(f.price!, m) } : {}),
  };
};

/**
 * The reduce-only market TP and SL closing `entry`: opposite side, same size, limit 5% through the trigger.
 * Throws when a trigger is on the wrong side of `reference` (the limit price, or the mid for a market order).
 */
export const toTriggerInputs = (
  m: HyperliquidMarket,
  entry: HyperliquidOrderInput,
  reference: number | undefined,
  {
    takeProfit,
    stopLoss,
    takeProfitCloid,
    stopLossCloid,
  }: { takeProfit?: number | undefined; stopLoss?: number | undefined; takeProfitCloid?: string | undefined; stopLossCloid?: string | undefined },
): HyperliquidTriggerInput[] => {
  if (takeProfit === undefined && stopLoss === undefined) return [];
  if (m.spot) throw new BrokerError("hyperliquid", "Take profit and stop loss are for perp orders only");
  // Testnet answers a stop with normalTpsl legs "Main order cannot be trigger order." (2026-12-21).
  if (entry.triggerPx !== undefined) throw new BrokerError("hyperliquid", "Hyperliquid takes no take profit or stop loss with a stop order");
  if (reference === undefined || !Number.isFinite(reference))
    throw new BrokerError("hyperliquid", "No entry price to check take profit and stop loss against");
  const long = entry.isBuy;
  const side = long ? "a long" : "a short";
  if (takeProfit !== undefined && !(long ? takeProfit > reference : takeProfit < reference))
    throw new BrokerError("hyperliquid", `Take profit must be ${long ? "above" : "below"} the entry price for ${side}`);
  if (stopLoss !== undefined && !(long ? stopLoss < reference : stopLoss > reference))
    throw new BrokerError("hyperliquid", `Stop loss must be ${long ? "below" : "above"} the entry price for ${side}`);
  return [
    ...(takeProfit === undefined ? [] : [toTrigger(m, !long, entry.size, takeProfit, "tp", takeProfitCloid)]),
    ...(stopLoss === undefined ? [] : [toTrigger(m, !long, entry.size, stopLoss, "sl", stopLossCloid)]),
  ];
};

/** A reduce-only market TP or SL closing on side `isBuy`: limit 5% through the trigger. */
const toTrigger = (
  m: HyperliquidMarket,
  isBuy: boolean,
  size: number,
  px: number,
  tpsl: "tp" | "sl",
  cloid: string | undefined,
): HyperliquidTriggerInput => ({
  asset: m.asset,
  isBuy,
  price: roundPrice(px * (isBuy ? 1 + SLIPPAGE : 1 - SLIPPAGE), m),
  size,
  triggerPx: roundPrice(px, m),
  tpsl,
  ...(cloid === undefined ? {} : { cloid }),
});

/**
 * A working order (its frontendOpenOrders row) at a new `price`, all else kept: a limit order's price with what is left of it, or a
 * TP/SL's trigger price, its limit moving with it (a market trigger's stays 5% through the trigger, as placed).
 */
export const toModifyInput = (m: HyperliquidMarket, row: HyperliquidOrderRow, price: number): HyperliquidModifyInput => {
  if (!(price > 0) || !Number.isFinite(price)) throw new BrokerError("hyperliquid", "Price must be positive");
  const isBuy = row.side === "B";
  const orderType = row.orderType ?? "Limit";
  const tpsl = /^Take Profit/.test(orderType) ? "tp" : /^Stop/.test(orderType) ? "sl" : undefined;
  if (!tpsl && orderType !== "Limit") throw new BrokerError("hyperliquid", `A ${orderType} order cannot change price`);
  const kept = { oid: row.oid, asset: m.asset, isBuy, size: Number(row.sz), reduceOnly: row.reduceOnly ?? false, cloid: row.cloid ?? undefined };
  if (!tpsl) return { ...kept, price: roundPrice(price, m), type: { limit: { tif: TIFS[row.tif?.toLowerCase() ?? ""] ?? "Gtc" } } };
  const isMarket = /Market$/.test(orderType);
  const limit = isMarket ? price * (isBuy ? 1 + SLIPPAGE : 1 - SLIPPAGE) : Number(row.limitPx) + price - Number(row.triggerPx);
  return { ...kept, price: roundPrice(limit, m), type: { trigger: { isMarket, triggerPx: roundPrice(price, m), tpsl } } };
};

export type HyperliquidOrderRequest = Omit<OrderRequest, "timeInForce" | "notional"> & {
  /** Hyperliquid has no day or fok orders; "alo" is post-only. Defaults to gtc. */
  timeInForce?: TimeInForce | "alo";
  /** Defaults to "perp". */
  marketType?: HyperliquidMarketType;
  /** Perp only; ignored on spot. */
  reduceOnly?: boolean;
  /** Client order id for the entry: "0x" + 32 hex digits. orderStatus finds the order by it. */
  cloid?: string;
  /** Perp only: a reduce-only market take profit at this trigger price, sent with the entry (normalTpsl). */
  takeProfit?: number;
  /** Perp only: a reduce-only market stop loss at this trigger price, sent with the entry (normalTpsl). */
  stopLoss?: number;
  /** The take profit leg's own client order id ("0x" + 32 hex): Hyperliquid answers a leg without an oid, so this is how its order is found. */
  takeProfitCloid?: string;
  /** The stop loss leg's own client order id ("0x" + 32 hex). */
  stopLossCloid?: string;
};

/** A TP or SL on the open perp Position (positionTpsl): one reduce-only market trigger closing `size` on `side`. */
export type HyperliquidPositionTpslRequest = {
  symbol: string;
  /** The side that closes the Position: sell for a long, buy for a short. */
  side: "buy" | "sell";
  /** The Position's size: reduce-only never lets it close more. */
  size: number;
  tpsl: "tp" | "sl";
  triggerPrice: number;
  /** "0x" + 32 hex digits. */
  cloid?: string;
};

export type HyperliquidTradingConnection = Omit<TradingConnection, "placeOrder" | "tradingInfo" | "price"> & {
  /** Never changes leverage or margin mode; call updateLeverage for that. */
  placeOrder: (request: HyperliquidOrderRequest) => Promise<Order>;
  /** Perp only: sets the coin's margin mode (isCross false = isolated) and whole-number leverage. Any failure is a BrokerRejectedError. */
  updateLeverage: (request: { symbol: string; leverage: number; isCross: boolean }) => Promise<void>;
  /**
   * Hyperliquid's own change of a working order (batchModify), never a cancel and a new order: a limit order's price or a TP/SL's
   * trigger price, its size, side and flags kept. Needs the main wallet's walletAddress to read the order. Returns the order's id now
   * (Hyperliquid gives it a new oid). Any failure before the action, and Hyperliquid's refusal, is a BrokerRejectedError.
   */
  modifyOrder: (orderId: string, change: { price: number }) => Promise<{ id: string }>;
  /**
   * A take profit or stop loss on the open perp Position, sent alone with grouping positionTpsl. The trigger must be on the right side
   * of the current price (a long's TP above, SL below). `id` is left out when Hyperliquid answers without an oid. Any failure before
   * the action, and Hyperliquid's refusal, is a BrokerRejectedError.
   */
  placePositionTpsl: (request: HyperliquidPositionTpslRequest) => Promise<{ id?: string }>;
  /** An order's status by cloid ("0x" + 32 hex) or oid; needs the main wallet's walletAddress. */
  orderStatus: (id: string | number) => Promise<{ status: HyperliquidOrderStatus; order?: Order }>;
  /** Fees and the position's leverage need the main wallet's walletAddress; without it they are undefined. */
  tradingInfo: (target: { symbol: string; marketType?: HyperliquidMarketType }) => Promise<TradingInfo>;
  /** KVN fork: the market's mid (allMids) on this connection's network, the price a market order's TP/SL is checked against. */
  price: (target: { symbol: string; marketType?: HyperliquidMarketType }) => Promise<number>;
};

// The coin's leverage setting, reported with or without a position.
type ActiveAssetData = { leverage?: { type?: string; value?: number } };
type UserFees = { userCrossRate?: string; userAddRate?: string; userSpotCrossRate?: string; userSpotAddRate?: string };

export type HyperliquidTradingOptions = TradingModeOptions & {
  credentials: {
    /** Private key of an API Wallet approved by the main wallet, on the mode's network. */
    apiWalletKey: string;
    /** The main wallet; the read side's address. Not needed to sign. */
    walletAddress?: string;
  };
  fetch?: typeof globalThis.fetch;
};

type ExchangeStatus = { resting: { oid: number } } | { filled: { oid: number; totalSz: string; avgPx: string } } | { error: string };
type ExchangeReply =
  | { status: "err"; response: string }
  | { status: "ok"; response: { type: string; data?: { statuses: (ExchangeStatus | string)[] } } };

const CLOID = /^0x[0-9a-fA-F]{32}$/;
const TIFS: Partial<Record<string, HyperliquidTif>> = { gtc: "Gtc", ioc: "Ioc", alo: "Alo" };

// Hyperliquid rejects a nonce it has already seen, so two actions in one millisecond must differ.
let lastNonce = 0;
const nextNonce = () => (lastNonce = Math.max(Date.now(), lastNonce + 1));

export const connectHyperliquidTrading = (options: HyperliquidTradingOptions): HyperliquidTradingConnection => {
  const key = options.credentials.apiWalletKey?.trim();
  if (!key) throw new MissingCredentialsError("hyperliquid", "Hyperliquid trading needs an API Wallet key");
  assertLiveAcknowledged("hyperliquid", options);
  const mode = options.mode ?? "demo";
  const fail = (message: string): never => {
    throw new BrokerError("hyperliquid", message);
  };

  const post = <T>(path: "info" | "exchange", body: object) => hyperliquidPost<T>(path, body, { mode, fetch: options.fetch });
  const info = <T>(type: string, extra: object = {}) => post<T>("info", { type, ...extra });
  const markets = () => Promise.all([info<HyperliquidMeta>("meta"), info<HyperliquidSpotMeta>("spotMeta")]);

  /** Signs and sends one action; a refused first status is a rejection. Returns every status. */
  const send = async (action: object) => {
    const nonce = nextNonce();
    const reply = await post<ExchangeReply>("exchange", {
      action,
      nonce,
      signature: signL1Action(key, action, nonce, mode),
      vaultAddress: null,
    });
    if (reply.status !== "ok") throw new BrokerRejectedError("hyperliquid", String(reply.response));
    const statuses = reply.response.data?.statuses ?? [];
    const status = statuses[0];
    if (status && typeof status === "object" && "error" in status) throw new BrokerRejectedError("hyperliquid", status.error);
    return statuses;
  };

  const parseOrderId = (orderId: string) => {
    const separator = orderId.lastIndexOf(":");
    const coin = orderId.slice(0, separator);
    const oid = Number(orderId.slice(separator + 1));
    if (separator <= 0 || !Number.isInteger(oid)) fail(`Hyperliquid order ids are "COIN:oid" composites (got "${orderId}")`);
    return { coin, oid };
  };
  const rejection = (e: unknown) =>
    e instanceof BrokerRejectedError ? e : new BrokerRejectedError("hyperliquid", e instanceof Error ? e.message : String(e), { cause: e });

  const unsupported = async (): Promise<never> =>
    // shortcut: no single-order query yet; add info orderStatus when a caller needs getOrder.
    fail("Hyperliquid order queries are not supported yet");

  // KVN fork: "closed" and "all" read historicalOrders (see ./hyperliquid-history.ts).
  const listOrders: HyperliquidTradingConnection["listOrders"] = async (listOptions) => {
    const status = listOptions?.status ?? "open";
    const user = options.credentials.walletAddress?.trim();
    if (!user) fail("Listing Hyperliquid orders needs the main wallet's walletAddress");
    const [open, history] = await Promise.all([
      status === "closed" ? [] : info<HyperliquidOrderRow[]>("frontendOpenOrders", { user }),
      status === "open" ? [] : info<HyperliquidHistoricalOrder[]>("historicalOrders", { user }),
    ]);
    return [...open.map((o) => toHyperliquidOrder(o)), ...closedHyperliquidOrders(history)].slice(0, listOptions?.limit ?? 100);
  };

  const prepareOrder = async (request: HyperliquidOrderRequest) => {
    const { timeInForce, ...rest } = request;
    validateOrderRequest("hyperliquid", rest, { notional: false, stop: true });
    const tif = TIFS[timeInForce ?? "gtc"] ?? fail("Hyperliquid supports only gtc, ioc, or alo time-in-force");
    const [meta, spotMeta] = await markets();
    for (const cloid of [request.cloid, request.takeProfitCloid, request.stopLossCloid])
      if (cloid !== undefined && !CLOID.test(cloid)) fail(`A cloid is "0x" + 32 hex digits (got "${cloid}")`);
    const market = resolveMarket(request.symbol, request.marketType ?? "perp", meta, spotMeta);
    const mid = request.type === "market" ? Number((await info<Record<string, string>>("allMids"))[market.coin]) : undefined;
    const input = toOrderInput(market, {
      side: request.side,
      type: request.type,
      size: request.quantity!,
      price: request.type === "stop" ? request.stopPrice : request.limitPrice,
      mid,
      tif,
      reduceOnly: request.reduceOnly ?? false,
      cloid: request.cloid,
    });
    const reference = request.type === "market" ? mid : request.type === "stop" ? input.triggerPx : request.limitPrice;
    const triggers = toTriggerInputs(market, input, reference, request);
    return { market, input, triggers };
  };

  return {
    broker: "hyperliquid",
    environment: mode === "live" ? "live" : "sandbox",
    placeOrder: async (request) => {
      // KVN fork: nothing before the order action can place the order, so any failure there is a rejection.
      const { market, input, triggers } = await prepareOrder(request).catch((e: unknown) => {
        throw rejection(e);
      });
      const [status, ...triggerStatuses] = await send(orderAction(input, triggers));
      if (!status || typeof status !== "object") return fail("Hyperliquid returned no order status");
      const filled = "filled" in status ? status.filled : undefined;
      const oid = filled ? filled.oid : "resting" in status ? status.resting.oid : fail("Hyperliquid returned no order id");
      // The entry is live: a refused TP/SL comes back as a warning on it, never as a failed order.
      const refused = triggerStatuses.find((s) => typeof s === "object" && "error" in s);
      const warning =
        refused && typeof refused === "object" && "error" in refused
          ? `Take profit / stop loss refused: ${refused.error}`
          : undefined;
      return {
        id: `${market.coin}:${oid}`,
        symbol: request.symbol,
        side: request.side,
        type: request.type,
        status: filled ? "filled" : "open",
        quantity: input.size,
        ...(request.type === "limit" ? { limitPrice: input.price } : {}),
        ...(request.type === "stop" ? { stopPrice: input.triggerPx! } : {}),
        filledQuantity: filled ? Number(filled.totalSz) : 0,
        ...(filled ? { filledAvgPrice: Number(filled.avgPx) } : {}),
        submittedAt: new Date().toISOString(),
        ...(warning ? { warning } : {}),
      };
    },
    updateLeverage: async ({ symbol, leverage, isCross }) => {
      try {
        if (!Number.isInteger(leverage) || leverage < 1) fail(`Leverage must be a whole number of at least 1 (got ${leverage})`);
        const [meta, spotMeta] = await markets();
        const market = resolveMarket(symbol, "perp", meta, spotMeta);
        if (leverage > market.maxLeverage) fail(`Max leverage for ${symbol} is ${market.maxLeverage}x`);
        await send(updateLeverageAction(market.asset, leverage, isCross));
      } catch (e) {
        throw e instanceof BrokerRejectedError ? e : new BrokerRejectedError("hyperliquid", e instanceof Error ? e.message : String(e), { cause: e });
      }
    },
    placePositionTpsl: async ({ symbol, side, size, tpsl, triggerPrice, cloid }) => {
      // KVN fork: nothing before the order action can place the order, so any failure there is a rejection.
      const { market, trigger } = await (async () => {
        if (cloid !== undefined && !CLOID.test(cloid)) fail(`A cloid is "0x" + 32 hex digits (got "${cloid}")`);
        if (!(triggerPrice > 0) || !Number.isFinite(triggerPrice)) fail("Trigger price must be positive");
        const [meta, spotMeta] = await markets();
        const market = resolveMarket(symbol, "perp", meta, spotMeta);
        const lot = 10 ** market.szDecimals;
        const sized = Math.floor(size * lot + 1e-9) / lot;
        if (!(sized > 0)) fail(`Size is below ${1 / lot}`);
        // A trigger already past the price would fire at once: the User meant a level still ahead.
        const mid = Number((await info<Record<string, string>>("allMids"))[market.coin]);
        const long = side === "sell";
        const above = (tpsl === "tp") === long;
        if (!(above ? triggerPrice > mid : triggerPrice < mid))
          fail(`${tpsl === "tp" ? "Take profit" : "Stop loss"} must be ${above ? "above" : "below"} the current price for ${long ? "a long" : "a short"}`);
        return { market, trigger: toTrigger(market, side === "buy", sized, triggerPrice, tpsl, cloid) };
      })().catch((e: unknown) => {
        throw rejection(e);
      });
      const [status] = await send(positionTpslAction(trigger));
      return status && typeof status === "object" && "resting" in status ? { id: `${market.coin}:${status.resting.oid}` } : {};
    },
    orderStatus: async (id) => {
      const user = options.credentials.walletAddress?.trim();
      if (!user) fail("Order status needs the main wallet's walletAddress");
      const reply = await info<{ status: string; order?: { order: HyperliquidOrderRow; status: string } }>("orderStatus", { user, oid: id });
      return reply.order ? { status: orderStatusOf(reply.order.status), order: toHyperliquidOrder(reply.order.order) } : { status: "unknown" };
    },
    getOrder: unsupported,
    listOrders,
    tradingInfo: async ({ symbol, marketType = "perp" }) => {
      const user = options.credentials.walletAddress?.trim();
      const market = resolveMarket(symbol, marketType, ...(await markets()));
      const [asset, fees] = await Promise.all([
        user && !market.spot ? info<ActiveAssetData>("activeAssetData", { user, coin: market.coin }) : undefined,
        user ? info<UserFees>("userFees", { user }) : undefined,
      ]);
      const mode = asset?.leverage?.type;
      return {
        maxLeverage: market.spot ? undefined : market.maxLeverage,
        leverage: asset?.leverage?.value,
        ...(mode === "cross" || mode === "isolated" ? { marginMode: mode } : {}),
        takerFee: asFiniteNumber(market.spot ? fees?.userSpotCrossRate : fees?.userCrossRate),
        makerFee: asFiniteNumber(market.spot ? fees?.userSpotAddRate : fees?.userAddRate),
      };
    },
    price: async ({ symbol, marketType = "perp" }) => {
      // A perp's coin is its name; a spot pair's "@index" differs between testnet and mainnet, so only spot reads spotMeta (weight 20).
      // shortcut: spot reads spotMeta on every call; cache the pair's coin per network if spot polling nears Hyperliquid's rate limit.
      const [mids, spotMeta] = await Promise.all([
        info<Record<string, string>>("allMids"),
        marketType === "spot" ? info<HyperliquidSpotMeta>("spotMeta") : undefined,
      ]);
      const coin = spotMeta ? resolveMarket(symbol, "spot", { universe: [] }, spotMeta).coin : symbol;
      const mid = asFiniteNumber(mids[coin]);
      return mid !== undefined && mid > 0 ? mid : fail(`No ${symbol} ${marketType} price on Hyperliquid`);
    },
    cancelOrder: async (orderId) => {
      const { coin, oid } = parseOrderId(orderId);
      await send(cancelAction(marketOfCoin(coin, ...(await markets())).asset, oid));
    },
    modifyOrder: async (orderId, { price }) => {
      // KVN fork: nothing before the modify action can change the order, so any failure there is a rejection.
      const { coin, input } = await (async () => {
        const user = options.credentials.walletAddress?.trim();
        if (!user) fail("Modifying a Hyperliquid order needs the main wallet's walletAddress");
        const { coin, oid } = parseOrderId(orderId);
        const [open, [meta, spotMeta]] = await Promise.all([info<HyperliquidOrderRow[]>("frontendOpenOrders", { user }), markets()]);
        const row = open.find((o) => o.oid === oid && o.coin === coin) ?? fail(`Order ${orderId} is no longer open`);
        return { coin, input: toModifyInput(marketOfCoin(coin, meta, spotMeta), row, price) };
      })().catch((e: unknown) => {
        throw rejection(e);
      });
      const [status] = await send(batchModifyAction([input]));
      return { id: `${coin}:${status && typeof status === "object" && "resting" in status ? status.resting.oid : input.oid}` };
    },
  };
};
