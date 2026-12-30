import type { DnseCredentials } from "./dnse.js";
import { subscribeDnseStream, type DnseStreamStatus } from "./dnse-stream.js";
import { type DnseOrder, parseOrder } from "./dnse-trading.js";

// DNSE's Trading Data WebSocket: the `order.STOCK.json` and `position.STOCK.json` channels carry every subaccount of the API key
// (they take no symbols), so the caller scopes by `accountNo`. DNSE documents bare payloads; Sandbox wraps them, as
// `{ T: "do", order }` and `{ T: "dp", position }`.
// Events only report; the order book and positions over REST stay the truth to read again after a gap.

export type DnsePosition = {
  /** DNSE sends a number; always a string here. */
  id: string;
  accountNo: string;
  symbol: string;
  side: "NB" | "NS";
  /** OPEN, PENDING_CLOSE, CLOSED or ODD_LOT. */
  status: string;
  openQuantity: number;
  /** Whole VND. */
  costPrice: number;
  marketPrice: number;
  modifiedAt?: string;
};

export type DnseEvent =
  | { kind: "order"; order: DnseOrder }
  | { kind: "position"; position: DnsePosition }
  /** It claims to be an order or a position but does not decode: read REST again rather than trust the stream. */
  | { kind: "unparsed" };

export const DNSE_ACCOUNT_CHANNELS = [
  { name: "order.STOCK.json", symbols: [] },
  { name: "position.STOCK.json", symbols: [] },
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const ACCOUNT_NO = /^\d+$/;

function parsePosition(row: Record<string, unknown>): DnsePosition | undefined {
  const { id, accountNo, symbol, side, status, openQuantity, costPrice, marketPrice, modifiedDate } = row;
  const key = typeof id === "number" ? (isCount(id) ? String(id) : undefined) : typeof id === "string" && /^\d+$/.test(id) ? id : undefined;
  if (key === undefined || typeof accountNo !== "string" || !ACCOUNT_NO.test(accountNo) || typeof symbol !== "string" || !symbol ||
      (side !== "NB" && side !== "NS") || typeof status !== "string" || !isCount(openQuantity) || !isAmount(costPrice) ||
      !isAmount(marketPrice) || (modifiedDate !== undefined && modifiedDate !== null && typeof modifiedDate !== "string")) {
    return undefined;
  }
  return {
    id: key, accountNo, symbol, side, status, openQuantity, costPrice, marketPrice,
    ...(typeof modifiedDate === "string" && modifiedDate ? { modifiedAt: modifiedDate } : {}),
  };
}

/**
 * A message from the order or position channel as an event. `undefined` for what this module does not follow: conditional (STOP, OCO)
 * orders, derivatives and any other message. Bare orders are told from positions by their fields, as they carry no type tag.
 */
export function parseDnseEvent(received: unknown): DnseEvent | undefined {
  if (!isRecord(received)) return undefined;
  const wrapped = received.T === "do" ? received.order : received.T === "dp" ? received.position : undefined;
  if ((received.T === "do" || received.T === "dp") && !isRecord(wrapped)) return { kind: "unparsed" };
  const message = isRecord(wrapped) ? wrapped : received;
  const isOrder = received.T === "do" || typeof message.orderStatus === "string";
  if (!isOrder && received.T !== "dp" && !("openQuantity" in message && "costPrice" in message)) return undefined;
  if (message.marketType !== undefined && message.marketType !== "STOCK") return undefined;
  if (isOrder && message.orderCategory !== undefined && message.orderCategory !== "NORMAL") return undefined;
  const { accountNo } = message;
  if (typeof accountNo !== "string" || !ACCOUNT_NO.test(accountNo)) return { kind: "unparsed" };
  if (!isOrder) {
    const position = parsePosition(message);
    return position ? { kind: "position", position } : { kind: "unparsed" };
  }
  try {
    return { kind: "order", order: parseOrder(message, accountNo, true) };
  } catch {
    return { kind: "unparsed" };
  }
}

export type DnseAccountEventsOptions = {
  /** The Account's own key pair, not the market data key: the events are the Account's. */
  credentials: DnseCredentials;
  mode: "demo" | "live";
  signal: AbortSignal;
  onStatus: (status: DnseStreamStatus) => void;
  onEvent: (event: DnseEvent) => void;
  connect?: Parameters<typeof subscribeDnseStream>[0]["connect"];
};

/** Follows the order and position events of every subaccount of the key, until `signal` aborts. Reconnects by itself and reports each state. */
export function subscribeDnseAccountEvents(options: DnseAccountEventsOptions): void {
  const { credentials, mode, signal, onStatus, onEvent, connect } = options;
  subscribeDnseStream({
    ...credentials,
    mode,
    channels: DNSE_ACCOUNT_CHANNELS,
    signal,
    onStatus,
    onMessage(message) {
      const event = parseDnseEvent(message);
      if (event) onEvent(event);
    },
    ...(connect ? { connect } : {}),
  });
}
