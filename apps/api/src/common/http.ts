import type { Request } from "express";
import type { z } from "zod";
import { AppError } from "@chequebook/jobs";
import { TUSD8_DECIMALS } from "@chequebook/shared";

/** Validate with Zod; throws BAD_REQUEST listing every issue. */
export function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new AppError("BAD_REQUEST", r.error.issues.map(i => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), 400, r.error.issues);
  }
  return r.data;
}

/** "0.50"-style display for 6-dp tUSD8 base units (at least 2 decimals). */
export function amountDisplay(v: bigint): string {
  const base = 10n ** BigInt(TUSD8_DECIMALS);
  const whole = v / base, frac = (v % base).toString().padStart(TUSD8_DECIMALS, "0").replace(/0+$/, "");
  return `${whole}.${frac.padEnd(2, "0")}`;
}

export const iso = (unixSec: bigint | number) => new Date(Number(unixSec) * 1000).toISOString();
export const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
export const lower = <T extends string>(a: T) => a.toLowerCase() as T;

export function clientIp(req: Request): string {
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  return first || req.ip || "unknown";
}

/** JSON-safe output: bigint → string, addresses lowercase (spec §7.1). */
export function ser<T>(v: T): T {
  return JSON.parse(JSON.stringify(v, (_, x) =>
    typeof x === "bigint" ? x.toString() : typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x) ? x.toLowerCase() : x));
}
