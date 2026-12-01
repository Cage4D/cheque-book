import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from "@nestjs/common";
import type { Request } from "express";
import { AppError, db, env } from "@chequebook/jobs";
import { clientIp } from "./http.ts";

const KEY = "chequebook:rate-limit";
export type Limit = { bucket: string; max: number; windowSec: number; global?: boolean };
/** Per-route limit; routes without it get 60 req/min/IP (spec §7.1). */
export const RateLimit = (l: Limit) => SetMetadata(KEY, l);

/** Fixed-window limiter stored in Postgres (one upsert per request); no in-memory state. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== "http") return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const l: Limit = Reflect.getMetadata(KEY, ctx.getHandler()) ?? { bucket: "default", max: env().RATE_LIMIT_PER_MIN, windowSec: 60 };
    const now = Math.floor(Date.now() / 1000);
    const start = now - (now % l.windowSec);
    const who = l.global ? "global" : clientIp(req);
    const key = `${l.bucket}:${who}:${start}`;
    const expires = new Date((start + l.windowSec * 2) * 1000);
    const [{ count }] = await db().$queryRaw<{ count: number }[]>`
      INSERT INTO "RateLimit"("key", "count", "expiresAt") VALUES (${key}, 1, ${expires})
      ON CONFLICT ("key") DO UPDATE SET "count" = "RateLimit"."count" + 1
      RETURNING "count"`;
    if (count > l.max) throw new AppError("RATE_LIMITED", `rate limit: ${l.max} per ${l.windowSec}s`, 429);
    return true;
  }
}
