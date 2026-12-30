import { listDnseSubaccounts } from "./adapters/dnse.js";
import { createDnseClient, DnseHttpError } from "./dnse.js";
import { type DnseOrder, DnseUnknownResultError, parseOrder } from "./dnse-trading.js";
import type { Mode } from "./modes.js";

// Replace and cancel of a HOSE `STOCK` / `NORMAL` / `LO` order on DNSE Sandbox, contract 2026-07-23. One request per call, never repeated:
// an unknown result is the caller's to reconcile by reading the order over REST (see DnseUnknownResultError).
//
// Where the sources disagree, this module follows the OpenAPI YAML and tolerates the rest:
// - query: the YAML requires `marketType=STOCK&orderCategory=NORMAL` on PUT and DELETE; DNSE's JS sample sends `marketType` only.
// - replace reply: the YAML lists the order fields with an `id` and no `orderStatus`; the guide says a stock replace cancels the old
//   order and places a new one, so `id` may be a new id (or the same one, as the YAML example shows). The id is returned as given and
//   the status is `unknown` with an empty `rawStatus` when DNSE does not report one: read the order for the real status.
// - cancel reply: the whole order, PendingCancel (the exchange confirms later; a partly filled order cancels its unfilled rest).
//   Sandbox answers 204 with nothing instead, so the order is then read, once.
// - Sandbox has no replace: PUT answers 405.

type Options = {
  credentials: { apiKey: string; apiSecret: string };
  /** The subaccount number, kept as a string to preserve leading zeros. */
  accountNo: string;
  /** Only "demo" (Sandbox) is available; "live" rejects every call before any request. */
  mode?: Mode;
  fetch?: typeof globalThis.fetch;
};

const SCOPE = { marketType: "STOCK", orderCategory: "NORMAL" } as const;
const ORDER_ID = /^[\w-]{1,64}$/;
const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A reply that is not an order of this subaccount. */
class Unreadable extends Error {}

/** Replace and cancel for one subaccount, after proving the credentials own it. */
export function connectDnseModify({ credentials, accountNo, mode = "demo", fetch }: Options) {
  if (!/^\d+$/.test(accountNo)) throw new Error("Invalid DNSE subaccount number");
  let owned: Promise<void> | undefined;
  const client = async () => {
    if (mode !== "demo") throw new Error("DNSE Accounts require Demo (Sandbox)");
    if (!credentials.apiKey || !credentials.apiSecret) throw new Error("DNSE Sandbox API key and secret are required");
    const dnse = createDnseClient({ ...credentials, mode, ...(fetch ? { fetch } : {}) });
    await (owned ??= listDnseSubaccounts(credentials, mode, fetch).then((ids) => {
      if (!ids.includes(accountNo)) throw new Error("DNSE subaccount is unavailable for this Account");
    }));
    return dnse;
  };

  /** Sends one request. A 4xx other than 408 is DNSE's refusal (DnseHttpError); everything else that is not a readable order is unknown. */
  async function send<T>(
    method: "GET" | "PUT" | "DELETE",
    tradingToken: string | undefined,
    orderId: string,
    body: { price: number; quantity: number } | undefined,
    decode: (value: unknown) => T,
  ): Promise<T> {
    const dnse = await client();
    try {
      return await dnse.request({
        method, path: `/accounts/${accountNo}/orders/${orderId}`, query: SCOPE, ...(body ? { body } : {}), ...(tradingToken ? { tradingToken } : {}),
        parse: (value) => {
          try {
            return decode(value);
          } catch {
            throw new Unreadable();
          }
        },
      });
    } catch (error) {
      if (error instanceof DnseHttpError) {
        if (error.status >= 500 || error.status === 408) throw new DnseUnknownResultError("server");
        throw error;
      }
      if (error instanceof Unreadable) throw new DnseUnknownResultError("response");
      if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new DnseUnknownResultError("timeout");
      }
      throw new DnseUnknownResultError("network");
    }
  }
  const checkId = (orderId: string) => {
    if (!ORDER_ID.test(orderId)) throw new Error("Invalid DNSE order id");
  };

  return {
    /**
     * Changes the price and shares of an order. `quantity` is the order's new total (the DNSE derivative rule, assumed for stocks: it must
     * exceed what is filled). The returned order may have a new id. DnseHttpError 401/403: the Trading Token is not accepted;
     * other 4xx: DNSE refused and nothing changed. DnseUnknownResultError: the change may or may not have happened.
     */
    async replaceOrder(tradingToken: string, orderId: string, change: { price: number; quantity: number }): Promise<DnseOrder> {
      const { price, quantity } = change;
      if (!tradingToken || !isPositiveInt(price) || !isPositiveInt(quantity)) throw new Error("Invalid DNSE order change");
      checkId(orderId);
      return send("PUT", tradingToken, orderId, { price, quantity }, (value) => {
        // The YAML reply has no status; parseOrder wants one, so a missing one is read as "not reported" afterwards.
        const given = typeof value === "object" && value !== null && typeof (value as { orderStatus?: unknown }).orderStatus === "string";
        const order = parseOrder(given ? value : { ...(value as object), orderStatus: "Unreported" }, accountNo, true);
        return given ? order : { ...order, rawStatus: "" };
      });
    },
    /** Asks DNSE to cancel the unfilled part of an order. The answer is PendingCancel; the exchange confirms later, so read the order again. */
    async cancelOrder(tradingToken: string, orderId: string): Promise<DnseOrder> {
      if (!tradingToken) throw new Error("Invalid DNSE order change");
      checkId(orderId);
      const decode = (value: unknown) => {
        const order = parseOrder(value, accountNo, true);
        if (order.id !== orderId) throw new Unreadable();
        return order;
      };
      const answer = await send("DELETE", tradingToken, orderId, undefined, (value) => (value === undefined ? undefined : decode(value)));
      if (answer) return answer;
      // DNSE took the cancel, so a read that fails says nothing about it: never a refusal.
      return send("GET", undefined, orderId, undefined, decode).catch((error: unknown) => {
        throw error instanceof DnseHttpError ? new DnseUnknownResultError("response") : error;
      });
    },
  };
}

export type DnseModify = ReturnType<typeof connectDnseModify>;
