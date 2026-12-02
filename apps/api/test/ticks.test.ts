/**
 * BE-4: tick jobs + webhooks + demo receiver, on an anvil fork of Aevum (real registry, tUSD8, ML-DSA-65 verifier).
 * The app listens on a real port so webhooks travel over HTTP to the in-app Northwind receiver.
 * Chain time and the app clock (Date only) are advanced together.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { createWalletClient, encodeFunctionData, http, keccak256, parseSignature, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { aevum, cancelAuthTypedData, chequeBook, chequeRegistryAbi, mldsa65Keygen, mldsa65Sign, pqDigest, pqParamsHash, REGISTRY, TUSD8 } from "@chequebook/shared";
import { closeDb, db, pub, relayerTestHooks, resetEnvForTests } from "@chequebook/jobs";
import { ANVIL_KEYS, createTestDb, dropTestDb, rpc, seedCursorAtHead, setTestEnv, startAnvil } from "../../../packages/jobs/test/helpers.ts";
import { createApp } from "../src/app.ts";

const K = {
  admin: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  payer: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  payout: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  payout2: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
} as const;
const acct = (k: Hex) => privateKeyToAccount(k);
const admin = acct(K.admin), payer = acct(K.payer);
const TICK = "t".repeat(40);
const PLAN = { amount: 500_000n, interval: 60n, count: 3, cashWindow: 120n };

let anvil: { url: string; proc: ChildProcess };
let dbUrl: string;
let app: Awaited<ReturnType<typeof createApp>>;
let server: any, base: string;
const pq = mldsa65Keygen();
const pk = toHex(pq.publicKey);
let merchantId = 0, planId = 0;

const tick = (job: string, auth = TICK) => request(server).post(`/v1/tick/${job}`).set("authorization", `Bearer ${auth}`);
async function chainNow() { return (await pub().getBlock()).timestamp; }
/** Move chain time and the app's Date together. */
async function advance(sec: number) {
  if (sec > 0) await rpc(anvil.url, "evm_increaseTime", [sec]);
  await rpc(anvil.url, "evm_mine", []);
  vi.setSystemTime(Number(await chainNow()) * 1000 + 500);
}
/** Set chain time to exactly `ts` (unix s) and move the app clock with it. */
async function advanceTo(ts: number) {
  await rpc(anvil.url, "evm_setNextBlockTimestamp", [ts]);
  await rpc(anvil.url, "evm_mine", []);
  vi.setSystemTime(Number(await chainNow()) * 1000 + 500);
}
/** Just past a cheque's claim lease. */
const pastLease = async (id: string) => advanceTo(Math.ceil((await db().cheque.findUniqueOrThrow({ where: { id } })).nextAttemptAt!.getTime() / 1000) + 2);
async function setTusd8(addr: Hex, amount: bigint) {
  const slot = keccak256(`0x${addr.slice(2).toLowerCase().padStart(64, "0")}${(11).toString(16).padStart(64, "0")}` as Hex);
  await rpc(anvil.url, "anvil_setStorageAt", [TUSD8, slot, toHex(amount, { size: 32 })]);
}
async function sendAs(k: Hex, data: Hex, gas = 6_000_000n) {
  const w = createWalletClient({ account: acct(k), chain: aevum, transport: http(anvil.url) });
  const rc = await pub().waitForTransactionReceipt({ hash: await w.sendTransaction({ to: REGISTRY, data, gas, type: "legacy" }) });
  expect(rc.status).toBe("success");
}
async function writeBook(start: bigint, from = payer, signerKey: Hex = K.payer) {
  const book = chequeBook(BigInt(planId), PLAN, from.address, start);
  const cheques = await Promise.all(book.map(async c => { const s = parseSignature(await acct(signerKey).signTypedData(c.typedData)); return { i: c.i, v: Number(s.v), r: s.r, s: s.s }; }));
  return (await request(server).post("/v1/chequebooks").send({ planId, payer: from.address, startTime: Number(start), cheques }).expect(201)).body;
}
const statusOf = async (bookId: string) => (await db().cheque.findMany({ where: { bookId }, orderBy: { i: "asc" } })).map(c => c.status);
async function login() {
  const a = request.agent(server);
  const { nonce } = (await a.post("/v1/auth/nonce").expect(201)).body;
  const message = createSiweMessage({ address: admin.address, chainId: 44005, domain: "localhost:3000", nonce, uri: "http://localhost:3000", version: "1" });
  await a.post("/v1/auth/verify").send({ message, signature: await admin.signMessage({ message }) }).expect(200);
  return a;
}
/** Ticks until `pred` holds (each round: all jobs, then a block). */
async function tickUntil(pred: () => Promise<boolean>, rounds = 6) {
  let last: any;
  for (let k = 0; k < rounds; k++) {
    last = (await tick("all").expect(200)).body;
    if (process.env.TICK_DEBUG) {
      const rows = await db().cheque.findMany({ orderBy: { validAfter: "desc" }, take: 3 });
      console.log("ROUND", k, "now", Math.floor(Date.now() / 1000), JSON.stringify(last.results?.map((r: any) => [r.job, r.ok, r.error, r.cash ?? r.chunks ?? r.mined ?? r.delivered])),
        rows.map(r => [r.i, r.status, String(r.validAfter), r.nextAttemptAt?.toISOString()]), "cursor", (await db().cursor.findMany()).map(c => String(c.block)), "head", String(await pub().getBlockNumber()));
    }
    await rpc(anvil.url, "evm_mine", []);
    if (await pred()) return;
  }
  if (process.env.TICK_DEBUG) {
    console.log("RELAYERTX", JSON.stringify((await db().relayerTx.findMany({ orderBy: { sentAt: "asc" } })).map(t => [t.kind, t.status, String(t.minedBlock), t.hash.slice(0, 10)])));
    const cashBlk = (await db().relayerTx.findFirst({ where: { kind: "CASH" } }))?.minedBlock;
    if (cashBlk) {
      const viaRange = await pub().getLogs({ address: REGISTRY, fromBlock: cashBlk - 2n, toBlock: cashBlk });
      const viaBlock = await pub().getLogs({ address: REGISTRY, fromBlock: cashBlk, toBlock: cashBlk });
      const rcpt = await pub().getTransactionReceipt({ hash: (await db().relayerTx.findFirst({ where: { kind: "CASH" } }))!.hash as Hex });
      console.log("LOGS range", viaRange.length, "single", viaBlock.length, "receipt logs", rcpt.logs.length, rcpt.logs.map(l => l.address));
    }
    console.log("EVENTS", JSON.stringify((await db().chainEvent.findMany({ orderBy: { blockNumber: "asc" } })).map(e => [e.name, String(e.blockNumber)])));
  }
  throw new Error(`condition not reached; last tick: ${JSON.stringify(last).slice(0, 1500)}`);
}

