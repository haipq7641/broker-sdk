import { describe, expect, test } from "vitest";
import { connectDnsePreflight } from "../src/dnse-preflight";
import { mockFetch } from "./mock-fetch";

const credentials = { apiKey: "fixture-key", apiSecret: "fixture-secret" };
const accountNo = "0001179019";

const secdef = (over: Record<string, unknown> = {}) => ({
  marketId: "STO", boardId: "G1", isin: "VN000000FPT0", symbol: "FPT", productGrpId: "STO", securityGroupId: "ST",
  basicPrice: 94.1, ceilingPrice: 100.6, floorPrice: 87.6, securityStatus: "NO_HALT",
  symbolAdminStatusCode: "NRM", symbolTradingMethodStatusCode: "NRM", symbolTradingSanctionStatusCode: "NRM",
  finalTradeDate: null, listingDate: "2007-11-15T00:00:00Z", time: "2026-08-04 08:00:24.008", ...over,
});
const loanPackage = (id: number, name: string, initialRate: number) => ({
  id, name, initialRate, interestRate: 0.125, liquidRate: 0.3, maintenanceRate: 0.4, type: "M",
  brokerFirmBuyingFeeRate: 0, brokerFirmSellingFeeRate: 0,
});

type Reply = (url: URL, init: RequestInit) => unknown;
function setup(reply: Reply, options: { mode?: "demo" | "live"; accountNo?: string } = {}) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch = mockFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.pathname === "/accounts") return Response.json({ accounts: [{ id: "0001" }, { id: accountNo }] });
    const body = reply(url, init);
    return body instanceof Response ? body : Response.json(body);
  });
  const reads = connectDnsePreflight({
    credentials, accountNo: options.accountNo ?? accountNo, mode: options.mode ?? "demo", fetch,
  });
  return { reads, calls, paths: () => calls.map(({ url }) => `${url.pathname}${url.search}`) };
}

