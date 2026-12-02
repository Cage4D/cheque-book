import { z } from "zod";
import {
  zCancelCheque, zCreateChequebook, zFaucet, zMerchantName, zPayoutChange, zPayoutChangeCancel, zPqPrepare, zPqSelfTest,
  zDomain, zPrepareRegister, zRotateKey, zSiweVerify, zWebhookPut,
} from "@chequebook/shared";

type Route = { method: "get" | "post" | "put"; path: string; summary: string; tag: string; auth?: boolean; body?: z.ZodTypeAny; params?: string[]; query?: string[]; status?: number };

/** Every /v1 route (BE-3). Request bodies come from the same Zod schemas the handlers validate with. */
export const ROUTES: Route[] = [
  { method: "get", path: "/health", summary: "Chain head, indexer lag, relayer balance, queues, tick freshness", tag: "public" },
  { method: "get", path: "/config", summary: "Chain, addresses, route delay, tUSD8 EIP-712 domain", tag: "public" },
  { method: "get", path: "/plans/{planId}", summary: "Plan link: plan + merchant badges + startTime suggestion", tag: "public", params: ["planId"] },
  { method: "post", path: "/chequebooks", summary: "Submit a signed cheque book (validated per §7.3; whole book rejected on any bad signature)", tag: "cheques", body: zCreateChequebook, status: 201 },
  { method: "get", path: "/chequebooks/{id}", summary: "Book with cheque statuses, dates and tx links", tag: "cheques", params: ["id"] },
  { method: "get", path: "/chequebooks", summary: "A payer's books", tag: "cheques", query: ["payer"] },
  { method: "post", path: "/chequebooks/{id}/cheques/{i}/cancel", summary: "Gasless cancel: CancelAuthorization signature; relayer submits", tag: "cheques", params: ["id", "i"], body: zCancelCheque, status: 202 },
  { method: "get", path: "/receipts/{txHash}/{logIndex}", summary: "Public receipt for one Chequebook event", tag: "public", params: ["txHash", "logIndex"] },
  { method: "get", path: "/merchants/{id}/public", summary: "Merchant name, domain badge, sealed payout, pending change", tag: "public", params: ["id"] },
  { method: "post", path: "/merchants/pq/self-test", summary: "Check an ML-DSA-65 key/signature against the deployed verifier (eth_call)", tag: "public", body: zPqSelfTest },
  { method: "post", path: "/auth/nonce", summary: "SIWE nonce (single use, 10 min)", tag: "auth" },
  { method: "post", path: "/auth/verify", summary: "SIWE sign-in → httpOnly session cookie (12 h)", tag: "auth", body: zSiweVerify },
  { method: "post", path: "/auth/logout", summary: "Clear the session", tag: "auth" },
  { method: "get", path: "/merchants/me", summary: "Profile, payout, pending change, webhook status", tag: "merchant", auth: true },
  { method: "post", path: "/merchants/prepare-register", summary: "REGISTER digest for the key card; the admin wallet then sends registerMerchant", tag: "merchant", auth: true, body: zPrepareRegister },
  { method: "post", path: "/merchants/me/name", summary: "Set display name (off-chain)", tag: "merchant", auth: true, body: zMerchantName },
  { method: "post", path: "/merchants/me/pq/prepare", summary: "Digest for SCHEDULE_PAYOUT / CANCEL_PAYOUT_CHANGE / ROTATE_KEY at the current pqNonce", tag: "merchant", auth: true, body: zPqPrepare },
  { method: "post", path: "/merchants/me/payout-change", summary: "Schedule a payout change (ML-DSA-65 verified off-chain, then relayed)", tag: "merchant", auth: true, body: zPayoutChange },
  { method: "post", path: "/merchants/me/payout-change/cancel", summary: "Cancel the pending payout change", tag: "merchant", auth: true, body: zPayoutChangeCancel },
  { method: "post", path: "/merchants/me/pq/rotate", summary: "Rotate the ML-DSA-65 key (old + new key sign)", tag: "merchant", auth: true, body: zRotateKey },
  { method: "get", path: "/merchants/me/plans", summary: "Merchant plans", tag: "merchant", auth: true },
  { method: "get", path: "/merchants/me/chequebooks", summary: "Books written to this merchant", tag: "merchant", auth: true, query: ["limit"] },
  { method: "put", path: "/merchants/me/webhook", summary: "Set webhook URL; returns the signing secret once (rotates on each call)", tag: "merchant", auth: true, body: zWebhookPut },
  { method: "get", path: "/merchants/me/deliveries", summary: "Webhook delivery log", tag: "merchant", auth: true, query: ["limit"] },
  { method: "post", path: "/merchants/me/domain", summary: "Set a domain; returns the TXT record to publish (_chequebook.<domain>)", tag: "merchant", auth: true, body: zDomain },
  { method: "post", path: "/merchants/me/domain/verify", summary: "Check DNS now; if found, the attestor posts setDomain on-chain", tag: "merchant", auth: true },
  { method: "get", path: "/merchants/me/events.csv", summary: "Cashed / bounced / cancelled / route / key / domain events as CSV", tag: "merchant", auth: true },
  { method: "post", path: "/demo/drill", summary: "DEMO_MODE Q-Day drill: stolen ECDSA admin key tries a forged and a replayed ML-DSA signature (mined reverts)", tag: "demo" },
  { method: "post", path: "/merchants/me/webhook/test", summary: "Send a signed ping now; returns the delivery result", tag: "merchant", auth: true },
  { method: "post", path: "/demo/faucet", summary: "DEMO_MODE: 0.6 tUSD8 + 0.01 tQDAY once per address", tag: "demo", body: zFaucet },
  { method: "post", path: "/demo/nudge", summary: "DEMO_MODE: run one relay + index pass now (global 1 per 10 s)", tag: "demo" },
  { method: "post", path: "/demo-merchant/config", summary: "Northwind site: store its webhook secret (demo merchant admin only)", tag: "demo", auth: true },
  { method: "post", path: "/demo-merchant/webhook", summary: "Northwind site receiver: verifies HMAC + timestamp, dedupes on id", tag: "demo" },
  { method: "get", path: "/demo-merchant/status", summary: "Northwind site: plan active until, last verified events, route notice", tag: "demo" },
  { method: "post", path: "/tick/{job}", summary: "cron-job.org: index | relay | txtrack | webhooks | all (Bearer TICK_SECRET)", tag: "ticks", params: ["job"] },
];

