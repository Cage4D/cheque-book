import { z } from "zod";

const hexKey = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected 0x-prefixed 32-byte hex");
const bool = z.enum(["true", "false", "1", "0"]).transform(v => v === "true" || v === "1");

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  RPC_URL: z.string().url().default("https://rpc-test.qday.info"),
  CHAIN_ID: z.coerce.number().default(44005),
  CONFIRMATIONS: z.coerce.number().int().min(0).default(2),
  LOG_CHUNK: z.coerce.number().int().min(1).max(1000).default(900),
  DEMO_MODE: bool.default(false),
  FRONTEND_ORIGIN: z.string().default("http://localhost:3000"),
  RELAYER_PRIVATE_KEY: hexKey,
  ATTESTOR_PRIVATE_KEY: hexKey.optional(),
  DEMO_ADMIN_PRIVATE_KEY: hexKey.optional(),
  DEMO_FUNDER_PRIVATE_KEY: hexKey.optional(),
  WEBHOOK_SECRET_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, "32-byte hex"),
  JWT_SECRET: z.string().min(32),
  TICK_SECRET: z.string().min(32),
  TICK_BUDGET_MS: z.coerce.number().int().default(20_000),
  PG_POOL_MAX: z.coerce.number().int().min(1).default(3),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(60),
});
export type Env = z.infer<typeof schema>;

let cached: Env | undefined; // parsed config (immutable), not state
/** Parse process.env once per instance. Throws with every problem listed. */
export function env(): Env {
  if (cached) return cached;
  const r = schema.safeParse(process.env);
  if (!r.success) throw new Error(`Invalid environment: ${r.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return (cached = r.data);
}
/** Tests only. */
export function resetEnvForTests() {
  cached = undefined;
}
