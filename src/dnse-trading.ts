import { listDnseSubaccounts } from "./adapters/dnse.js";
import { createDnseClient, DnseHttpError, type DnseCredentials } from "./dnse.js";
import type { Mode } from "./modes.js";

// DNSE LightSpeed on Sandbox: the OTP session and the HOSE `STOCK` / `NORMAL` / `LO` order lifecycle over REST, contract 2026-07-23.
// Nothing here retries a request: a send whose result is unknown is the caller's to reconcile, never to repeat.

export type DnseOtpType = "email_otp" | "smart_otp";

/** What KVN tells apart. `pending` is DNSE's Pending/PendingNew (waiting to be sent to the exchange), `open` is New (resting at the exchange). */
export type DnseOrderStatus =
  | "pending" | "open" | "partially_filled" | "pending_replace" | "pending_cancel"
  | "filled" | "canceled" | "expired" | "done_for_day" | "rejected" | "unknown";

const STATUSES: Record<string, DnseOrderStatus> = {
  Pending: "pending", PendingNew: "pending", New: "open", PartiallyFilled: "partially_filled",
  PendingReplace: "pending_replace", PendingCancel: "pending_cancel", Filled: "filled",
  Canceled: "canceled", Cancelled: "canceled", Expired: "expired", DoneForDay: "done_for_day", Rejected: "rejected",
};
/** DNSE's own status name as a KVN status; a name this contract does not list is `unknown`, never guessed. */
export const dnseOrderStatus = (raw: string): DnseOrderStatus => STATUSES[raw] ?? "unknown";
const FINAL: DnseOrderStatus[] = ["filled", "canceled", "expired", "done_for_day", "rejected"];
/** No more events are expected for an order in a final status. */
export const dnseOrderIsFinal = (status: DnseOrderStatus) => FINAL.includes(status);

/** One stock order of one subaccount. `id` is always a string, the same one in the order book, its detail, its history and the place reply. */
export type DnseOrder = {
  id: string;
  accountNo: string;
  symbol: string;
  side: "NB" | "NS";
  orderType: string;
  /** Whole VND. */
  price: number;
  quantity: number;
  loanPackageId?: number;
  status: DnseOrderStatus;
  /** DNSE's status name as reported. */
  rawStatus: string;
  filledQuantity?: number;
  leaveQuantity?: number;
  canceledQuantity?: number;
  averagePrice?: number;
  transDate?: string;
  createdAt?: string;
  modifiedAt?: string;
  /** Why DNSE rejected it; only the order detail carries it. */
  error?: string;
};

/**
 * One fill of a stock order, read from its execution report. `id` is `<accountNo>:<transDate>_<orderId>#<filled total after it>`:
 * DNSE gives fills no id of their own, and an order's filled total only rises. Quantity in shares, price in whole VND.
 */
export type DnseFill = {
  id: string;
  orderId: string;
  accountNo: string;
  symbol: string;
  side: "NB" | "NS";
  quantity: number;
  price: number;
  /** The report's modifiedDate (ISO, UTC). */
  time: string;
  /** As DNSE reports them: rates of the order, not the fee or tax charged on this fill. */
  feeRate?: number;
  taxRate?: number;
};

/** The only order this module sends: a HOSE limit order in whole VND, `STOCK` / `NORMAL`. */
export type DnseOrderInput = {
  symbol: string;
  side: "NB" | "NS";
  orderType: "LO";
  price: number;
  quantity: number;
  loanPackageId: number;
};

/**
 * An order request went out and DNSE's answer is unknown: it may or may not hold the order. Read the order book before deciding anything,
 * and never send the same request again on its own. `reason`: timeout, dropped connection, a 5xx/408, or a 2xx reply that did not decode.
 */