const schemaOf = (s: z.ZodTypeAny) => { try { return z.toJSONSchema(s, { io: "input", unrepresentable: "any" }); } catch { return { type: "object" }; } };
const errorSchema = { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] } } };

export function openapiDoc(serverUrl: string) {
  const paths: Record<string, any> = {};
  for (const r of ROUTES) {
    paths[r.path] ??= {};
    paths[r.path][r.method] = {
      tags: [r.tag], summary: r.summary,
      ...(r.auth ? { security: [{ session: [] }] } : {}),
      parameters: [
        ...(r.params ?? []).map(name => ({ name, in: "path", required: true, schema: { type: "string" } })),
        ...(r.query ?? []).map(name => ({ name, in: "query", required: name === "payer", schema: { type: "string" } })),
      ],
      ...(r.body ? { requestBody: { required: true, content: { "application/json": { schema: schemaOf(r.body) } } } } : {}),
      responses: {
        [String(r.status ?? 200)]: { description: "OK", content: { "application/json": { schema: { type: "object" } } } },
        default: { description: "Error", content: { "application/json": { schema: errorSchema } } },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Chequebook API", version: "1.0.0", description: "Post-dated tUSD8 cheques with an ML-DSA-65 sealed payout route on QDay Aevum (44005). Amounts are base-unit strings (6 dp) with a `display` twin; addresses are lowercase; errors are `{ error: { code, message } }`." },
    servers: [{ url: serverUrl }],
    components: { securitySchemes: { session: { type: "apiKey", in: "cookie", name: "cb_session" } } },
    paths,
  };
}
