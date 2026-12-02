import { explorerTx } from "@chequebook/jobs";
import { aevum } from "@chequebook/shared";
import { amountDisplay, iso } from "../common/http.ts";

type M = { id: number; name: string; admin: string; payout: string; pendingPayout: string | null; pendingAt: Date | null; pqKeyHash: string; registerTx: string | null; domain: string | null; domainVerifiedAt: Date | null };
type P = { id: number; merchantId: number; name: string; amount: bigint; interval: number; count: number; cashWindow: number; active: boolean; createTx: string | null };
type C = { i: number; nonce: string; status: string; validAfter: bigint; validBefore: bigint; attempts: number; nextAttemptAt: Date | null; cashTx: string | null; cancelTx: string | null };

const addrUrl = (a: string) => `${aevum.blockExplorers.default.url}/address/${a}`;

export const merchantPublic = (m: M) => ({
  id: m.id,
  name: m.name,
  domain: m.domain,
  domainVerified: !!m.domainVerifiedAt,
  payout: m.payout,
  payoutUrl: addrUrl(m.payout),
  pqSealed: true as const,
  pqKeyHash: m.pqKeyHash,
  sealTx: m.registerTx,
  sealTxUrl: m.registerTx ? explorerTx(m.registerTx) : null,
  pendingChange: m.pendingPayout ? { newPayout: m.pendingPayout, activeAt: m.pendingAt?.toISOString() ?? null } : null,
});

export const planView = (p: P) => ({
  id: p.id,
  merchantId: p.merchantId,
  name: p.name,
  amount: p.amount.toString(),
  amountDisplay: amountDisplay(p.amount),
  interval: p.interval,
  count: p.count,
  cashWindow: p.cashWindow,
  active: p.active,
  createTx: p.createTx,
});

export const chequeView = (c: C, amount: bigint, bounce?: { tx: string; url: string; count: number }) => ({
  i: c.i,
  nonce: c.nonce,
  status: c.status,
  amount: amount.toString(),
  amountDisplay: amountDisplay(amount),
  validAfter: c.validAfter.toString(),
  validBefore: c.validBefore.toString(),
  dueAt: iso(c.validAfter),
  expiresAt: iso(c.validBefore),
  attempts: c.attempts,
  nextAttemptAt: c.nextAttemptAt?.toISOString() ?? null,
  cashTx: c.cashTx,
  cashTxUrl: c.cashTx ? explorerTx(c.cashTx) : null,
  cancelTx: c.cancelTx,
  cancelTxUrl: c.cancelTx ? explorerTx(c.cancelTx) : null,
  lastBounceTx: bounce?.tx ?? null,
  lastBounceTxUrl: bounce?.url ?? null,
});