export class DnseUnknownResultError extends Error {
  constructor(readonly reason: "timeout" | "network" | "server" | "response") {
    super(`DNSE did not confirm the order (${reason})`);
    this.name = "DnseUnknownResultError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isPositiveInt = (value: unknown): value is number => isCount(value) && value > 0;
const SYMBOL = /^[A-Z0-9]{1,16}$/;

/** Ids are numbers in the book and detail, strings in the place reply, and `YYYYMMDD_<id>` in history (the date is the order's transDate). */
export function orderId(id: unknown, transDate: unknown): string | undefined {
  if (typeof id === "number") return isCount(id) ? String(id) : undefined;
  if (typeof id !== "string") return undefined;
  const dated = /^(\d{8})_(\d+)$/.exec(id);
  if (dated && typeof transDate === "string" && transDate.replaceAll("-", "") === dated[1]) return dated[2];
  return /^[\w-]{1,64}$/.test(id) ? id : undefined;
}

type Options = {
  credentials: DnseCredentials;
  /** Only "demo" (Sandbox) is available; "live" rejects every call before any request. */
  mode?: Mode;
  fetch?: typeof globalThis.fetch;
};

function demoClient({ credentials, mode = "demo", fetch }: Options) {
  if (mode !== "demo") throw new Error("DNSE Accounts require Demo (Sandbox)");
  if (!credentials.apiKey || !credentials.apiSecret) throw new Error("DNSE Sandbox API key and secret are required");
  return createDnseClient({ ...credentials, mode, ...(fetch ? { fetch } : {}) });
}

const invalidOrder = () => new Error("Invalid DNSE order response");

/** `scoped` rows carry their own accountNo (place, book, detail); history rows do not, their envelope does. */
export function parseOrder(row: unknown, accountNo: string, scoped: boolean): DnseOrder {
  if (!isRecord(row)) throw invalidOrder();
  const id = orderId(row.id, row.transDate);
  const { symbol, side, orderStatus } = row;
  if (id === undefined || typeof symbol !== "string" || !SYMBOL.test(symbol) || (side !== "NB" && side !== "NS") ||
      typeof orderStatus !== "string" || !orderStatus || !isAmount(row.price) || !isCount(row.quantity) ||
      (scoped ? row.accountNo !== accountNo : row.accountNo !== undefined && row.accountNo !== accountNo) ||
      (row.marketType !== undefined && row.marketType !== "STOCK") ||
      (row.orderCategory !== undefined && row.orderCategory !== "NORMAL")) {
    throw invalidOrder();
  }
  const text = (value: unknown): string | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw invalidOrder();
    return value;
  };
  const count = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!isCount(value)) throw invalidOrder();
    return value;
  };
  const amount = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (!isAmount(value)) throw invalidOrder();
    return value;
  };
  const optional = <T extends object>(fields: { [K in keyof T]: T[K] | undefined }) =>
    Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>;
  return {
    id, accountNo, symbol, side, orderType: text(row.orderType) ?? "", price: row.price, quantity: row.quantity,
    status: dnseOrderStatus(orderStatus), rawStatus: orderStatus,
    ...optional<Omit<DnseOrder, "id" | "accountNo" | "symbol" | "side" | "orderType" | "price" | "quantity" | "status" | "rawStatus">>({
      loanPackageId: count(row.loanPackageId), filledQuantity: count(row.fillQuantity), leaveQuantity: count(row.leaveQuantity),
      canceledQuantity: count(row.canceledQuantity), averagePrice: amount(row.averagePrice), transDate: text(row.transDate),
      createdAt: text(row.createdDate), modifiedAt: text(row.modifiedDate), error: text(row.error),
    }),
  };
}

/** The OTP step that opens a trading session. Both calls belong to the API key, not to one subaccount. */
export function connectDnseAuth(options: Options) {
  return {
    /** Mails an OTP to the registered email. Only for Accounts whose second factor is Email OTP; Smart OTP codes come from the app. */
    async sendEmailOtp(): Promise<void> {
      await demoClient(options).request({ method: "POST", path: "/registration/send-email-otp", parse: () => undefined });
    },
    /** Exchanges the OTP for a Trading Token, which DNSE honours for 8 hours. The token is a secret: keep it server-side. */
    async createTradingToken(input: { otpType: DnseOtpType; passcode: string }): Promise<{ tradingToken: string }> {
      const { otpType, passcode } = input;
      if ((otpType !== "email_otp" && otpType !== "smart_otp") || !/^\d{4,8}$/.test(passcode)) {
        throw new Error("Invalid DNSE OTP");
      }
      return demoClient(options).request({
        method: "POST", path: "/registration/trading-token", body: { otpType, passcode }, redact: [passcode],
        parse: (value) => {
          const token = typeof value === "object" && value !== null && (value as Record<string, unknown>).tradingToken;
          if (typeof token !== "string" || !token) throw new Error("Invalid DNSE Trading Token response");
          return { tradingToken: token };
        },
      });
    },
  };
}

