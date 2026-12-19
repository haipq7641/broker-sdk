/*
  KVN fork: Hyperliquid's raw /info and WebSocket JSON to plain typed values,
  so no app reads Hyperliquid field names ("szi", "B"/"A", "availableToTrade").
  Numbers come as strings on the wire; every value here is a number.
*/

// biome-ignore lint/suspicious/noExplicitAny: exchange JSON, read field by field
type Raw = Record<string, any>;

export type HyperliquidSide = "buy" | "sell";
export type HyperliquidMarginMode = "isolated" | "cross";
export type HyperliquidBar = { time: number; open: number; high: number; low: number; close: number; volume: number };
/** `size` is signed: negative is short. */
export type HyperliquidPosition = { size: number; entryPrice: number; unrealizedPnl: number; liquidationPrice: number | null };
export type HyperliquidAccount = {
  equity: number;
  /** Unrealized PnL of every perp position, not only the Asset's. */
  unrealizedPnl: number;
  /** Available to Trade: the cash a new order can use. */
  available: number;
  /** The Asset's Position, absent when flat. */
  position?: HyperliquidPosition;
};
export type HyperliquidFill = { coin: string; side: HyperliquidSide; price: number; size: number; oid: number; time: number; fee: number; closedPnl: number };
export type HyperliquidOrderUpdate = { coin: string; oid: number; cloid?: string; status: string; side: HyperliquidSide; price: number; size: number };
/** `activeAssetData`: the Asset's margin mode and leverage, and Available to Trade per side (USDC margin, isolated-correct). */
export type HyperliquidAssetData = { mode: HyperliquidMarginMode; leverage: number; available: { buy: number; sell: number } };
/**
 * What the perp state misses: USDC held in spot and the Asset's Available to Trade. `unified`: a unified or
 * portfolio-margin account (userAbstraction), whose spot USDC already holds the perp margin.
 */
export type HyperliquidAccountExtras = { unified: boolean; spotUsdc: number; available: number };
export type HyperliquidStreamEvent =
  | { type: "candle"; candle: HyperliquidBar } // the forming candle as the stream last saw it
  | { type: "mark"; price: number }
  | { type: "account"; account: HyperliquidAccount } // perp state only: add the extras with withAccountExtras
  | { type: "order"; order: HyperliquidOrderUpdate }
  | { type: "fill"; fill: HyperliquidFill }
  | { type: "error"; message: string }; // the `error` channel's text, e.g. too many connections or users per IP

const side = (s: string): HyperliquidSide => (s === "B" ? "buy" : "sell");

/** The stream subscriptions one Asset's Bot needs: its candles and mark, and the user's account, orders and fills. */
export const hyperliquidSubscriptions = ({ coin, interval, user }: { coin: string; interval: string; user: string }) => [
  { type: "candle", coin, interval },
  { type: "activeAssetCtx", coin },
  { type: "clearinghouseState", user },
  { type: "orderUpdates", user },
  { type: "userFills", user },
];

/** One `candleSnapshot` row or `candle` message to a bar. */
export const parseHyperliquidBar = (k: Raw): HyperliquidBar => ({ time: k.t, open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v });

/** `clearinghouseState` (perps) to equity, withdrawable and the Position of `coin`. */
export function parseHyperliquidAccount(state: Raw, coin: string): HyperliquidAccount {
  const positions = ((state.assetPositions as Raw[] | undefined) ?? []).map((a) => a.position ?? {});
  const p = positions.find((position) => position.coin === coin);
  return {
    equity: Number(state.marginSummary?.accountValue ?? 0),
    unrealizedPnl: positions.reduce((sum, position) => sum + Number(position.unrealizedPnl ?? 0), 0),
    available: Number(state.withdrawable ?? 0),
    ...(p && Number(p.szi) !== 0 && {
      position: { size: Number(p.szi), entryPrice: Number(p.entryPx), unrealizedPnl: Number(p.unrealizedPnl), liquidationPrice: p.liquidationPx == null ? null : Number(p.liquidationPx) },
    }),
  };
}

/** `activeAssetData` to the Asset's margin mode, leverage and Available to Trade per side. */
export const parseHyperliquidAssetData = (d: Raw): HyperliquidAssetData => ({
  mode: d.leverage?.type === "cross" ? "cross" : "isolated",
  leverage: Number(d.leverage?.value),
  available: { buy: Number(d.availableToTrade?.[0] ?? 0), sell: Number(d.availableToTrade?.[1] ?? 0) },
});

/**
 * `spotClearinghouseState`, `activeAssetData` and `userAbstraction` to what the perp state misses. Available is the
 * smaller side: the larger one also counts closing the open Position.
 */
export const parseHyperliquidAccountExtras = (spot: Raw, assetData: Raw, abstraction?: unknown): HyperliquidAccountExtras => ({
  unified: abstraction === "unifiedAccount" || abstraction === "portfolioMargin",
  spotUsdc: Number((spot.balances as Raw[] | undefined)?.find((b) => b.coin === "USDC")?.total ?? 0),
  available: Math.min(...Object.values(parseHyperliquidAssetData(assetData).available)),
});

/**
 * The perp account with spot USDC and the Asset's Available to Trade. A standard account keeps perp and spot apart, so
 * equity is both; on a unified account the perp margin sits inside spot USDC (as its hold), so only the PnL is added.
 */
export const withAccountExtras = (a: HyperliquidAccount, x: HyperliquidAccountExtras): HyperliquidAccount => ({
  ...a,
  equity: (x.unified ? a.unrealizedPnl : a.equity) + x.spotUsdc,
  available: x.available,
});

/** One `userFills` / `userFillsByTime` row. */
export const parseHyperliquidFill = (f: Raw): HyperliquidFill => ({
  coin: f.coin,
  side: side(f.side),
  price: Number(f.px),
  size: Number(f.sz),
  oid: f.oid,
  time: f.time,
  fee: Number(f.fee),
  closedPnl: Number(f.closedPnl),
});

/** One stream message to the events it carries for `coin` only, and an `error` channel message to an error event; snapshots and other channels carry none. */
export function parseHyperliquidMessage(msg: Raw, coin: string): HyperliquidStreamEvent[] {
  const d = msg.data;
  switch (msg.channel) {
    case "error":
      return [{ type: "error", message: typeof d === "string" ? d : JSON.stringify(d) }];
    case "candle":
      return d.s === coin ? [{ type: "candle", candle: parseHyperliquidBar(d) }] : [];
    case "activeAssetCtx":
      return d.coin === coin && d.ctx?.markPx ? [{ type: "mark", price: Number(d.ctx.markPx) }] : [];
    case "clearinghouseState":
      return [{ type: "account", account: parseHyperliquidAccount(d.clearinghouseState ?? d, coin) }];
    case "orderUpdates":
      return (d as Raw[])
        .filter((u) => u.order?.coin === coin)
        .map(({ order: o, status }) => ({
          type: "order" as const,
          order: { coin, oid: o.oid, ...(o.cloid && { cloid: o.cloid }), status, side: side(o.side), price: Number(o.limitPx), size: Number(o.sz) },
        }));
    case "userFills":
      if (d.isSnapshot) return [];
      return (d.fills as Raw[]).filter((f) => f.coin === coin).map((f) => ({ type: "fill" as const, fill: parseHyperliquidFill(f) }));
    default:
      return [];
  }
}
