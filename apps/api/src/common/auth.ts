import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable } from "@nestjs/common";
import type { Request, Response } from "express";
import { jwtVerify, SignJWT } from "jose";
import { AppError, env } from "@chequebook/jobs";

export const SESSION_COOKIE = "cb_session";
export const SESSION_TTL_SEC = 12 * 3600;
const key = () => new TextEncoder().encode(env().JWT_SECRET);

export async function issueSession(address: string) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const token = await new SignJWT({ sub: address.toLowerCase() }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(exp).setAudience("chequebook-merchant").sign(key());
  return { token, exp };
}

/** Cross-site frontend in production (separate Vercel project) → SameSite=None; Secure. */
export function setSessionCookie(req: Request, res: Response, token: string) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure, sameSite: secure ? "none" : "lax", maxAge: SESSION_TTL_SEC * 1000, path: "/" });
}

export function clearSessionCookie(req: Request, res: Response) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure, sameSite: secure ? "none" : "lax", path: "/" });
}

@Injectable()
export class AuthGuard implements CanActivate {
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { address?: string }>();
    const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const token = (req as any).cookies?.[SESSION_COOKIE] ?? bearer;
    if (!token) throw new AppError("UNAUTHORIZED", "sign in with your merchant admin wallet (SIWE)", 401);
    try {
      const { payload } = await jwtVerify(token, key(), { audience: "chequebook-merchant", algorithms: ["HS256"] });
      req.address = String(payload.sub);
      return true;
    } catch {
      throw new AppError("UNAUTHORIZED", "session expired or invalid", 401);
    }
  }
}

/** The signed-in admin address (lowercase). */
export const Admin = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().address as `0x${string}`);
