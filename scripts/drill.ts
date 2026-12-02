/**
 * `make drill`: the Q-Day drill on the DEPLOYED API (spec §12 step 7: drill-forged + drill-replay).
 *  1. refresh the replay specimen: Northwind schedules a PQ-signed payout change to its CURRENT payout (harmless),
 *     signed with a 23 h deadline, then cancels it. That signature stays deadline-valid but its pqNonce is spent.
 *  2. POST /demo/drill: the stolen ECDSA admin key sends A) a forged ML-DSA signature, B) a replay of (1).
 *     Both must be MINED reverts with BadPQSignature, and the payout unchanged.
 * Writes deployments/aevum-44005/drill.json. Env: DEMO_ADMIN_PRIVATE_KEY; key card in .secrets/.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { aevum, chequeRegistryAbi, mldsa65Sign, pqDigest, pqParamsHash, REGISTRY } from "@chequebook/shared";

const BASE = (process.argv[2] ?? process.env.API_BASE ?? "https://chequebook-api.vercel.app").replace(/\/$/, "") + "/v1";
const root = new URL("..", import.meta.url).pathname;
const pub = createPublicClient({ chain: aevum, cacheTime: 0, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
const admin = privateKeyToAccount(process.env.DEMO_ADMIN_PRIVATE_KEY as Hex);
const card = JSON.parse(readFileSync(join(root, ".secrets/northwind.keycard.json"), "utf8"));
const sk = hexToBytes(card.secretKey);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let cookie = "";
async function api(method: string, path: string, body?: unknown, expect?: number) {
  for (let k = 1; ; k++) {
    try {
      const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const sc = r.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      const j: any = await r.json().catch(() => ({}));
      if (expect !== undefined && r.status !== expect) throw Object.assign(new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j)}`), { status: r.status, body: j });
      return j;
    } catch (e: any) {
      if (e.status || k >= 4) throw e;
      await sleep(2000 * k);
    }
  }
}
const merchant = async () => (await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [1n] })) as readonly any[];

// sign in as Northwind's admin
const { nonce } = await api("POST", "/auth/nonce", {}, 201);
const host = new URL(BASE).host;
const message = createSiweMessage({ address: admin.address, chainId: 44005, domain: host, nonce, uri: `https://${host}`, version: "1" });
await api("POST", "/auth/verify", { message, signature: await admin.signMessage({ message }) }, 200);

// 1. replay specimen (deadline-valid for 23 h, nonce spent right after)
const m0 = await merchant();
const current = m0[2] as Hex;
const deadline = BigInt(Math.floor(Date.now() / 1000) + 23 * 3600);
const digest = pqDigest({ chainId: 44005, registry: REGISTRY, action: "SCHEDULE_PAYOUT", merchantId: 1n, paramsHash: pqParamsHash.SCHEDULE_PAYOUT(current), pqNonce: m0[5], deadline });
const sched = await api("POST", "/merchants/me/payout-change", { newPayout: current, deadline: Number(deadline), pqSig: mldsa65Sign(sk, digest) }, 201);
await pub.waitForTransactionReceipt({ hash: sched.relayerTx.hash });
console.log(`specimen: PQ-signed schedule (deadline +23 h) ${sched.relayerTx.explorerUrl}`);
const cp = await api("POST", "/merchants/me/pq/prepare", { action: "CANCEL_PAYOUT_CHANGE" }, 201);
let cancel: any;
for (let k = 0; k < 18; k++) {
  try { cancel = await api("POST", "/merchants/me/payout-change/cancel", { deadline: Number(cp.deadline), pqSig: mldsa65Sign(sk, cp.digest) }, 201); break; }
  catch (e: any) { if (e.status !== 409) throw e; await sleep(10_000); }
}
await pub.waitForTransactionReceipt({ hash: cancel.relayerTx.hash });
console.log(`specimen: cancelled ${cancel.relayerTx.explorerUrl}`);
await api("POST", "/auth/logout", {}, 200);

// wait until the API's indexer has the specimen (the drill replays the latest RouteChangeScheduled it knows)
for (let k = 0; ; k++) {
  const st = await api("GET", "/demo-merchant/status", undefined, 200);
  if (st.lastEvents.some((e: any) => e.type === "route.change_cancelled" && e.data?.txHash === cancel.relayerTx.hash)) break;
  if (k > 30) throw new Error("specimen not indexed after ~5 min (are the cron ticks running?)");
  await sleep(10_000);
}

// 2. the drill
const r = await api("POST", "/demo/drill", {}, 201);
for (const x of r.results) console.log(`${x.attack}: ${x.status} ${x.revertError} gas=${x.gasUsed} ${x.explorerUrl}${x.replayOf ? ` (replay of ${x.replayOf})` : ""}`);
const ok = r.payoutUnchanged && r.results.every((x: any) => x.status === "reverted" && x.revertError === "BadPQSignature") && r.results[1].replayOf === sched.relayerTx.hash;
writeFileSync(join(root, "deployments/aevum-44005/drill.json"), JSON.stringify({ at: new Date().toISOString(), specimen: { schedule: sched.relayerTx, cancel: cancel.relayerTx, deadline: deadline.toString() }, ...r }, null, 2) + "\n");
console.log(ok ? "\nDRILL OK: forged + replayed ML-DSA signatures were mined reverts (BadPQSignature); payout unchanged" : "\nDRILL UNEXPECTED: see drill.json");
process.exit(ok ? 0 : 1);
