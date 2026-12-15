import { describe, expect, it } from "vitest";

import { leverageBrackets } from "../src/orders.js";

const credentials = { apiKey: "live-key", apiSecret: "live-secret" };
const row = (floor: number, cap: number, rate: number, cum: number, initialLeverage: number) => ({
  bracket: 1,
  initialLeverage,
  notionalCap: cap,
  notionalFloor: floor,
  maintMarginRatio: rate,
  cum,
});
const rows = [row(0, 50_000, 0.004, 0, 125), row(50_000, 500_000, 0.005, 50, 100)];
const btcusdt = { symbol: "BTCUSDT", brackets: rows };

const answering = (body: unknown, status = 200, calls: { method?: string | undefined; url: URL; key?: string | undefined }[] = []) =>
  ((input: string | URL, init?: RequestInit) => {
    calls.push({ method: init?.method, url: new URL(String(input)), key: (init?.headers as Record<string, string>)["X-MBX-APIKEY"] });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
const read = (body: unknown, status?: number) => leverageBrackets(credentials, "BTCUSDT", { fetch: answering(body, status) });

describe("leverageBrackets", () => {
  it("reads one contract's brackets of a live key with one signed GET and no acknowledgement", async () => {
    const calls: Parameters<typeof answering>[2] = [];
    expect(await leverageBrackets(credentials, "BTCUSDT", { fetch: answering([btcusdt], 200, calls) })).toEqual([
      { notionalFloor: 0, notionalCap: 50_000, maintenanceMarginRate: 0.004, maintenanceAmount: 0, maxLeverage: 125 },
      { notionalFloor: 50_000, notionalCap: 500_000, maintenanceMarginRate: 0.005, maintenanceAmount: 50, maxLeverage: 100 },
    ]);
    expect(calls).toHaveLength(1);
    const { method, url, key } = calls![0]!;
    expect(`${method} ${url.origin}${url.pathname}`).toBe("GET https://fapi.binance.com/fapi/v1/leverageBracket");
    expect(url.searchParams.get("symbol")).toBe("BTCUSDT");
    expect(url.searchParams.get("signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe("live-key");
  });

  it("accepts a bare object, and puts brackets in ascending order", async () => {
    expect((await read({ ...btcusdt, brackets: [...rows].reverse() })).map((b) => b.notionalFloor)).toEqual([0, 50_000]);
  });

  it("takes only the exact contract", async () => {
    const usdc = { symbol: "BTCUSDC", brackets: [row(0, 1000, 0.01, 0, 50)] };
    expect((await read([usdc, btcusdt]))[0]!.maxLeverage).toBe(125);
    for (const body of [[usdc], usdc, [], null, { ...btcusdt, brackets: [] }])
      await expect(read(body)).rejects.toThrow("no leverage brackets for BTCUSDT");
  });

  it("refuses an adjusted account: Binance does not say whether its bounds include the multiplier", async () => {
    for (const notionalCoef of [1.5, "4.0", "?"])
      await expect(read([{ ...btcusdt, notionalCoef }])).rejects.toThrow(`notionalCoef ${notionalCoef}`);
    for (const notionalCoef of [1, "1.0"]) expect(await read([{ ...btcusdt, notionalCoef }])).toHaveLength(2);
  });

  it("refuses a bracket with a missing value", async () => {
    const { cum: _, ...incomplete } = rows[1]!;
    await expect(read([{ ...btcusdt, brackets: [rows[0], incomplete] }])).rejects.toThrow("unexpected shape");
  });

  it("passes Binance's own reason through", async () => {
    await expect(read({ code: -2015, msg: "Invalid API-key, IP, or permissions for action." }, 401)).rejects.toThrow(
      "Binance rejected the credentials (401): Invalid API-key, IP, or permissions for action.",
    );
  });
});
