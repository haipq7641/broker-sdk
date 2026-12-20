import { describe, expect, test } from "vitest";
import { DnseHttpError } from "../src/dnse";
import {
  connectDnseAuth, connectDnseTrading, dnseOrderIsFinal, dnseOrderStatus, DnseUnknownResultError,
} from "../src/dnse-trading";
import { mockFetch } from "./mock-fetch";

const credentials = { apiKey: "fixture-key", apiSecret: "fixture-secret" };

type Call = { url: URL; init: RequestInit };
type Reply = (call: Call) => Response | unknown;
function network(reply: Reply) {
  const calls: Call[] = [];
  const fetch = mockFetch(async (input, init = {}) => {
    const call = { url: new URL(String(input)), init };
    calls.push(call);
    const body = reply(call);
    return body instanceof Response ? body : Response.json(body);
  });
  return { fetch, calls, paths: () => calls.map(({ url }) => `${url.pathname}${url.search}`) };
}
const header = (call: Call | undefined, name: string) => new Headers(call?.init.headers).get(name);

describe("DNSE OTP and Trading Token", () => {
  test("Email OTP is a signed POST without a body to the Sandbox host, and a body-less 200 is success", async () => {
    const { fetch, calls } = network(() => new Response(null, { status: 200 }));
    await connectDnseAuth({ credentials, fetch }).sendEmailOtp();
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.init.method).toBe("POST");
    expect(`${call?.url.origin}${call?.url.pathname}`).toBe("https://sb-openapi.dnse.com.vn/registration/send-email-otp");
    expect(call?.init.body).toBeNull();
    expect(header(call, "X-API-Key")).toBe("fixture-key");
    expect(header(call, "X-Signature")).toMatch(/^Signature keyId="fixture-key",algorithm="hmac-sha256"/);
    expect(header(call, "version")).toBe("2026-07-23");
    expect(header(call, "trading-token")).toBeNull();
  });

  test("the registered OTP method and passcode go as strings and the Trading Token comes back", async () => {
    const { fetch, calls } = network(() => ({ tradingToken: "9ab81e9c-8a81-45aa-8190-b69a1c179d52" }));
    const auth = connectDnseAuth({ credentials, fetch });
    expect(await auth.createTradingToken({ otpType: "email_otp", passcode: "012345" })).toEqual({
      tradingToken: "9ab81e9c-8a81-45aa-8190-b69a1c179d52",
    });
    await auth.createTradingToken({ otpType: "smart_otp", passcode: "654321" });
    expect(calls.map(({ url }) => url.pathname)).toEqual(["/registration/trading-token", "/registration/trading-token"]);
    expect(calls.map(({ init }) => JSON.parse(String(init.body)))).toEqual([
      { otpType: "email_otp", passcode: "012345" },
      { otpType: "smart_otp", passcode: "654321" },
    ]);
    expect(header(calls[0], "Content-Type")).toBe("application/json");
    expect(header(calls[0], "trading-token")).toBeNull();
  });

  test("a refused OTP carries DNSE's code and message with the passcode and secrets scrubbed", async () => {
    const { fetch } = network(() =>
      Response.json(
        { status: 400, code: "OA-100", message: "Invalid input: otp 012345 is wrong for fixture-key and fixture-secret" },
        { status: 400 },
      ));
    const error = await connectDnseAuth({ credentials, fetch })
      .createTradingToken({ otpType: "email_otp", passcode: "012345" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DnseHttpError);
    const refused = error as DnseHttpError;
    expect(refused.status).toBe(400);
    expect(refused.code).toBe("OA-100");
    expect(refused.detail).toBe("Invalid input: otp *** is wrong for *** and ***");
    expect(JSON.stringify([refused.message, refused.detail])).not.toMatch(/012345|fixture-secret|fixture-key/);
  });

  test("a malformed Trading Token reply, odd input and Live fail before or without storing anything", async () => {
    const { fetch, calls } = network(() => ({ token: "wrong-field" }));
    const auth = connectDnseAuth({ credentials, fetch });
    await expect(auth.createTradingToken({ otpType: "email_otp", passcode: "123456" })).rejects.toThrow(
      "Invalid DNSE Trading Token response",
    );
    expect(calls).toHaveLength(1);
    await expect(auth.createTradingToken({ otpType: "sms" as never, passcode: "123456" })).rejects.toThrow("Invalid DNSE OTP");
    await expect(auth.createTradingToken({ otpType: "email_otp", passcode: "12 34" })).rejects.toThrow("Invalid DNSE OTP");
    expect(calls).toHaveLength(1);

    const live = network(() => ({}));
    const liveAuth = connectDnseAuth({ credentials, mode: "live", fetch: live.fetch });
    await expect(liveAuth.sendEmailOtp()).rejects.toThrow("DNSE Accounts require Demo (Sandbox)");
    await expect(liveAuth.createTradingToken({ otpType: "email_otp", passcode: "123456" })).rejects.toThrow(
      "DNSE Accounts require Demo (Sandbox)",
    );
    expect(live.calls).toEqual([]);
  });
});