describe("DNSE Demo preflight reads", () => {
  test("lists the loan packages of this subaccount and symbol, cash first, as integers", async () => {
    const { reads, calls, paths } = setup((url) => {
      expect(url.origin).toBe("https://sb-openapi.dnse.com.vn");
      return { symbol: "FPT", marketType: "STOCK", loanPackages: [loanPackage(5757, "Margin 50%", 0.5), loanPackage(1775, "GD Tiền mặt", 1)] };
    });
    expect(await reads.loanPackages("FPT")).toEqual([
      { id: 1775, name: "GD Tiền mặt", kind: "cash", initialRate: 1, interestRate: 0.125 },
      { id: 5757, name: "Margin 50%", kind: "margin", initialRate: 0.5, interestRate: 0.125 },
    ]);
    expect(paths()).toEqual(["/accounts", `/accounts/${accountNo}/loan-packages?marketType=STOCK&symbol=FPT`]);
    const headers = new Headers(calls[1]?.init.headers);
    expect(headers.get("X-API-Key")).toBe("fixture-key");
    expect(headers.get("version")).toBe("2026-07-23");
  });

  test("a loan package reply for another symbol or market is refused, never substituted", async () => {
    const wrong = setup(() => ({ symbol: "VNM", marketType: "STOCK", loanPackages: [loanPackage(1775, "GD Tiền mặt", 1)] }));
    await expect(wrong.reads.loanPackages("FPT")).rejects.toThrow("Invalid DNSE loan package response");
    const derivative = setup(() => ({ symbol: "FPT", marketType: "DERIVATIVE", loanPackages: [loanPackage(1, "x", 1)] }));
    await expect(derivative.reads.loanPackages("FPT")).rejects.toThrow("Invalid DNSE loan package response");
    const twice = setup(() => ({ symbol: "FPT", marketType: "STOCK", loanPackages: [loanPackage(1, "a", 1), loanPackage(1, "b", 0.5)] }));
    await expect(twice.reads.loanPackages("FPT")).rejects.toThrow("Invalid DNSE loan package response");
  });

  test("reads buying and selling power for a package and a VND price", async () => {
    const { reads, paths } = setup(() => ({ qmaxBuy: 10955, qmaxSell: 400, price: 94100, pp0Buy: 289848593 }));
    expect(await reads.ppse({ symbol: "FPT", loanPackageId: 1775, price: 94100 })).toEqual({
      qmaxBuy: 10955, qmaxSell: 400, price: 94100, pp0Buy: 289848593,
    });
    expect(paths()).toEqual(["/accounts", `/accounts/${accountNo}/ppse?marketType=STOCK&symbol=FPT&loanPackageId=1775&price=94100`]);
    const bad = setup(() => ({ qmaxBuy: -1, qmaxSell: 0, price: 94100 }));
    await expect(bad.reads.ppse({ symbol: "FPT", loanPackageId: 1, price: 94100 })).rejects.toThrow("Invalid DNSE PPSE response");
    const fractional = setup(() => ({ qmaxBuy: 1.5, qmaxSell: 0, price: 94100 }));
    await expect(fractional.reads.ppse({ symbol: "FPT", loanPackageId: 1, price: 94100 })).rejects.toThrow("Invalid DNSE PPSE response");
  });

  test("normalizes secdef prices from thousand VND to whole VND", async () => {
    const { reads, paths } = setup(() => [secdef()]);
    expect(await reads.secdef("FPT")).toEqual([{
      symbol: "FPT", marketId: "STO", securityGroupId: "ST", boardId: "G1",
      basicVnd: 94100, ceilingVnd: 100600, floorVnd: 87600,
      securityStatus: "NO_HALT", sanctionStatus: "NRM",
    }]);
    expect(paths()).toEqual(["/price/FPT/secdef?boardId=G1"]);
  });

  test("refuses secdef prices that are already VND or off the thousand-VND grid", async () => {
    const vnd = setup(() => [secdef({ basicPrice: 94100, ceilingPrice: 100600, floorPrice: 87600 })]);
    await expect(vnd.reads.secdef("FPT")).rejects.toThrow("thousand VND");
    const fraction = setup(() => [secdef({ ceilingPrice: 100.6004 })]);
    await expect(fraction.reads.secdef("FPT")).rejects.toThrow("Invalid DNSE secdef response");
    const inverted = setup(() => [secdef({ floorPrice: 110, ceilingPrice: 100.6 })]);
    await expect(inverted.reads.secdef("FPT")).rejects.toThrow("Invalid DNSE secdef response");
  });

  test("keeps only secdef rows of the requested symbol on the round-lot board", async () => {
    const { reads } = setup(() => [
      secdef(), secdef({ symbol: "VNM" }), secdef({ boardId: "G4" }), secdef({ marketId: "STX", productGrpId: "STX" }),
    ]);
    const rows = await reads.secdef("FPT");
    expect(rows.map((row) => [row.symbol, row.marketId, row.boardId])).toEqual([["FPT", "STO", "G1"], ["FPT", "STX", "G1"]]);
  });

  test("reads the HOSE round-lot trading session", async () => {
    const { reads, paths } = setup(() => ({ tradingSessions: [
      { marketId: "STX", boardId: "G1", tscProdGrpId: "STX", tradingSessionId: "99", eventId: "AB2", time: "2026-06-26 14:45:00.960" },
      { marketId: "STO", boardId: "G1", tscProdGrpId: "STO", tradingSessionId: "40", eventId: "AB1", time: "2026-06-26 09:15:00.100" },
    ] }));
    expect(await reads.tradingSession()).toEqual({ id: "40", eventId: "AB1", time: "2026-06-26 09:15:00.100" });
    expect(paths()).toEqual(["/market/trading-session?boardId=G1&tscProdGrpId=STO"]);
    const none = setup(() => ({ tradingSessions: [] }));
    await expect(none.reads.tradingSession()).rejects.toThrow("no HOSE round-lot trading session");
  });

  test("checks the subaccount against the credentials before any scoped read, and rejects Live and odd input before any request", async () => {
    const unknown = setup(() => { throw new Error("no scoped read expected"); }, { accountNo: "0009" });
    await expect(unknown.reads.loanPackages("FPT")).rejects.toThrow("DNSE subaccount is unavailable");
    await expect(unknown.reads.ppse({ symbol: "FPT", loanPackageId: 1, price: 94100 })).rejects.toThrow("DNSE subaccount is unavailable");
    expect(unknown.paths()).toEqual(["/accounts"]);

    const live = setup(() => [], { mode: "live" });
    await expect(live.reads.secdef("FPT")).rejects.toThrow("DNSE Accounts require Demo (Sandbox)");
    await expect(live.reads.loanPackages("FPT")).rejects.toThrow("DNSE Accounts require Demo (Sandbox)");
    expect(live.calls).toEqual([]);

    const { reads, calls } = setup(() => []);
    await expect(reads.secdef("FPT/../accounts")).rejects.toThrow("Invalid DNSE symbol");
    await expect(reads.loanPackages("fpt")).rejects.toThrow("Invalid DNSE symbol");
    await expect(reads.ppse({ symbol: "FPT", loanPackageId: 1.5, price: 94100 })).rejects.toThrow("Invalid DNSE PPSE query");
    await expect(reads.ppse({ symbol: "FPT", loanPackageId: 1, price: Number.NaN })).rejects.toThrow("Invalid DNSE PPSE query");
    expect(() => connectDnsePreflight({ credentials, accountNo: "1/../2", fetch: mockFetch(async () => Response.json({})) }))
      .toThrow("Invalid DNSE subaccount number");
    expect(calls).toEqual([]);
  });
});
