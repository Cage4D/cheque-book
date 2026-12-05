/**
 * API tests (spec BE-3): supertest against the real Nest app, a throwaway Postgres database, and an anvil
 * fork of Aevum (real ChequeRegistry + real tUSD8 + real ML-DSA-65 verifier, shanghai).
 * Run: pnpm --filter @chequebook/api test   (needs local Postgres on :5433, anvil, network for the fork)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { ChildProcess } from "node:child_process";
import { createWalletClient, encodeFunctionData, http, keccak256, parseSignature, toHex, hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import {
  aevum, chequeBook, chequeRegistryAbi, cancelAuthTypedData, mldsa65Keygen, mldsa65Sign, pqDigest, pqParamsHash, REGISTRY, TUSD8,
} from "@chequebook/shared";
import { closeDb, db, pub, resetEnvForTests } from "@chequebook/jobs";
import { ANVIL_KEYS, createTestDb, dropTestDb, rpc, seedCursorAtHead, setTestEnv, startAnvil } from "../../../packages/jobs/test/helpers.ts";
import { createApp } from "../src/app.ts";

const KEYS = {
  relayer: ANVIL_KEYS[0],
  payer: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  admin: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  stranger: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  funder: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
} as const;
const acct = (k: Hex) => privateKeyToAccount(k);
const payer = acct(KEYS.payer), admin = acct(KEYS.admin), stranger = acct(KEYS.stranger);

let anvil: { url: string; proc: ChildProcess };
let dbUrl: string;
let app: Awaited<ReturnType<typeof createApp>>;
let server: any;
const pq = mldsa65Keygen();
const pk = toHex(pq.publicKey);
let merchantId = 0;
let planId = 0;

async function setTusd8(addr: Hex, amount: bigint) {
  const slot = keccak256(`0x${addr.slice(2).toLowerCase().padStart(64, "0")}${(11).toString(16).padStart(64, "0")}` as Hex);
  await rpc(anvil.url, "anvil_setStorageAt", [TUSD8, slot, toHex(amount, { size: 32 })]);
}
const wallet = (k: Hex) => createWalletClient({ account: acct(k), chain: { ...aevum }, transport: http(anvil.url) });
async function send(k: Hex, data: Hex, gas = 6_000_000n) {
  const hash = await wallet(k).sendTransaction({ to: REGISTRY, data, gas, type: "legacy" });
  await rpc(anvil.url, "evm_mine", []);
  const rc = await pub().waitForTransactionReceipt({ hash });
  expect(rc.status).toBe("success");
  return rc;
}

beforeAll(async () => {
  anvil = await startAnvil({ fork: true });
  dbUrl = await createTestDb();
  setTestEnv(dbUrl, anvil.url, {
    CONFIRMATIONS: "0", RATE_LIMIT_PER_MIN: "10000", FRONTEND_ORIGIN: "http://localhost:3000",
    DEMO_FUNDER_PRIVATE_KEY: KEYS.funder, TICK_BUDGET_MS: "60000",
  });
  resetEnvForTests();
  await seedCursorAtHead();
  app = await createApp();
  server = app.getHttpServer();

  // fork setup: a fresh merchant (ML-DSA-65 key made here) + a plan, sent straight to the real registry
  const now = (await pub().getBlock()).timestamp;
  const deadline = now + 3600n;
  const digest = pqDigest({ chainId: 44005, registry: REGISTRY, action: "REGISTER", merchantId: 0n, paramsHash: pqParamsHash.REGISTER(admin.address, stranger.address, keccak256(pk)), pqNonce: 0n, deadline });
  await send(KEYS.admin, encodeFunctionData({ abi: chequeRegistryAbi, functionName: "registerMerchant", args: [pk, stranger.address, deadline, mldsa65Sign(pq.secretKey, digest)] }));
  merchantId = Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchantIdOf", args: [admin.address] }));
  planId = Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "planCount" })) + 1;
  await send(KEYS.admin, encodeFunctionData({ abi: chequeRegistryAbi, functionName: "createPlan", args: [BigInt(merchantId), 500_000n, 120n, 3, 300n, "Test plan"] }), 300_000n);
  await setTusd8(payer.address, 2_000_000n);
  await setTusd8(acct(KEYS.funder).address, 5_000_000n);
}, 300_000);

afterAll(async () => {
  await app?.close();
  await closeDb();
  anvil?.proc.kill();
  if (dbUrl) await dropTestDb(dbUrl);
});

async function signBook(startTime: bigint, signerKey: Hex = KEYS.payer, from = payer.address) {
  const book = chequeBook(BigInt(planId), { amount: 500_000n, interval: 120n, count: 3, cashWindow: 300n }, from, startTime);
  return Promise.all(book.map(async c => {
    const sig = parseSignature(await acct(signerKey).signTypedData(c.typedData));
    return { i: c.i, v: Number(sig.v), r: sig.r, s: sig.s };
  }));
}
const nowS = async () => (await pub().getBlock()).timestamp;

describe("public", () => {
  it("config + openapi + docs", async () => {
    const c = await request(server).get("/v1/config").expect(200);
    expect(c.body.addresses.registry).toBe(REGISTRY.toLowerCase());
    expect(c.body.tusd8Domain).toMatchObject({ name: "tUSD8", version: "2", chainId: 44005 });
    const o = await request(server).get("/v1/openapi.json").expect(200);
    expect(Object.keys(o.body.paths)).toContain("/chequebooks");
    expect(o.body.paths["/chequebooks"].post.requestBody).toBeTruthy();
    await request(server).get("/v1/docs").expect(200).expect("content-type", /html/);
  });

  it("plan link catches the mirror up from chain and shows the PQ seal", async () => {
    const r = await request(server).get(`/v1/plans/${planId}`).expect(200);
    expect(r.body).toMatchObject({ id: planId, name: "Test plan", amount: "500000", amountDisplay: "0.50", count: 3 });
    expect(r.body.merchant).toMatchObject({ id: merchantId, pqSealed: true, pqKeyHash: keccak256(pk), payout: stranger.address.toLowerCase() });
    const m = await db().merchant.findUnique({ where: { id: merchantId } });
    expect(m?.pqPublicKey && keccak256(toHex(m.pqPublicKey))).toBe(keccak256(pk)); // pk recovered from calldata
    await request(server).get("/v1/plans/999999").expect(404).expect(r => expect(r.body.error.code).toBe("PLAN_NOT_FOUND"));
  });

  it("health reports chain + relayer", async () => {
    const r = await request(server).get("/v1/health").expect(200);
    expect(r.body.chainId).toBe(44005);
    expect(r.body.relayer.address).toBe(acct(KEYS.relayer).address.toLowerCase());
  });
});

describe("POST /chequebooks (§7.3)", () => {
  it("stores a valid book; every cheque UPCOMING with exact dates", async () => {
    const start = (await nowS()) + 30n;
    const r = await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: await signBook(start) }).expect(201);
    expect(r.body.cheques).toHaveLength(3);
    expect(r.body.cheques.map((c: any) => c.status)).toEqual(["UPCOMING", "UPCOMING", "UPCOMING"]);
    expect(r.body.cheques[2].validAfter).toBe((start + 240n).toString());
    expect(r.body.warnings).toEqual([]);
    expect(r.body.payer).toBe(payer.address.toLowerCase());
    const g = await request(server).get(`/v1/chequebooks/${r.body.id}`).expect(200);
    expect(g.body.cheques[0].nonce).toBe(r.body.cheques[0].nonce);
    const l = await request(server).get(`/v1/chequebooks?payer=${payer.address}`).expect(200);
    expect(l.body.books.map((b: any) => b.id)).toContain(r.body.id);
    // same book again → conflict
    await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: await signBook(start) })
      .expect(409).expect(x => expect(x.body.error.code).toBe("BOOK_EXISTS"));
  });

  it("rejects the WHOLE book if any cheque is signed by someone else", async () => {
    const start = (await nowS()) + 60n;
    const cheques = await signBook(start);
    const forged = (await signBook(start, KEYS.stranger, payer.address))[1];
    cheques[1] = forged;
    const r = await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques }).expect(400);
    expect(r.body.error.code).toBe("INVALID_SIGNATURE");
    expect(await db().chequebook.count({ where: { startTime: start } })).toBe(0);
  });

  it("rejects a signature over different terms (startTime tampered)", async () => {
    const start = (await nowS()) + 90n;
    const r = await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start + 1n), cheques: await signBook(start) }).expect(400);
    expect(r.body.error.code).toBe("INVALID_SIGNATURE");
  });

  it("rejects high-s, bad v, wrong cheque set, bad startTime", async () => {
    const start = (await nowS()) + 120n;
    const cheques = await signBook(start);
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const hi = [...cheques]; hi[0] = { ...hi[0], s: toHex(N - BigInt(hi[0].s), { size: 32 }), v: hi[0].v === 27 ? 28 : 27 };
    await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: hi }).expect(400).expect(x => expect(x.body.error.code).toBe("INVALID_SIGNATURE"));
    await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: [{ ...cheques[0], v: 29 }, cheques[1], cheques[2]] }).expect(400).expect(x => expect(x.body.error.code).toBe("BAD_REQUEST"));
    await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: cheques.slice(0, 2) }).expect(400).expect(x => expect(x.body.error.code).toBe("BAD_CHEQUE_SET"));
    await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: [cheques[0], cheques[0], cheques[2]] }).expect(400).expect(x => expect(x.body.error.code).toBe("BAD_CHEQUE_SET"));
    const old = (await nowS()) - 3600n;
    await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(old), cheques: await signBook(old) }).expect(400).expect(x => expect(x.body.error.code).toBe("BAD_START_TIME"));
  });

  it("warns (doesn't reject) when the payer's balance is below the first cheque", async () => {
    const poor = acct(KEYS.stranger);
    const start = (await nowS()) + 150n;
    const book = chequeBook(BigInt(planId), { amount: 500_000n, interval: 120n, count: 3, cashWindow: 300n }, poor.address, start);
    const cheques = await Promise.all(book.map(async c => { const s = parseSignature(await poor.signTypedData(c.typedData)); return { i: c.i, v: Number(s.v), r: s.r, s: s.s }; }));
    const r = await request(server).post("/v1/chequebooks").send({ planId, payer: poor.address, startTime: Number(start), cheques }).expect(201);
    expect(r.body.warnings).toEqual(["LOW_BALANCE"]);
  });
});

describe("cancel", () => {
  it("valid CancelAuthorization → CANCEL_REQUESTED; bad sig rejected; second cancel conflicts", async () => {
    const start = (await nowS()) + 200n;
    const book = (await request(server).post("/v1/chequebooks").send({ planId, payer: payer.address, startTime: Number(start), cheques: await signBook(start) }).expect(201)).body;
    const nonce = book.cheques[2].nonce as Hex;
    const bad = parseSignature(await stranger.signTypedData(cancelAuthTypedData({ authorizer: payer.address, nonce })));
    await request(server).post(`/v1/chequebooks/${book.id}/cheques/2/cancel`).send({ v: Number(bad.v), r: bad.r, s: bad.s }).expect(400).expect(x => expect(x.body.error.code).toBe("INVALID_SIGNATURE"));
    const good = parseSignature(await payer.signTypedData(cancelAuthTypedData({ authorizer: payer.address, nonce })));
    await request(server).post(`/v1/chequebooks/${book.id}/cheques/2/cancel`).send({ v: Number(good.v), r: good.r, s: good.s }).expect(202);
    const c = await db().cheque.findFirst({ where: { bookId: book.id, i: 2 } });
    expect(c?.status).toBe("CANCEL_REQUESTED");
    await request(server).post(`/v1/chequebooks/${book.id}/cheques/2/cancel`).send({ v: Number(good.v), r: good.r, s: good.s }).expect(409).expect(x => expect(x.body.error.code).toBe("CANCEL_NOT_ALLOWED"));
  });
});

describe("merchant (SIWE) + PQ actions through the relayer", () => {
  const agent = () => request.agent(server);
  async function login(k: Hex) {
    const a = agent();
    const { nonce } = (await a.post("/v1/auth/nonce").expect(201)).body;
    const message = createSiweMessage({ address: acct(k).address, chainId: 44005, domain: "localhost:3000", nonce, uri: "http://localhost:3000", version: "1" });
    const r = await a.post("/v1/auth/verify").send({ message, signature: await acct(k).signMessage({ message }) }).expect(200);
    return { a, body: r.body };
  }

  it("rejects unauthenticated, wrong chain, foreign domain, replayed message", async () => {
    await request(server).get("/v1/merchants/me").expect(401);
    const a = agent();
    const { nonce } = (await a.post("/v1/auth/nonce").expect(201)).body;
    const wrongChain = createSiweMessage({ address: admin.address, chainId: 1, domain: "localhost:3000", nonce, uri: "http://localhost:3000", version: "1" });
    await a.post("/v1/auth/verify").send({ message: wrongChain, signature: await admin.signMessage({ message: wrongChain }) }).expect(401);
    const foreign = createSiweMessage({ address: admin.address, chainId: 44005, domain: "evil.example", nonce, uri: "https://evil.example", version: "1" });
    await a.post("/v1/auth/verify").send({ message: foreign, signature: await admin.signMessage({ message: foreign }) }).expect(401);
    const ok = createSiweMessage({ address: admin.address, chainId: 44005, domain: "localhost:3000", nonce, uri: "http://localhost:3000", version: "1" });
    const sig = await admin.signMessage({ message: ok });
    await a.post("/v1/auth/verify").send({ message: ok, signature: sig }).expect(200);
    await agent().post("/v1/auth/verify").send({ message: ok, signature: sig }).expect(401); // nonce is single-use
    const forged = createSiweMessage({ address: admin.address, chainId: 44005, domain: "localhost:3000", nonce: (await a.post("/v1/auth/nonce")).body.nonce, uri: "http://localhost:3000", version: "1" });
    await agent().post("/v1/auth/verify").send({ message: forged, signature: await stranger.signMessage({ message: forged }) }).expect(401);
    await a.post("/v1/auth/logout").expect(200);
  });

  it("sign in → me → schedule (mined) → cancel (mined); bad PQ sig rejected before gas", async () => {
    const { a, body } = await login(KEYS.admin);
    expect(body.merchantId).toBe(merchantId);
    const me = (await a.get("/v1/merchants/me").expect(200)).body;
    expect(me).toMatchObject({ id: merchantId, admin: admin.address.toLowerCase(), pqSealed: true });
    await a.post("/v1/merchants/me/name").send({ name: "Northwind Test" }).expect(201);

    const newPayout = acct(KEYS.funder).address;
    const prep = (await a.post("/v1/merchants/me/pq/prepare").send({ action: "SCHEDULE_PAYOUT", params: { newPayout } }).expect(201)).body;
    expect(prep.pqNonce).toBe("1");
    // forged: signed by a different ML-DSA key → rejected off-chain, no tx
    const other = mldsa65Keygen();
    const txBefore = await db().relayerTx.count();
    await a.post("/v1/merchants/me/payout-change").send({ newPayout, deadline: Number(prep.deadline), pqSig: mldsa65Sign(other.secretKey, prep.digest) })
      .expect(400).expect(x => expect(x.body.error.code).toBe("INVALID_PQ_SIGNATURE"));
    expect(await db().relayerTx.count()).toBe(txBefore);

    const r = (await a.post("/v1/merchants/me/payout-change").send({ newPayout, deadline: Number(prep.deadline), pqSig: mldsa65Sign(pq.secretKey, prep.digest) }).expect(201)).body;
    expect(r.relayerTx.hash).toMatch(/^0x[0-9a-f]{64}$/);
    await rpc(anvil.url, "evm_mine", []);
    const rc = await pub().waitForTransactionReceipt({ hash: r.relayerTx.hash });
    expect(rc.status).toBe("success");
    expect(rc.gasUsed).toBeGreaterThan(3_000_000n); // real ML-DSA-65 verify
    const m = await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [BigInt(merchantId)] }) as readonly any[];
    expect(m[3]).toBe(newPayout); // pendingPayout (raw chain read: checksummed)

    const cprep = (await a.post("/v1/merchants/me/pq/prepare").send({ action: "CANCEL_PAYOUT_CHANGE" }).expect(201)).body;
    expect(cprep.pqNonce).toBe("2");
    const c = (await a.post("/v1/merchants/me/payout-change/cancel").send({ deadline: Number(cprep.deadline), pqSig: mldsa65Sign(pq.secretKey, cprep.digest) }).expect(201)).body;
    await rpc(anvil.url, "evm_mine", []);
    expect((await pub().waitForTransactionReceipt({ hash: c.relayerTx.hash })).status).toBe("success");
    await db().relayerTx.update({ where: { hash: c.relayerTx.hash }, data: { status: "MINED_OK" } });

    // replaying the old (now consumed-nonce) signature: rejected off-chain
    await a.post("/v1/merchants/me/payout-change").send({ newPayout, deadline: Number(prep.deadline), pqSig: mldsa65Sign(pq.secretKey, prep.digest) })
      .expect(400).expect(x => expect(x.body.error.code).toBe("INVALID_PQ_SIGNATURE"));
    await a.post("/v1/merchants/me/pq/prepare").send({ action: "CANCEL_PAYOUT_CHANGE" }).expect(409).expect(x => expect(x.body.error.code).toBe("NO_PENDING_CHANGE"));
  }, 180_000);

  it("a non-merchant wallet gets NOT_MERCHANT; prepare-register returns a REGISTER digest", async () => {
    const { a } = await login(KEYS.stranger);
    await a.get("/v1/merchants/me").expect(404).expect(x => expect(x.body.error.code).toBe("NOT_MERCHANT"));
    const k = mldsa65Keygen();
    const r = (await a.post("/v1/merchants/prepare-register").send({ pqPublicKey: toHex(k.publicKey), payout: payer.address, name: "Stranger Co" }).expect(201)).body;
    const expected = pqDigest({ chainId: 44005, registry: REGISTRY, action: "REGISTER", merchantId: 0n, paramsHash: pqParamsHash.REGISTER(stranger.address, payer.address, keccak256(toHex(k.publicKey))), pqNonce: 0n, deadline: BigInt(r.deadline) });
    expect(r.digest).toBe(expected);
    const self = await request(server).post("/v1/merchants/pq/self-test").send({ pqPublicKey: toHex(k.publicKey), digest: r.digest, pqSig: mldsa65Sign(k.secretKey, r.digest) }).expect(201);
    expect(self.body.ok).toBe(true);
  }, 60_000);

  it("webhook: https stored with a one-time secret; private / plain-http targets refused", async () => {
    const { a } = await login(KEYS.admin);
    const r = (await a.put("/v1/merchants/me/webhook").send({ url: "https://example.com/hooks" }).expect(200)).body;
    expect(r.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    const m = await db().merchant.findUnique({ where: { id: merchantId } });
    expect(m?.webhookSecret).toMatch(/^v1:/);
    expect(m?.webhookSecret).not.toContain(r.secret);
    await a.put("/v1/merchants/me/webhook").send({ url: "http://example.com/hooks" }).expect(400);
    await a.put("/v1/merchants/me/webhook").send({ url: "https://10.0.0.5/hooks" }).expect(400);
    await a.put("/v1/merchants/me/webhook").send({ url: "https://127.0.0.1/hooks" }).expect(400);
  });
});

describe("demo faucet + rate limit", () => {
  it("pays once per address", async () => {
    const who = privateKeyToAccount(keccak256("0x1234")).address;
    const r = (await request(server).post("/v1/demo/faucet").send({ address: who }).expect(201)).body;
    expect(r.tusd8.amount).toBe("600000");
    await rpc(anvil.url, "evm_mine", []);
    await pub().waitForTransactionReceipt({ hash: r.tqday.tx });
    await request(server).post("/v1/demo/faucet").send({ address: who }).expect(409).expect(x => expect(x.body.error.code).toBe("FAUCET_USED"));
  });

  it("sliding window: a burst just before a window boundary still counts just after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    try {
      const w = 60_000, real = Date.now();
      vi.setSystemTime(real - (real % w) + w - 1_000); // 1 s before the next 60 s window
      for (let k = 0; k < 20; k++) await request(server).post("/v1/auth/nonce").set("x-forwarded-for", "203.0.113.50").expect(201);
      vi.setSystemTime(real - (real % w) + w + 1_000); // 1 s into the next window: a fixed window would reset here
      await request(server).post("/v1/auth/nonce").set("x-forwarded-for", "203.0.113.50").expect(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("limits per bucket and IP from Postgres", async () => {
    let last = 0;
    for (let k = 0; k < 21; k++) last = (await request(server).post("/v1/auth/nonce").set("x-forwarded-for", "203.0.113.9")).status;
    expect(last).toBe(429);
    expect((await request(server).post("/v1/auth/nonce").set("x-forwarded-for", "203.0.113.10")).status).toBe(201);
  });
});
