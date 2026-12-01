import { Body, Controller, HttpCode, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { parseSiweMessage } from "viem/siwe";
import { zSiweVerify } from "@chequebook/shared";
import { AppError, db, env, pub } from "@chequebook/jobs";
import { parse } from "../common/http.ts";
import { RateLimit } from "../common/rate-limit.ts";
import { clearSessionCookie, issueSession, setSessionCookie } from "../common/auth.ts";
import { merchantIdOf } from "../services/lookup.ts";

const NONCE_TTL_MS = 10 * 60_000;

@Controller("auth")
export class AuthController {
  @Post("nonce")
  @RateLimit({ bucket: "auth-nonce", max: 20, windowSec: 60 })
  async nonce() {
    const nonce = randomBytes(16).toString("hex");
    await db().authNonce.create({ data: { nonce } });
    return { nonce };
  }

  /** SIWE (EIP-4361) → httpOnly JWT cookie for the admin address (12 h). */
  @Post("verify")
  @HttpCode(200)
  @RateLimit({ bucket: "auth-verify", max: 20, windowSec: 60 })
  async verify(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { message, signature } = parse(zSiweVerify, body);
    const m = parseSiweMessage(message);
    if (!m.address || !m.nonce || !m.domain) throw new AppError("UNAUTHORIZED", "malformed SIWE message", 401);
    if (m.chainId !== env().CHAIN_ID) throw new AppError("UNAUTHORIZED", `SIWE chainId must be ${env().CHAIN_ID}`, 401);
    const allowed = new Set([new URL(env().FRONTEND_ORIGIN).host, req.headers.host].filter(Boolean) as string[]);
    if (!allowed.has(m.domain)) throw new AppError("UNAUTHORIZED", `SIWE domain must be one of ${[...allowed].join(", ")}`, 401);
    // single-use, fresh nonce
    const used = await db().authNonce.deleteMany({ where: { nonce: m.nonce, createdAt: { gt: new Date(Date.now() - NONCE_TTL_MS) } } });
    if (!used.count) throw new AppError("UNAUTHORIZED", "unknown or expired nonce", 401);
    const ok = await pub().verifySiweMessage({ message, signature: signature as `0x${string}`, domain: m.domain, nonce: m.nonce }).catch(() => false);
    if (!ok) throw new AppError("UNAUTHORIZED", "SIWE signature invalid or message expired", 401);
    const { token, exp } = await issueSession(m.address);
    setSessionCookie(req, res, token);
    const merchantId = await merchantIdOf(m.address);
    return { address: m.address.toLowerCase(), merchantId: merchantId || null, expiresAt: new Date(exp * 1000).toISOString() };
  }

  @Post("logout")
  @HttpCode(200)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    clearSessionCookie(req, res);
    return { ok: true };
  }
}