beforeAll(async () => {
  anvil = await startAnvil({ fork: true });
  dbUrl = await createTestDb();
  setTestEnv(dbUrl, anvil.url, {
    CONFIRMATIONS: "0", RATE_LIMIT_PER_MIN: "10000", FRONTEND_ORIGIN: "http://localhost:3000", TICK_SECRET: TICK,
    TICK_BUDGET_MS: "30000", ALLOW_LOCALHOST_WEBHOOKS: "true", RELAYER_PRIVATE_KEY: ANVIL_KEYS[0],
  });
  resetEnvForTests();
  await seedCursorAtHead();
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  await advance(0);

  const now = await chainNow();
  const deadline = now + 3600n;
  const digest = pqDigest({ chainId: 44005, registry: REGISTRY, action: "REGISTER", merchantId: 0n, paramsHash: pqParamsHash.REGISTER(admin.address, acct(K.payout).address, keccak256(pk)), pqNonce: 0n, deadline });
  await sendAs(K.admin, encodeFunctionData({ abi: chequeRegistryAbi, functionName: "registerMerchant", args: [pk, acct(K.payout).address, deadline, mldsa65Sign(pq.secretKey, digest)] }));
  merchantId = Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchantIdOf", args: [admin.address] }));
  planId = Number(await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "planCount" })) + 1;
  await sendAs(K.admin, encodeFunctionData({ abi: chequeRegistryAbi, functionName: "createPlan", args: [BigInt(merchantId), PLAN.amount, PLAN.interval, PLAN.count, PLAN.cashWindow, "Tick plan"] }), 300_000n);
  process.env.DEMO_MERCHANT_ID = String(merchantId);

  app = await createApp();
  await app.listen(0, "127.0.0.1");
  server = app.getHttpServer();
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // merchant points its webhook at the Northwind receiver and gives the receiver the secret
  const a = await login();
  const { secret } = (await a.put("/v1/merchants/me/webhook").send({ url: `${base}/v1/demo-merchant/webhook` }).expect(200)).body;
  await a.post("/v1/demo-merchant/config").send({ secret }).expect(201);
  await tick("index").expect(200);
}, 300_000);

