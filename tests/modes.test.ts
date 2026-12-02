import { describe, expect, it } from "vitest";

import { createPortfolio, listBrokers } from "../src/index.js";
import { connectTrading, LIVE_TRADING_ACKNOWLEDGEMENT, LiveTradingBlockedError } from "../src/orders.js";

const WALLET = "0x0000000000000000000000000000000000000001";

/** Records every requested URL; answers each with `body`. */
const captureFetch = (urls: string[], body: (url: string) => unknown = () => ({})) =>
  ((url: string | URL) => {
    urls.push(String(url));
    return Promise.resolve(new Response(JSON.stringify(body(String(url))), { status: 200 }));
  }) as typeof fetch;

const hosts = (urls: string[]) => [...new Set(urls.map((url) => new URL(url).host))].sort();

describe("Demo/Live on the read side", () => {
  it("Hyperliquid defaults to demo and reads the testnet", async () => {
    const urls: string[] = [];
    await createPortfolio()
      .add({ broker: "hyperliquid", credentials: { walletAddress: WALLET }, fetch: captureFetch(urls) })
      .fetchSnapshot();
    expect(hosts(urls)).toEqual(["api.hyperliquid-testnet.xyz"]);
  });

  it("Hyperliquid live reads the main host", async () => {
    const urls: string[] = [];
    await createPortfolio()
      .add({ broker: "hyperliquid", mode: "live", credentials: { walletAddress: WALLET }, fetch: captureFetch(urls) })
      .fetchSnapshot();
    expect(hosts(urls)).toEqual(["api.hyperliquid.xyz"]);
  });

  // Binance's read side touches spot (account, prices) and USDⓈ-M futures; fills are empty, so no klines.
  const binanceBody = (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === "/api/v3/account") return { balances: [] };
    if (pathname === "/fapi/v3/account") return { totalMarginBalance: "0" };
    return [];
  };

  it("Binance defaults to demo: spot and futures testnets", async () => {
    const urls: string[] = [];
    await createPortfolio()
      .add({ broker: "binance", credentials: { apiKey: "k", apiSecret: "s" }, fetch: captureFetch(urls, binanceBody) })
      .fetchSnapshot();
    expect(hosts(urls)).toEqual(["testnet.binance.vision", "testnet.binancefuture.com"]);
  });

  it("Binance live reads the main spot and futures hosts", async () => {
    const urls: string[] = [];
    await createPortfolio()
      .add({ broker: "binance", mode: "live", credentials: { apiKey: "k", apiSecret: "s" }, fetch: captureFetch(urls, binanceBody) })
      .fetchSnapshot();
    expect(hosts(urls)).toEqual(["api.binance.com", "fapi.binance.com"]);
  });
});

describe("Demo/Live on connectTrading", () => {
  const credentials = { apiKey: "k", apiSecret: "s" };
  const order = { symbol: "BTCUSDT", side: "buy", type: "market", quantity: 1 } as const;

  it("Binance defaults to demo: the spot testnet", async () => {
    const urls: string[] = [];
    const trading = connectTrading({ broker: "binance", credentials, fetch: captureFetch(urls) });
    await trading.placeOrder(order);
    expect(hosts(urls)).toEqual(["testnet.binance.vision"]);
    expect(trading.environment).toBe("sandbox");
  });

  it("Binance live without the acknowledgement throws before any request", () => {
    const urls: string[] = [];
    expect(() => connectTrading({ broker: "binance", mode: "live", credentials, fetch: captureFetch(urls) })).toThrow(
      LiveTradingBlockedError,
    );
    expect(() =>
      connectTrading({ broker: "binance", mode: "live", credentials, acknowledgeLiveTrading: "yes", fetch: captureFetch(urls) }),
    ).toThrow(LiveTradingBlockedError);
    expect(urls).toEqual([]);
  });

  it("Binance live with the exact acknowledgement trades on the main spot host", async () => {
    const urls: string[] = [];
    const trading = connectTrading({
      broker: "binance",
      mode: "live",
      credentials,
      acknowledgeLiveTrading: LIVE_TRADING_ACKNOWLEDGEMENT,
      fetch: captureFetch(urls),
    });
    await trading.placeOrder(order);
    expect(hosts(urls)).toEqual(["api.binance.com"]);
    expect(trading.environment).toBe("live");
  });
});

describe("listBrokers reports modes", () => {
  const info = (id: string) => listBrokers().find((broker) => broker.id === id)!;

  it("Hyperliquid and Binance offer demo (their testnet) and live", () => {
    expect(info("hyperliquid")).toMatchObject({ modes: ["demo", "live"], testNetworkName: "testnet" });
    expect(info("binance")).toMatchObject({ modes: ["demo", "live"], testNetworkName: "testnet" });
  });

  it("a Provider without a switch offers live only and names no test network", () => {
    expect(info("kraken").modes).toEqual(["live"]);
    expect(info("kraken")).not.toHaveProperty("testNetworkName");
  });
});
