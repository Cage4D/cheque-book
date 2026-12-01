import { BaseError, ContractFunctionRevertedError, encodeFunctionData, type Hex } from "viem";
import { chequeRegistryAbi, REGISTRY } from "@chequebook/shared";
import { db } from "./db.ts";
import { env } from "./env.ts";
import { pub, relayerAccount } from "./chain.ts";
import { AppError } from "./errors.ts";
import { sendRelayerTx } from "./relayer.ts";
import { enqueueWebhook } from "./webhooks.ts";
import { amountDisplay6 } from "./indexer.ts";

const CASH_LEASE_MS = 90_000;
const CANCEL_LEASE_MS = 120_000;
const BATCH = 10;

/** Registry custom-error name of a simulation revert, or null for transport errors. */
function revertName(e: unknown): string | null {
  if (e instanceof BaseError) {
    const r = e.walk(x => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | undefined;
    if (r) return r.data?.errorName ?? r.reason ?? "reverted";
  }
  return null;
}

type Claimed = { id: string; bookId: string; i: number; nonce: string; v: number; r: string; s: string; validAfter: bigint; validBefore: bigint };

/** cash: due cheques (UPCOMING / BOUNCED with nextAttemptAt reached) → simulate tryCash → send. */
export async function cashPass(deadline: number) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  // atomic claim with a lease: an overlapping pass skips these rows (SKIP LOCKED) and then sees the lease
  const rows = await db().$queryRaw<Claimed[]>`
    UPDATE "Cheque" SET "nextAttemptAt" = ${new Date(Date.now() + CASH_LEASE_MS)}
    WHERE id IN (
      SELECT id FROM "Cheque"
      WHERE status IN ('UPCOMING', 'BOUNCED') AND "validAfter" < ${now} AND "validBefore" > ${now}
        AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${new Date()})
      ORDER BY "validAfter" LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING id, "bookId", i, nonce, v, r, s, "validAfter", "validBefore"`;
  let sent = 0, deferred = 0;
  for (const c of rows) {
    if (Date.now() > deadline) break;
    const book = await db().chequebook.findUniqueOrThrow({ where: { id: c.bookId } });
    const args = [BigInt(book.planId), book.payer as Hex, book.startTime, c.i, c.v, c.r as Hex, c.s as Hex] as const;
    const account = relayerAccount();
    try {
      await pub().simulateContract({ account, address: REGISTRY, abi: chequeRegistryAbi, functionName: "tryCash", args });
    } catch (e) {
      const err = revertName(e);
      if (err === "NotDue") await db().cheque.update({ where: { id: c.id }, data: { nextAttemptAt: new Date((Number(c.validAfter) + 1) * 1000) } });
      else if (err === "Expired") await expireOne(c.id);
      else if (err) await db().cheque.update({ where: { id: c.id }, data: { nextAttemptAt: null } }); // ChequeUsed / PlanInactive / …: the indexer or expiry settles it
      // transport error: keep the lease, retry next pass
      deferred++;
      continue;
    }
    const gas = await pub().estimateContractGas({ account, address: REGISTRY, abi: chequeRegistryAbi, functionName: "tryCash", args });
    try {
      await sendRelayerTx({
        kind: "CASH", ref: c.id, to: REGISTRY, gas: (gas * 12n) / 10n, dedupe: true,
        data: encodeFunctionData({ abi: chequeRegistryAbi, functionName: "tryCash", args }),
        onSent: async tx => { await tx.cheque.update({ where: { id: c.id }, data: { status: "CASHING", nextAttemptAt: null } }); },
      });
      sent++;
    } catch (e) {
      if (!(e instanceof AppError && e.code === "CONFLICT")) throw e;
    }
  }
  return { claimed: rows.length, sent, deferred };
}

