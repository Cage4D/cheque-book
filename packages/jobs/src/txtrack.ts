import type { Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { db } from "./db.ts";
import { env } from "./env.ts";
import { pub, relayerAccount } from "./chain.ts";
import { sendRelayerTx } from "./relayer.ts";

const REPLACE_AFTER_MS = 120_000;

function senders(): Map<string, PrivateKeyAccount> {
  const m = new Map<string, PrivateKeyAccount>();
  const add = (a?: PrivateKeyAccount) => a && m.set(a.address.toLowerCase(), a);
  add(relayerAccount());
  const e = env();
  if (e.DEMO_FUNDER_PRIVATE_KEY) add(privateKeyToAccount(e.DEMO_FUNDER_PRIVATE_KEY as Hex));
  if (e.DEMO_ADMIN_PRIVATE_KEY) add(privateKeyToAccount(e.DEMO_ADMIN_PRIVATE_KEY as Hex));
  return m;
}

/**
 * txtrack tick: resolve PENDING RelayerTx. Mined → MINED_OK / MINED_REVERT (a reverted CASH / CANCEL is put back
 * for a retry). No receipt after 120 s → if the nonce is already used by another tx: REPLACED; else re-send the SAME
 * nonce with gasPrice × 1.25 (through the nonce lock) and mark the old one REPLACED.
 */
export async function txtrackPass(budgetMs = env().TICK_BUDGET_MS) {
  const started = Date.now();
  const rows = await db().relayerTx.findMany({ where: { status: "PENDING" }, orderBy: { sentAt: "asc" }, take: 50 });
  const accts = senders();
  const latest = new Map<string, number>();
  let mined = 0, reverted = 0, replaced = 0;
  for (const t of rows) {
    if (Date.now() - started > budgetMs) break;
    const rc = await pub().getTransactionReceipt({ hash: t.hash as Hex }).catch(() => null);
    if (rc) {
      const ok = rc.status === "success";
      await db().$transaction(async tx => {
        const upd = await tx.relayerTx.updateMany({ where: { hash: t.hash, status: "PENDING" }, data: { status: ok ? "MINED_OK" : "MINED_REVERT", minedBlock: rc.blockNumber } });
        if (!upd.count || ok) return;
        if (t.kind === "CASH") {
          const c = await tx.cheque.findUnique({ where: { id: t.ref } });
          if (c?.status === "CASHING") await tx.cheque.update({ where: { id: c.id }, data: { status: c.attempts > 0 ? "BOUNCED" : "UPCOMING", nextAttemptAt: new Date(Date.now() + 60_000) } });
        }
        if (t.kind === "CANCEL") await tx.cheque.updateMany({ where: { id: t.ref, status: "CANCEL_REQUESTED" }, data: { nextAttemptAt: new Date(Date.now() + 60_000) } });
      });
      ok ? mined++ : reverted++;
      continue;
    }
    if (Date.now() - t.sentAt.getTime() < REPLACE_AFTER_MS) continue;
    const acct = accts.get(t.from);
    if (!acct) continue;
    if (!latest.has(t.from)) latest.set(t.from, await pub().getTransactionCount({ address: acct.address, blockTag: "latest" }));
    if (latest.get(t.from)! > t.nonce) {
      // the nonce was consumed by another tx (an earlier replacement got mined)
      await db().relayerTx.updateMany({ where: { hash: t.hash, status: "PENDING" }, data: { status: "REPLACED" } });
      replaced++;
      continue;
    }
    if (!t.to || t.gas === null) continue;
    await sendRelayerTx({
      account: acct, kind: t.kind, ref: t.ref, to: t.to as Hex, data: (t.data ?? undefined) as Hex | undefined, value: t.value ?? 0n, gas: t.gas,
      nonce: t.nonce, gasPrice: (t.gasPrice * 125n) / 100n,
      onSent: async tx => { await tx.relayerTx.update({ where: { hash: t.hash }, data: { status: "REPLACED" } }); },
    });
    replaced++;
  }
  return { processed: mined + reverted + replaced, pending: rows.length, mined, reverted, replaced, ms: Date.now() - started };
}
