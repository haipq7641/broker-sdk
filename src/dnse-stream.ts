import { createHmac, randomBytes } from "node:crypto";
import type { DnseCredentials } from "./dnse";

export type DnseStreamStatus = "connecting" | "subscribed" | "reconnecting";
type Socket = Pick<WebSocket, "addEventListener" | "close" | "readyState" | "send">;
type DnseStreamOptions = DnseCredentials & {
  mode: "demo" | "live";
  channels: readonly { name: string; symbols: readonly string[] }[];
  signal: AbortSignal;
  onStatus: (status: DnseStreamStatus) => void;
  onMessage: (message: unknown) => void;
  connect?: (url: string) => Socket;
};

let lastNonce = 0;

function authFrame({ apiKey, apiSecret }: DnseCredentials) {
  const now = Date.now();
  const timestamp = Math.floor(now / 1000);
  lastNonce = Math.max(lastNonce + 1, now * 1000 + randomBytes(2).readUInt16BE() % 1000);
  const nonce = String(lastNonce);
  const signature = createHmac("sha256", apiSecret)
    .update(`${apiKey}:${timestamp}:${nonce}`).digest("hex");
  return { action: "auth", api_key: apiKey, signature, timestamp, nonce };
}

/** JSON WebSocket transport for server-side market data and account subscriptions. */
export function subscribeDnseStream(options: DnseStreamOptions): void {
  const { signal, channels, onStatus, onMessage } = options;
  if (signal.aborted) return;
  const host = options.mode === "demo" ? "ws-sb-openapi.dnse.com.vn" : "ws-openapi.dnse.com.vn";
  const url = `wss://${host}/v1/stream?encoding=json`;
  let socket: Socket | undefined;
  let handshake: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;

  function close() {
    clearTimeout(handshake);
    clearInterval(heartbeat);
    const previous = socket;
    socket = undefined;
    if (previous && previous.readyState < 2) previous.close();
  }

  function reconnect() {
    close();
    onStatus("reconnecting");
    if (signal.aborted) return;
    retry = setTimeout(open, delay);
    delay = Math.min(delay * 2, 60_000);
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
    let phase: "welcome" | "auth" | "subscribe" | "ready" = "welcome";
    let pendingPing: number | undefined;
    handshake = setTimeout(reconnect, 30_000);
    const send = (frame: object) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(frame));
    };
    const lost = () => {
      if (socket === ws) reconnect();
    };
    ws.addEventListener("close", lost);
    ws.addEventListener("error", lost);
    ws.addEventListener("message", (event) => {
      if (socket !== ws || typeof event.data !== "string") return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!data || typeof data !== "object") return;
      const action = "action" in data ? data.action : undefined;
      switch (action) {
        case "welcome":
          if (phase !== "welcome") break;
          phase = "auth";
          send(authFrame(options));
          break;
        case "auth_success":
          if (phase !== "auth") break;
          phase = "subscribe";
          send({ action: "subscribe", channels });
          break;
        case "subscribed":
          if (phase !== "subscribe") break;
          phase = "ready";
          delay = 1000;
          clearTimeout(handshake);
          heartbeat = setInterval(() => {
            if (pendingPing !== undefined && Date.now() - pendingPing >= 50_000) {
              lost();
              return;
            }
            pendingPing ??= Date.now();
            send({ action: "ping" });
          }, 25_000);
          onStatus("subscribed");
          break;
        case "ping":
          send({ action: "pong", timestamp: "timestamp" in data ? data.timestamp : undefined });
          break;
        case "pong":
          pendingPing = undefined;
          break;
        case "connection_expired":
        case "error":
          lost();
          break;
        case "unsubscribed":
          break;
        default:
          if (phase === "ready") onMessage(data);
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
