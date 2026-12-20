import { expect, test } from "vitest";
import { perpHistory, positionGap } from "../src/hyperliquid-reads";

const fill = {
  coin: "ETH",
  oid: 3,
  tid: 1,
  time: 4,
  px: "123.00000000000001",
  sz: "1",
  side: "B",
  startPosition: "0",
  fee: "-0.01",
  feeToken: "USDC",
  closedPnl: "0",
};
function fixture(rows: unknown[], status = 200) {
  return {
    fetch: (async (_url, init) => {
      const { type, aggregateByTime } = JSON.parse(String(init?.body));
      if (type === "meta") return Response.json({ universe: [{ name: "ETH" }] });
      expect(type).toBe("userFillsByTime");
      expect(aggregateByTime).toBe(false);
      return Response.json(rows, { status });
    }) as typeof fetch,
  };
}
test("individual executions survive overlap without spot or float rounding", async () => {
  const result = await perpHistory(
    "wallet",
    10,
    fixture([fill, fill, { ...fill, tid: 2, startPosition: "1" }, { ...fill, coin: "@1" }]),
  );
  expect(result.fills.map((f) => f.id)).toEqual(["1", "2"]);
  expect(result.fills[0]).toMatchObject({ price: fill.px, fee: "-0.01" });
});
test("flags a broken inventory chain and preserves the evidence", async () => {
  const result = await perpHistory("wallet", 10, fixture([fill, { ...fill, tid: 2 }]));
  expect(result.gap).toBe(true);
});
test("an empty response differs from denial and a saturated millisecond", async () => {
  expect((await perpHistory("wallet", 10, fixture([]))).coverage).toBe("empty");
  await expect(perpHistory("wallet", 10, fixture([], 403))).rejects.toThrow();
  expect((await perpHistory("wallet", 10, fixture(Array(2000).fill(fill)))).coverage).toBe("partial");
});
test("inclusive window distinguishes exhaustion from stalled pagination", async () => {
  expect(await perpHistory("wallet", 10, fixture([fill]), 4)).toMatchObject({ startTime: 4, exhausted: true });
  expect(await perpHistory("wallet", 10, fixture(Array(2000).fill(fill)), 4)).toMatchObject({ exhausted: false });
  await expect(perpHistory("wallet", 10, fixture([fill]), 5)).rejects.toThrow();
});
test("inventory checks support archives larger than one broker window", async () => {
  const { fills } = await perpHistory("wallet", 10, fixture([fill]));
  expect(positionGap(Array(100000).fill(fills[0]))).toBe(true);
});
