import { createHmac, randomUUID } from "node:crypto";

export type DnseCredentials = { apiKey: string; apiSecret: string };
export type DnseClientOptions = DnseCredentials & {
  mode: "demo" | "live";
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
};

type DnseMethod = "GET" | "POST" | "PUT" | "DELETE";
type DnseQuery = Record<string, string | number>;
const VERSION = "2026-07-23";

// The DNSE auth guide signs "date". The OpenAPI declares X-Aux-Date;
// send the same timestamp in both headers pending Sandbox confirmation.
export function signDnseRequest(
  options: DnseCredentials & { method: DnseMethod; path: string; date: Date; nonce: string },
): Headers {
  const { apiKey, apiSecret, method, path, date, nonce } = options;
  const timestamp = date.toUTCString().replace(/GMT$/, "+0000");
  const signingString = `(request-target): ${method.toLowerCase()} ${path}\ndate: ${timestamp}\nnonce: ${nonce}`;
  const signature = encodeURIComponent(createHmac("sha256", apiSecret).update(signingString).digest("base64"));
  return new Headers({
    Date: timestamp,
    "X-Aux-Date": timestamp,
    "X-API-Key": apiKey,
    "X-Signature": `Signature keyId="${apiKey}",algorithm="hmac-sha256",headers="(request-target) date",signature="${signature}",nonce="${nonce}"`,
    version: VERSION,
  });
}

export class DnseHttpError extends Error {
  constructor(readonly status: number) {
    super(`DNSE returned HTTP ${status}`);
    this.name = "DnseHttpError";
  }
}

export type DnseInstrumentsQuery = {
  symbol?: string;
  marketId?: string;
  securityGroupId?: string;
  indexName?: string;
  limit?: number;
  page?: number;
};
export type DnseInstrument = {
  symbol: string;
  marketId: string;
  securityGroupId: string;
  name: string;
};
export type DnseInstrumentPage = {
  data: DnseInstrument[];
  total: number;
  page: number;
  pageSize: number;
};

export type DnseResolution = "1" | "3" | "5" | "15" | "30" | "1h" | "1D" | "1W";
export type DnseOhlcQuery = {
  symbol: string;
  type: "STOCK" | "DERIVATIVE" | "INDEX";
  resolution: DnseResolution;
  from: number;
  to: number;
};
export type DnseOhlc = {
  t: number[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  nextTime: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNatural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isInstrument(value: unknown): value is DnseInstrument {
  return isRecord(value) && typeof value.symbol === "string" && value.symbol.length > 0 &&
    typeof value.marketId === "string" && typeof value.securityGroupId === "string" &&
    typeof value.name === "string";
}
function parseInstruments(value: unknown): DnseInstrumentPage {
  if (!isRecord(value) || !Array.isArray(value.data) || !value.data.every(isInstrument) ||
      !isNatural(value.total) || !isNatural(value.page) || value.page < 1 ||
      !isNatural(value.pageSize) || value.pageSize < 1) {
    throw new Error("Invalid DNSE instrument response");
  }
  return { data: value.data, total: value.total, page: value.page, pageSize: value.pageSize };
}
function isPriceArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length &&
    value.every((price: unknown) => typeof price === "number" && Number.isFinite(price));
}
function parseOhlc(value: unknown): DnseOhlc {
  if (isRecord(value)) {
    const { t, o, h, l, c, v, nextTime } = value;
    if (Array.isArray(t) && t.every(isNatural) &&
        isPriceArray(o, t.length) && isPriceArray(h, t.length) &&
        isPriceArray(l, t.length) && isPriceArray(c, t.length) &&
        Array.isArray(v) && v.length === t.length && v.every(isNatural) && isNatural(nextTime)) {
      return { t, o, h, l, c, v, nextTime };
    }
  }
  throw new Error("Invalid DNSE OHLC response");
}

/** Signed REST transport for server-side use. Each endpoint supplies its response decoder. */
export function createDnseClient(options: DnseClientOptions) {
  const origin = options.mode === "demo"
    ? "https://sb-openapi.dnse.com.vn"
    : "https://openapi.dnse.com.vn";

  async function request<T>(args: {
    method: DnseMethod;
    path: `/${string}`;
    query?: DnseQuery;
    body?: object;
    tradingToken?: string;
    parse: (value: unknown) => T;
  }): Promise<T> {
    const url = new URL(args.path, origin);
    if (url.origin !== origin || url.search || url.hash) throw new Error("Invalid DNSE REST path");
    for (const [key, value] of Object.entries(args.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers = signDnseRequest({
      ...options,
      method: args.method,
      path: url.pathname,
      date: new Date(),
      nonce: randomUUID().replaceAll("-", ""),
    });
    if (args.body) headers.set("Content-Type", "application/json");
    if (args.tradingToken) headers.set("trading-token", args.tradingToken);
    const response = await (options.fetch ?? globalThis.fetch)(url, {
      method: args.method,
      headers,
      body: args.body ? JSON.stringify(args.body) : null,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new DnseHttpError(response.status);
    return args.parse(await response.json());
  }

  return {
    request,
    getInstruments: (query: DnseInstrumentsQuery) =>
      request({ method: "GET", path: "/market/instruments", query, parse: parseInstruments }),
    getOhlc: (query: DnseOhlcQuery) =>
      request({ method: "GET", path: "/price/ohlc", query, parse: parseOhlc }),
  };
}

export { subscribeDnseStream, type DnseStreamStatus } from "./dnse-stream";