afterAll(async () => {
  vi.useRealTimers();
  await app?.close();
  await closeDb();
  anvil?.proc.kill();
  if (dbUrl) await dropTestDb(dbUrl);
});

describe("tick routes", () => {
  it("require the TICK_SECRET bearer; unknown job 404; idle tick 200", async () => {
    await request(server).post("/v1/tick/relay").expect(401);
    await tick("relay", "x".repeat(40)).expect(401);
    await tick("nope").expect(404);
    const r = await tick("all").expect(200);
    expect(r.body.ok).toBe(true);
    const h = (await request(server).get("/v1/health").expect(200)).body;
    expect(Object.keys(h.ticks).sort()).toEqual(["index", "relay", "txtrack", "webhooks"]);
    expect(h.staleTicks).toEqual([]);
  });

  it("webhook test ping is signed and verified by the receiver", async () => {
    const a = await login();
    const r = (await a.post("/v1/merchants/me/webhook/test").expect(201)).body;
    expect(r).toMatchObject({ ok: true, status: 200 });
    const st = (await request(server).get("/v1/demo-merchant/status").expect(200)).body;
    expect(st.lastEvents[0]).toMatchObject({ type: "ping", verified: true });
  });

  it("receiver rejects a forged / stale signature", async () => {
    const body = JSON.stringify({ id: "x:1", type: "cheque.cashed", createdAt: new Date().toISOString(), data: {} });
    await request(server).post("/v1/demo-merchant/webhook").set("content-type", "application/json").set("x-chequebook-id", "x:1")
      .set("x-chequebook-timestamp", String(Math.floor(Date.now() / 1000))).set("x-chequebook-signature", "v1=" + "0".repeat(64)).send(body).expect(401);
  });
});