/** cancel: CANCEL_REQUESTED with the payer's CancelAuthorization sig → registry.cancel(). */
export async function cancelPass(deadline: number) {
  const rows = await db().$queryRaw<{ id: string; bookId: string; nonce: string; cancelSig: { v: number; r: string; s: string } }[]>`
    UPDATE "Cheque" SET "nextAttemptAt" = ${new Date(Date.now() + CANCEL_LEASE_MS)}
    WHERE id IN (
      SELECT id FROM "Cheque"
      WHERE status = 'CANCEL_REQUESTED' AND "cancelSig" IS NOT NULL AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ${new Date()})
      LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING id, "bookId", nonce, "cancelSig"`;
  let sent = 0;
  for (const c of rows) {
    if (Date.now() > deadline) break;
    const book = await db().chequebook.findUniqueOrThrow({ where: { id: c.bookId } });
    const args = [book.payer as Hex, c.nonce as Hex, c.cancelSig.v, c.cancelSig.r as Hex, c.cancelSig.s as Hex] as const;
    const account = relayerAccount();
    try {
      await pub().simulateContract({ account, address: REGISTRY, abi: chequeRegistryAbi, functionName: "cancel", args });
    } catch (e) {
      if (revertName(e)) await db().cheque.update({ where: { id: c.id }, data: { nextAttemptAt: null } }); // already used/cancelled: indexer settles
      continue;
    }
    const gas = await pub().estimateContractGas({ account, address: REGISTRY, abi: chequeRegistryAbi, functionName: "cancel", args });
    try {
      await sendRelayerTx({ kind: "CANCEL", ref: c.id, to: REGISTRY, gas: (gas * 12n) / 10n, dedupe: true, data: encodeFunctionData({ abi: chequeRegistryAbi, functionName: "cancel", args }) });
      sent++;
    } catch (e) {
      if (!(e instanceof AppError && e.code === "CONFLICT")) throw e;
    }
  }
  return { claimed: rows.length, sent };
}

/** route: merchants whose payout change matured → activatePayout(id). */
export async function routePass(deadline: number) {
  const due = await db().merchant.findMany({ where: { pendingPayout: { not: null }, pendingAt: { lte: new Date() } }, take: BATCH });
  let sent = 0;
  for (const m of due) {
    if (Date.now() > deadline) break;
    const args = [BigInt(m.id)] as const;
    const account = relayerAccount();
    try {
      await pub().simulateContract({ account, address: REGISTRY, abi: chequeRegistryAbi, functionName: "activatePayout", args });
    } catch { continue; } // RouteDelayActive (clock skew) / NoPendingChange (indexer behind): next pass
    const gas = await pub().estimateContractGas({ account, address: REGISTRY, abi: chequeRegistryAbi, functionName: "activatePayout", args });
    try {
      await sendRelayerTx({ kind: "ACTIVATE", ref: `merchant:${m.id}`, to: REGISTRY, gas: (gas * 12n) / 10n, dedupe: true, data: encodeFunctionData({ abi: chequeRegistryAbi, functionName: "activatePayout", args }) });
      sent++;
    } catch (e) {
      if (!(e instanceof AppError && e.code === "CONFLICT")) throw e;
    }
  }
  return { due: due.length, sent };
}

async function expireOne(id: string) {
  await db().$transaction(async tx => {
    const c = await tx.cheque.findUnique({ where: { id }, include: { book: { include: { plan: true } } } });
    if (!c || !["UPCOMING", "BOUNCED", "CANCEL_REQUESTED"].includes(c.status)) return;
    await tx.cheque.update({ where: { id }, data: { status: "EXPIRED", nextAttemptAt: null } });
    await enqueueWebhook(tx, c.book.plan.merchantId, `expired:${c.id}`, "cheque.expired", {
      merchantId: c.book.plan.merchantId, planId: c.book.planId, chequebookId: c.bookId, payer: c.book.payer, index: c.i, nonce: c.nonce,
      amount: c.book.plan.amount.toString(), amountDisplay: amountDisplay6(c.book.plan.amount), validBefore: c.validBefore.toString(), bounces: c.attempts,
    });
  });
}

/** expiry: past validBefore and never cashed → EXPIRED (+ cheque.expired); housekeeping of TTL rows. */
export async function expiryPass() {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const rows = await db().cheque.findMany({ where: { status: { in: ["UPCOMING", "BOUNCED", "CANCEL_REQUESTED"] }, validBefore: { lte: now } }, select: { id: true }, take: 100 });
  for (const r of rows) await expireOne(r.id);
  const [rl, an] = await Promise.all([
    db().rateLimit.deleteMany({ where: { expiresAt: { lt: new Date() } } }),
    db().authNonce.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 3_600_000) } } }),
  ]);
  return { expired: rows.length, cleaned: rl.count + an.count };
}

/** The relay tick: expiry → cancel → route → cash, sharing one budget. */
export async function relayPass(budgetMs = env().TICK_BUDGET_MS) {
  const started = Date.now(), deadline = started + budgetMs;
  const expiry = await expiryPass();
  const cancel = await cancelPass(deadline);
  const route = await routePass(deadline);
  const cash = await cashPass(deadline);
  return { processed: expiry.expired + cancel.sent + route.sent + cash.sent, expiry, cancel, route, cash, ms: Date.now() - started };
}
