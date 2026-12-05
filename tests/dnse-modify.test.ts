import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { DnseHttpError } from "../src/dnse";
import { connectDnseModify } from "../src/dnse-modify";
import { DnseUnknownResultError } from "../src/dnse-trading";
import { mockFetch } from "./mock-fetch";

const credentials = { apiKey: "fixture-key", apiSecret: "fixture-secret" };
const accountNo = "0001179019";

type Call = { url: URL; init: RequestInit };
type Reply = (call: Call) => Response | unknown;
/** Sandbox that owns `accountNo` and answers every other call with `reply`. */
function sandbox(reply: Reply, owns: string[] = ["0001", accountNo], mode: "demo" | "live" = "demo") {
  const calls: Call[] = [];
  const fetch = mockFetch(async (input, init = {}) => {
    const call = { url: new URL(String(input)), init };
    calls.push(call);
    if (call.url.pathname === "/accounts") return Response.json({ accounts: owns.map((id) => ({ id })) });
    const body = reply(call);
    return body instanceof Response ? body : Response.json(body);
  });
  const modify = connectDnseModify({ credentials, accountNo, mode, fetch });
  const writes = () => calls.filter(({ init }) => init.method === "PUT" || init.method === "DELETE");
  return { calls, modify, writes, paths: () => calls.map(({ init, url }) => `${init.method} ${url.pathname}${url.search}`) };
}
const header = (call: Call | undefined, name: string) => new Headers(call?.init.headers).get(name);

// What the OpenAPI (2026-07-23) shows for PUT: an id and the order fields, no orderStatus.
const replied = (over: Record<string, unknown> = {}) => ({
  id: 1632, accountNo, side: "NB", loanPackageId: 1775, symbol: "FPT", orderType: "LO", orderCategory: "NORMAL", price: 94200,
  quantity: 200, fillQuantity: 0, canceledQuantity: 0, marketType: "STOCK", transDate: "2026-08-03",
  createdDate: "2026-08-03T07:30:00.000000001Z", modifiedDate: "2026-08-03T07:30:00.000000002Z", ...over,
});
// What the OpenAPI shows for DELETE: the whole order, PendingCancel.
const cancelled = (over: Record<string, unknown> = {}) => ({
  id: "1631", accountNo, orderCategory: "NORMAL", marketType: "STOCK", symbol: "FPT", side: "NB", orderType: "LO",
  orderStatus: "PendingCancel", price: 94100, quantity: 300, loanPackageId: 1775, priceSecure: 94100, averagePrice: 0,
  fillQuantity: 0, canceledQuantity: 0, leaveQuantity: 300, transDate: "2026-08-03",
  createdDate: "2026-08-03T07:27:34.272131175Z", modifiedDate: "2026-08-03T07:29:00.000000000Z", ...over,
});
const change = { price: 94200, quantity: 200 };

