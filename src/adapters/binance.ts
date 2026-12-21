import { createHmac } from "node:crypto";

import { BrokerAuthError, BrokerRequestError, MissingCredentialsError } from "../errors.js";
import type { Account, Position, Trade } from "../schema.js";
import { asFiniteNumber, rejectResponse } from "./http.js";
import { hostFor, type Mode } from "../modes.js";
import type { BrokerAdapter, Credentials, FetchContext } from "./types.js";

/*
  Binance spot and USDⓈ-M futures, read-only API key + secret (the user
  creates a key with only "Enable Reading" checked). Spot: one signed
  /api/v3/account call for balances, one public /api/v3/ticker/price call to
  value them in USDT. Futures: /fapi/v3 balances and positions, and fills
  from /fapi/v1/userTrades.

  Binance has no "all my trades" call. userTrades needs a symbol and a window
  of at most 7 days, and keeps three months, so the symbols come from the
  income history (fees, realized P&L, funding), which needs neither, plus
  the open positions.
*/

/** Valued at face value. BFUSD is redeemable 1:1 for USDT. */
const STABLECOINS = new Set(["USDT", "USDC", "FDUSD", "BFUSD"]);

type BinanceAccount = {
  balances?: { asset: string; free: string; locked: string }[];
};

type BinanceFuturesAccount = {
  /** USDT only in single-asset mode, so equity is summed from `assets` instead. */
  totalMarginBalance?: string;
  /** KVN fork: margin free for new orders, in USD. */
  availableBalance?: string;
  /** One row per margin asset, in that asset's units. */
  assets?: { asset?: string; marginBalance?: string }[];
};

type BinanceFuturesPosition = {
  symbol?: string;
  /** `BOTH` in one-way mode; `LONG` or `SHORT` in hedge mode. */
  positionSide?: string;
  positionAmt?: string;
  /** KVN fork: when the position last changed (epoch ms). */
  updateTime?: number;
  entryPrice?: string;
  notional?: string;
  /** KVN fork: "0" when the position has no liquidation price. */
  liquidationPrice?: string;
};

type BinanceFuturesTrade = {
  id?: number;
  orderId?: number;
  symbol?: string;
  side?: string;
  /** `BOTH` in one-way mode; `LONG` or `SHORT` in hedge mode. */
  positionSide?: string;
  price?: string;
  qty?: string;
  commission?: string;
  commissionAsset?: string;
  /** KVN fork: P&L the fill realized, before fees. */
  realizedPnl?: string;
  time?: number;
};

export type BinanceRaw = {
  account: BinanceAccount;
  /** Public USDT ticker prices, symbol → last price. */
  usdtPrices: Record<string, number>;
  /** USDⓈ-M futures, absent when the key cannot read them. */
  futures?: {
    account: BinanceFuturesAccount;
    positions: BinanceFuturesPosition[];
    trades: BinanceFuturesTrade[];
    /** BNB/USDT hourly opens by the hour's start (epoch ms), for fees paid in BNB. */
    bnbUsdtHourly: Record<string, number>;
  };
};

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const hourOf = (time: number): number => Math.floor(time / HOUR_MS) * HOUR_MS;

/** USD value of an amount of `asset`, when it can be priced. */
const usdValue = (asset: string, amount: number, usdtPrices: Record<string, number>): number | undefined => {
  const price = STABLECOINS.has(asset) ? 1 : usdtPrices[asset];
  return price !== undefined ? amount * price : undefined;
};

/**
 * A fee in a stablecoin counts at face value and one in BNB at the BNB/USDT
 * open of the hour it was charged in, a price that no longer changes once the
 * hour starts. Any other asset, a zero fee or a rebate is left out.
 */
const futuresFee = (trade: BinanceFuturesTrade, bnbUsdtHourly: Record<string, number>): number | undefined => {
  const commission = asFiniteNumber(trade.commission);
  if (commission === undefined || commission <= 0) return undefined;
  if (STABLECOINS.has(trade.commissionAsset ?? "")) return commission;
  if (trade.commissionAsset !== "BNB" || trade.time === undefined) return undefined;
  const bnbPrice = bnbUsdtHourly[String(hourOf(trade.time))];
  return bnbPrice !== undefined ? commission * bnbPrice : undefined;
};

const HEDGE_SIDES: Record<string, "long" | "short"> = { LONG: "long", SHORT: "short" };

/** Pure mapper from USDⓈ-M userTrades rows to trades, one per fill ID, oldest first. */
export const parseBinanceFuturesTrades = (
  rows: BinanceFuturesTrade[],
  bnbUsdtHourly: Record<string, number>,
): Trade[] => {
  const fills = new Map<string, { time: number; id: number; trade: Trade }>();
  for (const row of rows) {
    const side = row.side === "BUY" ? "buy" : row.side === "SELL" ? "sell" : undefined;
    const quantity = asFiniteNumber(row.qty) ?? 0;
    const price = asFiniteNumber(row.price) ?? 0;
    if (!row.symbol || !side || quantity <= 0 || price <= 0) continue;
    if (typeof row.id !== "number" || typeof row.time !== "number") continue;
    // A fill on a window boundary can come back twice; its ID is unique per symbol.
    const key = `${row.symbol}:${row.id}`;
    if (fills.has(key)) continue;

    const positionSide = HEDGE_SIDES[row.positionSide ?? ""];
    const fee = futuresFee(row, bnbUsdtHourly);
    fills.set(key, {
      time: row.time,
      id: row.id,
      trade: {
        symbol: row.symbol,
        side,
        quantity,
        price,
        ...(fee !== undefined ? { fee } : {}),
        executedAt: new Date(row.time).toISOString(),
        assetClass: "futures",
        // KVN fork: the same "SYMBOL:orderId" composite as the trading connection's Order.id.
        ...(row.orderId !== undefined ? { orderId: `${row.symbol}:${row.orderId}` } : {}),
        // In hedge mode each side is its own position: a buy opens the long and closes the short.
        ...(positionSide
          ? { positionSide, positionEffect: (side === "buy") === (positionSide === "long") ? "open" : "close" }
          : {}),
      },
    });
  }
  return [...fills.values()]
    .sort((a, b) => a.time - b.time || a.trade.symbol.localeCompare(b.trade.symbol) || a.id - b.id)
    .map((fill) => fill.trade);
};

