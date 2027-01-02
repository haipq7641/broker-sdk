import { MissingCredentialsError } from "../errors.js";
import type { Account, Position, Trade } from "../schema.js";
import { hyperliquidInfo } from "../hyperliquid-reads.js";
import { asFiniteNumber } from "./http.js";
import type { BrokerAdapter, Credentials, FetchContext } from "./types.js";

/*
  Hyperliquid, read-only via the user's public wallet address — no API key
  at all. The exchange's public info endpoint serves balances, positions,
  and fills for any address (POST /info with clearinghouseState /
  spotClearinghouseState / userFills, per the official SDK), so the
  connection holds nothing that could ever trade or move funds. Perps and
  spot come back as two accounts.
*/

const WALLET_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

type HlMarginSummary = { accountValue?: string };
type HlClearinghouseState = {
  marginSummary?: HlMarginSummary;
  /** KVN fork: what the account can still trade or withdraw with. */
  withdrawable?: string;
  /** KVN fork: liquidationPx is null when the position has no liquidation price. */
  assetPositions?: {
    position?: { coin?: string; szi?: string; positionValue?: string; entryPx?: string; liquidationPx?: string | null; leverage?: { type?: string; value?: number } };
  }[];
};
type HlSpotState = {
  balances?: { coin?: string; token?: number; total?: string; hold?: string; entryNtl?: string }[];
  /** [token index, amount] pairs; token 0 is USDC. */
  tokenToAvailableAfterMaintenance?: [number, string][];
};
type HlFill = {
  coin?: string;
  px?: string;
  sz?: string;
  side?: string;
  time?: number;
  fee?: string;
  oid?: number;
};

export type HyperliquidRaw = {
  /** Lowercased 0x wallet address the states belong to. */
  address: string;
  /** KVN fork: userAbstraction, e.g. "unifiedAccount", where perps margin comes from the spot balances. */
  abstraction?: string;
  perps: HlClearinghouseState;
  spot: HlSpotState;
  fills: HlFill[];
};

/** Pure mapper from Hyperliquid fills ("B" bids buy, "A" asks sell) to trades. */
export const parseHyperliquidFills = (fills: HlFill[]): Trade[] => {
  const trades: Trade[] = [];
  for (const fill of fills) {
    const side = fill.side === "B" ? "buy" : fill.side === "A" ? "sell" : null;
    const quantity = Math.abs(asFiniteNumber(fill.sz) ?? 0);
    const price = asFiniteNumber(fill.px) ?? 0;
    if (!fill.coin || !side || quantity <= 0 || price <= 0) continue;
    const fee = Math.abs(asFiniteNumber(fill.fee) ?? 0);
    trades.push({
      symbol: fill.coin,
      side,
      quantity,
      price,
      ...(fee > 0 ? { fee } : {}),
      ...(fill.time ? { executedAt: new Date(fill.time).toISOString() } : {}),
      // KVN fork: the same "COIN:oid" composite as the trading connection's Order.id.
      ...(fill.oid !== undefined ? { orderId: `${fill.coin}:${fill.oid}` } : {}),
    });
  }
  return trades;
};

