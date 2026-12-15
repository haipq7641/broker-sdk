import { describe, expect, it } from "vitest";

import { binance } from "../src/adapters/binance.js";
import { hyperliquid } from "../src/adapters/hyperliquid.js";

// KVN fork: each account's cash is what the Order Panel's Available to Trade shows.

const ADDRESS = `0x${"ab".repeat(20)}`;

describe("Account cash", () => {
  it("Hyperliquid: perps report withdrawable, spot the free USDC (total less hold)", () => {
    const [perps, spot] = hyperliquid.normalize({
      address: ADDRESS,
      perps: { marginSummary: { accountValue: "1500" }, withdrawable: "1200.5", assetPositions: [] },
      spot: { balances: [{ coin: "USDC", total: "300", hold: "50" }, { coin: "HYPE", total: "2", hold: "0", entryNtl: "60" }] },
      fills: [],
    });
    expect(perps).toMatchObject({ cash: 1200.5 });
    expect(spot).toMatchObject({ cash: 250, cashCurrency: "USDC" });
  });

  it("Hyperliquid: a unified account's perps trade against the spot USDC available after maintenance", () => {
    const [perps] = hyperliquid.normalize({
      address: ADDRESS,
      abstraction: "unifiedAccount",
      perps: { marginSummary: { accountValue: "0.6" }, withdrawable: "0.006", assetPositions: [] },
      spot: {
        balances: [{ coin: "USDC", token: 0, total: "999", hold: "0" }],
        tokenToAvailableAfterMaintenance: [[0, "998.5"]],
      },
      fills: [],
    });
    expect(perps).toMatchObject({ cash: 998.5, cashSharedWith: `${ADDRESS}-spot` });
  });

  it("Hyperliquid: no withdrawable and no USDC leave cash out", () => {
    const [perps, spot] = hyperliquid.normalize({
      address: ADDRESS,
      perps: { marginSummary: { accountValue: "0" } },
      spot: { balances: [{ coin: "HYPE", total: "2", entryNtl: "60" }] },
      fills: [],
    });
    expect(perps!.cash).toBeUndefined();
    expect(spot!.cash).toBeUndefined();
  });

  it("Binance: spot reports the free USDT, futures the availableBalance", () => {
    const [spot, futures] = binance.normalize({
      account: { balances: [{ asset: "USDT", free: "900", locked: "100" }, { asset: "BTC", free: "0.1", locked: "0" }] },
      usdtPrices: { BTC: 100000 },
      futures: { account: { availableBalance: "4321.5", assets: [] }, positions: [], trades: [], bnbUsdtHourly: {} },
    });
    expect(spot).toMatchObject({ cash: 900, cashCurrency: "USDT" });
    expect(futures).toMatchObject({ cash: 4321.5 });
    expect(futures!.cashCurrency).toBeUndefined();
  });
});
