/**
 * `make demo-all` (spec §12 steps 3–6 + route events) against the DEPLOYED stack, hands-off: only the cron-job.org
 * ticks cash / bounce / retry / cancel / activate. This script plays the payer and the merchant and only watches.
 *   0. setup: Northwind admin (SIWE) points its webhook at the Northwind site and gives the site the secret; ping
 *   3. write-cheques: a test payer signs 3 cheques for plan 1 (0.5 tUSD8 / 2 min × 3) and asks to cancel #3
 *   4. cash-1:  cheque 1 cashes on its date
 *   5. bounce-2: the payer holds exactly one cheque's worth → cheque 2 bounces (on-chain record) → payer tops up →
 *      the next retry cashes it
 *   6. cancel-3: cheque 3 is cancelled gaslessly
 *   +  route: PQ schedule → immediate cancel (route.change_scheduled / route.change_cancelled), then PQ schedule →
 *      auto-activated by the relay tick after the 120 s delay (route.changed)
 * Ends by checking the Northwind site received VERIFIED webhooks for every event type. Writes deployments/aevum-44005/demo-flow.json.
 * Env (.env): DEPLOYER_PRIVATE_KEY (treasury), DEMO_ADMIN_PRIVATE_KEY, DEMO_PAYER_PRIVATE_KEY, DEMO_PAYOUT_PRIVATE_KEY,
 *   DEMO_PAYOUT2_PRIVATE_KEY (Northwind alternates between the two payouts on each run); key card in .secrets/
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseEther, parseSignature, hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { aevum, cancelAuthTypedData, chequeBook, chequeRegistryAbi, mldsa65Sign, REGISTRY, TUSD8, tusd8Abi } from "@chequebook/shared";

const BASE = (process.argv[2] ?? process.env.API_BASE ?? "https://chequebook-api.vercel.app").replace(/\/$/, "") + "/v1";
const root = new URL("..", import.meta.url).pathname;
const pub = createPublicClient({ chain: aevum, cacheTime: 0, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
const key = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} missing in .env`); return v as Hex; };
const treasury = privateKeyToAccount(key("DEPLOYER_PRIVATE_KEY"));
const admin = privateKeyToAccount(key("DEMO_ADMIN_PRIVATE_KEY"));
const payer = privateKeyToAccount(key("DEMO_PAYER_PRIVATE_KEY"));
const payout2 = privateKeyToAccount(key("DEMO_PAYOUT2_PRIVATE_KEY")).address;
const wallet = (a: typeof admin) => createWalletClient({ account: a, chain: aevum, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
const out: Record<string, any> = { base: BASE, startedAt: new Date().toISOString(), steps: {} };
const t0 = Date.now();
const log = (m: string) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s] ${m}`);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let cookie = "";

/** fetch with retries on transient network errors (the watcher must not die on one ECONNRESET). */
async function fetchRetry(url: string, init: RequestInit, tries = 4): Promise<Response> {
  for (let k = 1; ; k++) {
    try { return await fetch(url, init); }
    catch (e) { if (k >= tries) throw e; await sleep(2_000 * k); }
  }
}

async function api(method: string, path: string, body?: unknown, expect?: number) {
  const r = await fetchRetry(BASE + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const j: any = await r.json().catch(() => ({}));
  if (expect !== undefined && r.status !== expect) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return j;
}
async function until<T>(label: string, fn: () => Promise<T | undefined | false>, timeoutMs = 600_000, everyMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(e => { log(`(transient: ${e?.cause?.code ?? e?.message ?? e}; retrying)`); return undefined; });
    if (v) { log(`✓ ${label}`); return v as T; }
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await sleep(everyMs);
  }
}
const usd = (a: Hex) => pub.readContract({ address: TUSD8, abi: tusd8Abi, functionName: "balanceOf", args: [a] });
async function transferUsd(from: typeof admin, to: Hex, amount: bigint) {
  const hash = await wallet(from).writeContract({ address: TUSD8, abi: tusd8Abi, functionName: "transfer", args: [to, amount], type: "legacy" });
  await pub.waitForTransactionReceipt({ hash });
  return hash;
}