const accountNo = "0001179019";
const order = { symbol: "FPT", side: "NB", orderType: "LO", price: 94100, quantity: 300, loanPackageId: 1775 } as const;
const placed = (over: Record<string, unknown> = {}) => ({
  id: "1631", accountNo, orderCategory: "NORMAL", marketType: "STOCK", symbol: "FPT", side: "NB", orderType: "LO",
  orderStatus: "PendingNew", price: 94100, quantity: 300, loanPackageId: 1775, transDate: "2026-08-03",
  createdDate: "2026-08-03T07:27:34.272131175Z", modifiedDate: "2026-08-03T07:27:34.272132175Z", ...over,
});
/** Sandbox that owns `accountNo` and answers the order POST with `post`. */
function sandbox(post: Reply) {
  const net = network((call) => {
    if (call.url.pathname === "/accounts") return { accounts: [{ id: "0001" }, { id: accountNo }] };
    return post(call);
  });
  const trading = connectDnseTrading({ credentials, accountNo, fetch: net.fetch });
  const posts = () => net.calls.filter(({ init }) => init.method === "POST");
  return { ...net, trading, posts };
}

describe("DNSE place order", () => {
  test("sends one signed POST for this subaccount with the Trading Token, the package, symbol, side, shares and VND price", async () => {
    const { trading, calls, paths, posts } = sandbox(() => placed());
    const accepted = await trading.placeOrder("token-1", order);
    expect(paths()).toEqual(["/accounts", `/accounts/${accountNo}/orders?marketType=STOCK&orderCategory=NORMAL`]);
    const [call] = posts();
    expect(call?.url.origin).toBe("https://sb-openapi.dnse.com.vn");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      symbol: "FPT", loanPackageId: 1775, orderType: "LO", price: 94100, quantity: 300, side: "NB",
    });
    expect(header(call, "trading-token")).toBe("token-1");
    expect(header(call, "Content-Type")).toBe("application/json");
    expect(header(call, "X-API-Key")).toBe("fixture-key");
    expect(header(call, "X-Signature")).toMatch(/^Signature keyId="fixture-key",algorithm="hmac-sha256",headers="\(request-target\) date"/);
    expect(header(call, "version")).toBe("2026-07-23");
    expect(header(calls[0], "trading-token")).toBeNull();
    expect(accepted).toMatchObject({
      id: "1631", accountNo, symbol: "FPT", side: "NB", price: 94100, quantity: 300, loanPackageId: 1775,
      status: "pending", rawStatus: "PendingNew", transDate: "2026-08-03",
    });
  });

  test("a numeric order id is a string, like a string one", async () => {
    const { trading } = sandbox(() => placed({ id: 1631 }));
    expect((await trading.placeOrder("token-1", order)).id).toBe("1631");
  });

  test("a definite refusal throws DNSE's code and message, and the request is never repeated", async () => {
    for (const status of [400, 401, 403, 422, 429]) {
      const { trading, posts } = sandbox(() =>
        Response.json({ status, code: "OA-003", message: "Thông tin nhập không hợp lệ token-1" }, { status }));
      const error = await trading.placeOrder("token-1", order).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DnseHttpError);
      expect(error).toMatchObject({ status, code: "OA-003", detail: "Thông tin nhập không hợp lệ ***" });
      expect(posts()).toHaveLength(1);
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
      ["response", () => ({ orderStatus: "PendingNew" })],
      ["response", () => placed({ accountNo: "0002" })],
      ["response", () => placed({ symbol: "VNM" })],
      ["response", () => placed({ orderStatus: 5 })],
    ];
    for (const [reason, reply] of cases) {
      const { trading, posts } = sandbox(reply);
      const error = await trading.placeOrder("token-1", order).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DnseUnknownResultError);
      expect((error as DnseUnknownResultError).reason).toBe(reason);
      expect(posts()).toHaveLength(1);
    }
  });

  test("odd input, a subaccount the credentials do not own and Live never reach the order endpoint", async () => {
    const { trading, calls } = sandbox(() => placed());
    for (const bad of [
      { price: 94100.5 }, { price: 0 }, { quantity: 0 }, { quantity: 1.5 }, { loanPackageId: 0 },
      { symbol: "fpt/../x" }, { side: "BUY" }, { orderType: "MP" },
    ]) {
      await expect(trading.placeOrder("token-1", { ...order, ...bad } as never)).rejects.toThrow("Invalid DNSE order");
    }
    await expect(trading.placeOrder("", order)).rejects.toThrow("Invalid DNSE order");
    expect(calls).toEqual([]);

    const net = network((call) => (call.url.pathname === "/accounts" ? { accounts: [{ id: "0001" }] } : placed()));
    await expect(connectDnseTrading({ credentials, accountNo, fetch: net.fetch }).placeOrder("t", order)).rejects.toThrow(
      "DNSE subaccount is unavailable for this Account",
    );
    expect(net.paths()).toEqual(["/accounts"]);

    const live = network(() => placed());
    await expect(connectDnseTrading({ credentials, accountNo, mode: "live", fetch: live.fetch }).placeOrder("t", order)).rejects.toThrow(
      "DNSE Accounts require Demo (Sandbox)",
    );
    expect(live.calls).toEqual([]);
    expect(() => connectDnseTrading({ credentials, accountNo: "1/../2", fetch: live.fetch })).toThrow("Invalid DNSE subaccount number");
  });
});

