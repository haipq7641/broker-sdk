import { expect, test } from "vitest";
import { perpHistory, spotHistory } from "../src/hyperliquid-reads";

const spotMeta = {
  tokens: [
    { name: "USDC", index: 0, szDecimals: 8 },
    { name: "PURR", index: 1, szDecimals: 0 },
    { name: "HYPE", index: 150, szDecimals: 2 },
    { name: "USDT0", index: 268, szDecimals: 2 },
  ],
  universe: [
    { name: "PURR/USDC", tokens: [1, 0], index: 0 },
    { name: "@107", tokens: [150, 0], index: 107 },
    { name: "@200", tokens: [150, 268], index: 200 },
  ],
};
// Buys pay the fee in the base token they receive, sells in the quote.
const buy = {
  coin: "@107",
  oid: 3,
  tid: 1,
  time: 4,
  px: "20.5",
  sz: "1",
  side: "B",
  startPosition: "0.0",
  fee: "0.0007",
  feeToken: "HYPE",
  closedPnl: "0.0",
};
const sell = { ...buy, tid: 2, time: 5, px: "21", sz: "0.99", side: "A", startPosition: "0.9993", fee: "0.014553", feeToken: "USDC", closedPnl: "0.49" };
function fixture(rows: unknown[], status = 200) {
  return {
    fetch: (async (_url, init) => {
      const { type, aggregateByTime } = JSON.parse(String(init?.body));
      if (type === "spotMeta") return Response.json(spotMeta);
      if (type === "meta") return Response.json({ universe: [{ name: "HYPE" }] });
      expect(type).toBe("userFillsByTime");
      expect(aggregateByTime).toBe(false);
      return Response.json(rows, { status });
    }) as typeof fetch,
  };
}

test("resolves @N and named pairs to base, quote and lot, apart from a perp of the same symbol", async () => {
  const perp = { ...buy, coin: "HYPE", tid: 9, time: 5, startPosition: "0", feeToken: "USDC" };
  const rows = [buy, sell, perp, { ...buy, coin: "PURR/USDC", tid: 3, time: 6, feeToken: "PURR", fee: "0" }];
  const spot = await spotHistory("wallet", 10, fixture(rows));
  expect(spot.fills.map((f) => [f.asset, f.pair, f.quote, f.lot])).toEqual([
    ["HYPE", "@107", "USDC", "0.01"],
    ["HYPE", "@107", "USDC", "0.01"],
    ["PURR", "PURR/USDC", "USDC", "1"],
  ]);
  expect(spot.coverage).toBe("partial");
  expect(spot.exhausted).toBe(true);
  const perps = await perpHistory("wallet", 10, fixture(rows));
  expect(perps.fills.map((f) => [f.asset, f.id])).toEqual([["HYPE", "9"]]);
});

test("a base-token fee reduces the units received; a quote fee leaves the units sold", async () => {
  const { fills } = await spotHistory("wallet", 10, fixture([buy, sell, { ...sell, tid: 4, fee: "-0.0001", feeToken: "HYPE" }]));
  expect(fills.map((f) => [f.side, f.quantity, f.units, f.fee, f.feeCurrency])).toEqual([
    ["Buy", "1", "0.9993", "0.0007", "HYPE"],
    ["Sell", "0.99", "0.99", "0.014553", "USDC"],
    ["Sell", "0.99", "0.9899", "-0.0001", "HYPE"],
  ]);
});

test("the broker's own spot P&L is kept as evidence, never as gross", async () => {
  const { fills } = await spotHistory("wallet", 10, fixture([sell]));
  expect(fills[0]).toMatchObject({ gross: null, closedPnl: "0.49", startPosition: "0.9993" });
});

test("an unknown spot pair keeps the read partial instead of dropping it silently", async () => {
  const result = await spotHistory("wallet", 10, fixture([{ ...buy, coin: "@999" }]));
  expect(result).toMatchObject({ fills: [], exhausted: false, coverage: "partial" });
});

test("empty, denied, repeated and saturated pages", async () => {
  expect((await spotHistory("wallet", 10, fixture([]))).coverage).toBe("empty");
  await expect(spotHistory("wallet", 10, fixture([], 403))).rejects.toThrow();
  expect((await spotHistory("wallet", 10, fixture([buy, buy]))).fills).toHaveLength(1);
  await expect(spotHistory("wallet", 10, fixture([buy, { ...buy, sz: "2" }]))).rejects.toThrow("Conflicting fill");
  expect(await spotHistory("wallet", 10, fixture(Array(2000).fill(buy)), 4)).toMatchObject({ exhausted: false, coverage: "partial" });
});
