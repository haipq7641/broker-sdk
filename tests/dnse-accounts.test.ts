import { expect, test, vi } from "vitest";
import { connect, listBrokers } from "../src/index.js";

const credentials = { apiKey: "fixture-key", apiSecret: "fixture-secret" };
const accountNo = "0000123";

function fixture() {
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://sb-openapi.dnse.com.vn");
    expect(init?.method).toBe("GET");
    expect(new Headers(init?.headers).get("X-API-Key")).toBe(credentials.apiKey);
    if (url.pathname === "/accounts") {
      return Response.json({ accounts: [{ id: "0000122" }, { id: accountNo }] });
    }
    if (url.pathname === `/accounts/${accountNo}/balances`) {
      return Response.json({ stock: { totalCash: 400000, availableCash: 300000, totalDebt: 10000 } });
    }
    if (url.pathname === `/accounts/${accountNo}/positions`) {
      expect(url.searchParams.get("marketType")).toBe("STOCK");
      return Response.json({ positions: [
        { id: 12, accountNo, symbol: "FPT", side: "NB", openQuantity: 5, costPrice: 80000, marketPrice: 90000 },
      ] });
    }
    throw new Error(`Unexpected fixture path ${url.pathname}`);
  });
  return Object.assign(fetch, { preconnect: () => {} });
}

test("reads only the chosen DNSE Sandbox subaccount as VND and stock quantities", async () => {
  const fetch = fixture();
  const snapshot = await connect({ broker: "dnse", credentials: { ...credentials, accountNo }, fetch }).fetchSnapshot();
  expect(snapshot.accounts).toEqual([{
    id: accountNo, name: accountNo, currency: "VND", environment: "paper", equity: 840000, balance: 400000, cash: 300000,
    positions: [{ id: "12", symbol: "FPT", quantity: 5, marketValue: 450000, averageEntryPrice: 80000, assetClass: "equity" }],
    trades: [],
  }]);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(listBrokers().find((broker) => broker.id === "dnse")).toMatchObject({
    modes: ["demo"], testNetworkName: "sandbox",
  });
});

test("rejects an unknown subaccount before making any scoped read, and rejects Live before sending credentials", async () => {
  const fetch = fixture();
  await expect(connect({ broker: "dnse", credentials: { ...credentials, accountNo: "123" }, fetch }).fetchSnapshot())
    .rejects.toThrow("DNSE subaccount is unavailable");
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(connect({ broker: "dnse", mode: "live", credentials, fetch }).fetchSnapshot())
    .rejects.toThrow("DNSE Accounts require Demo (Sandbox)");
  expect(fetch).toHaveBeenCalledTimes(1);
});