const futuresPositions = (rows: BinanceFuturesPosition[]): Position[] => {
  const positions: Position[] = [];
  for (const row of rows) {
    const quantity = asFiniteNumber(row.positionAmt);
    if (!row.symbol || quantity === undefined || quantity === 0) continue;
    const marketValue = asFiniteNumber(row.notional);
    const averageEntryPrice = asFiniteNumber(row.entryPrice);
    const liquidationPrice = asFiniteNumber(row.liquidationPrice);
    const positionSide = HEDGE_SIDES[row.positionSide ?? ""];
    positions.push({
      symbol: row.symbol,
      quantity,
      ...(marketValue !== undefined ? { marketValue } : {}),
      ...(averageEntryPrice ? { averageEntryPrice } : {}),
      assetClass: "futures",
      ...(liquidationPrice ? { liquidationPrice } : {}),
      ...(positionSide ? { positionSide } : {}),
    });
  }
  return positions;
};

/**
 * Every margin asset valued in USD. `totalMarginBalance` counts only USDT in
 * single-asset mode, so it would leave out USDC-margined contracts.
 */
const futuresEquity = (account: BinanceFuturesAccount, usdtPrices: Record<string, number>): number => {
  if (!account.assets) return asFiniteNumber(account.totalMarginBalance) ?? 0;
  let equity = 0;
  for (const entry of account.assets) {
    const balance = asFiniteNumber(entry.marginBalance);
    if (!entry.asset || !balance) continue;
    equity += usdValue(entry.asset, balance, usdtPrices) ?? 0;
  }
  return equity;
};

const normalize = (raw: BinanceRaw): Account[] => {
  const positions: Position[] = [];
  let equity = 0;
  let cash: number | undefined;
  for (const entry of raw.account.balances ?? []) {
    // KVN fork: KVN's Binance spot pairs quote in USDT.
    if (entry.asset === "USDT") cash = asFiniteNumber(entry.free);
    const quantity = (asFiniteNumber(entry.free) ?? Number.NaN) + (asFiniteNumber(entry.locked) ?? Number.NaN);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    const marketValue = usdValue(entry.asset, quantity, raw.usdtPrices);
    if (marketValue !== undefined) equity += marketValue;
    positions.push({
      symbol: entry.asset,
      quantity,
      ...(marketValue !== undefined ? { marketValue } : {}),
      assetClass: "crypto",
    });
  }

  const accounts: Account[] = [
    {
      id: "binance-spot",
      name: "Binance spot",
      currency: "USD",
      equity,
      ...(cash === undefined ? {} : { cash, cashCurrency: "USDT" }),
      positions,
      trades: [],
    },
  ];
  if (raw.futures) {
    const futuresCash = asFiniteNumber(raw.futures.account.availableBalance);
    accounts.push({
      id: "binance-usdm-futures",
      name: "Binance USDⓈ-M futures",
      currency: "USD",
      equity: futuresEquity(raw.futures.account, raw.usdtPrices),
      ...(futuresCash === undefined ? {} : { cash: futuresCash }),
      positions: futuresPositions(raw.futures.positions),
      trades: parseBinanceFuturesTrades(raw.futures.trades, raw.futures.bnbUsdtHourly),
    });
  }
  return accounts;
};

const signedQuery = (secret: string, params: Record<string, string> = {}): string => {
  const query = new URLSearchParams({ ...params, timestamp: String(Date.now()), recvWindow: "10000" }).toString();
  const signature = createHmac("sha256", secret).update(query).digest("hex");
  return `${query}&signature=${signature}`;
};

/** userTrades and the income history keep three months; stay a day inside that. */
const FUTURES_LOOKBACK_MS = 89 * DAY_MS;
/** userTrades rejects windows longer than 7 days; both ends are inclusive. */
const WINDOW_MS = 7 * DAY_MS - 1;
const PAGE_LIMIT = 1000;
/** Futures allow 2,400 request weight a minute per IP; pause well before it. */
const WEIGHT_PAUSE_AT = 2000;
const MAX_RETRIES = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const untilNextMinute = () => 60_000 - (Date.now() % 60_000) + 1_000;

/**
 * Every call here only reads, so a dropped connection or a 5xx is retried
 * with backoff. Binance bans an IP (418) that keeps calling after a 429, so a
 * 429 waits out the minute, and calls pause before the weight limit is hit.
 * `url` is rebuilt per attempt so a signed request carries a fresh timestamp.
 */
