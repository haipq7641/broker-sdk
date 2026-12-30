import { expect, test } from "vitest";
import { parseDnseEvent } from "../src/dnse-events";
import { connectDnseModify } from "../src/dnse-modify";
import { connectDnsePreflight } from "../src/dnse-preflight";
import { connectDnseTrading, DnseUnknownResultError } from "../src/dnse-trading";
import { connect } from "../src/index.js";
import { mockFetch } from "./mock-fetch";

// Answers DNSE Sandbox gave on 2026-12-30 (KVN's scripts/dnse-sandbox-probe.ts), with the account number and the sums made up.
// They differ from the OpenAPI the other DNSE tests follow, and both must be read.
const credentials = { apiKey: "fixture-key", apiSecret: "fixture-secret" };
const accountNo = "0001";

const order = (over: Record<string, unknown> = {}) => ({
  id: 29601, side: "NB", accountNo, symbol: "FPT", orderType: "LO", price: 45400, quantity: 200, fillQuantity: 200, canceledQuantity: 0,
  leaveQuantity: 0, orderStatus: "Filled", loanPackageId: 8386, marketType: "STOCK", transDate: "2026-12-30T00:00:00.000Z",
  createdDate: "2026-12-30T04:48:21.748Z", modifiedDate: "2026-12-30T04:48:22.957Z", ...over,
});
const deal = (over: Record<string, unknown> = {}) => ({
  accountNo, accumulateQuantity: 200, averageClosePrice: 0, averageCostPrice: 45400, breakEvenPrice: 45500, closedQuantity: 0, costPrice: 45400,
  createdDate: "2026-12-30T04:48:22.958517333Z", id: 3452, investorId: "1", loanPackageId: 8386, marketPrice: 45400,
  modifiedDate: "2026-12-30T04:48:22.958517333Z", openQuantity: 200, realizedProfit: 0, side: "BUY", status: "OPEN", symbol: "FPT",
  tradeQuantity: 0, unrealizedProfit: 0, ...over,
});
const loanPackage = (id: number, name: string, initialRate: number) => ({
  id, name, initialRate, interestRate: 0.125, liquidRate: 0.3, maintenanceRate: 0.4, type: "M",
  brokerFirmBuyingFeeRate: 0, brokerFirmSellingFeeRate: 0,
});

/** Sandbox answering `replies` by method and the path below the account. */
function sandbox(replies: Record<string, () => unknown>) {
  const calls: string[] = [];
  const fetch = mockFetch(async (input, init = {}) => {
    const path = new URL(String(input)).pathname;
    if (path === "/accounts") return Response.json({ accounts: [{ id: accountNo }] });
    const call = `${init.method} ${path.replace(`/accounts/${accountNo}/`, "")}`;
    calls.push(call);
    const reply = replies[call]?.();
    if (reply === undefined) return new Response("404 page not found", { status: 404 });
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { calls, access: { credentials, accountNo, fetch } };
}

const holdings = async (deals: unknown) => {
  const { access } = sandbox({
    "GET balances": () => ({ stock: { totalCash: 400000, availableCash: 300000, totalDebt: 0 } }),
    "GET positions": () => ({ deals, pageIndex: 1, pageNumber: 1, pageSize: 1, total: 1 }),
  });
  const { accounts } = await connect({ broker: "dnse", credentials: { ...credentials, accountNo }, fetch: access.fetch }).fetchSnapshot();
  return accounts[0]?.positions;
};

test("positions come as `deals`, which is null for an account that holds nothing", async () => {
  expect(await holdings(null)).toEqual([]);
  expect(await holdings([deal()])).toEqual([
    { id: "3452", symbol: "FPT", quantity: 200, marketValue: 9080000, averageEntryPrice: 45400, assetClass: "equity" },
  ]);
  expect(await holdings([deal({ side: "SELL" })])).toMatchObject([{ quantity: -200 }]);
  await expect(holdings([deal({ side: "?" })])).rejects.toThrow("Invalid DNSE stock position");
  await expect(holdings(undefined)).rejects.toThrow("Invalid DNSE stock positions response");
});

test("loan packages come without the symbol and market they were asked for", async () => {
  const { access } = sandbox({
    "GET loan-packages": () => ({ loanPackages: [loanPackage(7979, "RocketX", 0.5), loanPackage(8386, "GD Tiền mặt", 1)] }),
  });
  expect(await connectDnsePreflight(access).loanPackages("FPT")).toEqual([
    { id: 8386, name: "GD Tiền mặt", kind: "cash", initialRate: 1, interestRate: 0.125 },
    { id: 7979, name: "RocketX", kind: "margin", initialRate: 0.5, interestRate: 0.125 },
  ]);
});

test("the book comes whole, without a page count, and history without its envelope", async () => {
  const { access, calls } = sandbox({
    "GET orders": () => ({ orders: [order(), order({ id: 29602 })] }),
    "GET orders/history": () => ({ data: [order()], pageIndex: 1, pageNumber: 1, pageSize: 1, total: 1 }),
  });
  const trading = connectDnseTrading(access);
  expect((await trading.orders()).map(({ id }) => id)).toEqual(["29601", "29602"]);
  expect((await trading.orderHistory({ from: "2026-12-23", to: "2026-12-30" })).map(({ id }) => id)).toEqual(["29601"]);
  expect(calls).toEqual(["GET orders", "GET orders/history"]);
});

test("a cancel is answered with nothing (204), so the order is read once to say what became of it", async () => {
  const gone = () => new Response(null, { status: 204 });
  const { access, calls } = sandbox({
    "DELETE orders/29602": gone,
    "GET orders/29602": () => order({ id: 29602, orderStatus: "PendingCancel", fillQuantity: 0, leaveQuantity: 200 }),
  });
  expect(await connectDnseModify(access).cancelOrder("token", "29602")).toMatchObject({ id: "29602", status: "pending_cancel" });
  expect(calls).toEqual(["DELETE orders/29602", "GET orders/29602"]);

  // DNSE took the cancel but the order cannot be read: its state is unknown, and the cancel is not sent again.
  const unread = sandbox({ "DELETE orders/29602": gone });
  await expect(connectDnseModify(unread.access).cancelOrder("token", "29602")).rejects.toThrow(DnseUnknownResultError);
  expect(unread.calls).toEqual(["DELETE orders/29602", "GET orders/29602"]);
});

test("stream messages wrap the order and the position", () => {
  const { side: _, ...held } = deal();
  expect(parseDnseEvent({ T: "do", channel: "order.STOCK.json", order: order({ orderStatus: "PartiallyFilled", fillQuantity: 100 }) }))
    .toMatchObject({ kind: "order", order: { id: "29601", accountNo, status: "partially_filled", filledQuantity: 100 } });
  expect(parseDnseEvent({ T: "dp", channel: "position.STOCK.json", position: { ...held, marketType: "STOCK", side: "NB" } }))
    .toMatchObject({ kind: "position", position: { id: "3452", accountNo, symbol: "FPT", side: "NB", openQuantity: 200 } });
  expect(parseDnseEvent({ T: "do", channel: "order.STOCK.json", order: { id: 1 } })).toEqual({ kind: "unparsed" });
  expect(parseDnseEvent({ T: "do", channel: "order.STOCK.json", order: order({ orderCategory: "STOP" }) })).toBeUndefined();
});
