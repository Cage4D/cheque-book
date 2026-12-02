/** Stable API error codes (spec §7.1). */
export type ErrorCode =
  | "BAD_REQUEST" | "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "RATE_LIMITED" | "INTERNAL"
  | "INVALID_SIGNATURE" | "PLAN_INACTIVE" | "PLAN_NOT_FOUND" | "BAD_CHEQUE_SET" | "BAD_START_TIME" | "NONCE_USED"
  | "BOOK_EXISTS" | "MERCHANT_NOT_FOUND" | "NOT_MERCHANT" | "INVALID_PQ_SIGNATURE" | "PQ_DEADLINE" | "NO_PENDING_CHANGE"
  | "CHAIN_REVERT" | "RELAYER_UNAVAILABLE" | "FAUCET_USED" | "DEMO_DISABLED" | "CANCEL_NOT_ALLOWED"
  | "DNS_RECORD_NOT_FOUND" | "NO_DOMAIN" | "DRILL_UNAVAILABLE";

export class AppError extends Error {
  constructor(public code: ErrorCode, message: string, public status = 400, public details?: unknown) {
    super(message);
  }
}