describe("DNSE replace order", () => {
  test("is one PUT for the order with the Trading Token and the new price and shares, signed over `put` and the order path", async () => {
    const { modify, calls, writes, paths } = sandbox(() => replied());
    await modify.replaceOrder("token-1", "1631", change);
    expect(paths()).toEqual(["GET /accounts", `PUT /accounts/${accountNo}/orders/1631?marketType=STOCK&orderCategory=NORMAL`]);
    const [call] = writes();
    expect(call?.url.origin).toBe("https://sb-openapi.dnse.com.vn");
    expect(JSON.parse(String(call?.init.body))).toEqual({ price: 94200, quantity: 200 });
    expect(header(call, "trading-token")).toBe("token-1");
    expect(header(call, "Content-Type")).toBe("application/json");
    expect(header(call, "version")).toBe("2026-07-23");
    expect(header(calls[0], "trading-token")).toBeNull();

    const date = header(call, "Date");
    const [, signature = "", nonce = ""] = /signature="([^"]+)",nonce="([^"]+)"/.exec(header(call, "X-Signature") ?? "") ?? [];
    const signed = `(request-target): put /accounts/${accountNo}/orders/1631\ndate: ${date}\nnonce: ${nonce}`;
    expect(decodeURIComponent(signature)).toBe(createHmac("sha256", "fixture-secret").update(signed).digest("base64"));
    expect(header(call, "X-API-Key")).toBe("fixture-key");
    expect(header(call, "X-Aux-Date")).toBe(date);
  });

  test("answers with the order DNSE holds now: a new id as a string, and no status when DNSE does not report one", async () => {
    const fresh = await sandbox(() => replied()).modify.replaceOrder("t", "1631", change);
    expect(fresh).toMatchObject({
      id: "1632", accountNo, symbol: "FPT", side: "NB", price: 94200, quantity: 200, loanPackageId: 1775,
      status: "unknown", rawStatus: "", filledQuantity: 0, transDate: "2026-08-03",
    });
    // The same id back is an in-place change; a string id is the same as a number; a status DNSE does give is kept.
    expect((await sandbox(() => replied({ id: "1631" })).modify.replaceOrder("t", "1631", change)).id).toBe("1631");
    expect(await sandbox(() => replied({ orderStatus: "PendingReplace" })).modify.replaceOrder("t", "1631", change)).toMatchObject({
      id: "1632", status: "pending_replace", rawStatus: "PendingReplace",
    });
  });

  test("a definite refusal throws DNSE's code and message with the token scrubbed, and the request is never repeated", async () => {
    for (const status of [400, 401, 403, 404, 422, 429]) {
      const { modify, writes } = sandbox(() =>
        Response.json({ status, code: "OA-003", message: "Thông tin nhập không hợp lệ token-1" }, { status }));
      const error = await modify.replaceOrder("token-1", "1631", change).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DnseHttpError);
      expect(error).toMatchObject({ status, code: "OA-003", detail: "Thông tin nhập không hợp lệ ***" });
      expect(writes()).toHaveLength(1);
    }
  });

  test("a timeout, a dropped connection, a server error or an unreadable reply is an unknown result, sent exactly once", async () => {
    const cases: [string, Reply][] = [
      ["timeout", () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
      ["network", () => { throw new TypeError("fetch failed"); }],
      ["server", () => new Response("Bad gateway", { status: 502 })],
      ["server", () => Response.json({ code: "OA-009" }, { status: 500 })],
      ["server", () => new Response(null, { status: 408 })],
      ["response", () => new Response("", { status: 200 })],
      ["response", () => ({ id: 1632 })],
      ["response", () => replied({ accountNo: "0002" })],
      ["response", () => replied({ id: {} })],
      ["response", () => replied({ symbol: "fpt/../x" })],
    ];
    for (const [reason, reply] of cases) {
      const { modify, writes } = sandbox(reply);
      const error = await modify.replaceOrder("token-1", "1631", change).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DnseUnknownResultError);
      expect((error as DnseUnknownResultError).reason).toBe(reason);
      expect(writes()).toHaveLength(1);
    }
  });

  test("odd input, a subaccount the credentials do not own and Live never reach the order endpoint", async () => {
    const { modify, calls } = sandbox(() => replied());
    for (const bad of [{ price: 94200.5 }, { price: 0 }, { quantity: 0 }, { quantity: 1.5 }, { price: Number.NaN }]) {
      await expect(modify.replaceOrder("token-1", "1631", { ...change, ...bad })).rejects.toThrow("Invalid DNSE order change");
    }
    await expect(modify.replaceOrder("", "1631", change)).rejects.toThrow("Invalid DNSE order change");
    await expect(modify.replaceOrder("token-1", "1/../2", change)).rejects.toThrow("Invalid DNSE order id");
    expect(calls).toEqual([]);

    const foreign = sandbox(() => replied(), ["0001"]);
    await expect(foreign.modify.replaceOrder("t", "1631", change)).rejects.toThrow("DNSE subaccount is unavailable for this Account");
    await expect(foreign.modify.cancelOrder("t", "1631")).rejects.toThrow("DNSE subaccount is unavailable for this Account");
    expect(foreign.writes()).toEqual([]);

    const live = sandbox(() => replied(), [accountNo], "live");
    await expect(live.modify.replaceOrder("t", "1631", change)).rejects.toThrow("DNSE Accounts require Demo (Sandbox)");
    await expect(live.modify.cancelOrder("t", "1631")).rejects.toThrow("DNSE Accounts require Demo (Sandbox)");
    expect(live.calls).toEqual([]);
    expect(() => connectDnseModify({ credentials, accountNo: "1/../2" })).toThrow("Invalid DNSE subaccount number");
  });
});

