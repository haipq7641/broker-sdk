import { listDnseSubaccounts } from "./adapters/dnse.js";
import { createDnseClient, DnseHttpError, type DnseCredentials } from "./dnse.js";
import type { Mode } from "./modes.js";

/** One loan package a subaccount may trade a symbol with. DNSE's cash package has initialRate 1. */
export type DnseLoanPackage = {
  id: number;
  name: string;
  kind: "cash" | "margin";
  initialRate: number;
  interestRate: number;
};
/** Buying and selling power (in shares) for one package and price. */
export type DnsePpse = { qmaxBuy: number; qmaxSell: number; price: number; pp0Buy?: number };
/** Trading limits of one listing. Prices are whole VND: DNSE reports them in thousand VND and the SDK scales them. */
export type DnseSecdef = {
  symbol: string;
  marketId: string;
  securityGroupId: string;
  boardId: string;
  basicVnd: number;
  ceilingVnd: number;
  floorVnd: number;
  securityStatus: "HALT" | "NO_HALT";
  sanctionStatus?: string;
};
/** DNSE's trading session id: 10 ATO, 30 ATC, 40 continuous, 80 halted, 99 closed. */
export type DnseTradingSession = { id: string; eventId?: string; time?: string };

const SYMBOL = /^[A-Z0-9]{1,16}$/;
// DNSE quotes stock secdef prices in thousand VND. Nothing is listed above 10,000 thousand VND, so a larger number is already VND.
const MAX_THOUSAND_VND = 10_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseLoanPackages(value: unknown, symbol: string): DnseLoanPackage[] {
  const invalid = () => new Error("Invalid DNSE loan package response");
  // Sandbox does not repeat what was asked; an answer that does must be about this symbol.
  if (!isRecord(value) || (value.symbol !== undefined && value.symbol !== symbol) ||
      (value.marketType !== undefined && value.marketType !== "STOCK") || !Array.isArray(value.loanPackages)) {
    throw invalid();
  }
  const seen = new Set<number>();
  const packages = value.loanPackages.map((row: unknown): DnseLoanPackage => {
    if (!isRecord(row) || !isCount(row.id) || row.id < 1 || seen.has(row.id) || typeof row.name !== "string" ||
        !isAmount(row.initialRate) || !isAmount(row.interestRate)) {
      throw invalid();
    }
    seen.add(row.id);
    return {
      id: row.id, name: row.name, kind: row.initialRate === 1 ? "cash" : "margin",
      initialRate: row.initialRate, interestRate: row.interestRate,
    };
  });
  return packages.sort((a, b) => Number(b.kind === "cash") - Number(a.kind === "cash") || a.id - b.id);
}

function parsePpse(value: unknown): DnsePpse {
  if (!isRecord(value) || !isCount(value.qmaxBuy) || !isCount(value.qmaxSell) || !isAmount(value.price) ||
      (value.pp0Buy !== undefined && !isAmount(value.pp0Buy))) {
    throw new Error("Invalid DNSE PPSE response");
  }
  return {
    qmaxBuy: value.qmaxBuy, qmaxSell: value.qmaxSell, price: value.price,
    ...(value.pp0Buy === undefined ? {} : { pp0Buy: value.pp0Buy }),
  };
}

function thousandToVnd(value: unknown): number {
  if (!isAmount(value) || value <= 0) throw new Error("Invalid DNSE secdef response");
  if (value > MAX_THOUSAND_VND) throw new Error("DNSE secdef price is not in thousand VND");
  const vnd = Math.round(value * 1000);
  if (Math.abs(value * 1000 - vnd) > 1e-6) throw new Error("Invalid DNSE secdef response");
  return vnd;
}

function parseSecdef(value: unknown, symbol: string): DnseSecdef[] {
  if (!Array.isArray(value)) throw new Error("Invalid DNSE secdef response");
  return value.flatMap((row: unknown): DnseSecdef[] => {
    if (!isRecord(row)) throw new Error("Invalid DNSE secdef response");
    if (row.symbol !== symbol || row.boardId !== "G1") return [];
    const { marketId, securityGroupId, securityStatus, symbolTradingSanctionStatusCode: sanction } = row;
    const basicVnd = thousandToVnd(row.basicPrice);
    const ceilingVnd = thousandToVnd(row.ceilingPrice);
    const floorVnd = thousandToVnd(row.floorPrice);
    if (typeof marketId !== "string" || typeof securityGroupId !== "string" ||
        (securityStatus !== "HALT" && securityStatus !== "NO_HALT") ||
        (sanction !== undefined && typeof sanction !== "string") ||
        !(floorVnd <= basicVnd && basicVnd <= ceilingVnd)) {
      throw new Error("Invalid DNSE secdef response");
    }
    return [{
      symbol, marketId, securityGroupId, boardId: "G1", basicVnd, ceilingVnd, floorVnd, securityStatus,
      ...(sanction === undefined ? {} : { sanctionStatus: sanction }),
    }];
  });
}

