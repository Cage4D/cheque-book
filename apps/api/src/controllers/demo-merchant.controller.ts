import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { AppError, db, decryptSecret, encryptSecret, env, verifyWebhook } from "@chequebook/jobs";
import { parse, ser } from "../common/http.ts";
import { Admin, AuthGuard } from "../common/auth.ts";
import { merchantIdOf } from "../services/lookup.ts";

export const demoMerchantId = () => Number(process.env.DEMO_MERCHANT_ID ?? 1);
const demoOnly = () => { if (!env().DEMO_MODE) throw new AppError("DEMO_DISABLED", "demo endpoints are disabled", 404); };

/**
 * "Northwind Hosting" demo site (spec §7.6). It behaves like an external merchant server: it keeps its own copy of
 * the webhook secret (set by its admin), verifies HMAC + timestamp (±5 min), dedupes on X-Chequebook-Id, and flips
 * "plan active until …" on cheque.cashed.
 */
@Controller("demo-merchant")
export class DemoMerchantController {
  @Post("config")
  @UseGuards(AuthGuard)
  async config(@Admin() admin: string, @Body() body: unknown) {
    demoOnly();
    const { secret } = parse(z.object({ secret: z.string().regex(/^whsec_[0-9a-f]{64}$/) }), body);
    if ((await merchantIdOf(admin)) !== demoMerchantId()) throw new AppError("FORBIDDEN", "only the demo merchant's admin can configure its site", 403);
    await db().demoReceiver.upsert({ where: { id: 1 }, create: { id: 1, secretEnc: encryptSecret(secret) }, update: { secretEnc: encryptSecret(secret) } });
    return { ok: true };
  }

  @Post("webhook")
  @HttpCode(200)
  async webhook(@Req() req: Request & { rawBody?: Buffer }) {
    demoOnly();
    const cfg = await db().demoReceiver.findUnique({ where: { id: 1 } });
    if (!cfg) throw new AppError("CONFLICT", "receiver not configured", 409);
    const raw = req.rawBody?.toString("utf8") ?? "";
    const v = verifyWebhook(decryptSecret(cfg.secretEnc), { timestamp: req.headers["x-chequebook-timestamp"] as string, signature: req.headers["x-chequebook-signature"] as string }, raw);
    if (!v.ok) throw new AppError("UNAUTHORIZED", `webhook rejected: ${v.reason}`, 401);
    const evt = JSON.parse(raw) as { id: string; type: string; createdAt: string; data: any };
    if (evt.id !== req.headers["x-chequebook-id"]) throw new AppError("BAD_REQUEST", "id header mismatch");
    const fresh = await db().demoReceiverEvent.createMany({ data: [{ id: evt.id, type: evt.type, verified: true, payload: evt as any }], skipDuplicates: true });
    if (!fresh.count) return { ok: true, duplicate: true };

    if (evt.type === "cheque.cashed" && evt.data?.planId) {
      const plan = await db().plan.findUnique({ where: { id: Number(evt.data.planId) } });
      const base = Math.max(Date.parse(evt.createdAt), cfg.activeUntil?.getTime() ?? 0);
      if (plan) await db().demoReceiver.update({ where: { id: 1 }, data: { activeUntil: new Date(base + plan.interval * 1000) } });
    }
    if (evt.type === "route.change_scheduled") await db().demoReceiver.update({ where: { id: 1 }, data: { routeNotice: { kind: "scheduled", newPayout: evt.data.newPayout, activeAt: evt.data.activeAt, txHash: evt.data.txHash } } });
    if (evt.type === "route.change_cancelled") await db().demoReceiver.update({ where: { id: 1 }, data: { routeNotice: { kind: "cancelled", txHash: evt.data.txHash } } });
    if (evt.type === "route.changed") await db().demoReceiver.update({ where: { id: 1 }, data: { routeNotice: { kind: "changed", newPayout: evt.data.newPayout, txHash: evt.data.txHash } } });
    return { ok: true };
  }

  @Get("status")
  async status() {
    demoOnly();
    const [cfg, events] = await Promise.all([
      db().demoReceiver.findUnique({ where: { id: 1 } }),
      db().demoReceiverEvent.findMany({ orderBy: { receivedAt: "desc" }, take: 20 }),
    ]);
    return ser({
      merchantId: demoMerchantId(), configured: !!cfg, activeUntil: cfg?.activeUntil ?? null, routeNotice: cfg?.routeNotice ?? null,
      lastEvents: events.map(e => ({ id: e.id, type: e.type, verified: e.verified, receivedAt: e.receivedAt, data: (e.payload as any)?.data })),
    });
  }
}
