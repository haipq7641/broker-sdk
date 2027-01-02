import { describe, expect, it } from "vitest";

import { binance } from "../src/adapters/binance.js";
import { hyperliquid } from "../src/adapters/hyperliquid.js";

// KVN fork: the liquidation price the broker reports for an open perp position, for KVN's LIQ line and Liq. price column.

const ADDRESS = `0x${"ab".repeat(20)}`;

describe("Position liquidation price", () => {
  it("Hyperliquid: read from liquidationPx; null leaves it out", () => {
    const [perps] = hyperliquid.normalize({
      address: ADDRESS,
      perps: {
        assetPositions: [
          { position: { coin: "BTC", szi: "-0.00044", entryPx: "88000.0", liquidationPx: "131543.2" } },
          { position: { coin: "ETH", szi: "0.5", entryPx: "3000.0", liquidationPx: null } },
        ],
      },
      spot: {},
      fills: [],
    });
    expect(perps?.positions.map((p) => [p.symbol, p.liquidationPrice])).toEqual([
      ["BTC", 131543.2],
      ["ETH", undefined],
    ]);
    expect(perps?.positions[1]).not.toHaveProperty("liquidationPrice");
  });

  it("Hyperliquid: the leverage and margin mode come with the position, and are left out when it has none", () => {
    const [perps] = hyperliquid.normalize({
      address: ADDRESS,
      perps: {
        assetPositions: [
          { position: { coin: "BTC", szi: "1", leverage: { type: "isolated", value: 20 } } },
          { position: { coin: "ETH", szi: "1" } },
        ],
      },
      spot: {},
      fills: [],
    });
    expect(perps?.positions[0]).toMatchObject({ leverage: 20, marginMode: "isolated" });
    expect(perps?.positions[1]).not.toHaveProperty("leverage");
    expect(perps?.positions[1]).not.toHaveProperty("marginMode");
  });

  it("Binance futures: read from positionRisk's liquidationPrice; 0 leaves it out", () => {
    const [, futures] = binance.normalize({
      account: { balances: [] },
      usdtPrices: {},
      futures: {
        account: {},
        positions: [
          { symbol: "BTCUSDT", positionAmt: "0.01", entryPrice: "90000", liquidationPrice: "81234.5" },
          { symbol: "ETHUSDT", positionAmt: "-1", entryPrice: "3000", liquidationPrice: "0" },
        ],
        trades: [],
        bnbUsdtHourly: {},
      },
    });
    expect(futures?.positions.map((p) => [p.symbol, p.liquidationPrice])).toEqual([
      ["BTCUSDT", 81234.5],
      ["ETHUSDT", undefined],
    ]);
    expect(futures?.positions[1]).not.toHaveProperty("liquidationPrice");
  });
});