function parseTradingSession(value: unknown): DnseTradingSession {
  if (!isRecord(value) || !Array.isArray(value.tradingSessions)) throw new Error("Invalid DNSE trading session response");
  const rows = value.tradingSessions.filter(
    (row: unknown) => isRecord(row) && row.boardId === "G1" && row.tscProdGrpId === "STO",
  );
  if (rows.length !== 1) throw new Error("DNSE reported no HOSE round-lot trading session");
  const row: Record<string, unknown> = rows[0];
  if (typeof row.tradingSessionId !== "string" || !row.tradingSessionId ||
      (row.eventId !== undefined && typeof row.eventId !== "string") ||
      (row.time !== undefined && typeof row.time !== "string")) {
    throw new Error("Invalid DNSE trading session response");
  }
  return {
    id: row.tradingSessionId,
    ...(row.eventId === undefined ? {} : { eventId: row.eventId }),
    ...(row.time === undefined ? {} : { time: row.time }),
  };
}

function explain(error: unknown, what: string): never {
  if (error instanceof DnseHttpError) {
    throw new Error([401, 403].includes(error.status)
      ? "DNSE Sandbox rejected the API key or secret"
      : `DNSE Sandbox could not read ${what} (HTTP ${error.status})`);
  }
  throw error;
}

export type DnsePreflightOptions = {
  credentials: DnseCredentials;
  /** The subaccount number, kept as a string to preserve leading zeros. */
  accountNo: string;
  /** Only "demo" (Sandbox) reads are available; "live" rejects every read before any request. */
  mode?: Mode;
  fetch?: typeof globalThis.fetch;
};

/**
 * Typed reads for checking a HOSE `STOCK`/`NORMAL`/`LO` order against one subaccount, on DNSE Sandbox.
 * Scoped reads first prove the subaccount belongs to the credentials. Prices are whole VND.
 */
export function connectDnsePreflight(options: DnsePreflightOptions) {
  const { credentials, accountNo } = options;
  if (!/^\d+$/.test(accountNo)) throw new Error("Invalid DNSE subaccount number");
  const mode = options.mode ?? "demo";
  let client: ReturnType<typeof createDnseClient> | undefined;
  const demo = () => {
    if (mode !== "demo") throw new Error("DNSE Accounts require Demo (Sandbox)");
    if (!credentials.apiKey || !credentials.apiSecret) throw new Error("DNSE Sandbox API key and secret are required");
    return (client ??= createDnseClient({ ...credentials, mode, ...(options.fetch ? { fetch: options.fetch } : {}) }));
  };
  const symbolOf = (symbol: string) => {
    if (!SYMBOL.test(symbol)) throw new Error("Invalid DNSE symbol");
    return symbol;
  };
  let owned: Promise<void> | undefined;
  const ownSubaccount = () =>
    (owned ??= listDnseSubaccounts(credentials, mode, options.fetch).then((ids) => {
      if (!ids.includes(accountNo)) throw new Error("DNSE subaccount is unavailable for this Account");
    }));

  return {
    async loanPackages(symbol: string): Promise<DnseLoanPackage[]> {
      const client = demo();
      symbolOf(symbol);
      await ownSubaccount();
      return client.request({
        method: "GET", path: `/accounts/${accountNo}/loan-packages`,
        query: { marketType: "STOCK", symbol }, parse: (value) => parseLoanPackages(value, symbol),
      }).catch((error) => explain(error, `loan packages of ${symbol}`));
    },
    async ppse(query: { symbol: string; loanPackageId: number; price: number }): Promise<DnsePpse> {
      const client = demo();
      const { symbol, loanPackageId, price } = query;
      symbolOf(symbol);
      if (!Number.isSafeInteger(loanPackageId) || loanPackageId < 1 || !Number.isSafeInteger(price) || price < 1) {
        throw new Error("Invalid DNSE PPSE query");
      }
      await ownSubaccount();
      return client.request({
        method: "GET", path: `/accounts/${accountNo}/ppse`,
        query: { marketType: "STOCK", symbol, loanPackageId, price }, parse: parsePpse,
      }).catch((error) => explain(error, `buying power of ${symbol}`));
    },
    /** Rows of this symbol on the round-lot board; a symbol listed on another exchange comes back with its own `marketId`. */
    async secdef(symbol: string): Promise<DnseSecdef[]> {
      const client = demo();
      symbolOf(symbol);
      return client.request({
        method: "GET", path: `/price/${symbol}/secdef`, query: { boardId: "G1" },
        parse: (value) => parseSecdef(value, symbol),
      }).catch((error) => explain(error, `trading limits of ${symbol}`));
    },
    async tradingSession(): Promise<DnseTradingSession> {
      return demo().request({
        method: "GET", path: "/market/trading-session", query: { boardId: "G1", tscProdGrpId: "STO" },
        parse: parseTradingSession,
      }).catch((error) => explain(error, "the HOSE trading session"));
    },
  };
}

export type DnsePreflightReads = ReturnType<typeof connectDnsePreflight>;