export type DnseTradingOptions = Options & {
  /** The subaccount number, kept as a string to preserve leading zeros. */
  accountNo: string;
};

/** Order reads and writes for one subaccount, after proving the credentials own it. */
export function connectDnseTrading(options: DnseTradingOptions) {
  const { credentials, accountNo } = options;
  if (!/^\d+$/.test(accountNo)) throw new Error("Invalid DNSE subaccount number");
  let owned: Promise<void> | undefined;
  const client = async () => {
    const client = demoClient(options);
    await (owned ??= listDnseSubaccounts(credentials, options.mode ?? "demo", options.fetch).then((ids) => {
      if (!ids.includes(accountNo)) throw new Error("DNSE subaccount is unavailable for this Account");
    }));
    return client;
  };

  const MAX_PAGES = 10;
  const PAGE_SIZE = 100;
  const scope = { marketType: "STOCK", orderCategory: "NORMAL" } as const;
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  // Board lot on HOSE, HNX and UPCoM: an order of whole lots matches in whole lots.
  const LOT = 100;

  return {
    /** Every order of the subaccount's book (today's orders, whatever their status), all pages. Needs no Trading Token. */
    async orders(): Promise<DnseOrder[]> {
      const dnse = await client();
      const orders: DnseOrder[] = [];
      for (let index = 0, pages = 1; index < pages; index += 1) {
        const rows = await dnse.request({
          method: "GET", path: `/accounts/${accountNo}/orders`, query: { ...scope, pageIndex: index, pageSize: PAGE_SIZE },
          parse: (value) => {
            // Sandbox takes no paging: it answers with the whole book and no page count.
            const total = isRecord(value) ? value.totalPages ?? 1 : undefined;
            if (!isRecord(value) || !Array.isArray(value.orders) || !isCount(total) ||
                (value.pageIndex !== undefined && value.pageIndex !== index)) {
              throw invalidOrder();
            }
            pages = total;
            return value.orders.map((row: unknown) => parseOrder(row, accountNo, true));
          },
        });
        // A book cut short would make "not found" mean nothing.
        if (pages > MAX_PAGES) throw new Error("DNSE order book is too long to read");
        orders.push(...rows);
      }
      return orders;
    },
    /** One order with the detail the book lacks, such as the reason of a rejection. `id` is the order id in any form this module returns. */
    async order(id: string): Promise<DnseOrder> {
      if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid DNSE order id");
      const dnse = await client();
      return dnse.request({
        method: "GET", path: `/accounts/${accountNo}/orders/${id}`, query: scope,
        parse: (value) => {
          const order = parseOrder(value, accountNo, true);
          if (order.id !== id) throw invalidOrder();
          return order;
        },
      });
    },
    /**
     * One order's fills from its execution reports (`/executions/{id}`). A fill is a report whose filled total rose by exactly its
     * `lastQuantity`; a repeated or status-only report adds nothing. A rise no single report explains (two fills merged, an odd lot on a
     * board-lot order, no reports at all) yields no fill and `complete: false`: fills are never derived from the total or the average price.
     * DNSE reports fee and tax as rates, not amounts charged.
     */
    async executions(id: string): Promise<{ order: DnseOrder; fills: DnseFill[]; complete: boolean }> {
      if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid DNSE order id");
      const dnse = await client();
      return dnse.request({
        method: "GET", path: `/accounts/${accountNo}/executions/${id}`, query: scope,
        parse: (value) => {
          const order = parseOrder(value, accountNo, true);
          const raw = isRecord(value) ? value.reports ?? [] : [];
          if (order.id !== id || !Array.isArray(raw)) throw invalidOrder();
          const rate = (v: unknown) => {
            if (v === undefined || v === null) return undefined;
            if (!isAmount(v)) throw invalidOrder();
            return v;
          };
          const reports = raw.map((row: unknown) => {
            const report = parseOrder(row, accountNo, true);
            const { lastQuantity = 0, lastPrice = 0, feeRate, taxRate } = row as Record<string, unknown>;
            if (report.id !== id || report.symbol !== order.symbol || report.side !== order.side || report.transDate !== order.transDate ||
                !isCount(lastQuantity) || !isAmount(lastPrice)) throw invalidOrder();
            return { ...report, lastQuantity, lastPrice, feeRate: rate(feeRate), taxRate: rate(taxRate) };
          }).sort((a, b) => (a.filledQuantity ?? 0) - (b.filledQuantity ?? 0) || (a.modifiedAt ?? "").localeCompare(b.modifiedAt ?? ""));
          const fills: DnseFill[] = [];
          let total = 0;
          let complete = true;
          for (const r of reports) {
            const now = r.filledQuantity ?? 0;
            if (now === total) continue;
            const step = now - total;
            total = now;
            if (step !== r.lastQuantity || !isPositiveInt(r.lastPrice) || !r.modifiedAt || (order.quantity % LOT === 0 && step % LOT !== 0)) {
              complete = false;
              continue;
            }
            fills.push({
              id: `${accountNo}:${order.transDate ?? ""}_${id}#${now}`, orderId: id, accountNo, symbol: order.symbol, side: order.side,
              quantity: step, price: r.lastPrice, time: r.modifiedAt,
              ...(r.feeRate === undefined ? {} : { feeRate: r.feeRate }), ...(r.taxRate === undefined ? {} : { taxRate: r.taxRate }),
            });
          }
          return { order, fills, complete: complete && total === (order.filledQuantity ?? 0) };
        },
      });
    },
    /** Orders of earlier days in `from`..`to` (yyyy-mm-dd, DNSE keeps one year). Dated history ids come back as the book's order ids. */
    async orderHistory(range: { from: string; to: string }): Promise<DnseOrder[]> {
      if (!DATE.test(range.from) || !DATE.test(range.to) || range.from > range.to) throw new Error("Invalid DNSE history range");
      const dnse = await client();
      return dnse.request({
        method: "GET", path: `/accounts/${accountNo}/orders/history`, query: { marketType: "STOCK", from: range.from, to: range.to },
        parse: (value) => {
          // Sandbox leaves the account and market out here, and ignores the range: today's orders come whatever is asked.
          if (!isRecord(value) || (value.accountNo !== undefined && value.accountNo !== accountNo) ||
              (value.marketType !== undefined && value.marketType !== "STOCK") || !Array.isArray(value.data)) {
            throw invalidOrder();
          }
          return value.data.map((row: unknown) => parseOrder(row, accountNo, false));
        },
      });
    },
    /**
     * Sends one `STOCK` / `NORMAL` / `LO` order. A throw of DnseHttpError (HTTP 4xx other than 408) means DNSE refused the request and holds no order:
     * 401/403 mean the Trading Token is not accepted. DnseUnknownResultError means the order may exist. The request is sent at most once.
     */
    async placeOrder(tradingToken: string, input: DnseOrderInput): Promise<DnseOrder> {
      const { symbol, side, orderType, price, quantity, loanPackageId } = input;
      if (!tradingToken || !SYMBOL.test(symbol) || (side !== "NB" && side !== "NS") || orderType !== "LO" ||
          !isPositiveInt(price) || !isPositiveInt(quantity) || !isPositiveInt(loanPackageId)) {
        throw new Error("Invalid DNSE order");
      }
      const dnse = await client();
      try {
        const placed = await dnse.request({
          method: "POST", path: `/accounts/${accountNo}/orders`, query: { marketType: "STOCK", orderCategory: "NORMAL" },
          body: { symbol, loanPackageId, orderType, price, quantity, side }, tradingToken,
          parse: (value) => {
            const order = parseOrder(value, accountNo, true);
            if (order.symbol !== symbol || order.side !== side) throw invalidOrder();
            return order;
          },
        });
        return placed;
      } catch (error) {
        if (error instanceof DnseHttpError) {
          if (error.status >= 500 || error.status === 408) throw new DnseUnknownResultError("server");
          throw error;
        }
        if (error instanceof Error && error.message === invalidOrder().message) throw new DnseUnknownResultError("response");
        if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
          throw new DnseUnknownResultError("timeout");
        }
        throw new DnseUnknownResultError("network");
      }
    },
  };
}

export type DnseTrading = ReturnType<typeof connectDnseTrading>;
