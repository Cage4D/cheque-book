import { encodeFunctionData, hexToBytes, keccak256, toHex, type Address, type Hex, BaseError, ContractFunctionRevertedError, decodeErrorResult } from "viem";
import { chequeRegistryAbi, mldsa65Verify, pqDigest, pqParamsHash, REGISTRY, CHAIN_ID, type PQAction } from "@chequebook/shared";
import { AppError, db, explorerTx, pub, relayerAccount, sendRelayerTx } from "@chequebook/jobs";
import { chainMerchant } from "./lookup.ts";

export const PQ_DEADLINE_SEC = 15 * 60; // prepare → submit window
const MIN_DEADLINE_SLACK = 20; // a submitted tx must still be inside its deadline when mined

export function paramsHashFor(action: PQAction, p: { admin?: Address; payout?: Address; keyHash?: Hex; newPayout?: Address; newKeyHash?: Hex }) {
  switch (action) {
    case "REGISTER": return pqParamsHash.REGISTER(p.admin!, p.payout!, p.keyHash!);
    case "SCHEDULE_PAYOUT": return pqParamsHash.SCHEDULE_PAYOUT(p.newPayout!);
    case "CANCEL_PAYOUT_CHANGE": return pqParamsHash.CANCEL_PAYOUT_CHANGE();
    case "ROTATE_KEY": return pqParamsHash.ROTATE_KEY(p.newKeyHash!);
  }
}

export const digestFor = (action: PQAction, merchantId: bigint, paramsHash: Hex, pqNonce: bigint, deadline: bigint) =>
  pqDigest({ chainId: CHAIN_ID, registry: REGISTRY, action, merchantId, paramsHash, pqNonce, deadline });

/** Current on-chain state + the stored public key (must hash to the on-chain pqKeyHash). */
export async function pqContext(merchantId: number) {
  const chain = await chainMerchant(merchantId);
  if (!chain) throw new AppError("MERCHANT_NOT_FOUND", `merchant ${merchantId} not found`, 404);
  const m = await db().merchant.findUnique({ where: { id: merchantId } });
  const pk = m?.pqPublicKey ? toHex(m.pqPublicKey) : null;
  if (!pk || keccak256(pk) !== chain.pqKeyHash) throw new AppError("CONFLICT", "merchant public key not indexed yet; retry shortly", 409);
  return { chain, pk };
}

export function checkDeadline(deadline: number) {
  const now = Math.floor(Date.now() / 1000);
  if (deadline < now + MIN_DEADLINE_SLACK) throw new AppError("PQ_DEADLINE", "deadline passed or too close; prepare again", 400);
  if (deadline > now + 24 * 3600) throw new AppError("PQ_DEADLINE", "deadline too far in the future", 400);
}

export function verifyPq(pk: Hex, digest: Hex, sig: Hex, label = "pqSig") {
  if (!mldsa65Verify(pk, digest, sig)) throw new AppError("INVALID_PQ_SIGNATURE", `${label} is not a valid ML-DSA-65 signature over the digest`, 400);
}

/** Map a registry revert to a readable error (simulation before spending gas). */
function revertName(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk(x => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | undefined;
    if (r?.data?.errorName) return r.data.errorName;
    const raw = (e.walk((x: any) => typeof x?.data === "string") as any)?.data as Hex | undefined;
    if (raw) try { return decodeErrorResult({ abi: chequeRegistryAbi, data: raw }).errorName; } catch {}
    return e.shortMessage;
  }
  return String(e);
}

/** Simulate → estimate → send through the advisory-lock relayer. One PQ action in flight per merchant. */
export async function submitPq(kind: "PQ_SCHEDULE" | "PQ_CANCEL" | "PQ_ROTATE", merchantId: number, functionName: "schedulePayoutChange" | "cancelPayoutChange" | "rotatePQKey", args: readonly unknown[]) {
  const ref = `merchant:${merchantId}`;
  const inflight = await db().relayerTx.findFirst({ where: { ref, status: "PENDING", kind: { startsWith: "PQ_" } } });
  if (inflight && Date.now() - inflight.sentAt.getTime() < 180_000) {
    // resolve it on the spot if it has already been mined (the txtrack tick does this in the background)
    const rc = await pub().getTransactionReceipt({ hash: inflight.hash as Hex }).catch(() => null);
    if (!rc) throw new AppError("CONFLICT", `a PQ action for this merchant is still pending (${inflight.hash})`, 409);
    await db().relayerTx.update({ where: { hash: inflight.hash }, data: { status: rc.status === "success" ? "MINED_OK" : "MINED_REVERT", minedBlock: rc.blockNumber } });
  }
  const data = encodeFunctionData({ abi: chequeRegistryAbi, functionName, args: args as any });
  const account = relayerAccount();
  let gas: bigint;
  try {
    gas = await pub().estimateGas({ account, to: REGISTRY, data });
  } catch (e) {
    throw new AppError("CHAIN_REVERT", `simulation reverted: ${revertName(e)}`, 400);
  }
  const { hash } = await sendRelayerTx({ kind, ref, to: REGISTRY, data, gas: (gas * 12n) / 10n, dedupe: true });
  return { hash, explorerUrl: explorerTx(hash) };
}

export const pkBytesHash = (pk: Hex) => keccak256(pk);
export { hexToBytes };
