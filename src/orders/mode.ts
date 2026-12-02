import type { Mode } from "../modes.js";
import { LIVE_TRADING_ACKNOWLEDGEMENT } from "./alpaca.js";
import { LiveTradingBlockedError } from "./types.js";

/** KVN fork: options every mode-aware trading connection takes. */
export type TradingModeOptions = {
  /** "demo" (default) trades on the Provider's test network; "live" on production and needs the acknowledgement. */
  mode?: Mode;
  /** Required when mode is "live": the exact sentence `LIVE_TRADING_ACKNOWLEDGEMENT`. Ignored in demo. */
  acknowledgeLiveTrading?: string;
};

/** Throws LiveTradingBlockedError unless demo, or live with the exact acknowledgement (upstream Alpaca's gate). */
export const assertLiveAcknowledged = (broker: string, options: TradingModeOptions): void => {
  if (options.mode !== "live") return;
  if (options.acknowledgeLiveTrading === undefined) {
    throw new LiveTradingBlockedError(
      broker,
      'mode "live" places real orders. To proceed, pass acknowledgeLiveTrading with the exact acknowledgement sentence (see LIVE_TRADING_ACKNOWLEDGEMENT), or use mode "demo".',
    );
  }
  if (options.acknowledgeLiveTrading !== LIVE_TRADING_ACKNOWLEDGEMENT) {
    throw new LiveTradingBlockedError(broker, `acknowledgeLiveTrading must be exactly: "${LIVE_TRADING_ACKNOWLEDGEMENT}"`);
  }
};