const throttledFetch = async (ctx: FetchContext, url: () => string, init?: RequestInit): Promise<Response> => {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await ctx.fetch(url(), init);
    } catch (error) {
      if (attempt >= MAX_RETRIES) throw error;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (response.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = Number.parseFloat(response.headers.get("retry-after") ?? "");
      await sleep(Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : untilNextMinute());
      continue;
    }
    if (response.status >= 500 && attempt < MAX_RETRIES) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    const usedWeight = Number.parseFloat(response.headers.get("x-mbx-used-weight-1m") ?? "");
    if (usedWeight >= WEIGHT_PAUSE_AT) await sleep(untilNextMinute());
    return response;
  }
};

/** Binance answers 403 when its firewall limits an IP; a rejected key is a 401. */
const rejectBinance = (name: string, response: Response): never => {
  if (response.status === 403) {
    throw new BrokerRequestError("binance", `${name} refused the request (403); its firewall may be limiting this IP`, 403);
  }
  return rejectResponse("binance", name, response);
};

/** Binance's numeric error code from an error body, when it has one. */
const errorCode = async (response: Response): Promise<number | undefined> => {
  const body = (await response
    .clone()
    .json()
    .catch(() => undefined)) as { code?: unknown } | undefined;
  return typeof body?.code === "number" ? body.code : undefined;
};

/**
 * A key that cannot read futures, or an account without them, keeps the spot
 * account alone, as before futures were read: 401 or -2015 for the key,
 * -4109 for an inactive futures account, 451 where futures are not offered.
 */
const futuresUnavailable = async (response: Response): Promise<boolean> => {
  if (response.status === 401 || response.status === 451) return true;
  if (response.status !== 400) return false;
  const code = await errorCode(response);
  return code === -2015 || code === -4109;
};

/** Hourly BNB/USDT opens for the hours in which a fee was paid in BNB. */
const fetchBnbHours = async (ctx: FetchContext, trades: BinanceFuturesTrade[]): Promise<Record<string, number>> => {
  const hours = new Set<number>();
  for (const trade of trades) {
    if (trade.commissionAsset === "BNB" && typeof trade.time === "number") hours.add(hourOf(trade.time));
  }
  const sorted = [...hours].sort((a, b) => a - b);
  const opens: Record<string, number> = {};
  for (let index = 0; index < sorted.length; ) {
    const start = sorted[index]!;
    // One call returns up to 1,000 consecutive hourly candles.
    const end = start + (PAGE_LIMIT - 1) * HOUR_MS;
    const response = await throttledFetch(
      ctx,
      () => `${hostFor("binance", "spot", ctx.mode)}/api/v3/klines?symbol=BNBUSDT&interval=1h&startTime=${start}&endTime=${end}&limit=${PAGE_LIMIT}`,
    );
    if (!response.ok) rejectBinance("Binance", response);
    for (const kline of (await response.json()) as unknown[][]) {
      const openTime = kline[0];
      const open = asFiniteNumber(kline[1] as string);
      if (typeof openTime === "number" && hours.has(openTime) && open !== undefined) opens[String(openTime)] = open;
    }
    while (index < sorted.length && sorted[index]! <= end) index++;
  }
  return opens;
};

type List = <T>(path: string, params?: Record<string, string>) => Promise<T[]>;

/** Signed USDⓈ-M (or Spot) reads. A symbol Binance no longer lists (-1121) reads as empty and is added to `unlisted`. */
const futuresClient = (ctx: FetchContext, apiKey: string, apiSecret: string, unlisted = new Set<string>(), api: "futures" | "spot" = "futures") => {
  const call = (path: string, params?: Record<string, string>) =>
    throttledFetch(ctx, () => `${hostFor("binance", api, ctx.mode)}${path}?${signedQuery(apiSecret, params)}`, {
      headers: { "X-MBX-APIKEY": apiKey },
    });
  const list: List = async <T>(path: string, params?: Record<string, string>): Promise<T[]> => {
    const response = await call(path, params);
    if (!response.ok) {
      if (response.status === 400 && (await errorCode(response)) === -1121) {
        if (params?.symbol) unlisted.add(params.symbol);
        return [];
      }
      rejectBinance(api === "spot" ? "Binance" : "Binance futures", response);
    }
    return (await response.json()) as T[];
  };
  return { call, list };
};

/**
 * Every row in [from, to]. A full page may be cut short, so its window is
 * halved and fetched again; a full page within one millisecond is passed
 * to `pageOn`, the only way left to read further, or reported to `cut`.
 */
const walk = async <T>(
  list: List,
  path: string,
  params: Record<string, string>,
  from: number,
  to: number,
  cut: () => void,
  pageOn?: (full: T[], end: number) => Promise<T[]>,
): Promise<T[]> => {
  const rows: T[] = [];
  const page = async (start: number, end: number): Promise<void> => {
    const batch = await list<T>(path, {
      ...params,
      startTime: String(start),
      endTime: String(end),
      limit: String(PAGE_LIMIT),
    });
    if (batch.length === PAGE_LIMIT && end > start) {
      const middle = start + Math.floor((end - start) / 2);
      await page(start, middle);
      await page(middle + 1, end);
      return;
    }
    for (const row of batch) rows.push(row);
    if (batch.length === PAGE_LIMIT) {
      if (pageOn) for (const row of await pageOn(batch, end)) rows.push(row);
      else cut();
    }
  };
  for (let start = from; start <= to; start += WINDOW_MS + 1) await page(start, Math.min(to, start + WINDOW_MS));
  return rows;
};