// ── 0. setup ──
{
  const { nonce } = await api("POST", "/auth/nonce", {}, 201);
  const host = new URL(BASE).host;
  const message = createSiweMessage({ address: admin.address, chainId: 44005, domain: host, nonce, uri: `https://${host}`, version: "1" });
  await api("POST", "/auth/verify", { message, signature: await admin.signMessage({ message }) }, 200);
  const { secret } = await api("PUT", "/merchants/me/webhook", { url: `${BASE}/demo-merchant/webhook` }, 200);
  await api("POST", "/demo-merchant/config", { secret }, 201);
  const ping = await api("POST", "/merchants/me/webhook/test", {}, 201);
  if (!ping.ok) throw new Error(`ping failed: ${JSON.stringify(ping)}`);
  log("setup: Northwind webhook → Northwind site; signed ping verified");
  // recycle: cheques paid Northwind's payout addresses (our keys) → sweep their tUSD8 back to the treasury
  for (const k of ["DEMO_PAYOUT_PRIVATE_KEY", "DEMO_PAYOUT2_PRIVATE_KEY"]) {
    const acct = privateKeyToAccount(key(k));
    const bal = await usd(acct.address);
    if (bal === 0n) continue;
    if ((await pub.getBalance({ address: acct.address })) < parseEther("0.0005")) {
      await pub.waitForTransactionReceipt({ hash: await wallet(treasury).sendTransaction({ to: acct.address, value: parseEther("0.002"), type: "legacy" }) });
    }
    await transferUsd(acct, treasury.address, bal);
    log(`recycled ${Number(bal) / 1e6} tUSD8 from ${acct.address} to the treasury`);
  }
  // payer holds EXACTLY one cheque's worth: cheque #1 cashes, then the wallet is empty at cheque #2's date, so #2
  // bounces deterministically (no race against tick timing). It tops up after the bounce and the retry cashes it.
  if ((await pub.getBalance({ address: payer.address })) < parseEther("0.002")) {
    await pub.waitForTransactionReceipt({ hash: await wallet(treasury).sendTransaction({ to: payer.address, value: parseEther("0.005"), type: "legacy" }) });
  }
  const bal = await usd(payer.address);
  if (bal > 500_000n) await transferUsd(payer, treasury.address, bal - 500_000n);
  if (bal < 500_000n) await transferUsd(treasury, payer.address, 500_000n - bal);
  log(`payer ${payer.address}: ${Number(await usd(payer.address)) / 1e6} tUSD8`);
}

// ── 3. write-cheques (+ request cancel of #3) ──
const plan = await api("GET", "/plans/1", undefined, 200);
const terms = { amount: BigInt(plan.amount), interval: BigInt(plan.interval), count: plan.count, cashWindow: BigInt(plan.cashWindow) };
const start = BigInt(Math.floor(Date.now() / 1000) + 45);
const cheques = chequeBook(1n, terms, payer.address, start);
const sigs = await Promise.all(cheques.map(async c => { const s = parseSignature(await payer.signTypedData(c.typedData)); return { i: c.i, v: Number(s.v), r: s.r, s: s.s }; }));
const book = await api("POST", "/chequebooks", { planId: 1, payer: payer.address, startTime: Number(start), cheques: sigs }, 201);
log(`3 write-cheques: book ${book.id} (3 × ${plan.amountDisplay} tUSD8, first due in ~45 s)`);
const cs = parseSignature(await payer.signTypedData(cancelAuthTypedData({ authorizer: payer.address, nonce: cheques[2].nonce })));
await api("POST", `/chequebooks/${book.id}/cheques/2/cancel`, { v: Number(cs.v), r: cs.r, s: cs.s }, 202);
log("6 cancel-3: payer signed CancelAuthorization for cheque #3 (gasless) → CANCEL_REQUESTED");
out.steps.writeCheques = { bookId: book.id, payer: payer.address, startTime: start.toString() };
const cheque = async (i: number) => (await api("GET", `/chequebooks/${book.id}`, undefined, 200)).cheques[i];

// ── 6 (async). cancel-3 settles on the next relay tick ──
const c3 = await until("cancel-3: cheque #3 CANCELLED", async () => { const c = await cheque(2); return c.status === "CANCELLED" && c; });
out.steps.cancel3 = { tx: c3.cancelTx, url: c3.cancelTxUrl };

// ── 4. cash-1 ──
const c1 = await until("cash-1: cheque #1 CASHED", async () => { const c = await cheque(0); return c.status === "CASHED" && c; });
out.steps.cash1 = { tx: c1.cashTx, url: c1.cashTxUrl };

// ── 5. bounce-2 → retry-2 ──
log("5 bounce-2: the payer's wallet is now empty (it held exactly one cheque's worth); cheque #2 will bounce on its date");
out.steps.bounce2 = {};
const b2 = await until("bounce-2: cheque #2 BOUNCED (recorded on-chain)", async () => { const c = await cheque(1); return c.status === "BOUNCED" && c; });
out.steps.bounce2.attempts = b2.attempts;
out.steps.bounce2.nextAttemptAt = b2.nextAttemptAt;
out.steps.retry2 = { topUpTx: await transferUsd(treasury, payer.address, terms.amount) };
log("5 retry-2: payer topped up 0.5 tUSD8");
const r2 = await until("retry-2: cheque #2 CASHED on retry", async () => { const c = await cheque(1); return c.status === "CASHED" && c; });
out.steps.retry2.cashTx = r2.cashTx;
out.steps.retry2.url = r2.cashTxUrl;

