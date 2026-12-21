import { encode } from "@msgpack/msgpack";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import type { Mode } from "../modes.js";

/*
  KVN fork: Hyperliquid L1 action wire format and signing, ported from the
  official Python SDK (hyperliquid/utils/signing.py) via KVN's
  src/lib/hyperliquid.ts. The phantom agent's source is "a" on mainnet (live)
  and "b" on testnet (demo); the EIP-712 chainId is 1337 for both.
*/

/** The Ethereum address of a secp256k1 private key: the last 20 bytes of keccak-256 of the uncompressed public key. */
export const addressOfPrivateKey = (privateKey: string): string =>
  `0x${bytesToHex(keccak_256(secp256k1.getPublicKey(hexToBytes(privateKey.replace(/^0x/, "")), false).slice(1)).slice(-20))}`;

export type HyperliquidTif = "Gtc" | "Ioc" | "Alo";

export type HyperliquidOrderInput = {
  asset: number;
  isBuy: boolean;
  price: number;
  size: number;
  reduceOnly: boolean;
  tif: HyperliquidTif;
  /** Client order id: "0x" + 32 hex digits (128 bits). */
  cloid?: string | undefined;
  /** KVN fork: a stop-market entry's trigger price; it goes out as a market "sl" trigger and `tif` is unused. */
  triggerPx?: number | undefined;
};

/** Same as the SDK's float_to_wire: at most 8 decimals, no trailing zeros. */
export const floatToWire = (x: number): string => {
  const fixed = x.toFixed(8);
  if (Math.abs(Number(fixed) - x) >= 1e-12) throw new Error(`${x} has more than 8 decimals`);
  const s = fixed.replace(/\.?0+$/, "");
  return s === "-0" ? "0" : s;
};

/** A reduce-only market TP or SL, attached to an entry (normalTpsl) or to a Position (positionTpsl): `price` is the slippage limit once triggered. */
export type HyperliquidTriggerInput = {
  asset: number;
  isBuy: boolean;
  price: number;
  size: number;
  triggerPx: number;
  tpsl: "tp" | "sl";
  /** Its own client order id, so the order it becomes can be told apart: "0x" + 32 hex digits. */
  cloid?: string | undefined;
};

const triggerWire = (t: HyperliquidTriggerInput) => ({
  a: t.asset,
  b: t.isBuy,
  p: floatToWire(t.price),
  s: floatToWire(t.size),
  r: true,
  t: { trigger: { isMarket: true, triggerPx: floatToWire(t.triggerPx), tpsl: t.tpsl } } as object,
  ...(t.cloid === undefined ? {} : { c: t.cloid }),
});

// Key order matters: msgpack hashes the action as built, like the official SDK's dicts.
export const orderAction = (o: HyperliquidOrderInput, triggers: HyperliquidTriggerInput[] = []) => ({
  type: "order",
  orders: [
    {
      a: o.asset,
      b: o.isBuy,
      p: floatToWire(o.price),
      s: floatToWire(o.size),
      r: o.reduceOnly,
      t: (o.triggerPx === undefined
        ? { limit: { tif: o.tif } }
        : { trigger: { isMarket: true, triggerPx: floatToWire(o.triggerPx), tpsl: "sl" } }) as object,
      ...(o.cloid === undefined ? {} : { c: o.cloid }),
    },
    ...triggers.map(triggerWire),
  ],
  grouping: triggers.length ? "normalTpsl" : "na",
});

// A TP or SL on the open Position, sent alone: the official SDK's bulk_orders([trigger], grouping="positionTpsl")
// (https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint#place-an-order).
export const positionTpslAction = (t: HyperliquidTriggerInput) => ({
  type: "order",
  orders: [triggerWire(t)],
  grouping: "positionTpsl",
});

/** A working order's whole new order, sent with its oid: a limit order's terms, or a TP/SL trigger's. */
export type HyperliquidModifyInput = {
  oid: number;
  asset: number;
  isBuy: boolean;
  /** A trigger order's limit once triggered (its slippage bound when isMarket). */
  price: number;
  size: number;
  reduceOnly: boolean;
  type: { limit: { tif: HyperliquidTif } } | { trigger: { isMarket: boolean; triggerPx: number; tpsl: "tp" | "sl" } };
  cloid?: string | undefined;
};

// Hyperliquid's own change of working orders, never a cancel and a new order; the official SDK's bulk_modify_orders_new sends this
// shape without always_place (https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint#modify-multiple-orders).
export const batchModifyAction = (modifies: HyperliquidModifyInput[]) => ({
  type: "batchModify",
  modifies: modifies.map((m) => ({
    oid: m.oid,
    order: {
      a: m.asset,
      b: m.isBuy,
      p: floatToWire(m.price),
      s: floatToWire(m.size),
      r: m.reduceOnly,
      t: ("limit" in m.type
        ? m.type
        : { trigger: { isMarket: m.type.trigger.isMarket, triggerPx: floatToWire(m.type.trigger.triggerPx), tpsl: m.type.trigger.tpsl } }) as object,
      ...(m.cloid === undefined ? {} : { c: m.cloid }),
    },
  })),
});

export const cancelAction = (asset: number, oid: number) => ({ type: "cancel", cancels: [{ a: asset, o: oid }] });

export const updateLeverageAction = (asset: number, leverage: number, isCross: boolean) => ({
  type: "updateLeverage",
  asset,
  isCross,
  leverage,
});

/** keccak(msgpack(action) ‖ nonce u64 BE ‖ 0x00 no vault). */
export const actionHash = (action: object, nonce: number): Uint8Array => {
  const packed = encode(action);
  const data = new Uint8Array(packed.length + 9);
  data.set(packed);
  new DataView(data.buffer).setBigUint64(packed.length, BigInt(nonce));
  return keccak_256(data);
};

const utf8 = (s: string) => new TextEncoder().encode(s);
const word = (n: number) => {
  const w = new Uint8Array(32);
  new DataView(w.buffer).setBigUint64(24, BigInt(n));
  return w;
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};

// EIP-712 domain {name: "Exchange", version: "1", chainId: 1337, verifyingContract: 0x0}.
const DOMAIN_SEPARATOR = keccak_256(
  concat(
    keccak_256(utf8("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
    keccak_256(utf8("Exchange")),
    keccak_256(utf8("1")),
    word(1337),
    new Uint8Array(32),
  ),
);
const AGENT_TYPEHASH = keccak_256(utf8("Agent(string source,bytes32 connectionId)"));

/** Signs an L1 action with an API Wallet key: source "a" for live (mainnet), "b" for demo (testnet). */
export const signL1Action = (privateKey: string, action: object, nonce: number, mode: Mode) => {
  const source = mode === "live" ? "a" : "b";
  const agent = keccak_256(concat(AGENT_TYPEHASH, keccak_256(utf8(source)), actionHash(action, nonce)));
  const digest = keccak_256(concat(new Uint8Array([0x19, 0x01]), DOMAIN_SEPARATOR, agent));
  const sig = secp256k1.sign(digest, hexToBytes(privateKey.replace(/^0x/, "")), { prehash: false, format: "recovered" });
  return {
    r: `0x${bytesToHex(sig.subarray(1, 33))}`,
    s: `0x${bytesToHex(sig.subarray(33, 65))}`,
    v: 27 + sig[0]!,
  };
};
