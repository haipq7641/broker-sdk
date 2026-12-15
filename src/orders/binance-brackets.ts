import { asFiniteNumber } from "../adapters/http.js";
import { BrokerError } from "../errors.js";
import { hostFor } from "../modes.js";
import { binanceSignedCall, type BinanceTradingOptions } from "./binance.js";

/** One notional bracket: the maintenance margin is notional × maintenanceMarginRate − maintenanceAmount. */
export type LeverageBracket = {
  notionalFloor: number;
  notionalCap: number;
  /** A fraction: 0.004 is 0.4%. */
  maintenanceMarginRate: number;
  maintenanceAmount: number;
  maxLeverage: number;
};

type Row = { initialLeverage?: number; notionalFloor?: number; notionalCap?: number; maintMarginRatio?: number; cum?: number };
type Answer = { symbol?: string; notionalCoef?: number | string; brackets?: Row[] } | null;

/**
 * KVN fork: the notional brackets a production key's account has on one USDⓈ-M
 * contract, ascending. A single signed GET outside the trading connection, so
 * it can place no order and needs no acknowledgement. Live only: the testnet's
 * brackets are not those of the production contracts.
 */
export const leverageBrackets = async (
  credentials: BinanceTradingOptions["credentials"],
  symbol: string,
  options: { fetch?: typeof globalThis.fetch } = {},
): Promise<LeverageBracket[]> => {
  const call = binanceSignedCall({
    apiKey: credentials.apiKey.trim(),
    apiSecret: credentials.apiSecret.trim(),
    host: hostFor("binance", "futures", "live"),
    mode: "live",
    fetch: options.fetch,
  });
  // Binance answers one symbol as an array, or as a bare object for some accounts.
  const answer = await call<Answer[] | Answer>("GET", "/fapi/v1/leverageBracket", { symbol });
  const found = (Array.isArray(answer) ? answer : [answer]).find((b) => b?.symbol === symbol);
  if (!found?.brackets?.length) throw new BrokerError("binance", `Binance returned no leverage brackets for ${symbol}`);
  // Undocumented whether the bounds and cum include it: https://developers.binance.com/docs/derivatives/usds-margined-futures/account/rest-api/Notional-and-Leverage-Brackets
  if (found.notionalCoef !== undefined && Number(found.notionalCoef) !== 1) {
    throw new BrokerError(
      "binance",
      `Binance adjusted this account's ${symbol} brackets (notionalCoef ${found.notionalCoef}) and does not document whether the bounds it returns include that, so they cannot be used`,
    );
  }
  return found.brackets
    .map((row) => {
      const notionalFloor = asFiniteNumber(row.notionalFloor);
      const notionalCap = asFiniteNumber(row.notionalCap);
      const maintenanceMarginRate = asFiniteNumber(row.maintMarginRatio);
      const maintenanceAmount = asFiniteNumber(row.cum);
      const maxLeverage = asFiniteNumber(row.initialLeverage);
      if (
        notionalFloor === undefined ||
        notionalCap === undefined ||
        maintenanceMarginRate === undefined ||
        maintenanceAmount === undefined ||
        maxLeverage === undefined
      )
        throw new BrokerError("binance", `Binance's leverage brackets for ${symbol} have an unexpected shape`);
      return { notionalFloor, notionalCap, maintenanceMarginRate, maintenanceAmount, maxLeverage };
    })
    .sort((a, b) => a.notionalFloor - b.notionalFloor);
};