/** Fills after a full page, by ID (which cannot be combined with a time window), up to `end`. IDs that stop rising are reported to `cut`. */
const fillsAfter = (list: List, symbol: string, cut: () => void) => async (full: BinanceFuturesTrade[], end: number) => {
  const more: BinanceFuturesTrade[] = [];
  for (let last = full; last.length === PAGE_LIMIT; ) {
    const fromId = Math.max(...last.map((row) => row.id ?? 0)) + 1;
    const next = await list<BinanceFuturesTrade>("/fapi/v1/userTrades", {
      symbol,
      fromId: String(fromId),
      limit: String(PAGE_LIMIT),
    });
    if (next.some((row) => typeof row.id !== "number" || row.id < fromId)) {
      cut();
      break;
    }
    last = next.filter((row) => typeof row.time === "number" && row.time <= end);
    for (const row of last) more.push(row);
    if (last.length < next.length) break;
  }
  return more;
};

const fetchFutures = async (
  ctx: FetchContext,
  apiKey: string,
  apiSecret: string,
): Promise<BinanceRaw["futures"]> => {
  const { call, list } = futuresClient(ctx, apiKey, apiSecret);
  const accountResponse = await call("/fapi/v3/account");
  if (!accountResponse.ok) {
    if (await futuresUnavailable(accountResponse)) return undefined;
    rejectBinance("Binance futures", accountResponse);
  }
  const account = (await accountResponse.json()) as BinanceFuturesAccount;
  const positions = await list<BinanceFuturesPosition>("/fapi/v3/positionRisk");

  const now = Date.now();
  const since = ctx.historySince === undefined ? Number.NaN : Date.parse(ctx.historySince);
  const floor = Math.max(now - FUTURES_LOOKBACK_MS, Number.isFinite(since) ? since : 0);
  const ignore = () => {};

  const symbols = new Set<string>();
  for (const position of positions) {
    if (position.symbol && asFiniteNumber(position.positionAmt)) symbols.add(position.symbol);
  }
  for (const income of await walk<{ symbol?: string }>(list, "/fapi/v1/income", {}, floor, now, ignore)) {
    if (income.symbol) symbols.add(income.symbol);
  }

  const trades: BinanceFuturesTrade[] = [];
  for (const symbol of [...symbols].sort()) {
    for (const trade of await walk(list, "/fapi/v1/userTrades", { symbol }, floor, now, ignore, fillsAfter(list, symbol, ignore))) {
      trades.push(trade);
    }
  }

  return { account, positions, trades, bnbUsdtHourly: await fetchBnbHours(ctx, trades) };
};

/** KVN fork: how far back a USDⓈ-M history read reaches. */
export const USDM_LOOKBACK_DAYS = FUTURES_LOOKBACK_MS / DAY_MS;

const invalid = (what: string): never => {
  throw new BrokerRequestError("binance", `Binance returned an invalid ${what}`);
};
const decimalText = (value: unknown) => (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value) ? value : invalid("fill decimal"));
const idText = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : invalid("fill ID"));

/** One USDⓈ-M fill as Binance reported it: IDs and decimals as text, the fee in its own asset. */
const usdmExecution = (row: BinanceFuturesTrade, settlement: string | null, bnbUsdtHourly: Record<string, number>) => {
  const positionSide = row.positionSide as "LONG" | "SHORT" | "BOTH";
  if ((row.side !== "BUY" && row.side !== "SELL") || !["LONG", "SHORT", "BOTH"].includes(positionSide)) return invalid("fill side");
  if (!row.symbol || !row.commissionAsset || typeof row.time !== "number" || !Number.isSafeInteger(row.time)) return invalid("fill");
  const side = row.side === "BUY" ? ("Buy" as const) : ("Sell" as const);
  const rate = row.commissionAsset === "BNB" ? bnbUsdtHourly[String(hourOf(row.time))] : undefined;
  return {
    asset: row.symbol,
    id: idText(row.id),
    orderId: idText(row.orderId),
    time: row.time,
    side,
    positionSide,
    // A hedge leg states its effect; a one-way fill's needs the inventory before it.
    effect: (positionSide === "BOTH" ? null : (side === "Buy") === (positionSide === "LONG") ? "open" : "close") as
      | "open"
      | "close"
      | "reverse"
      | null,
    price: decimalText(row.price),
    quantity: decimalText(row.qty),
    multiplier: "1",
    /** Inventory of this leg before the fill, only when proven; otherwise null. */
    startPosition: null as string | null,
    fee: decimalText(row.commission),
    feeCurrency: row.commissionAsset,
    /** The contract's margin asset from exchangeInfo, null when Binance no longer lists it. */
    settlement,
    /** Null when the fee is in the settlement asset. A BNB fee carries the hour's BNB/USDT open, an estimate; a missing rate is null, never 0. */
    conversion:
      row.commissionAsset === settlement
        ? null
        : { source: row.commissionAsset === "BNB" ? "BNBUSDT 1h open" : null, rate: rate === undefined ? null : String(rate) },
    gross: row.realizedPnl == null ? null : decimalText(row.realizedPnl),
  };
};
export type UsdmExecution = ReturnType<typeof usdmExecution>;

/**
 * Reverses each leg from its current position, only when that position last
 * changed at the leg's last fill read (the same cutoff) and the chain keeps a
 * hedge leg on its own side. Any other leg keeps unknown start positions.
 */
