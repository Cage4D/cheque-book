import { Controller, HttpCode, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { timingSafeEqual } from "node:crypto";
import { AppError, env, runTick, TICK_JOBS, type TickJob } from "@chequebook/jobs";
import { RateLimit } from "../common/rate-limit.ts";

function assertTickAuth(req: Request) {
  const given = Buffer.from(req.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? "");
  const expected = Buffer.from(env().TICK_SECRET);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AppError("UNAUTHORIZED", "tick routes need the TICK_SECRET bearer token", 401);
}

/** Called by cron-job.org every minute (spec §7.7). Idempotent and safe to overlap; 200 even when idle. */
@Controller("tick")
export class TickController {
  @Post(":job")
  @HttpCode(200)
  @RateLimit({ bucket: "tick", max: 120, windowSec: 60, global: true })
  async tick(@Param("job") job: string, @Req() req: Request) {
    assertTickAuth(req);
    if (job !== "all" && !(TICK_JOBS as readonly string[]).includes(job)) throw new AppError("NOT_FOUND", `unknown tick ${job}`, 404);
    return JSON.parse(JSON.stringify(await runTick(job as TickJob), (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  }
}