describe("DNSE cancel order", () => {
  test("is one DELETE without a body, with the Trading Token, signed over `delete`, answering PendingCancel", async () => {
    const { modify, calls, writes, paths } = sandbox(() => cancelled());
    const order = await modify.cancelOrder("token-1", "1631");
    expect(paths()).toEqual(["GET /accounts", `DELETE /accounts/${accountNo}/orders/1631?marketType=STOCK&orderCategory=NORMAL`]);
    const [call] = writes();
    expect(call?.init.body).toBeNull();
    expect(header(call, "trading-token")).toBe("token-1");
    expect(header(call, "version")).toBe("2026-07-23");
    expect(header(calls[0], "trading-token")).toBeNull();
    const date = header(call, "Date");
    const [, signature = "", nonce = ""] = /signature="([^"]+)",nonce="([^"]+)"/.exec(header(call, "X-Signature") ?? "") ?? [];
    const signed = `(request-target): delete /accounts/${accountNo}/orders/1631\ndate: ${date}\nnonce: ${nonce}`;
    expect(decodeURIComponent(signature)).toBe(createHmac("sha256", "fixture-secret").update(signed).digest("base64"));
    expect(order).toMatchObject({ id: "1631", status: "pending_cancel", rawStatus: "PendingCancel", quantity: 300, leaveQuantity: 300 });
  });

  test("a partly filled order reports what stays: the cancel applies to the unfilled rest", async () => {
    const { modify } = sandbox(() => cancelled({ fillQuantity: 100, leaveQuantity: 200 }));
    expect(await modify.cancelOrder("token-1", "1631")).toMatchObject({ filledQuantity: 100, leaveQuantity: 200, status: "pending_cancel" });
  });

  test("a refusal, an unknown result, a reply for another order and odd input behave like a replace", async () => {
    const refused = sandbox(() => Response.json({ status: 400, code: "OA-003", message: "Order token-1 cannot be cancelled" }, { status: 400 }));
    expect(await refused.modify.cancelOrder("token-1", "1631").catch((e: unknown) => e)).toMatchObject({
      status: 400, code: "OA-003", detail: "Order *** cannot be cancelled",
    });
    expect(refused.writes()).toHaveLength(1);

    const cases: [string, Reply][] = [
      ["timeout", () => { throw new DOMException("The operation timed out.", "TimeoutError"); }],
      ["network", () => { throw new TypeError("fetch failed"); }],
      ["server", () => new Response(null, { status: 503 })],
      ["response", () => new Response("", { status: 200 })],
      ["response", () => cancelled({ id: "1999" })],
      ["response", () => cancelled({ accountNo: "0002" })],
    ];
    for (const [reason, reply] of cases) {
      const { modify, writes } = sandbox(reply);
      const error = await modify.cancelOrder("token-1", "1631").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DnseUnknownResultError);
      expect((error as DnseUnknownResultError).reason).toBe(reason);
      expect(writes()).toHaveLength(1);
    }

    const { modify, calls } = sandbox(() => cancelled());
    await expect(modify.cancelOrder("", "1631")).rejects.toThrow("Invalid DNSE order change");
    await expect(modify.cancelOrder("token-1", "1/../2")).rejects.toThrow("Invalid DNSE order id");
    expect(calls).toEqual([]);
  });
});