describe("hands-off cheque lifecycle via ticks", () => {
  it("cash → bounce → retry → cancel, with verified webhooks for each", async () => {
    await setTusd8(payer.address, 1_000_000n);
    const start = (await chainNow()) + 5n;
    const book = await writeBook(start);
    // payer requests a gasless cancel of cheque 2 up front
    const n2 = book.cheques[2].nonce as Hex;
    const cs = parseSignature(await payer.signTypedData(cancelAuthTypedData({ authorizer: payer.address, nonce: n2 })));
    await request(server).post(`/v1/chequebooks/${book.id}/cheques/2/cancel`).send({ v: Number(cs.v), r: cs.r, s: cs.s }).expect(202);

    // cheque 0 due
    await advance(10);
    await tickUntil(async () => (await statusOf(book.id))[0] === "CASHED");
    // cheque 2 cancel went out in the same rounds
    await tickUntil(async () => (await statusOf(book.id))[2] === "CANCELLED");

    // empty the payer → cheque 1 bounces (recorded on-chain), then top up → next tick (demo backoff 60 s) cashes it
    await setTusd8(payer.address, 0n);
    await advance(60);
    await tickUntil(async () => (await statusOf(book.id))[1] === "BOUNCED");
    const bounced = await db().cheque.findFirstOrThrow({ where: { bookId: book.id, i: 1 } });
    expect(bounced.attempts).toBe(1);
    await setTusd8(payer.address, 500_000n);
    await tick("relay").expect(200); // not yet: backoff
    expect((await statusOf(book.id))[1]).toBe("BOUNCED");
    await advance(61);
    await tickUntil(async () => (await statusOf(book.id))[1] === "CASHED");

    expect(await statusOf(book.id)).toEqual(["CASHED", "CASHED", "CANCELLED"]);
    expect(Number(await pub().readContract({ address: TUSD8, abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }] as const, functionName: "balanceOf", args: [REGISTRY] }))).toBe(0);

    await tickUntil(async () => (await db().webhookDelivery.count({ where: { ok: false, deliveredAt: null, nextAttemptAt: { not: null } } })) === 0);
    const st = (await request(server).get("/v1/demo-merchant/status").expect(200)).body;
    const types = st.lastEvents.map((e: any) => e.type);
    for (const t of ["cheque.cashed", "cheque.bounced", "cheque.cancelled"]) expect(types).toContain(t);
    expect(types.filter((t: string) => t === "cheque.cashed")).toHaveLength(2);
    expect(types.filter((t: string) => t === "cheque.cancelled")).toHaveLength(1); // token + registry events → ONE webhook
    expect(st.lastEvents.every((e: any) => e.verified)).toBe(true);
    expect(new Date(st.activeUntil).getTime()).toBeGreaterThan(Date.now());
  }, 300_000);

  it("a cheque whose window passes without cashing → EXPIRED + cheque.expired", async () => {
    const start = (await chainNow()) + 5n;
    const book = await writeBook(start);
    await advance(5 + 120 * 3 + 120); // past every window, no ticks in between
    await tickUntil(async () => (await statusOf(book.id)).every(s => s === "EXPIRED"));
    await tickUntil(async () => (await db().demoReceiverEvent.count({ where: { type: "cheque.expired" } })) === 3);
  }, 120_000);

  it("route: PQ schedule → route.change_scheduled → delay → auto-activate → route.changed", async () => {
    const a = await login();
    const newPayout = acct(K.payout2).address;
    const prep = (await a.post("/v1/merchants/me/pq/prepare").send({ action: "SCHEDULE_PAYOUT", params: { newPayout } }).expect(201)).body;
    await a.post("/v1/merchants/me/payout-change").send({ newPayout, deadline: Number(prep.deadline), pqSig: mldsa65Sign(pq.secretKey, prep.digest) }).expect(201);
    await tickUntil(async () => (await db().demoReceiverEvent.count({ where: { type: "route.change_scheduled" } })) === 1);
    expect((await request(server).get("/v1/demo-merchant/status")).body.routeNotice).toMatchObject({ kind: "scheduled", newPayout: newPayout.toLowerCase() });
    await advance(121);
    await tickUntil(async () => (await db().demoReceiverEvent.count({ where: { type: "route.changed" } })) === 1);
    const m = (await pub().readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [BigInt(merchantId)] })) as readonly any[];
    expect(m[2]).toBe(newPayout);
    expect((await db().relayerTx.count({ where: { kind: "ACTIVATE", ref: `merchant:${merchantId}` } }))).toBe(1);
  }, 180_000);
});

