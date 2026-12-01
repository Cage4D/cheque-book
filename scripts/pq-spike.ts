/**
 * BE-0 spike (a): ML-DSA-65 verify on Aevum via the deployed verifier.
 *
 * Verifier = eth-act/ml-dsa-fv MlDsaOpt/65/v3 (EIP-8355 interface, no ABI / selector):
 *   calldata = pk (1952 B) ‖ σ (3309 B) ‖ M (any length), FIPS 204 ML-DSA.Verify with ctx = ""
 *   returns one 32-byte word: 1 = valid, 0 = invalid (incl. calldata < 5261 B)
 *
 * We sign the 32-byte PQ digest itself as M (pure ML-DSA, empty context; not HashML-DSA).
 *
 * Steps: keygen → sign → local verify → eth_call (valid / tampered / wrong msg) → estimateGas →
 * (if SPIKE_PRIVATE_KEY is set) a legacy tx to the verifier, with receipt gas.
 */
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  concat, createPublicClient, createWalletClient, hexToBigInt, http, keccak256, toHex, stringToHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevum, MLDSA65_VERIFIER } from "@chequebook/shared";

const RPC = process.env.RPC_URL ?? "https://rpc-test.qday.info";
const pub = createPublicClient({ chain: aevum, transport: http(RPC) });
const PK_LEN = 1952, SIG_LEN = 3309;

const seed = randomBytes(32);
const { publicKey, secretKey } = ml_dsa65.keygen(seed);
const digest = keccak256(stringToHex(`Chequebook/BE-0 spike ${Date.now()}`));
const msg = Buffer.from(digest.slice(2), "hex");
const sig = ml_dsa65.sign(msg, secretKey); // pure ML-DSA, ctx = ""

console.log(`pk ${publicKey.length} B, sig ${sig.length} B, msg ${msg.length} B`);
if (publicKey.length !== PK_LEN || sig.length !== SIG_LEN) throw new Error("unexpected ML-DSA-65 sizes");
if (!ml_dsa65.verify(sig, msg, publicKey)) throw new Error("local noble verify failed");
console.log("local noble verify: OK");

const calldata = concat([toHex(publicKey), toHex(sig), digest]);
const tampered = (() => { const s = Uint8Array.from(sig); s[100] ^= 1; return concat([toHex(publicKey), toHex(s), digest]); })();
const wrongMsg = concat([toHex(publicKey), toHex(sig), keccak256("0x01")]);

async function call(label: string, data: Hex) {
  try {
    const { data: ret } = await pub.call({ to: MLDSA65_VERIFIER, data });
    console.log(`eth_call ${label}: ${ret}`);
    return ret;
  } catch (e: any) {
    console.log(`eth_call ${label}: ERROR ${e.shortMessage ?? e.message}\n  ${e.details ?? ""}`);
    return undefined;
  }
}

const okRet = await call("valid   ", calldata);
await call("tampered", tampered);
await call("wrongMsg", wrongMsg);
await call("short   ", "0x00");

let estimate: bigint | undefined;
try { estimate = await pub.estimateGas({ to: MLDSA65_VERIFIER, data: calldata }); console.log(`estimateGas valid: ${estimate}`); }
catch (e: any) { console.log(`estimateGas: ERROR ${e.shortMessage ?? e.message}`); }

const result: Record<string, unknown> = {
  verifier: MLDSA65_VERIFIER, encoding: "pk(1952) || sig(3309) || msg, ctx='', pure ML-DSA-65; returns uint256 1/0",
  digest, pkHash: keccak256(toHex(publicKey)), ethCallValid: okRet, estimateGas: estimate?.toString(),
};

const valid = okRet !== undefined && hexToBigInt(okRet) === 1n;
if (!valid) {
  console.log("\nSPIKE (a) FAILED: deployed verifier did not return 1 for a valid signature.");
} else if (!process.env.SPIKE_PRIVATE_KEY) {
  console.log("\nSPIKE_PRIVATE_KEY not set: skipping the on-chain tx.");
} else {
  const account = privateKeyToAccount(process.env.SPIKE_PRIVATE_KEY as Hex);
  const wallet = createWalletClient({ account, chain: aevum, transport: http(RPC) });
  const hash = await wallet.sendTransaction({
    to: MLDSA65_VERIFIER, data: calldata, type: "legacy",
    gas: estimate ? (estimate * 12n) / 10n : 6_000_000n,
  });
  console.log(`tx sent: ${hash}`);
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  console.log(`tx ${rc.status} block ${rc.blockNumber} gasUsed ${rc.gasUsed}`);
  console.log(`${aevum.blockExplorers.default.url}/tx/${hash}`);
  Object.assign(result, { txHash: hash, txStatus: rc.status, txGasUsed: rc.gasUsed.toString(), block: rc.blockNumber.toString() });
}

mkdirSync("out", { recursive: true });
writeFileSync("out/pq-spike.json", JSON.stringify(result, null, 2));
// Fixture for BE-1 tests (public data only; the seed is a throwaway spike key).
writeFileSync("out/pq-vector.json", JSON.stringify({ publicKey: toHex(publicKey), digest, signature: toHex(sig) }, null, 2));
process.exit(valid ? 0 : 1);
