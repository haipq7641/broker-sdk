import { describe, expect, test } from "vitest";
import { createDnseClient, signDnseRequest } from "../src/dnse";

const credentials = { apiKey: "fixture-key", apiSecret: "fixture-secret" };

describe("DNSE REST", () => {
  test("matches the DNSE signing format with a fixed HMAC vector", () => {
    const signature = signDnseRequest({
      ...credentials,
      method: "GET",
      path: "/price/ohlc",
      date: new Date("2026-05-15T07:11:30Z"),
      nonce: "26c4b530cf12427d95bf691e39aa8d74",
    });
    expect(signature.get("Date")).toBe("Fri, 15 May 2026 07:11:30 +0000");
    // Beside Date it would have to be the signed one: Sandbox refuses the request (INVALID_SIGNATURE).
    expect(signature.has("X-Aux-Date")).toBe(false);
    expect(signature.get("X-Signature")).toBe(
      'Signature keyId="fixture-key",algorithm="hmac-sha256",headers="(request-target) date",signature="ANyHlWziCnwL8QNdHRXUXVP6l9Ika9sn7NKwMHxckec%3D",nonce="26c4b530cf12427d95bf691e39aa8d74"',
    );
  });

  test("requests validated instrument pages and OHLC from the requested environment", async () => {
    const requests: Request[] = [];
    const instruments = {
      data: [{ symbol: "FPT", marketId: "STO", securityGroupId: "ST", name: "Công ty Cổ phần FPT" }],
      total: 101, page: 2, pageSize: 100,
    };
    const ohlc = { t: [1773715500], o: [23.8], h: [23.9], l: [23.7], c: [23.75], v: [100], nextTime: 0 };
    const client = createDnseClient({
      ...credentials,
      mode: "demo",
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        return Response.json(requests.length === 1 ? instruments : ohlc);
      },
    });
    expect(await client.getInstruments({ marketId: "STO", securityGroupId: "ST", limit: 100, page: 2 })).toEqual(instruments);
    const args = { symbol: "FPT", type: "STOCK", resolution: "15", from: 1773715400, to: 1773715600 } as const;
    expect(await client.getOhlc(args)).toEqual(ohlc);
    expect(requests[0]?.url).toBe("https://sb-openapi.dnse.com.vn/market/instruments?marketId=STO&securityGroupId=ST&limit=100&page=2");
    expect(requests[1]?.url).toBe("https://sb-openapi.dnse.com.vn/price/ohlc?symbol=FPT&type=STOCK&resolution=15&from=1773715400&to=1773715600");
    expect(requests[1]?.headers.get("version")).toBe("2026-07-23");
    expect(requests[1]?.headers.get("X-API-Key")).toBe("fixture-key");
    expect(requests[1]?.headers.get("X-Signature")).not.toBe(requests[0]?.headers.get("X-Signature"));

    const malformed = createDnseClient({
      ...credentials,
      mode: "live",
      fetch: async (url) => {
        expect(new URL(url).hostname).toBe("openapi.dnse.com.vn");
        return Response.json({ ...ohlc, l: [] });
      },
    });
    await expect(malformed.getOhlc(args)).rejects.toThrow("Invalid DNSE OHLC response");
  });
});
