/**
 * End-to-end check of a DEPLOYED API (BE-3 exit criteria) against Aevum.
 *  1. cheque book: a fresh payer signs 3 cheques for plan 1 (start = now + 29 days, so no tick cashes it);
 *     stored + read back; a book with one forged cheque is rejected (INVALID_SIGNATURE)
 *  2. Northwind admin signs in (SIWE), sets its name, and runs a PQ payout change through the relayer:
 *     schedule (ML-DSA-65 signed with the key card) → mined → cancel → mined. Payout ends unchanged.
 * Usage: pnpm --filter @chequebook/scripts api-smoke [https://chequebook-api.vercel.app]
 * Env (.env): DEMO_ADMIN_PRIVATE_KEY; key card in .secrets/northwind.keycard.json
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, parseSignature, hexToBytes, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { aevum, chequeBook, chequeRegistryAbi, mldsa65Sign, REGISTRY } from "@chequebook/shared";

const BASE = (process.argv[2] ?? process.env.API_BASE ?? "https://chequebook-api.vercel.app").replace(/\/$/, "") + "/v1";
const root = new URL("..", import.meta.url).pathname;
const pub = createPublicClient({ chain: aevum, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
const out: Record<string, any> = { base: BASE, at: new Date().toISOString() };
let cookie = "";

async function api(method: string, path: string, body?: unknown, expect?: number) {
  const r = await fetch(BASE + path, {
    method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const sc = r.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0];
  const j: any = await r.json().catch(() => ({}));
  if (expect !== undefined && r.status !== expect) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`);
  return { status: r.status, body: j };
}
const ok = (label: string, cond: boolean, extra = "") => { console.log(`${cond ? "✓" : "✗"} ${label}${extra ? "  " + extra : ""}`); if (!cond) process.exitCode = 1; };

// ── 1. cheque book ──
const plan = (await api("GET", "/plans/1", undefined, 200)).body;
const payer = privateKeyToAccount(generatePrivateKey());
const start = BigInt(Math.floor(Date.now() / 1000) + 29 * 86400);
const book = chequeBook(1n, { amount: BigInt(plan.amount), interval: BigInt(plan.interval), count: plan.count, cashWindow: BigInt(plan.cashWindow) }, payer.address, start);
const cheques = await Promise.all(book.map(async c => { const s = parseSignature(await payer.signTypedData(c.typedData)); return { i: c.i, v: Number(s.v), r: s.r, s: s.s }; }));

const forger = privateKeyToAccount(generatePrivateKey());
const forged = [...cheques];
{ const s = parseSignature(await forger.signTypedData(book[1].typedData)); forged[1] = { i: 1, v: Number(s.v), r: s.r, s: s.s }; }
const bad = await api("POST", "/chequebooks", { planId: 1, payer: payer.address, startTime: Number(start), cheques: forged });
ok("forged cheque → whole book rejected", bad.status === 400 && bad.body.error?.code === "INVALID_SIGNATURE", `${bad.status} ${bad.body.error?.code}`);

const created = await api("POST", "/chequebooks", { planId: 1, payer: payer.address, startTime: Number(start), cheques }, 201);
ok("valid book stored", created.body.cheques?.length === 3 && created.body.cheques.every((c: any) => c.status === "UPCOMING"), `id=${created.body.id} warnings=${JSON.stringify(created.body.warnings)}`);
const read = await api("GET", `/chequebooks/${created.body.id}`, undefined, 200);
ok("book reads back with matching nonces", read.body.cheques.map((c: any) => c.nonce).join() === book.map(c => c.nonce.toLowerCase()).join());
const dup = await api("POST", "/chequebooks", { planId: 1, payer: payer.address, startTime: Number(start), cheques });
ok("duplicate book → BOOK_EXISTS", dup.status === 409 && dup.body.error?.code === "BOOK_EXISTS");
out.chequebook = { id: created.body.id, payer: payer.address, startTime: start.toString(), forgedRejected: bad.body.error?.code };

// ── 2. merchant: SIWE → name → PQ schedule → cancel ──
const admin = privateKeyToAccount(process.env.DEMO_ADMIN_PRIVATE_KEY as Hex);
const card = JSON.parse(readFileSync(join(root, ".secrets/northwind.keycard.json"), "utf8"));
const sk = hexToBytes(card.secretKey);
const { nonce } = (await api("POST", "/auth/nonce", {}, 201)).body;
const host = new URL(BASE).host;
const message = createSiweMessage({ address: admin.address, chainId: 44005, domain: host, nonce, uri: `https://${host}`, version: "1", statement: "Sign in to Chequebook as merchant admin" });
const login = await api("POST", "/auth/verify", { message, signature: await admin.signMessage({ message }) }, 200);
ok("SIWE sign-in", login.body.merchantId === 1, `merchantId=${login.body.merchantId}`);
await api("POST", "/merchants/me/name", { name: "Northwind Hosting" }, 201);
const me = (await api("GET", "/merchants/me", undefined, 200)).body;
ok("merchant profile", me.name === "Northwind Hosting" && me.pqSealed === true, `payout=${me.payout}`);
const payoutBefore = me.payout;

const newPayout = privateKeyToAccount(generatePrivateKey()).address; // a throwaway target; the change is cancelled below
const prep = (await api("POST", "/merchants/me/pq/prepare", { action: "SCHEDULE_PAYOUT", params: { newPayout } }, 201)).body;
const forgedPq = await api("POST", "/merchants/me/payout-change", { newPayout, deadline: Number(prep.deadline), pqSig: "0x" + "ab".repeat(3309) });
ok("forged ML-DSA sig rejected before gas", forgedPq.status === 400 && forgedPq.body.error?.code === "INVALID_PQ_SIGNATURE");

const sched = (await api("POST", "/merchants/me/payout-change", { newPayout, deadline: Number(prep.deadline), pqSig: mldsa65Sign(sk, prep.digest) }, 201)).body;
const rc1 = await pub.waitForTransactionReceipt({ hash: sched.relayerTx.hash, timeout: 180_000 });
ok("schedulePayoutChange mined via API relayer", rc1.status === "success", `${sched.relayerTx.explorerUrl} gas=${rc1.gasUsed}`);
const m1 = (await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [1n] })) as readonly any[];
ok("pending payout on-chain", String(m1[3]).toLowerCase() === newPayout.toLowerCase());

const cprep = (await api("POST", "/merchants/me/pq/prepare", { action: "CANCEL_PAYOUT_CHANGE" }, 201)).body;
let cancel: any;
for (let k = 0; k < 20; k++) { // the previous relayer tx must be marked mined first (txtrack arrives in BE-4); retry on 409
  cancel = await api("POST", "/merchants/me/payout-change/cancel", { deadline: Number(cprep.deadline), pqSig: mldsa65Sign(sk, cprep.digest) });
  if (cancel.status !== 409) break;
  await new Promise(r => setTimeout(r, 10_000));
}
if (cancel.status !== 201) throw new Error(`cancel → ${cancel.status} ${JSON.stringify(cancel.body)}`);
const rc2 = await pub.waitForTransactionReceipt({ hash: cancel.body.relayerTx.hash, timeout: 180_000 });
ok("cancelPayoutChange mined via API relayer", rc2.status === "success", `${cancel.body.relayerTx.explorerUrl} gas=${rc2.gasUsed}`);
const m2 = (await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [1n] })) as readonly any[];
ok("payout unchanged, nothing pending", String(m2[2]).toLowerCase() === payoutBefore && /^0x0{40}$/.test(String(m2[3])), `pqNonce=${m2[5]}`);
await api("POST", "/auth/logout", {}, 200);

out.pq = {
  schedule: { hash: sched.relayerTx.hash, gasUsed: rc1.gasUsed.toString(), block: rc1.blockNumber.toString(), url: sched.relayerTx.explorerUrl },
  cancel: { hash: cancel.body.relayerTx.hash, gasUsed: rc2.gasUsed.toString(), block: rc2.blockNumber.toString(), url: cancel.body.relayerTx.explorerUrl },
  pqNonceAfter: m2[5].toString(),
};
mkdirSync(join(root, "deployments/aevum-44005"), { recursive: true });
writeFileSync(join(root, "deployments/aevum-44005/api-smoke.json"), JSON.stringify(out, null, 2) + "\n");
console.log(process.exitCode ? "\nSMOKE FAILED" : "\nSMOKE OK");
