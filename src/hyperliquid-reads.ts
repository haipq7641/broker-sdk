/*
  KVN fork: Hyperliquid public reads (REST /info), the WebSocket subscription
  transport and the parsing of both (./hyperliquid-parse), so apps reach
  Hyperliquid only through the SDK. Every POST to Hyperliquid, /info and
  /exchange, goes through hyperliquidPost.
*/
import { rejectResponse } from "./adapters/http";
import { hostFor, type Mode } from "./modes";

export * from "./hyperliquid-parse";

/** How long a request may go unanswered: a dead keep-alive socket otherwise hangs it for minutes. */
export const HYPERLIQUID_TIMEOUT_MS = 15_000;

/** Which network to call (absent mode means demo = testnet), the fetch to call it with and its deadline (default HYPERLIQUID_TIMEOUT_MS). */
export type HyperliquidTarget = { mode?: Mode | undefined; fetch?: typeof fetch | undefined; timeoutMs?: number | undefined };

/** The REST host of `mode`; the WebSocket is its /ws. */
export const hyperliquidHost = (mode?: Mode): string => hostFor("hyperliquid", "api", mode);
const hostOf = ({ mode }: HyperliquidTarget) => hyperliquidHost(mode);

/** POST one request to Hyperliquid's /info or /exchange; a non-OK reply throws BrokerAuthError or BrokerRequestError, no answer by the deadline a TimeoutError. */
export async function hyperliquidPost<T>(path: "info" | "exchange", body: object, target: HyperliquidTarget = {}): Promise<T> {
  const res = await (target.fetch ?? fetch)(`${hostOf(target)}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(target.timeoutMs ?? HYPERLIQUID_TIMEOUT_MS),
  });
  if (!res.ok) rejectResponse("hyperliquid", target.mode === "live" ? "Hyperliquid" : "Hyperliquid testnet", res);
  return res.json() as Promise<T>;
}

/** POST one request to Hyperliquid's /info. */
export const hyperliquidInfo = <T>(body: object, target: HyperliquidTarget = {}): Promise<T> => hyperliquidPost<T>("info", body, target);

// biome-ignore lint/suspicious/noExplicitAny: exchange JSON
type Raw = Record<string, any>;

/** The named /info reads, bound to one target. */
export const hyperliquidReads = (target: HyperliquidTarget = {}) => {
  const info = <T = Raw>(body: object) => hyperliquidInfo<T>(body, target);
  return {
    clearinghouseState: (user: string) => info({ type: "clearinghouseState", user }),
    spotClearinghouseState: (user: string) => info({ type: "spotClearinghouseState", user }),
    activeAssetData: (user: string, coin: string) => info({ type: "activeAssetData", user, coin }),
    userFillsByTime: (user: string, startTime: number) => info<Raw[]>({ type: "userFillsByTime", user, startTime, aggregateByTime: false }),
    userAbstraction: (user: string) => info<unknown>({ type: "userAbstraction", user }),
    userRole: (user: string) => info<{ role?: string; data?: { user?: string } }>({ type: "userRole", user }),
    /** The API Wallets `user` approved; each signs until `validUntil` (ms). */
    extraAgents: (user: string) => info<{ name: string; address: string; validUntil: number }[]>({ type: "extraAgents", user }),
    allMids: () => info<Record<string, string>>({ type: "allMids" }),
  };
};

/** One `candleSnapshot` row: open time `t`, close time `T`, prices and volume as strings. */
export type HyperliquidCandle = { t: number; T: number; o: string; h: string; l: string; c: string; v: string } & Raw;

/** Candles of `coin` opening in [from, to), paged forward until the range is covered or Hyperliquid has nothing more. */
export async function hyperliquidCandles(coin: string, interval: string, from: number, to: number, target: HyperliquidTarget = {}): Promise<HyperliquidCandle[]> {
  const out: HyperliquidCandle[] = [];
  while (from < to) {
    const rows = await hyperliquidInfo<HyperliquidCandle[]>({ type: "candleSnapshot", req: { coin, interval, startTime: from, endTime: to - 1 } }, target);
    const last = rows.at(-1);
    if (!last || last.t < from) break;
    out.push(...rows);
    from = last.T + 1;
  }
  return out;
}

export type HyperliquidStreamStatus = "connecting" | "subscribed" | "reconnecting";
type Socket = Pick<WebSocket, "addEventListener" | "close" | "readyState" | "send">;
type HyperliquidStreamOptions = Omit<HyperliquidTarget, "fetch" | "timeoutMs"> & {
  /** Hyperliquid subscription objects, e.g. `{ type: "candle", coin, interval }`; sent on every (re)open. */
  subscriptions: readonly object[];
  signal: AbortSignal;
  onStatus: (status: HyperliquidStreamStatus) => void;
  onMessage: (message: unknown) => void;
  /** A message that is not JSON, or whose `onMessage` throws, with its raw text: it is skipped and the stream goes on. */
  onError?: (error: unknown, message: unknown) => void;
  connect?: (url: string) => Socket;
};

const PING_MS = 30_000; // the server drops a connection silent for 60 s
const STALE_MS = 75_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Hyperliquid's /ws: subscribes on open, pings every 30 s, drops a socket silent for 75 s, reconnects with 1 s..30 s backoff until
 * `signal` aborts. The backoff goes back to 1 s only after a connection stayed up 75 s.
 */
export function subscribeHyperliquidStream(options: HyperliquidStreamOptions): void {
  const { signal, subscriptions, onStatus, onMessage } = options;
  if (signal.aborted) return;
  const url = `${hostOf(options).replace(/^http/, "ws")}/ws`;
  let socket: Socket | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1_000;

  function close() {
    clearInterval(ping);
    const previous = socket;
    socket = undefined;
    if (previous && previous.readyState < 2) previous.close();
  }

  function reconnect() {
    close();
    onStatus("reconnecting");
    if (signal.aborted) return;
    retry = setTimeout(open, delay);
    delay = Math.min(delay * 2, MAX_BACKOFF_MS);
  }

  function open() {
    if (signal.aborted) return;
    let ws: Socket;
    try {
      ws = options.connect ? options.connect(url) : new WebSocket(url);
    } catch {
      reconnect();
      return;
    }
    socket = ws;
    let lastMessage = Date.now();
    let openedAt = Number.POSITIVE_INFINITY;
    const lost = () => {
      if (socket !== ws) return;
      // A server that accepts and then closes at once must not be retried every second.
      if (Date.now() - openedAt >= STALE_MS) delay = 1_000;
      reconnect();
    };
    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      openedAt = lastMessage = Date.now();
      for (const subscription of subscriptions) ws.send(JSON.stringify({ method: "subscribe", subscription }));
      ping = setInterval(() => {
        // No message, not even a pong, for too long: the socket is dead without saying so.
        if (Date.now() - lastMessage > STALE_MS) lost();
        else ws.send('{"method":"ping"}');
      }, PING_MS);
      onStatus("subscribed");
    });
    ws.addEventListener("close", lost);
    ws.addEventListener("error", lost);
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      lastMessage = Date.now();
      // A throw out of a socket listener ends a Bun process: one bad message must not stop the stream or its process.
      try {
        onMessage(JSON.parse(String(event.data)));
      } catch (error) {
        options.onError?.(error, event.data);
      }
    });
  }

  signal.addEventListener("abort", () => {
    clearTimeout(retry);
    close();
  }, { once: true });
  onStatus("connecting");
  open();
}
