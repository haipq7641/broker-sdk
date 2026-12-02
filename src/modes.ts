/*
  KVN fork: Demo/Live per Provider. Demo maps to the Provider's own test
  network; Live to its production hosts. Demo is the default everywhere, and
  Live order placement needs the exact LIVE_TRADING_ACKNOWLEDGEMENT sentence
  (see assertLiveAcknowledged). Providers absent from MODE_HOSTS have no
  switch: they only reach their production hosts and ignore `mode`.
*/

export type Mode = "demo" | "live";

/** The Provider's own name for its test network. */
export type TestNetworkName = "testnet" | "sandbox" | "paper";

type ModeHosts = { testNetworkName: TestNetworkName; demo: Record<string, string>; live: Record<string, string> };

export const MODE_HOSTS = {
  hyperliquid: {
    testNetworkName: "testnet",
    demo: { api: "https://api.hyperliquid-testnet.xyz" },
    live: { api: "https://api.hyperliquid.xyz" },
  },
  binance: {
    testNetworkName: "testnet",
    demo: { spot: "https://testnet.binance.vision", futures: "https://testnet.binancefuture.com" },
    live: { spot: "https://api.binance.com", futures: "https://fapi.binance.com" },
  },
} as const satisfies Record<string, ModeHosts>;

type ModeProvider = keyof typeof MODE_HOSTS;

/** Base URL of one of a Provider's APIs in a mode; an absent mode means demo. */
export const hostFor = <P extends ModeProvider>(
  provider: P,
  api: keyof (typeof MODE_HOSTS)[P]["live"],
  mode: Mode | undefined,
): string => (MODE_HOSTS[provider][mode ?? "demo"] as Record<string, string>)[api as string]!;
