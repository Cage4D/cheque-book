import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from "@nestjs/common";
import type { Request } from "express";
import { AppError, db, env } from "@chequebook/jobs";
import { clientIp } from "./http.ts";

const KEY = "chequebook:rate-limit";
export type Limit = { bucket: string; max: number; windowSec: number; global?: boolean };
/** Per-route limit; routes without it get 60 req/min/IP (spec §7.1). */
export const RateLimit = (l: Limit) => SetMetadata(KEY, l);

/**
 * Sliding-window limiter stored in Postgres (no in-memory state). Counts live in fixed windows, but a request is
 * judged on `prev × (share of the previous window still inside the last windowSec) + current`, the usual
 * sliding-window approximation. A plain fixed window would let "1 per 30 s" admit two requests seconds apart
 * whenever they straddle a window boundary. Rows expire after two windows (cleaned by the expiry tick).
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== "http") return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const l: Limit = Reflect.getMetadata(KEY, ctx.getHandler()) ?? { bucket: "default", max: env().RATE_LIMIT_PER_MIN, windowSec: 60 };
    const nowMs = Date.now();
    const windowMs = l.windowSec * 1000;
    const startMs = nowMs - (nowMs % windowMs);
    const who = l.global ? "global" : clientIp(req);
    const key = (s: number) => `${l.bucket}:${who}:${s / 1000}`;
    const expires = new Date(startMs + 2 * windowMs);
    const [{ count, prev }] = await db().$queryRaw<{ count: number; prev: number }[]>`
      WITH cur AS (
        INSERT INTO "RateLimit"("key", "count", "expiresAt") VALUES (${key(startMs)}, 1, ${expires})
        ON CONFLICT ("key") DO UPDATE SET "count" = "RateLimit"."count" + 1
        RETURNING "count")
      SELECT (SELECT "count" FROM cur) AS count,
             COALESCE((SELECT "count" FROM "RateLimit" WHERE "key" = ${key(startMs - windowMs)}), 0) AS prev`;
    const overlap = 1 - (nowMs - startMs) / windowMs; // share of the previous window inside the last windowSec
    if (prev * overlap + count > l.max) throw new AppError("RATE_LIMITED", `rate limit: ${l.max} per ${l.windowSec}s`, 429);
    return true;
  }
}
