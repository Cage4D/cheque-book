import { keccak256, type Address, type Hex } from "viem";
import { db, Prisma } from "./db.ts";
import { pub, relayerAccount, chain } from "./chain.ts";
import { AppError } from "./errors.ts";
import type { PrivateKeyAccount } from "viem/accounts";

export type RelayerTxRequest = {
  kind: string; // CASH | CANCEL | ACTIVATE | PQ_SCHEDULE | PQ_CANCEL | PQ_ROTATE | FAUCET_USD | FAUCET_GAS | ...
  ref: string; // what it is about (cheque id, merchant id, address, …)
  to: Address;
  data?: Hex;
  value?: bigint;
  gas: bigint; // explicit: always simulate/estimate first
  /** Runs inside the same DB transaction, after the RelayerTx row is written (e.g. Cheque → CASHING). */
  onSent?: (tx: Prisma.TransactionClient, hash: Hex) => Promise<void>;
  account?: PrivateKeyAccount; // default: the relayer
  gasPrice?: bigint; // default: network gas price; replacements pass a bump
  nonce?: number; // replacements only: re-use a specific nonce
  /** Refuse (CONFLICT, nothing broadcast) if a PENDING tx with this kind+ref exists. Checked under the lock. */
  dedupe?: boolean;
};

/** Test-only fault injection (kill a pass right after broadcast / right before it). Never set in production. */
export const relayerTestHooks: { beforeBroadcast?: () => void; afterBroadcast?: () => void } = {};

/**
 * The ONLY way the backend sends a transaction (spec §8.2). Serialises all senders of one address across
 * every concurrent function instance with a transaction-scoped Postgres advisory lock, so nonces are never
 * reused or skipped, with no in-process mutex:
 *   lock → nonce = max(db.nextNonce, chain pending) → sign → insert RelayerTx + caller effects → broadcast → commit.
 * If the broadcast throws, the DB transaction rolls back and the nonce is not consumed.
 */
export async function sendRelayerTx(req: RelayerTxRequest): Promise<{ hash: Hex; nonce: number }> {
  const account = req.account ?? relayerAccount();
  const address = account.address.toLowerCase();
  const c = pub();
  const gasPrice = req.gasPrice ?? (await c.getGasPrice());

  return db().$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"relayer:" + address}))`;
    if (req.dedupe) {
      const dup = await tx.relayerTx.findFirst({ where: { kind: req.kind, ref: req.ref, status: "PENDING", sentAt: { gt: new Date(Date.now() - 180_000) } } });
      if (dup) throw new AppError("CONFLICT", `${req.kind} for ${req.ref} already in flight (${dup.hash})`, 409);
    }
    let nonce: number;
    if (req.nonce !== undefined) nonce = req.nonce;
    else {
      const [state, pending] = await Promise.all([
        tx.relayerState.findUnique({ where: { address } }),
        c.getTransactionCount({ address: account.address, blockTag: "pending" }),
      ]);
      nonce = Math.max(state?.nextNonce ?? 0, pending);
    }
    const serialized = await account.signTransaction({
      type: "legacy", chainId: chain().id, nonce, gas: req.gas, gasPrice, to: req.to, data: req.data, value: req.value ?? 0n,
    });
    const hash = keccak256(serialized);
    await tx.relayerTx.create({
      data: { hash, from: address, nonce, kind: req.kind, ref: req.ref, status: "PENDING", gasPrice, to: req.to.toLowerCase(), data: req.data ?? null, value: req.value ?? 0n, gas: req.gas },
    });
    if (req.nonce === undefined) {
      await tx.relayerState.upsert({ where: { address }, create: { address, nextNonce: nonce + 1 }, update: { nextNonce: nonce + 1 } });
    }
    if (req.onSent) await req.onSent(tx, hash);
    relayerTestHooks.beforeBroadcast?.();
    try {
      await c.sendRawTransaction({ serializedTransaction: serialized });
    } catch (e: any) {
      const msg = (e?.details ?? e?.shortMessage ?? e?.message ?? "broadcast failed").toString();
      // "already known" = this exact tx is in the mempool (e.g. a retry); keep the row.
      if (!/already known/i.test(msg)) throw new AppError("RELAYER_UNAVAILABLE", `broadcast failed: ${msg}`, 503);
    }
    relayerTestHooks.afterBroadcast?.();
    return { hash, nonce };
  }, { timeout: 15_000, maxWait: 10_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