const proveStartPositions = (fills: UsdmExecution[], positions: BinanceFuturesPosition[]) => {
  for (const position of positions) {
    const leg = fills.filter((f) => f.asset === position.symbol && f.positionSide === position.positionSide);
    if (!leg.length || typeof position.positionAmt !== "string" || position.updateTime !== leg.at(-1)!.time) continue;
    const scale = Math.max(...[position.positionAmt, ...leg.map((f) => f.quantity)].map((v) => v.split(".")[1]?.length ?? 0));
    const units = (value: string) => {
      const [whole = "", fraction = ""] = value.split(".");
      return BigInt(whole + fraction.padEnd(scale, "0"));
    };
    const text = (value: bigint) => {
      const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, "0");
      const fraction = scale ? `.${digits.slice(-scale)}` : "";
      return `${value < 0n ? "-" : ""}${digits.slice(0, digits.length - scale)}${fraction}`;
    };
    let after = units(decimalText(position.positionAmt));
    const starts: bigint[] = [];
    for (const fill of [...leg].reverse()) {
      const quantity = units(fill.quantity);
      after -= fill.side === "Buy" ? quantity : -quantity;
      starts.unshift(after);
    }
    if (starts.some((s) => (position.positionSide === "LONG" && s < 0n) || (position.positionSide === "SHORT" && s > 0n))) continue;
    leg.forEach((fill, index) => {
      const before = starts[index]!;
      fill.startPosition = text(before);
      if (fill.positionSide !== "BOTH") return;
      const quantity = units(fill.quantity);
      fill.effect =
        before === 0n || before > 0n === (fill.side === "Buy") ? "open" : quantity > (before < 0n ? -before : before) ? "reverse" : "close";
    });
  }
};

/**
 * KVN fork: every USDⓈ-M fill in [max(from, endTime − 89 days), endTime], read only.
 * A key without Futures throws BrokerAuthError; an empty window is `coverage: "empty"`.
 * `exhausted` is false when a page could not be read to its end, a symbol is no longer
 * listed (-1121) or a fill's contract has no known settlement asset.
 */
export async function usdmHistory(
  credentials: Credentials,
  endTime: number,
  target: { mode?: Mode | undefined; fetch?: typeof fetch | undefined } = {},
  from = 0,
) {
  const ctx: FetchContext = { fetch: target.fetch ?? fetch, ...(target.mode ? { mode: target.mode } : {}) };
  // The futures testnet issues its own keys, as in fetchRaw.
  const demo = ctx.mode !== "live" && credentials.futuresApiKey && credentials.futuresApiSecret;
  const apiKey = demo ? credentials.futuresApiKey : credentials.apiKey;
  const apiSecret = demo ? credentials.futuresApiSecret : credentials.apiSecret;
  if (!apiKey || !apiSecret) throw new MissingCredentialsError("binance", "Binance connection is missing its API key or secret");
  const floor = endTime - FUTURES_LOOKBACK_MS;
  const startTime = Math.max(from, floor);
  if (!Number.isSafeInteger(startTime) || startTime > endTime) throw new RangeError("Invalid history window");
  const unlisted = new Set<string>();
  let exhausted = true;
  const cut = () => {
    exhausted = false;
  };
  const { call, list } = futuresClient(ctx, apiKey, apiSecret, unlisted);
  // v2 lists every leg, flat ones too, with when it last changed.
  const response = await call("/fapi/v2/positionRisk");
  if (!response.ok) {
    if (await futuresUnavailable(response)) throw new BrokerAuthError("binance", "This key cannot read Binance USDⓈ-M Futures");
    rejectBinance("Binance futures", response);
  }
  const positions = (await response.json()) as BinanceFuturesPosition[];
  const info = await throttledFetch(ctx, () => `${hostFor("binance", "futures", ctx.mode)}/fapi/v1/exchangeInfo`);
  if (!info.ok) rejectBinance("Binance futures", info);
  const { symbols: listed = [] } = (await info.json()) as { symbols?: { symbol?: string; marginAsset?: string }[] };
  const settlement = new Map(listed.map((s) => [s.symbol, s.marginAsset]));

  // Positions and income cannot prove every traded symbol; a leg that changed in the window is one more source.
  const symbols = new Set<string>();
  for (const p of positions) {
    if (p.symbol && (asFiniteNumber(p.positionAmt) || (p.updateTime ?? 0) >= startTime)) symbols.add(p.symbol);
  }
  for (const income of await walk<{ symbol?: string }>(list, "/fapi/v1/income", {}, startTime, endTime, cut)) {
    if (income.symbol) symbols.add(income.symbol);
  }
  const rows = new Map<string, BinanceFuturesTrade>();
  for (const symbol of [...symbols].sort()) {
    for (const row of await walk(list, "/fapi/v1/userTrades", { symbol }, startTime, endTime, cut, fillsAfter(list, symbol, cut))) {
      const key = JSON.stringify([row.symbol, row.id]);
      const previous = rows.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(row))
        throw Object.assign(new BrokerRequestError("binance", "Binance futures returned one fill ID with two records"), { name: "FillConflictError" });
      rows.set(key, row);
    }
  }
  if (unlisted.size) exhausted = false;
  const rates = await fetchBnbHours(ctx, [...rows.values()]);
  const fills = [...rows.values()]
    .map((row) => usdmExecution(row, settlement.get(row.symbol) ?? null, rates))
    .sort((a, b) => a.time - b.time || a.asset.localeCompare(b.asset) || Number(a.id) - Number(b.id));
  if (fills.some((f) => f.settlement === null)) exhausted = false;
  if (exhausted) proveStartPositions(fills, positions);
  return {
    fills,
    /** Position verification facts: every leg open now or changed in the window, as positionRisk reported it. */
    positions: positions
      .filter((p) => asFiniteNumber(p.positionAmt) || (p.updateTime ?? 0) >= startTime)
      .map((p) => ({ symbol: p.symbol, positionSide: p.positionSide, amount: p.positionAmt, updateTime: p.updateTime ?? null })),
    unlisted: [...unlisted].sort(),
    floor,
    startTime,
    endTime,
    exhausted,
    coverage: !exhausted || fills.length ? ("partial" as const) : ("empty" as const),
  };
}

