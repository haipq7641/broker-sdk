import { expect, test } from "vitest";
import { binanceIdentities } from "../src/index.js";

test("independent demo keys resolve Spot UID and Futures alias", async () => {
  const calls: string[] = [];
  const result = await binanceIdentities({ apiKey: "a", apiSecret: "s", futuresApiKey: "b", futuresApiSecret: "t" }, "demo", (async (url, init) => {
    const key = new Headers(init?.headers).get("X-MBX-APIKEY");
    calls.push(new URL(String(url)).pathname + ":" + key);
    return Response.json(key === "a" ? { uid: 123 } : [{ accountAlias: "f" }]);
  }) as typeof fetch);
  expect(calls).toEqual(["/api/v3/account:a", "/fapi/v2/balance:b"]);
  expect(result).toEqual(["spot:123", "futures:f"]);
});

test("no identity inferred from API key when UID is absent", async () => {
  await expect(binanceIdentities({ apiKey: "a", apiSecret: "s" }, "live", (async (_url) => Response.json({})) as typeof fetch)).rejects.toThrow("UID");
});