const normalize = (raw: HyperliquidRaw): Account[] => {
  const address = raw.address.toLowerCase();

  const perpsPositions: Position[] = [];
  for (const entry of raw.perps.assetPositions ?? []) {
    const position = entry.position;
    const quantity = asFiniteNumber(position?.szi);
    if (!position?.coin || quantity === undefined || quantity === 0) continue;
    const marketValue = asFiniteNumber(position.positionValue);
    // KVN fork: Hyperliquid reports the entry price as entryPx.
    const averageEntryPrice = asFiniteNumber(position.entryPx);
    const liquidationPrice = asFiniteNumber(position.liquidationPx);
    const leverage = asFiniteNumber(position.leverage?.value);
    const marginMode = position.leverage?.type;
    // Perp positions are perpetual futures, whatever the underlying coin.
    perpsPositions.push({
      symbol: position.coin,
      quantity,
      ...(marketValue !== undefined ? { marketValue } : {}),
      ...(averageEntryPrice !== undefined ? { averageEntryPrice } : {}),
      assetClass: "futures",
      ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
      ...(leverage ? { leverage } : {}),
      ...(marginMode === "cross" || marginMode === "isolated" ? { marginMode } : {}),
    });
  }

  const spotPositions: Position[] = [];
  let spotEquity = 0;
  let spotCash: number | undefined;
  for (const balance of raw.spot.balances ?? []) {
    const quantity = asFiniteNumber(balance.total);
    if (!balance.coin || quantity === undefined || quantity === 0) continue;
    // Stables are worth face value; other coins only report entry notional.
    const marketValue =
      balance.coin === "USDC" || balance.coin === "USDT" ? quantity : asFiniteNumber(balance.entryNtl);
    if (marketValue !== undefined) spotEquity += marketValue;
    // KVN fork: spot pairs quote in USDC; what an open order holds is not free.
    if (balance.coin === "USDC") spotCash = quantity - (asFiniteNumber(balance.hold) ?? 0);
    spotPositions.push({
      symbol: balance.coin,
      quantity,
      ...(marketValue !== undefined ? { marketValue } : {}),
      assetClass: "crypto",
    });
  }

  // KVN fork: unified and portfolio-margin accounts trade perps against spot USDC, not the perps withdrawable.
  const unified = raw.abstraction === "unifiedAccount" || raw.abstraction === "portfolioMargin";
  const spotUsdcAvailable = raw.spot.tokenToAvailableAfterMaintenance?.find(([token]) => token === 0)?.[1];
  const perpsCash = unified
    ? (asFiniteNumber(spotUsdcAvailable) ?? spotCash)
    : asFiniteNumber(raw.perps.withdrawable);
  const shortAddress = `${address.slice(0, 6)}…${address.slice(-4)}`;
  const accounts: Account[] = [
    {
      id: `${address}-perps`,
      name: `Hyperliquid Perps ${shortAddress}`,
      currency: "USD",
      equity: asFiniteNumber(raw.perps.marginSummary?.accountValue) ?? 0,
      ...(perpsCash === undefined ? {} : { cash: perpsCash }),
      ...(unified && spotPositions.length > 0 ? { cashSharedWith: `${address}-spot` } : {}),
      positions: perpsPositions,
      trades: parseHyperliquidFills(Array.isArray(raw.fills) ? raw.fills : []),
    },
  ];
  if (spotPositions.length > 0) {
    accounts.push({
      id: `${address}-spot`,
      name: `Hyperliquid Spot ${shortAddress}`,
      currency: "USD",
      equity: spotEquity,
      ...(spotCash === undefined ? {} : { cash: spotCash, cashCurrency: "USDC" }),
      positions: spotPositions,
      trades: [],
    });
  }

  return accounts;
};

const fetchRaw = async (credentials: Credentials, ctx: FetchContext) => {
  const { walletAddress } = credentials;
  if (!walletAddress || !WALLET_ADDRESS_PATTERN.test(walletAddress)) {
    throw new MissingCredentialsError("hyperliquid", "Hyperliquid connection needs a 0x wallet address");
  }
  const address = walletAddress.toLowerCase();

  const info = <T>(body: Record<string, string>) => hyperliquidInfo<T>(body, ctx);

  const [perps, spot, fills, abstraction] = await Promise.all([
    info<HlClearinghouseState>({ type: "clearinghouseState", user: address }),
    info<HlSpotState>({ type: "spotClearinghouseState", user: address }),
    info<HlFill[]>({ type: "userFills", user: address }),
    // KVN fork: without the account mode, perps cash falls back to the withdrawable.
    info<unknown>({ type: "userAbstraction", user: address }).catch(() => undefined),
  ]);

  return {
    raw: { address, ...(typeof abstraction === "string" ? { abstraction } : {}), perps, spot, fills },
  };
};

export const hyperliquid: BrokerAdapter<HyperliquidRaw> = {
  id: "hyperliquid",
  displayName: "Hyperliquid",
  credentials: [
    { key: "walletAddress", label: "Wallet address (0x…)", secret: false },
    // KVN fork: only order placement (@luxalgo/broker-sdk/orders) uses it; the read side never does.
    { key: "apiWalletKey", label: "API Wallet private key (optional, only to place orders)", secret: true },
  ],
  readOnlySetup:
    "No API key at all — the public info endpoint serves any wallet address, so the connection holds nothing that could ever trade or move funds.",
  fetchRaw,
  normalize,
};
