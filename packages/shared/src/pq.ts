import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { encodeAbiParameters, hexToBytes, keccak256, stringToHex, toHex, type Address, type Hex } from "viem";

/** ML-DSA-65 sizes (FIPS 204). The deployed verifier expects exactly these. */
export const PQ_PK_LENGTH = 1952;
export const PQ_SIG_LENGTH = 3309;

export const PQ_DOMAIN = keccak256(stringToHex("Chequebook/v1"));
export const PQ_ACTIONS = {
  REGISTER: keccak256(stringToHex("REGISTER")),
  SCHEDULE_PAYOUT: keccak256(stringToHex("SCHEDULE_PAYOUT")),
  CANCEL_PAYOUT_CHANGE: keccak256(stringToHex("CANCEL_PAYOUT_CHANGE")),
  ROTATE_KEY: keccak256(stringToHex("ROTATE_KEY")),
} as const;
export type PQAction = keyof typeof PQ_ACTIONS;

export const pqKeyHash = (pk: Uint8Array | Hex): Hex => keccak256(typeof pk === "string" ? pk : toHex(pk));

/** keccak256(abi.encode(params)) for each action, matching ChequeRegistry. */
export const pqParamsHash = {
  REGISTER: (admin: Address, payout: Address, keyHash: Hex) =>
    keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "bytes32" }], [admin, payout, keyHash])),
  SCHEDULE_PAYOUT: (newPayout: Address) => keccak256(encodeAbiParameters([{ type: "address" }], [newPayout])),
  CANCEL_PAYOUT_CHANGE: () => keccak256("0x"),
  ROTATE_KEY: (newKeyHash: Hex) => keccak256(encodeAbiParameters([{ type: "bytes32" }], [newKeyHash])),
} as const;

/** §4.3: keccak256(abi.encode(PQ_DOMAIN, chainid, registry, action, merchantId, paramsHash, pqNonce, deadline)). */
export function pqDigest(a: {
  chainId: number | bigint; registry: Address; action: PQAction; merchantId: bigint; paramsHash: Hex;
  pqNonce: bigint; deadline: bigint;
}): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "uint256" },
      { type: "bytes32" }, { type: "uint64" }, { type: "uint64" }],
    [PQ_DOMAIN, BigInt(a.chainId), a.registry, PQ_ACTIONS[a.action], a.merchantId, a.paramsHash, a.pqNonce, a.deadline],
  ));
}

/** ML-DSA-65 keygen. Pass a 32-byte seed for deterministic keys (tests); omit for a random key. */
export function mldsa65Keygen(seed?: Uint8Array) {
  return ml_dsa65.keygen(seed);
}

/**
 * Sign a 32-byte PQ digest. Encoding confirmed in BE-0: pure ML-DSA-65, empty context, M = the digest bytes.
 * `deterministic` disables hedged randomness (fixtures only).
 */
export function mldsa65Sign(secretKey: Uint8Array, digest: Hex, deterministic = false): Hex {
  const msg = hexToBytes32(digest);
  return toHex(ml_dsa65.sign(msg, secretKey, deterministic ? { extraEntropy: false } : undefined));
}

export function mldsa65Verify(publicKey: Uint8Array | Hex, digest: Hex, sig: Hex): boolean {
  const pk = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;
  return ml_dsa65.verify(hexToBytes(sig), hexToBytes32(digest), pk);
}

/** Calldata the deployed verifier expects: pk ‖ sig ‖ digest. */
export const verifierCalldata = (pk: Hex, sig: Hex, digest: Hex): Hex => `0x${pk.slice(2)}${sig.slice(2)}${digest.slice(2)}`;

function hexToBytes32(h: Hex): Uint8Array {
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error("digest must be 32 bytes");
  return hexToBytes(h);
}
