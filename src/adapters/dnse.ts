import { createDnseClient, DnseHttpError } from "../dnse.js";
import type { Mode } from "../modes.js";
import type { Account, Position } from "../schema.js";
import type { BrokerAdapter, Credentials } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSubaccounts(value: unknown): string[] {
  if (!isRecord(value) || !Array.isArray(value.accounts)) {
    throw new Error("Invalid DNSE subaccount response");
  }
  const ids = value.accounts.map((account: unknown) => {
    if (!isRecord(account) || typeof account.id !== "string" || !/^\d+$/.test(account.id)) {
      throw new Error("Invalid DNSE subaccount number");
    }
    return account.id;
  });
  return [...new Set(ids)];
}

const isAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function parseBalance(value: unknown) {
  const stock = isRecord(value) && value.stock;
  if (!isRecord(stock) || !isAmount(stock.totalCash) ||
      !isAmount(stock.availableCash) || !isAmount(stock.totalDebt)) {
    throw new Error("Invalid DNSE stock balance response");
  }
  return { totalCash: stock.totalCash, availableCash: stock.availableCash, totalDebt: stock.totalDebt };
}

/** The OpenAPI's `positions` with side NB or NS, or Sandbox's `deals` with BUY or SELL, null when nothing is held. */
function parsePositions(value: unknown, accountNo: string) {
  const rows = isRecord(value) ? value.positions ?? (value.deals === null ? [] : value.deals) : undefined;
  if (!Array.isArray(rows)) throw new Error("Invalid DNSE stock positions response");
  return rows.map((row: unknown) => {
    if (!isRecord(row) || row.accountNo !== accountNo ||
        (row.marketType !== undefined && row.marketType !== "STOCK") ||
        typeof row.symbol !== "string" || !row.symbol ||
        !isAmount(row.openQuantity) || !Number.isSafeInteger(row.openQuantity) || row.openQuantity < 0 ||
        !isAmount(row.costPrice) || !isAmount(row.marketPrice) ||
        typeof row.side !== "string" || !["NB", "NS", "BUY", "SELL"].includes(row.side)) {
      throw new Error("Invalid DNSE stock position");
    }
    const id = typeof row.id === "string" && /^\d+$/.test(row.id) ? row.id :
      typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id >= 0 ? String(row.id) : undefined;
    return {
      id, symbol: row.symbol, short: row.side === "NS" || row.side === "SELL",
      openQuantity: row.openQuantity, costPrice: row.costPrice, marketPrice: row.marketPrice,
    };
  });
}

function demoClient(credentials: Credentials, mode: Mode = "demo", fetch?: typeof globalThis.fetch) {
  if (mode !== "demo") throw new Error("DNSE Accounts require Demo (Sandbox)");
  const { apiKey, apiSecret } = credentials;
  if (!apiKey || !apiSecret) throw new Error("DNSE Sandbox API key and secret are required");
  return createDnseClient({ apiKey, apiSecret, mode, fetch: fetch ?? globalThis.fetch });
}

async function readSubaccounts(client: ReturnType<typeof demoClient>): Promise<string[]> {
  try {
    const ids = await client.request({ method: "GET", path: "/accounts", parse: parseSubaccounts });
    if (!ids.length) throw new Error("DNSE Sandbox has no subaccounts for these credentials");
    return ids;
  } catch (error) {
    if (error instanceof DnseHttpError && [401, 403].includes(error.status)) {
      throw new Error("DNSE Sandbox rejected the API key or secret");
    }
    throw error;
  }
}

/** Only the subaccount numbers associated with these Sandbox credentials. */
export function listDnseSubaccounts(credentials: Credentials, mode?: Mode, fetch?: typeof globalThis.fetch) {
  return readSubaccounts(demoClient(credentials, mode, fetch));
}

type DnseRaw = {
  id: string;
  balance: ReturnType<typeof parseBalance>;
  positions: ReturnType<typeof parsePositions>;
}[];

export const dnse: BrokerAdapter<DnseRaw> = {
  id: "dnse",
  displayName: "DNSE",
  credentials: [
    { key: "apiKey", label: "API Key", secret: false },
    { key: "apiSecret", label: "API Secret", secret: true },
  ],
  readOnlySetup: "Use the LightSpeed API credentials issued for DNSE Demo (Sandbox).",
  async fetchRaw(credentials, ctx) {
    const client = demoClient(credentials, ctx.mode, ctx.fetch);
    const ids = await readSubaccounts(client);
    const { accountNo } = credentials;
    if (accountNo !== undefined && !ids.includes(accountNo)) {
      throw new Error("DNSE subaccount is unavailable for this Account");
    }
    const raw = await Promise.all((accountNo === undefined ? ids : [accountNo]).map(async (id) => {
      const [balance, positions] = await Promise.all([
        client.request({ method: "GET", path: `/accounts/${id}/balances`, parse: parseBalance }),
        client.request({
          method: "GET", path: `/accounts/${id}/positions`,
          query: { marketType: "STOCK" }, parse: (value) => parsePositions(value, id),
        }),
      ]);
      return { id, balance, positions };
    }));
    return { raw };
  },
  normalize(raw): Account[] {
    return raw.map(({ id, balance, positions: rows }) => {
      const positions = rows.filter((row) => row.openQuantity > 0).map((row): Position & { marketValue: number } => {
        const quantity = row.short ? -row.openQuantity : row.openQuantity;
        return {
          ...(row.id === undefined ? {} : { id: row.id }),
          symbol: row.symbol,
          quantity,
          marketValue: quantity * row.marketPrice,
          averageEntryPrice: row.costPrice,
          assetClass: "equity",
        };
      });
      // The stock balance reports cash and debt. Stock valuations come from open quantities and VND prices.
      const equity = positions.reduce((total, position) => total + position.marketValue, balance.totalCash - balance.totalDebt);
      return {
        id, name: id, currency: "VND", environment: "paper", equity,
        balance: balance.totalCash, cash: balance.availableCash, positions, trades: [],
      };
    });
  },
};