const bookRow = (over: Record<string, unknown> = {}) => ({
  id: 141, side: "NB", accountNo, symbol: "FPT", price: 94100, priceSecure: 94100, averagePrice: 0, quantity: 300, fillQuantity: 0,
  canceledQuantity: 0, leaveQuantity: 300, orderType: "LO", orderCategory: "NORMAL", orderStatus: "New", loanPackageId: 1775,
  marketType: "STOCK", transDate: "2026-03-16", createdDate: "2026-03-24T03:15:22.226297778Z", modifiedDate: "2026-03-24T03:15:22.358568266Z", ...over,
});
const page = (orders: unknown[], over: Record<string, unknown> = {}) => ({
  orders, pageIndex: 0, pageSize: 100, totalPages: 1, totalRecords: orders.length, ...over,
});
function reads(reply: Reply) {
  const net = network((call) => (call.url.pathname === "/accounts" ? { accounts: [{ id: accountNo }] } : reply(call)));
  return { ...net, trading: connectDnseTrading({ credentials, accountNo, fetch: net.fetch }) };
}

describe("DNSE order reads", () => {
  test("the order book is read per subaccount without a Trading Token, ids as strings, quantities and status as reported", async () => {
    const { trading, paths, calls } = reads(() => page([bookRow(), bookRow({ id: "142", orderStatus: "PartiallyFilled", fillQuantity: 100, leaveQuantity: 200, averagePrice: 94100 })]));
    const orders = await trading.orders();
    expect(paths()).toEqual(["/accounts", `/accounts/${accountNo}/orders?marketType=STOCK&orderCategory=NORMAL&pageIndex=0&pageSize=100`]);
    expect(header(calls[1], "trading-token")).toBeNull();
    expect(header(calls[1], "X-Signature")).toMatch(/^Signature keyId=/);
    expect(orders.map(({ id, status, rawStatus }) => [id, status, rawStatus])).toEqual([
      ["141", "open", "New"], ["142", "partially_filled", "PartiallyFilled"],
    ]);
    expect(orders[1]).toMatchObject({
      accountNo, symbol: "FPT", side: "NB", price: 94100, quantity: 300, filledQuantity: 100, leaveQuantity: 200, canceledQuantity: 0,
      averagePrice: 94100, loanPackageId: 1775, transDate: "2026-03-16", createdAt: "2026-03-24T03:15:22.226297778Z",
    });
  });

  test("every page of a long book is read, and a book that is too long is refused rather than cut short", async () => {
    const pages = reads((call) => {
      const index = Number(call.url.searchParams.get("pageIndex"));
      return page([bookRow({ id: 100 + index })], { pageIndex: index, totalPages: 3, totalRecords: 3 });
    });
    expect((await pages.trading.orders()).map((order) => order.id)).toEqual(["100", "101", "102"]);
    const long = reads((call) => page([bookRow()], { pageIndex: Number(call.url.searchParams.get("pageIndex")), totalPages: 11 }));
    await expect(long.trading.orders()).rejects.toThrow("too long");
  });

  test("a row of another subaccount, market or category, a page of another index, and a malformed row are refused", async () => {
    for (const over of [{ accountNo: "0002" }, { marketType: "DERIVATIVE" }, { orderCategory: "STOP" }, { id: {} }, { side: "BUY" }, { quantity: 1.5 }, { price: "1" }]) {
      await expect(reads(() => page([bookRow(over)])).trading.orders()).rejects.toThrow("Invalid DNSE order response");
    }
    await expect(reads(() => page([bookRow()], { pageIndex: 1 })).trading.orders()).rejects.toThrow("Invalid DNSE order response");
    await expect(reads(() => ({ orders: "none" })).trading.orders()).rejects.toThrow("Invalid DNSE order response");
  });

  test("the order detail carries the rejection reason, and a reply for another order is refused", async () => {
    const detail = reads(() => bookRow({ id: 966, orderStatus: "Rejected", error: "OA-777 price outside the band", lastQuantity: 0 }));
    const rejected = await detail.trading.order("966");
    expect(detail.paths()).toEqual(["/accounts", `/accounts/${accountNo}/orders/966?marketType=STOCK&orderCategory=NORMAL`]);
    expect(rejected).toMatchObject({ id: "966", status: "rejected", error: "OA-777 price outside the band" });
    await expect(detail.trading.order("967")).rejects.toThrow("Invalid DNSE order response");
    await expect(detail.trading.order("1/../2")).rejects.toThrow("Invalid DNSE order id");
    expect(detail.calls.filter(({ url }) => url.pathname.includes("/orders/"))).toHaveLength(2);
    // An empty error string is no reason.
    const clean = reads(() => bookRow({ id: 5, error: "" }));
    expect((await clean.trading.order("5")).error).toBeUndefined();
  });

  test("history is read for a date range, and its dated ids are the order ids of the book", async () => {
    const row = (id: string, transDate: string, over: Record<string, unknown> = {}) => ({
      id, symbol: "HPG", side: "NB", orderType: "LO", orderStatus: "Expired", price: 27200, quantity: 200, fillQuantity: 0,
      leaveQuantity: 0, canceledQuantity: 200, averagePrice: 0, loanPackageId: 5765, transDate,
      createdDate: "2026-03-17T06:44:18.813804Z", modifiedDate: "2026-03-18T15:28:24.44026Z", ...over,
    });
    const history = reads(() => ({
      accountNo, fillQuantity: 0, total: 3, start: 0, end: 3, marketType: "STOCK",
      data: [row("20260312_241", "2026-03-12"), row("20260312_171", "2026-03-12", { orderStatus: "Rejected" }), row("20260310_99", "2026-03-12")],
    }));
    const rows = await history.trading.orderHistory({ from: "2026-02-15", to: "2026-03-18" });
    expect(history.paths()).toEqual(["/accounts", `/accounts/${accountNo}/orders/history?marketType=STOCK&from=2026-02-15&to=2026-03-18`]);
    expect(rows.map(({ id, status, accountNo: no }) => [id, status, no])).toEqual([
      ["241", "expired", accountNo], ["171", "rejected", accountNo],
      // A date that is not the order's own is not an alias for a book id.
      ["20260310_99", "expired", accountNo],
    ]);
    await expect(history.trading.orderHistory({ from: "15/02/2026", to: "2026-03-18" })).rejects.toThrow("Invalid DNSE history range");
    const other = reads(() => ({ accountNo: "0002", marketType: "STOCK", data: [] }));
    await expect(other.trading.orderHistory({ from: "2026-02-15", to: "2026-03-18" })).rejects.toThrow("Invalid DNSE order response");
  });

  test("DNSE statuses map to KVN's, keep unknown names apart, and say which are final", () => {
    expect(["Pending", "PendingNew", "New", "PartiallyFilled", "PendingReplace", "PendingCancel", "Filled", "Canceled", "Cancelled", "Expired", "DoneForDay", "Rejected", "Activated"].map(dnseOrderStatus)).toEqual([
      "pending", "pending", "open", "partially_filled", "pending_replace", "pending_cancel", "filled", "canceled", "canceled", "expired", "done_for_day", "rejected", "unknown",
    ]);
    expect((["pending", "open", "partially_filled", "pending_replace", "pending_cancel", "unknown"] as const).some(dnseOrderIsFinal)).toBe(false);
    expect((["filled", "canceled", "expired", "done_for_day", "rejected"] as const).every(dnseOrderIsFinal)).toBe(true);
  });
});