describe("concurrency (BE-4 exit)", () => {
  it("(a) overlapping relay/index/webhooks ticks: one send per cheque, contiguous nonces, one delivery per event", async () => {
    await setTusd8(payer.address, 10_000_000n);
    const start = (await chainNow()) + 5n;
    const books = [];
    for (let k = 0; k < 6; k++) books.push(await writeBook(start + BigInt(k))); // 6 books, cheque 0 of each due together
    await advance(15);
    const before = await db().relayerTx.count();
    const r = await Promise.all([tick("relay"), tick("relay"), tick("relay"), tick("relay")]);
    expect(r.every(x => x.status === 200)).toBe(true);
    const cashTxs = await db().relayerTx.findMany({ where: { kind: "CASH", ref: { in: (await db().cheque.findMany({ where: { bookId: { in: books.map(b => b.id) }, i: 0 } })).map(c => c.id) } } });
    expect(cashTxs).toHaveLength(6);
    expect(new Set(cashTxs.map(t => t.ref)).size).toBe(6);
    const all = (await db().relayerTx.findMany({ where: { from: acct(ANVIL_KEYS[0]).address.toLowerCase() }, orderBy: { nonce: "asc" } })).map(t => t.nonce);
    expect(new Set(all).size).toBe(all.length); // no reuse
    expect(all[all.length - 1] - all[0] + 1).toBe(all.length); // no gaps
    expect(await db().relayerTx.count()).toBe(before + 6);

    await rpc(anvil.url, "evm_mine", []);
    await Promise.all([tick("index"), tick("index"), tick("index")]);
    await tick("index"); // whoever lost the try-lock catches up here
    for (const b of books) expect((await statusOf(b.id))[0]).toBe("CASHED");
    await Promise.all([tick("webhooks"), tick("webhooks"), tick("webhooks")]);
    const rows = await db().webhookDelivery.findMany({ where: { type: "cheque.cashed", ok: true } });
    const perEvent = new Map<string, number>();
    for (const w of rows) perEvent.set(w.eventId, (perEvent.get(w.eventId) ?? 0) + 1);
    expect([...perEvent.values()].every(n => n === 1)).toBe(true);
  }, 180_000);

  it("(b) pass killed AFTER broadcast, before commit → no duplicate cash; nonce self-heals", async () => {
    await setTusd8(payer.address, 100_000_000n); // other tests' books share this payer and keep coming due
    const start = (await chainNow()) + 5n;
    const book = await writeBook(start);
    await advance(10);
    let fired = 0;
    relayerTestHooks.afterBroadcast = () => { if (!fired++) throw new Error("killed after broadcast"); };
    const r = await tick("relay").expect(200);
    relayerTestHooks.afterBroadcast = undefined;
    expect(r.body.ok).toBe(false); // the pass died
    const c0 = await db().cheque.findFirstOrThrow({ where: { bookId: book.id, i: 0 } });
    expect(c0.status).toBe("UPCOMING"); // DB rolled back...
    expect(await db().relayerTx.count({ where: { ref: c0.id } })).toBe(0);
    // ...but the tx was broadcast (and mined): the next pass must NOT cash it again
    await pastLease(c0.id); // lease (90 s) expires, cheque still inside its window
    await tickUntil(async () => (await statusOf(book.id))[0] === "CASHED");
    const events = await db().chainEvent.count({ where: { name: "ChequeCashed", args: { path: ["nonce"], equals: c0.nonce } } });
    expect(events).toBe(1);
    expect(await db().relayerTx.count({ where: { ref: c0.id, kind: "CASH" } })).toBe(0);
    // relayer keeps sending fine (nonce = max(db, chain pending))
    const me = acct(ANVIL_KEYS[0]).address;
    const s = await db().relayerState.findUniqueOrThrow({ where: { address: me.toLowerCase() } });
    expect(s.nextNonce).toBeLessThanOrEqual(await pub().getTransactionCount({ address: me, blockTag: "pending" }));
  }, 180_000);

  it("(b) pass killed BEFORE broadcast → nothing sent; retried once after the lease", async () => {
    await setTusd8(payer.address, 100_000_000n); // other tests' books share this payer and keep coming due
    const start = (await chainNow()) + 5n;
    const book = await writeBook(start);
    await advance(10);
    relayerTestHooks.beforeBroadcast = () => { throw new Error("killed before broadcast"); };
    await tick("relay").expect(200);
    relayerTestHooks.beforeBroadcast = undefined;
    const c0 = await db().cheque.findFirstOrThrow({ where: { bookId: book.id, i: 0 } });
    expect(c0.status).toBe("UPCOMING");
    expect(await db().relayerTx.count({ where: { ref: c0.id } })).toBe(0);
    await tick("relay").expect(200); // lease still held → skipped
    expect(await db().relayerTx.count({ where: { ref: c0.id } })).toBe(0);
    await pastLease(c0.id); // lease (90 s) expires, cheque still inside its window
    await tickUntil(async () => (await statusOf(book.id))[0] === "CASHED");
    expect(await db().relayerTx.count({ where: { ref: c0.id, kind: "CASH" } })).toBe(1);
  }, 180_000);
});
