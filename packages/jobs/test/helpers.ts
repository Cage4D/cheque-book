import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

/** Maintenance connection used only to CREATE/DROP per-run test databases. */
export const ADMIN_DB = process.env.TEST_ADMIN_DATABASE_URL ?? "postgresql://cage@127.0.0.1:5433/postgres";
// anvil's well-known dev keys (local chain only)
export const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
] as const;

export async function freePort(): Promise<number> {
  return new Promise(res => { const s = createServer(); s.listen(0, () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
}

/** Starts anvil (optionally forking Aevum, shanghai) and resolves once it answers. */
export async function startAnvil(opts: { fork?: boolean } = {}): Promise<{ url: string; proc: ChildProcess }> {
  const port = await freePort();
  const args = ["--port", String(port), "--chain-id", "44005", "--hardfork", "shanghai", "--silent"];
  if (opts.fork) args.push("--fork-url", process.env.FORK_RPC ?? "https://rpc-test.qday.info");
  const proc = spawn("anvil", args, { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  // forking pulls state over the network; CI runners can need well over 30 s (ANVIL_START_TIMEOUT_MS overrides)
  const deadline = Date.now() + Number(process.env.ANVIL_START_TIMEOUT_MS ?? 90_000);
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return { url, proc };
    } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  proc.kill();
  throw new Error(`anvil did not start within ${process.env.ANVIL_START_TIMEOUT_MS ?? 90_000} ms`);
}

export async function rpc(url: string, method: string, params: unknown[]) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j: any = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

/**
 * Creates a brand-new database for this test run and applies migrations with `prisma migrate deploy`
 * (non-destructive). Only the database created here is ever dropped (dropTestDb).
 */
export async function createTestDb(): Promise<string> {
  const pg = await import("pg");
  const admin = new pg.default.Client({ connectionString: ADMIN_DB });
  const name = `chequebook_t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  const url = ADMIN_DB.replace(/\/[^/?]+(\?|$)/, `/${name}$1`);
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, DIRECT_URL: url, DATABASE_URL: url }, stdio: "ignore",
  });
  return url;
}

export async function dropTestDb(url: string) {
  const name = new URL(url).pathname.slice(1);
  if (!name.startsWith("chequebook_t_")) throw new Error(`refusing to drop ${name}`);
  const pg = await import("pg");
  const admin = new pg.default.Client({ connectionString: ADMIN_DB });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}

export function setTestEnv(dbUrl: string, rpcUrl: string, extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    DATABASE_URL: dbUrl, RPC_URL: rpcUrl, CHAIN_ID: "44005", RELAYER_PRIVATE_KEY: ANVIL_KEYS[0],
    WEBHOOK_SECRET_KEY: "11".repeat(32), JWT_SECRET: "j".repeat(40), TICK_SECRET: "t".repeat(40), DEMO_MODE: "true",
    ...extra,
  });
}

/** Start the registry indexer at the fork head (tests only index what they create, not days of history). */
export async function seedCursorAtHead() {
  const { db, pub, REGISTRY_CURSOR } = await import("../src/index.ts");
  const block = await pub().getBlockNumber();
  await db().cursor.upsert({ where: { key: REGISTRY_CURSOR }, create: { key: REGISTRY_CURSOR, block }, update: { block } });
}