describe("DNSE executions", () => {
  // DNSE's own STOCK example (spec 2026-09-15): reports come unordered and one is repeated.
  const report = (over: Record<string, unknown> = {}) => ({
    id: 1651, side: "NB", accountNo, symbol: "HPG", price: 24250, quantity: 500, orderType: "LO", orderStatus: "PartiallyFilled",
    fillQuantity: 100, lastQuantity: 100, lastPrice: 24250, averagePrice: 24250, transDate: "2026-07-13",
    createdDate: "2026-07-13T06:50:36.532741Z", modifiedDate: "2026-07-13T06:50:51.613222Z", taxRate: 0, exchangeFeeRate: 0,
    feeRate: 0.00027, leaveQuantity: 400, canceledQuantity: 0, error: "", priceSecure: 24250, loanPackageId: 5757,
    metadata: '{"orderSession":"OPEN","eventNo":3}', ...over,
  });
  const second = { fillQuantity: 200, lastPrice: 24200, averagePrice: 24225, leaveQuantity: 300, modifiedDate: "2026-07-13T06:50:59.052768Z" };
  const detail = (reports: unknown[] | undefined, over: Record<string, unknown> = {}) => ({
    ...report({ ...second, orderCategory: "NORMAL", marketType: "STOCK", exchangeFeeRate: 0.00027 }), ...over,
    ...(reports ? { reports } : {}),
  });
  const example = [
    report(), report(),
    report({ orderStatus: "PendingNew", fillQuantity: 0, lastQuantity: 0, lastPrice: 0, averagePrice: 0, error: "<no value>", modifiedDate: "2026-07-13T06:50:36.532743Z" }),
    report({ orderStatus: "New", fillQuantity: 0, lastQuantity: 0, lastPrice: 0, averagePrice: 0, modifiedDate: "2026-07-13T06:50:36.545128Z" }),
    report(second),
  ];

  test("several fills of one order come from reports whose filled total rose by their last quantity, in order, once each", async () => {
    const read = reads(() => detail(example));
    const { order, fills, complete } = await read.trading.executions("1651");
    expect(read.paths()).toEqual(["/accounts", `/accounts/${accountNo}/executions/1651?marketType=STOCK&orderCategory=NORMAL`]);
    expect(header(read.calls[1], "trading-token")).toBeNull();
    expect(order).toMatchObject({ id: "1651", filledQuantity: 200, averagePrice: 24225 });
    expect(complete).toBe(true);
    expect(fills).toEqual([
      { id: `${accountNo}:2026-07-13_1651#100`, orderId: "1651", accountNo, symbol: "HPG", side: "NB", quantity: 100, price: 24250,
        time: "2026-07-13T06:50:51.613222Z", feeRate: 0.00027, taxRate: 0 },
      { id: `${accountNo}:2026-07-13_1651#200`, orderId: "1651", accountNo, symbol: "HPG", side: "NB", quantity: 100, price: 24200,
        time: "2026-07-13T06:50:59.052768Z", feeRate: 0.00027, taxRate: 0 },
    ]);
  });

  test("an order that reports only its average price and filled total yields no fill, and neither does a jump of two fills", async () => {
    const bare = await reads(() => detail(undefined)).trading.executions("1651");
    expect(bare).toMatchObject({ fills: [], complete: false, order: { filledQuantity: 200, averagePrice: 24225 } });
    // The 100 → 300 step is two or more fills at an unknown split: nothing is derived from the totals.
    const jump = await reads(() => detail([report(), report({ ...second, fillQuantity: 300 })], { fillQuantity: 300 })).trading.executions("1651");
    expect(jump.complete).toBe(false);
    expect(jump.fills.map((fill) => fill.quantity)).toEqual([100]);
    // A board-lot order fills in lots of 100 shares; an odd 50 is not taken as a fill.
    const odd = await reads(() => detail([report({ fillQuantity: 50, lastQuantity: 50 })], { fillQuantity: 50 })).trading.executions("1651");
    expect(odd).toMatchObject({ fills: [], complete: false });
  });

  test("two subaccounts trading the same symbol keep their fills apart, and a report of another order or subaccount is refused", async () => {
    const other = "0001179020";
    const net = network((call) => {
      if (call.url.pathname === "/accounts") return { accounts: [{ id: accountNo }, { id: other }] };
      const no = call.url.pathname.split("/")[2];
      return detail([report({ accountNo: no }), report({ ...second, accountNo: no })], { accountNo: no });
    });
    const [a, b] = await Promise.all([accountNo, other].map((no) => connectDnseTrading({ credentials, accountNo: no, fetch: net.fetch }).executions("1651")));
    expect(a?.fills.map((fill) => fill.accountNo)).toEqual([accountNo, accountNo]);
    expect(b?.fills.map((fill) => fill.accountNo)).toEqual([other, other]);
    expect(new Set([...(a?.fills ?? []), ...(b?.fills ?? [])].map((fill) => fill.id)).size).toBe(4);
    for (const over of [{ accountNo: other }, { id: 1652 }, { symbol: "FPT" }, { side: "NS" }, { transDate: "2026-07-14" }, { lastQuantity: -1 }]) {
      await expect(reads(() => detail([report(over)])).trading.executions("1651")).rejects.toThrow("Invalid DNSE order response");
    }
    await expect(reads(() => detail(example)).trading.executions("1652")).rejects.toThrow("Invalid DNSE order response");
  });
});