type BinanceSpotTrade = {
  symbol?: string;
  id?: number;
  orderId?: number;
  price?: string;
  qty?: string;
  quoteQty?: string;
  commission?: string;
  commissionAsset?: string;
  time?: number;
  isBuyer?: boolean;
  isMaker?: boolean;
};
type SpotBalances = Map<string, string>;

/** Daily account snapshots, the only proof of a past Spot balance, keep one month: the read stays two days inside it. */
const SPOT_LOOKBACK_MS = 28 * DAY_MS;
/** KVN fork: how far back a Spot history read reaches. */
export const SPOT_LOOKBACK_DAYS = SPOT_LOOKBACK_MS / DAY_MS;

const dayOf = (time: number) => Math.floor(time / DAY_MS);
const negate = (value: string) => (value.startsWith("-") ? value.slice(1) : `-${value}`);
/** Exact sum of decimal strings, without trailing zeros. */
const sumDecimals = (...values: string[]) => {
  const scale = Math.max(0, ...values.map((v) => v.split(".")[1]?.length ?? 0));
  let total = 0n;
  for (const value of values) {
    const [whole = "", fraction = ""] = value.replace("-", "").split(".");
    total += (value.startsWith("-") ? -1n : 1n) * BigInt(whole + fraction.padEnd(scale, "0"));
  }
  const digits = (total < 0n ? -total : total).toString().padStart(scale + 1, "0");
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  return `${total < 0n ? "-" : ""}${digits.slice(0, digits.length - scale)}${fraction ? `.${fraction}` : ""}`;
};
/** free + locked per asset, the whole Spot wallet. */
const totals = (balances: { asset?: string; free?: string; locked?: string }[] = []): SpotBalances =>
  new Map(balances.flatMap((b) => (b.asset ? [[b.asset, sumDecimals(decimalText(b.free ?? "0"), decimalText(b.locked ?? "0"))] as const] : [])));

/**
 * One Spot fill as Binance reported it. `asset` is the base, `pair` the symbol, `lot` the base's LOT_SIZE step.
 * `units`: base the balance moved, after a fee paid in the base (a buy receives qty − fee). `startPosition` is the
 * whole Spot wallet's base balance before the fill, set only when daily snapshots prove the fill's UTC day.
 */
const spotExecution = (row: BinanceSpotTrade, base: string, quote: string, lot: string, bnbUsdtHourly: Record<string, number>) => {
  if (typeof row.isBuyer !== "boolean" || !row.symbol || !row.commissionAsset || typeof row.time !== "number" || !Number.isSafeInteger(row.time))
    return invalid("fill");
  const side = row.isBuyer ? ("Buy" as const) : ("Sell" as const);
  const quantity = decimalText(row.qty);
  const fee = decimalText(row.commission);
  const baseFee = row.commissionAsset === base ? fee : "0";
  const rate = row.commissionAsset === "BNB" ? bnbUsdtHourly[String(hourOf(row.time))] : undefined;
  return {
    asset: base,
    pair: row.symbol,
    quote,
    lot,
    id: idText(row.id),
    orderId: idText(row.orderId),
    time: row.time,
    side,
    price: decimalText(row.price),
    quantity,
    quoteQuantity: decimalText(row.quoteQty),
    units: sumDecimals(quantity, side === "Buy" ? negate(baseFee) : baseFee),
    multiplier: "1",
    startPosition: null as string | null,
    fee,
    feeCurrency: row.commissionAsset,
    /** Null when the fee is in the base or the quote. A BNB fee carries the hour's BNB/USDT open, an estimate; a missing rate is null, never 0. */
    conversion:
      row.commissionAsset === base || row.commissionAsset === quote
        ? null
        : { source: row.commissionAsset === "BNB" ? "BNBUSDT 1h open" : null, rate: rate === undefined ? null : String(rate) },
    maker: row.isMaker === true,
    gross: null,
  };
};
export type BinanceSpotExecution = ReturnType<typeof spotExecution>;

/** Every row of one symbol in [start, end]: the most recent page, or, when that is full inside the window, ID pages from the window's first fill. */
const spotTrades = async (list: List, symbol: string, start: number, end: number, cut: () => void) => {
  const rows = await list<BinanceSpotTrade>("/api/v3/myTrades", { symbol, limit: String(PAGE_LIMIT) });
  if (rows.length === PAGE_LIMIT && rows.every((row) => (row.time ?? 0) >= start)) {
    let fromId: number | undefined;
    // A time window may span at most 24 hours; with one it returns its oldest fill first.
    for (let day = start; day <= end && fromId === undefined; day += DAY_MS) {
      const [first] = await list<BinanceSpotTrade>("/api/v3/myTrades", { symbol, startTime: String(day), endTime: String(Math.min(end, day + DAY_MS - 1)), limit: "1" });
      fromId = first?.id;
    }
    while (fromId !== undefined) {
      const page = await list<BinanceSpotTrade>("/api/v3/myTrades", { symbol, fromId: String(fromId), limit: String(PAGE_LIMIT) });
      const after = fromId;
      if (page.some((row) => typeof row.id !== "number" || row.id < after)) {
        cut();
        break;
      }
      rows.push(...page);
      fromId = page.length === PAGE_LIMIT && page.every((row) => (row.time ?? 0) <= end) ? Math.max(...page.map((row) => row.id!)) + 1 : undefined;
    }
  }
  return rows.filter((row) => typeof row.time === "number" && row.time >= start && row.time <= end);
};

