import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { db, Prisma } from "./db.ts";
import { env } from "./env.ts";
import { decryptSecret } from "./crypto.ts";
import { assertPublicWebhookUrl } from "./ssrf.ts";

export type WebhookType =
  | "cheque.cashed" | "cheque.bounced" | "cheque.cancelled" | "cheque.expired"
  | "route.change_scheduled" | "route.change_cancelled" | "route.changed" | "pq.key_rotated" | "ping";

/** Retries after a failed attempt n (spec §9): 30 s, 2 m, 10 m, 30 m, 2 h, 6 h → 6 attempts in total. */
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000];
export const MAX_ATTEMPTS = 6;
const LEASE_MS = 60_000;
const TIMEOUT_MS = 8_000;
const CONCURRENCY = 6;

export function webhookPayload(id: string, type: WebhookType, data: Record<string, unknown>, createdAt = new Date()) {
  return { id, type, createdAt: createdAt.toISOString(), chainId: env().CHAIN_ID, data };
}

/** Enqueue attempt 1 inside the caller's DB transaction (indexer / expiry / ping). No-op without a webhook URL. */
export async function enqueueWebhook(tx: Prisma.TransactionClient, merchantId: number, eventId: string, type: WebhookType, data: Record<string, unknown>, at?: Date, leased = false) {
  const m = await tx.merchant.findUnique({ where: { id: merchantId }, select: { webhookUrl: true, webhookSecret: true } });
  if (!m?.webhookUrl || !m.webhookSecret) return false;
  const payload = webhookPayload(eventId, type, data, at);
  await tx.webhookDelivery.createMany({
    data: [{ merchantId, eventId, type, payload: payload as any, url: m.webhookUrl, attempt: 1, ok: false, nextAttemptAt: leased ? new Date(Date.now() + LEASE_MS) : new Date() }],
    skipDuplicates: true,
  });
  return true;
}

/** X-Chequebook-Signature: v1=hex(HMAC_SHA256(secret, timestamp + "." + rawBody)). */
export function signWebhook(secret: string, timestamp: number, rawBody: string) {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
}

/** Receiver-side check: valid signature AND timestamp within ±5 min (spec §7.6). */
export function verifyWebhook(secret: string, headers: { timestamp?: string; signature?: string }, rawBody: string, nowSec = Math.floor(Date.now() / 1000)) {
  const ts = Number(headers.timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > 300) return { ok: false, reason: "stale or missing timestamp" };
  const expected = Buffer.from(signWebhook(secret, ts, rawBody));
  const given = Buffer.from(headers.signature ?? "");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad signature" };
  return { ok: true as const };
}

type Row = { id: string; merchantId: number; eventId: string; type: string; payload: any; url: string; attempt: number };

/** POST one attempt; record the result; schedule the next attempt on failure. */
export async function deliver(row: Row) {
  const m = await db().merchant.findUnique({ where: { id: row.merchantId }, select: { webhookSecret: true } });
  let status: number | null = null, error: string | null = null, ok = false;
  try {
    if (!m?.webhookSecret) throw new Error("webhook secret removed");
    await assertPublicWebhookUrl(row.url); // re-checked at delivery time (DNS rebinding)
    const body = JSON.stringify(row.payload);
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(row.url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json", "user-agent": "Chequebook-Webhooks/1",
        "x-chequebook-id": row.eventId, "x-chequebook-timestamp": String(ts), "x-chequebook-signature": signWebhook(decryptSecret(m.webhookSecret), ts, body),
      },
      body,
    });
    status = res.status;
    ok = res.status >= 200 && res.status < 300;
    if (!ok) error = `HTTP ${res.status}`;
  } catch (e: any) {
    error = (e?.name === "TimeoutError" ? "timeout" : e?.message ?? String(e)).slice(0, 300);
  }
  await db().$transaction(async tx => {
    await tx.webhookDelivery.update({ where: { id: row.id }, data: { ok, status, error, nextAttemptAt: null, deliveredAt: ok ? new Date() : null } });
    if (!ok && row.attempt < MAX_ATTEMPTS) {
      await tx.webhookDelivery.createMany({
        data: [{ merchantId: row.merchantId, eventId: row.eventId, type: row.type, payload: row.payload, url: row.url, attempt: row.attempt + 1, ok: false, nextAttemptAt: new Date(Date.now() + RETRY_DELAYS_MS[row.attempt - 1]) }],
        skipDuplicates: true,
      });
    }
  });
  return { ok, status, error };
}

/**
 * One webhooks pass: claim due deliveries with a 60 s lease (SKIP LOCKED, so overlapping passes never take the
 * same row), POST up to 6 at a time within the budget. A pass killed mid-POST leaves the lease to expire →
 * the row is retried (at-least-once; consumers dedupe on id).
 */
export async function webhooksPass(budgetMs = env().TICK_BUDGET_MS) {
  const started = Date.now();
  let delivered = 0, failed = 0;
  while (Date.now() - started < budgetMs - TIMEOUT_MS) {
    const rows = await db().$queryRaw<Row[]>`
      UPDATE "WebhookDelivery" SET "nextAttemptAt" = ${new Date(Date.now() + LEASE_MS)}
      WHERE id IN (
        SELECT id FROM "WebhookDelivery"
        WHERE ok = false AND "deliveredAt" IS NULL AND "nextAttemptAt" IS NOT NULL AND "nextAttemptAt" <= ${new Date()}
        ORDER BY "nextAttemptAt" LIMIT ${CONCURRENCY} FOR UPDATE SKIP LOCKED)
      RETURNING id, "merchantId", "eventId", type, payload, url, attempt`;
    if (!rows.length) break;
    const res = await Promise.all(rows.map(deliver));
    delivered += res.filter(r => r.ok).length;
    failed += res.filter(r => !r.ok).length;
  }
  return { processed: delivered + failed, delivered, failed, ms: Date.now() - started };
}

/** `POST /merchants/me/webhook/test`: enqueue + deliver a ping right away. */
export async function sendPing(merchantId: number) {
  const eventId = `ping:${randomUUID()}`;
  const queued = await db().$transaction(tx => enqueueWebhook(tx, merchantId, eventId, "ping", { merchantId, message: "Chequebook webhook test" }, undefined, true)); // leased: delivered inline below, not by a concurrent pass
  if (!queued) return null;
  const row = await db().webhookDelivery.findFirstOrThrow({ where: { merchantId, eventId, attempt: 1 } });
  return { eventId, ...(await deliver(row)) };
}
