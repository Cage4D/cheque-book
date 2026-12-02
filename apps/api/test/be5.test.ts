/**
 * BE-5: DNS attestor, Q-Day drill, CSV, bounce links. Anvil fork of Aevum (real registry + verifier + tUSD8);
 * the deployed registry's attestor slot (storage slot 1) is pointed at a test key; DNS is faked via dnsHooks.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { ChildProcess } from "node:child_process";
import { createWalletClient, encodeFunctionData, http, keccak256, parseEther, parseSignature, stringToHex, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { aevum, chequeBook, chequeRegistryAbi, mldsa65Keygen, mldsa65Sign, pqDigest, pqParamsHash, REGISTRY, TUSD8 } from "@chequebook/shared";
import { closeDb, db, dnsHooks, pub, resetEnvForTests } from "@chequebook/jobs";
import { ANVIL_KEYS, createTestDb, dropTestDb, rpc, seedCursorAtHead, setTestEnv, startAnvil } from "../../../packages/jobs/test/helpers.ts";
import { createApp } from "../src/app.ts";

const K = {
  admin: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  payer: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  payout: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  payout2: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  attestor: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
} as const;
const acct = (k: Hex) => privateKeyToAccount(k);
const admin = acct(K.admin), payer = acct(K.payer);
const TICK = "t".repeat(40);
const PLAN = { amount: 500_000n, interval: 60n, count: 3, cashWindow: 120n };

let anvil: { url: string; proc: ChildProcess };
let dbUrl: string;
let app: Awaited<ReturnType<typeof createApp>>;
let server: any;
const pq = mldsa65Keygen();
const pk = toHex(pq.publicKey);
let merchantId = 0, planId = 0;

const tick = (job: string) => request(server).post(`/v1/tick/${job}`).set("authorization", `Bearer ${TICK}`);
const chainNow = async () => (await pub().getBlock()).timestamp;
async function advance(sec: number) {
  if (sec > 0) await rpc(anvil.url, "evm_increaseTime", [sec]);
  await rpc(anvil.url, "evm_mine", []);
  vi.setSystemTime(Number(await chainNow()) * 1000 + 500);
}
async function setTusd8(addr: Hex, amount: bigint) {
  const slot = keccak256(`0x${addr.slice(2).toLowerCase().padStart(64, "0")}${(11).toString(16).padStart(64, "0")}` as Hex);
  await rpc(anvil.url, "anvil_setStorageAt", [TUSD8, slot, toHex(amount, { size: 32 })]);
}
async function sendAs(k: Hex, data: Hex, gas = 6_000_000n) {
  const w = createWalletClient({ account: acct(k), chain: aevum, transport: http(anvil.url) });
  const rc = await pub().waitForTransactionReceipt({ hash: await w.sendTransaction({ to: REGISTRY, data, gas, type: "legacy" }) });
  expect(rc.status).toBe("success");
}
async function login() {
  const a = request.agent(server);
  const { nonce } = (await a.post("/v1/auth/nonce").expect(201)).body;
  const message = createSiweMessage({ address: admin.address, chainId: 44005, domain: "localhost:3000", nonce, uri: "http://localhost:3000", version: "1" });
  await a.post("/v1/auth/verify").send({ message, signature: await admin.signMessage({ message }) }).expect(200);
  return a;
}
async function tickUntil(pred: () => Promise<boolean>, rounds = 6) {
  for (let k = 0; k < rounds; k++) {
    await tick("all").expect(200);
    await rpc(anvil.url, "evm_mine", []);
    if (await pred()) return;
  }
  throw new Error("condition not reached");
}

beforeAll(async () => {
  anvil = await startAnvil({ fork: true });
  dbUrl = await createTestDb();
  setTestEnv(dbUrl, anvil.url, {
    CONFIRMATIONS: "0", RATE_LIMIT_PER_MIN: "10000", FRONTEND_ORIGIN: "http://localhost:3000", TICK_SECRET: TICK, TICK_BUDGET_MS: "30000",
    RELAYER_PRIVATE_KEY: ANVIL_KEYS[0], ATTESTOR_PRIVATE_KEY: K.attestor, DEMO_ADMIN_PRIVATE_KEY: K.admin,
  });
  resetEnvForTests();
  await seedCursorAtHead();
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  await advance(0);
  // point the deployed registry's attestor (slot 1) at the test key; fund it
  await rpc(anvil.url, "anvil_setStorageAt", [REGISTRY, toHex(1, { size: 32 }), toHex(BigInt(acct(K.attestor).address), { size: 32 })]);
  await rpc(anvil.url, "anvil_setBalance", [acct(K.attestor).address, toHex(parseEther("10"))]);
  expect((await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "attestor" })).toLowerCase()).toBe(acct(K.attestor).address.toLowerCase());

  const deadline = (await chainNow()) + 3600n;
  const digest = pqDigest({ chainId: 44005, registry: REGISTRY, action: "REGISTER", merchantId: 0n, paramsHash: pqParamsHash.REGISTER(admin.address, acct(K.payout).address, keccak256(pk)), pqNonce: 0n, deadline });
  await sendAs(K.admin, encodeFunctionData({ abi: chequeRegistryAbi, functionName: "registerMerchant", args: [pk, acct(K.payout).address, deadline, mldsa65Sign(pq.secretKey, digest)] }));
  merchantId = Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchantIdOf", args: [admin.address] }));
  planId = Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "planCount" })) + 1;
  await sendAs(K.admin, encodeFunctionData({ abi: chequeRegistryAbi, functionName: "createPlan", args: [BigInt(merchantId), PLAN.amount, PLAN.interval, PLAN.count, PLAN.cashWindow, "BE-5 plan"] }), 300_000n);
  process.env.DEMO_MERCHANT_ID = String(merchantId);
  app = await createApp();
  server = app.getHttpServer();
  await tick("index").expect(200);
}, 300_000);

afterAll(async () => {
  vi.useRealTimers();
  dnsHooks.resolveTxt = undefined;
  await app?.close();
  await closeDb();
  anvil?.proc.kill();
  if (dbUrl) await dropTestDb(dbUrl);
});

describe("DNS attestor", () => {
  it("missing / wrong record → DNS_RECORD_NOT_FOUND; correct record → setDomain on-chain → badge", async () => {
    const a = await login();
    await a.post("/v1/merchants/me/domain/verify").expect(409).expect(x => expect(x.body.error.code).toBe("NO_DOMAIN"));
    await a.post("/v1/merchants/me/domain").send({ domain: "not a domain" }).expect(400);
    const r = (await a.post("/v1/merchants/me/domain").send({ domain: "Shop.Example.com." }).expect(201)).body;
    expect(r).toMatchObject({ domain: "shop.example.com", txtName: "_chequebook.shop.example.com", txtValue: `chequebook-verify=${admin.address.toLowerCase()}` });
    expect(r.domainHash).toBe(keccak256(stringToHex("shop.example.com")));

    dnsHooks.resolveTxt = async () => { const e: any = new Error("nx"); e.code = "ENOTFOUND"; throw e; };
    await a.post("/v1/merchants/me/domain/verify").expect(400).expect(x => expect(x.body.error.code).toBe("DNS_RECORD_NOT_FOUND"));
    dnsHooks.resolveTxt = async name => (name === "_chequebook.shop.example.com" ? [["chequebook-verify=0x0000000000000000000000000000000000000001"]] : []);
    await a.post("/v1/merchants/me/domain/verify").expect(400);
    // long TXT values arrive in chunks; they are joined
    const v = `chequebook-verify=${admin.address.toLowerCase()}`;
    dnsHooks.resolveTxt = async name => (name === "_chequebook.shop.example.com" ? [["v=spf1 -all"], [v.slice(0, 20), v.slice(20)]] : []);
    const ok = (await a.post("/v1/merchants/me/domain/verify").expect(201)).body;
    const rc = await pub().waitForTransactionReceipt({ hash: ok.relayerTx.hash });
    expect(rc.status).toBe("success");
    expect(rc.from.toLowerCase()).toBe(acct(K.attestor).address.toLowerCase());
    await tickUntil(async () => (await request(server).get(`/v1/merchants/${merchantId}/public`)).body.domainVerified === true);
    // switching domain drops the badge until re-verified
    await a.post("/v1/merchants/me/domain").send({ domain: "other.example.com" }).expect(201);
    expect((await request(server).get(`/v1/merchants/${merchantId}/public`)).body).toMatchObject({ domain: "other.example.com", domainVerified: false });
  }, 120_000);
});

describe("Q-Day drill", () => {
  it("forged and replayed ML-DSA signatures from the stolen admin key are MINED reverts; payout unchanged", async () => {
    const a = await login();
    // a real PQ-signed change first (the replay specimen), then cancelled
    const newPayout = acct(K.payout2).address;
    const prep = (await a.post("/v1/merchants/me/pq/prepare").send({ action: "SCHEDULE_PAYOUT", params: { newPayout } }).expect(201)).body;
    const s = (await a.post("/v1/merchants/me/payout-change").send({ newPayout, deadline: Number(prep.deadline), pqSig: mldsa65Sign(pq.secretKey, prep.digest) }).expect(201)).body;
    await pub().waitForTransactionReceipt({ hash: s.relayerTx.hash });
    const cp = (await a.post("/v1/merchants/me/pq/prepare").send({ action: "CANCEL_PAYOUT_CHANGE" }).expect(201)).body;
    const c = (await a.post("/v1/merchants/me/payout-change/cancel").send({ deadline: Number(cp.deadline), pqSig: mldsa65Sign(pq.secretKey, cp.digest) }).expect(201)).body;
    await pub().waitForTransactionReceipt({ hash: c.relayerTx.hash });
    await tickUntil(async () => !!(await db().chainEvent.findFirst({ where: { name: "RouteChangeCancelled", merchantId } })));

    const r = (await request(server).post("/v1/demo/drill").expect(201)).body;
    expect(r.merchantId).toBe(merchantId);
    expect(r.payoutUnchanged).toBe(true);
    const [forged, replay] = r.results;
    for (const x of [forged, replay]) {
      expect(x.status).toBe("reverted");
      expect(x.revertError).toBe("BadPQSignature");
      expect(x.sender).toBe(admin.address.toLowerCase()); // the "stolen" everyday key
      expect(Number(x.gasUsed)).toBeGreaterThan(3_000_000); // the ML-DSA verify really ran
      const rc = await pub().getTransactionReceipt({ hash: x.txHash });
      expect(rc.status).toBe("reverted");
    }
    expect(replay.replayOf).toBe(s.relayerTx.hash);
    await request(server).post("/v1/demo/drill").expect(429); // 1 per 30 s per IP
  }, 180_000);
});

describe("CSV + bounce links", () => {
  it("events.csv lists cashed / bounced / route / domain events; the book shows the bounce tx", async () => {
    await setTusd8(payer.address, 500_000n); // one cheque's worth → #1 cashes, #2 bounces
    const start = (await chainNow()) + 5n;
    const book = chequeBook(BigInt(planId), PLAN, payer.address, start);
    const cheques = await Promise.all(book.map(async c => { const x = parseSignature(await payer.signTypedData(c.typedData)); return { i: c.i, v: Number(x.v), r: x.r, s: x.s }; }));
    const b = (await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques }).expect(201)).body;
    await advance(10);
    await tickUntil(async () => (await db().cheque.findFirstOrThrow({ where: { bookId: b.id, i: 0 } })).status === "CASHED");
    await advance(60);
    await tickUntil(async () => (await db().cheque.findFirstOrThrow({ where: { bookId: b.id, i: 1 } })).status === "BOUNCED");
    const view = (await request(server).get(`/v1/chequebooks/${b.id}`).expect(200)).body;
    expect(view.cheques[1].lastBounceTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(view.cheques[0].lastBounceTx).toBeNull();

    const a = await login();
    const csv = await a.get("/v1/merchants/me/events.csv").expect(200).expect("content-type", /text\/csv/);
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe("block_number,tx_hash,log_index,event,plan_id,payer,cheque_index,amount,amount_display,payout,detail,indexed_at,explorer_url");
    const events = lines.slice(1).map(l => l.split(",")[3]);
    for (const e of ["ChequeCashed", "ChequeBounced", "RouteChangeScheduled", "RouteChangeCancelled", "DomainSet"]) expect(events).toContain(e);
    const cashed = lines.find(l => l.split(",")[3] === "ChequeCashed")!.split(",");
    expect(cashed[5]).toBe(payer.address.toLowerCase());
    expect(cashed[8]).toBe("0.50");
    await request(server).get("/v1/merchants/me/events.csv").expect(401);
  }, 180_000);
});