/**
 * Sets each fill's base balance before it, per UTC day, only when the snapshot before the day plus the day's fills
 * equals the balance at its end (its snapshot, or the balance now for today). A day that does not reconcile moved the
 * base outside these fills (a transfer, another pair, Earn, a dust conversion) and keeps every start unknown.
 */
const proveSpotBalances = (fills: BinanceSpotExecution[], dayEnds: Map<number, SpotBalances>) => {
  const days = new Map<string, BinanceSpotExecution[]>();
  for (const fill of fills) {
    const key = JSON.stringify([fill.asset, dayOf(fill.time)]);
    days.set(key, [...(days.get(key) ?? []), fill]);
  }
  for (const day of days.values()) {
    const { asset, time } = day[0]!;
    const open = dayEnds.get(dayOf(time) - 1);
    const close = dayEnds.get(dayOf(time));
    if (!open || !close) continue;
    const moved = day.map((f) => (f.side === "Buy" ? f.units : negate(f.units)));
    if (sumDecimals(open.get(asset) ?? "0", ...moved) !== sumDecimals(close.get(asset) ?? "0")) continue;
    let balance = sumDecimals(open.get(asset) ?? "0");
    day.forEach((fill, index) => {
      fill.startPosition = balance;
      balance = sumDecimals(balance, moved[index]!);
    });
  }
};

/**
 * KVN fork: every Spot fill against `quote` in [start of from's UTC day, endTime], at most 28 days back, read only.
 * Binance lists fills per symbol only, so the pairs come from base assets held now or at a day's end in the window's
 * daily snapshots. A pair bought and sold out between two snapshots is never found, so the coverage is always partial.
 * A key that cannot read Spot throws BrokerAuthError; `exhausted` is false when a page could not be read to its end.
 */
export async function binanceSpotHistory(
  credentials: Credentials,
  endTime: number,
  target: { mode?: Mode | undefined; fetch?: typeof fetch | undefined; quote: string },
  from = 0,
) {
  const ctx: FetchContext = { fetch: target.fetch ?? fetch, ...(target.mode ? { mode: target.mode } : {}) };
  const { apiKey, apiSecret } = credentials;
  if (!apiKey || !apiSecret) throw new MissingCredentialsError("binance", "Binance connection is missing its API key or secret");
  const floor = dayOf(endTime) * DAY_MS - SPOT_LOOKBACK_MS;
  const startTime = Math.max(dayOf(from) * DAY_MS, floor);
  if (!Number.isSafeInteger(startTime) || startTime > endTime) throw new RangeError("Invalid history window");
  const unlisted = new Set<string>();
  let exhausted = true;
  const cut = () => {
    exhausted = false;
  };
  const { call, list } = futuresClient(ctx, apiKey, apiSecret, unlisted, "spot");
  const denied = async (response: Response) => response.status === 401 || (response.status === 400 && (await errorCode(response)) === -2015);
  const response = await call("/api/v3/account", { omitZeroBalances: "true" });
  if (!response.ok) {
    if (await denied(response)) throw new BrokerAuthError("binance", "This key cannot read Binance Spot");
    rejectBinance("Binance", response);
  }
  const now = totals(((await response.json()) as BinanceAccount).balances);
  // Each day's balance at its last second; today's is the balance now. The testnet has no snapshots.
  const dayEnds = new Map<number, SpotBalances>();
  if (ctx.mode === "live") {
    const snapshot = await call("/sapi/v1/accountSnapshot", { type: "SPOT", startTime: String(startTime - HOUR_MS), endTime: String(endTime), limit: "30" });
    if (!snapshot.ok) {
      if (await denied(snapshot)) throw new BrokerAuthError("binance", "This key cannot read Binance Spot snapshots");
      rejectBinance("Binance", snapshot);
    }
    const { snapshotVos = [] } = (await snapshot.json()) as { snapshotVos?: { updateTime?: number; data?: { balances?: { asset?: string; free?: string; locked?: string }[] } }[] };
    for (const day of snapshotVos) if (typeof day.updateTime === "number") dayEnds.set(dayOf(day.updateTime), totals(day.data?.balances));
  }
  dayEnds.set(dayOf(endTime), now);

  const info = await throttledFetch(ctx, () => `${hostFor("binance", "spot", ctx.mode)}/api/v3/exchangeInfo`);
  if (!info.ok) rejectBinance("Binance", info);
  const { symbols: listed = [] } = (await info.json()) as {
    symbols?: { symbol?: string; baseAsset?: string; quoteAsset?: string; filters?: { filterType?: string; stepSize?: string }[] }[];
  };
  const held = new Set<string>();
  for (const balances of dayEnds.values()) for (const [asset, amount] of balances) if (amount !== "0") held.add(asset);
  const pairs = listed
    .filter((s) => s.symbol && s.quoteAsset === target.quote && s.baseAsset && held.has(s.baseAsset))
    .sort((a, b) => a.symbol!.localeCompare(b.symbol!));

  const rows = new Map<string, BinanceSpotTrade>();
  for (const { symbol } of pairs) {
    for (const row of await spotTrades(list, symbol!, startTime, endTime, cut)) {
      const key = JSON.stringify([row.symbol, row.id]);
      const previous = rows.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(row))
        throw Object.assign(new BrokerRequestError("binance", "Binance returned one fill ID with two records"), { name: "FillConflictError" });
      rows.set(key, row);
    }
  }
  if (unlisted.size) exhausted = false;
  const rates = await fetchBnbHours(ctx, [...rows.values()]);
  const bySymbol = new Map(pairs.map((s) => [s.symbol, s]));
  const fills = [...rows.values()]
    .map((row) => {
      const pair = bySymbol.get(row.symbol)!;
      const step = pair.filters?.find((f) => f.filterType === "LOT_SIZE")?.stepSize ?? "0";
      return spotExecution(row, pair.baseAsset!, target.quote, sumDecimals(decimalText(step)), rates);
    })
    .sort((a, b) => a.time - b.time || a.pair.localeCompare(b.pair) || Number(a.id) - Number(b.id));
  proveSpotBalances(fills, dayEnds);
  return {
    fills,
    /** The symbols read: base assets held now or at a snapshot's day end, against the quote. */
    pairs: pairs.map((s) => s.symbol!),
    floor,
    startTime,
    endTime,
    exhausted,
    coverage: "partial" as "partial" | "empty",
  };
}

