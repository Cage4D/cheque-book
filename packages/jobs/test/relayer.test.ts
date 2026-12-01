import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { startAnvil, createTestDb, dropTestDb, setTestEnv, rpc } from "./helpers.ts";
import { closeDb, db, pub, relayerAccount, resetEnvForTests, sendRelayerTx } from "../src/index.ts";

let anvil: { url: string; proc: ChildProcess };
let dbUrl: string;

beforeAll(async () => {
  anvil = await startAnvil();
  dbUrl = await createTestDb();
  setTestEnv(dbUrl, anvil.url);
  resetEnvForTests();
}, 120_000);
afterAll(async () => { await closeDb(); anvil?.proc.kill(); if (dbUrl) await dropTestDb(dbUrl); });

describe("sendRelayerTx (advisory-lock nonce protocol, §8.2)", () => {
  it("100 concurrent sends get strictly consecutive nonces and all mine", async () => {
    const me = relayerAccount().address;
    const sends = await Promise.all(Array.from({ length: 100 }, (_, k) =>
      sendRelayerTx({ kind: "TEST", ref: String(k), to: me, gas: 21_000n })));
    const nonces = sends.map(s => s.nonce).sort((a, b) => a - b);
    expect(nonces).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(new Set(sends.map(s => s.hash)).size).toBe(100);
    await rpc(anvil.url, "evm_mine", []);
    const rcs = await Promise.all(sends.map(s => pub().waitForTransactionReceipt({ hash: s.hash })));
    expect(rcs.every(r => r.status === "success")).toBe(true);
    expect(await db().relayerTx.count({ where: { kind: "TEST" } })).toBe(100);
    expect((await db().relayerState.findUnique({ where: { address: me.toLowerCase() } }))?.nextNonce).toBe(100);
  }, 120_000);

  it("a rejected broadcast rolls back: no row, nonce not consumed", async () => {
    const me = relayerAccount().address;
    await expect(sendRelayerTx({ kind: "BAD", ref: "x", to: me, gas: 1_000n })).rejects.toThrow(/broadcast failed/);
    expect(await db().relayerTx.count({ where: { kind: "BAD" } })).toBe(0);
    const ok = await sendRelayerTx({ kind: "TEST", ref: "after", to: me, gas: 21_000n });
    expect(ok.nonce).toBe(100);
  }, 60_000);

  it("self-heals when the chain is ahead of the DB (tx sent but DB commit lost)", async () => {
    const me = relayerAccount();
    await db().relayerState.update({ where: { address: me.address.toLowerCase() }, data: { nextNonce: 50 } });
    const r = await sendRelayerTx({ kind: "TEST", ref: "heal", to: me.address, gas: 21_000n });
    expect(r.nonce).toBe(101);
  }, 60_000);
});
