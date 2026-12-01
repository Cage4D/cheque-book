import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from "@nestjs/common";
import type { Response } from "express";
import { AppError } from "@chequebook/jobs";

const BY_STATUS: Record<number, string> = { 400: "BAD_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT", 429: "RATE_LIMITED" };

/** Every error → { error: { code, message } } with a stable code (spec §7.1). */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof HttpException) {
      const status = err.getStatus();
      res.status(status).json({ error: { code: BY_STATUS[status] ?? "BAD_REQUEST", message: err.message } });
      return;
    }
    // Unexpected: log the message only (never request bodies or secrets).
    console.error("unhandled", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    res.status(500).json({ error: { code: "INTERNAL", message: "internal error" } });
  }
}