const fetchRaw = async (credentials: Credentials, ctx: FetchContext) => {
  const { apiKey, apiSecret } = credentials;
  if (!apiKey || !apiSecret) {
    throw new MissingCredentialsError("binance", "Binance connection is missing its API key or secret");
  }

  const response = await throttledFetch(ctx, () => `${hostFor("binance", "spot", ctx.mode)}/api/v3/account?${signedQuery(apiSecret)}`, {
    headers: { "X-MBX-APIKEY": apiKey },
  });
  if (!response.ok) rejectBinance("Binance", response);
  const account = (await response.json()) as BinanceAccount;

  const usdtPrices: Record<string, number> = {};
  const pricesResponse = await throttledFetch(ctx, () => `${hostFor("binance", "spot", ctx.mode)}/api/v3/ticker/price`);
  if (pricesResponse.ok) {
    const rows = (await pricesResponse.json()) as { symbol: string; price: string }[];
    for (const row of rows) {
      if (!row.symbol.endsWith("USDT")) continue;
      const price = asFiniteNumber(row.price);
      if (price !== undefined) usdtPrices[row.symbol.slice(0, -4)] = price;
    }
  } else if (pricesResponse.status >= 500) {
    // Valuations are best-effort, but surface a hard outage rather than
    // silently returning a portfolio with no values at all.
    throw new BrokerRequestError("binance", `Binance ticker endpoint failed (${pricesResponse.status})`, pricesResponse.status);
  }

  // KVN fork: the futures testnet issues its own keys, so Demo reads futures with the optional futures pair.
  const demoFutures = ctx.mode !== "live" && credentials.futuresApiKey && credentials.futuresApiSecret;
  const futures = demoFutures
    ? await fetchFutures(ctx, credentials.futuresApiKey!, credentials.futuresApiSecret!)
    : await fetchFutures(ctx, apiKey, apiSecret);
  return { raw: { account, usdtPrices, ...(futures ? { futures } : {}) } };
};

export const binance: BrokerAdapter<BinanceRaw> = {
  id: "binance",
  displayName: "Binance",
  credentials: [
    { key: "apiKey", label: "API key", secret: false },
    { key: "apiSecret", label: "API secret", secret: true },
    // KVN fork: Binance's futures testnet keys differ from its spot testnet keys.
    { key: "futuresApiKey", label: "Futures testnet API key (optional, Demo futures only)", secret: false },
    { key: "futuresApiSecret", label: "Futures testnet API secret (optional, Demo futures only)", secret: true },
  ],
  readOnlySetup:
    'Create an API key in Binance with only "Enable Reading" checked — no trading or withdrawal scopes. It reads spot balances, plus USDⓈ-M futures balances, positions and the last three months of fills when the key can read futures.',
  fetchRaw,
  normalize,
};

/** Stable identities across read keys. Demo Futures may use an independent testnet login. */
export async function binanceIdentities(credentials: Credentials, mode: Mode, request: typeof fetch = fetch) {
  const { apiKey, apiSecret, futuresApiKey, futuresApiSecret } = credentials;
  if (!apiKey || !apiSecret || (!!futuresApiKey !== !!futuresApiSecret))
    throw new MissingCredentialsError("binance", "Supply both parts of each Binance key pair");
  const ctx = { fetch: request, mode };
  const spot = await futuresClient(ctx, apiKey, apiSecret, new Set(), "spot").call("/api/v3/account", { omitZeroBalances: "true" });
  if (!spot.ok) rejectBinance("Binance", spot);
  const { uid } = await spot.json() as { uid?: unknown };
  if (!(typeof uid === "string" || Number.isSafeInteger(uid)) || !/^[1-9]\d*$/.test(String(uid)))
    throw new BrokerRequestError("binance", "Unable to verify Binance UID");
  const ids = [`spot:${uid}`];
  if (mode === "demo" && futuresApiKey && futuresApiSecret) {
    const res = await futuresClient(ctx, futuresApiKey, futuresApiSecret).call("/fapi/v2/balance");
    if (!res.ok) rejectBinance("Binance futures", res);
    const rows = await res.json() as { accountAlias?: string }[];
    const alias = rows[0]?.accountAlias;
    if (typeof alias !== "string" || !alias.trim() || !rows.every(row => row.accountAlias === alias))
      throw new BrokerRequestError("binance", "Unable to verify Binance Futures account");
    ids.push(`futures:${alias}`);
  }
  return ids;
}