// ── route events (PQ) ──
const card = JSON.parse(readFileSync(join(root, ".secrets/northwind.keycard.json"), "utf8"));
const sk = hexToBytes(card.secretKey);
const me = await api("GET", "/merchants/me", undefined, 200);
const site = () => api("GET", "/demo-merchant/status", undefined, 200);
async function pq(action: string, params: any, path: string, body: (prep: any) => any) {
  const prep = await api("POST", "/merchants/me/pq/prepare", { action, ...(params ? { params } : {}) }, 201);
  for (let k = 0; k < 18; k++) { // a previous PQ tx may still be pending; the API answers 409 until it's mined
    const r = await fetchRetry(BASE + path, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body(prep)) });
    const j: any = await r.json();
    if (r.status === 201) { await pub.waitForTransactionReceipt({ hash: j.relayerTx.hash }); return j.relayerTx; }
    if (r.status !== 409) throw new Error(`${path} → ${r.status} ${JSON.stringify(j)}`);
    await sleep(10_000);
  }
  throw new Error(`${path}: still conflicting`);
}
// Alternate between Northwind's two payout addresses so the demo can be re-run (each run flips the payout).
const payout1 = privateKeyToAccount(key("DEMO_PAYOUT_PRIVATE_KEY")).address;
const target = me.payout === payout2.toLowerCase() ? payout1 : payout2;
const typesSeen = async () => (await site()).lastEvents.filter((e: any) => e.verified).map((e: any) => e.id);
const before = new Set(await typesSeen());
const fresh = async (type: string) => (await site()).lastEvents.some((e: any) => e.type === type && e.verified && !before.has(e.id));
out.route = { payoutBefore: me.payout, target: target.toLowerCase() };
// A: schedule, then cancel at once (well inside the 120 s delay; waiting for the webhook first could miss it)
out.route.scheduleA = await pq("SCHEDULE_PAYOUT", { newPayout: target }, "/merchants/me/payout-change", p => ({ newPayout: target, deadline: Number(p.deadline), pqSig: mldsa65Sign(sk, p.digest) }));
log(`route: payout change scheduled (ML-DSA-65 verified on-chain) ${out.route.scheduleA.explorerUrl}`);
out.route.cancelA = await pq("CANCEL_PAYOUT_CHANGE", null, "/merchants/me/payout-change/cancel", p => ({ deadline: Number(p.deadline), pqSig: mldsa65Sign(sk, p.digest) }));
log(`route: change cancelled during the delay ${out.route.cancelA.explorerUrl}`);
await until("route.change_scheduled webhook at Northwind", () => fresh("route.change_scheduled"), 300_000);
await until("route.change_cancelled webhook at Northwind", () => fresh("route.change_cancelled"), 300_000);
// B: schedule and let the relay tick activate it after the delay
out.route.scheduleB = await pq("SCHEDULE_PAYOUT", { newPayout: target }, "/merchants/me/payout-change", p => ({ newPayout: target, deadline: Number(p.deadline), pqSig: mldsa65Sign(sk, p.digest) }));
log(`route: change to ${target} scheduled again; the relay tick activates it after the 120 s delay`);
await until("route.changed webhook at Northwind (auto-activated by the relay tick)", () => fresh("route.changed"), 600_000);
const m = (await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [1n] })) as readonly any[];
out.route.payoutAfter = String(m[2]).toLowerCase();
const act = (await site()).lastEvents.find((e: any) => e.type === "route.changed");
out.route.activateTx = act?.data?.txHash;
await api("POST", "/auth/logout", {}, 200);

// ── verify the Northwind site ──
const st = await site();
const types = new Set(st.lastEvents.filter((e: any) => e.verified).map((e: any) => e.type));
const need = ["cheque.cashed", "cheque.bounced", "cheque.cancelled", "route.change_scheduled", "route.change_cancelled", "route.changed"];
const missing = need.filter(t => !types.has(t));
out.northwind = { activeUntil: st.activeUntil, routeNotice: st.routeNotice, verifiedTypes: [...types] };
out.finishedAt = new Date().toISOString();
writeFileSync(join(root, "deployments/aevum-44005/demo-flow.json"), JSON.stringify(out, null, 2) + "\n");
console.log(missing.length ? `\nMISSING verified webhooks: ${missing.join(", ")}` : `\nDEMO FLOW OK: Northwind verified ${need.join(", ")} (plan active until ${st.activeUntil})`);
process.exit(missing.length ? 1 : 0);
