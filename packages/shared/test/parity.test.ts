import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createPublicClient, domainSeparator, hashTypedData, http, type Address, type Hex } from "viem";
import {
  aevum, cancelAuthTypedData, chequeBook, chequeDates, chequeNonce, chequeRegistryAbi, DEPLOYMENT, mldsa65Verify,
  PQ_ACTIONS, pqDigest, pqKeyHash, pqParamsHash, receiveAuthTypedData, REGISTRY, TUSD8, TUSD8_DOMAIN,
  TUSD8_DOMAIN_SEPARATOR, tusd8Abi, type PQAction,
} from "../src/index.ts";

const fixtures = new URL("../../../contracts/test/fixtures/", import.meta.url);
const parity = JSON.parse(readFileSync(new URL("parity.json", fixtures), "utf8"));
const vectors = JSON.parse(readFileSync(new URL("pq-vectors.json", fixtures), "utf8"));

describe("Solidity → TS parity (contracts/test/Parity.t.sol)", () => {
  it("uses the deployed registry and tUSD8 domain", () => {
    expect(parity.registry.toLowerCase()).toBe(REGISTRY.toLowerCase());
    expect(parity.chainId).toBe(44005);
    expect(domainSeparator({ domain: TUSD8_DOMAIN })).toBe(TUSD8_DOMAIN_SEPARATOR);
    expect(parity.tusd8DomainSeparator).toBe(TUSD8_DOMAIN_SEPARATOR);
  });

  const cheques = Object.values(parity.cheques) as any[];
  it.each(cheques.map(c => [c.planId, c.i, c] as const))("cheque plan %i #%i: nonce, dates, EIP-712 digests", (_p, _i, c) => {
    const planId = BigInt(c.planId), startTime = BigInt(c.startTime), payer = c.payer as Address;
    const nonce = chequeNonce(planId, payer, startTime, c.i);
    expect(nonce).toBe(c.nonce);
    const { validAfter, validBefore } = chequeDates({ interval: BigInt(c.interval), cashWindow: BigInt(c.cashWindow) }, startTime, c.i);
    expect(validAfter).toBe(BigInt(c.validAfter));
    expect(validBefore).toBe(BigInt(c.validBefore));
    expect(hashTypedData(receiveAuthTypedData({ from: payer, value: BigInt(c.amount), validAfter, validBefore, nonce }))).toBe(c.receiveDigest);
    expect(hashTypedData(cancelAuthTypedData({ authorizer: payer, nonce }))).toBe(c.cancelDigest);
  });

  it.each(Object.entries(parity.pq) as [PQAction, any][])("pqDigest %s", (action, p) => {
    expect(PQ_ACTIONS[action]).toBe(p.actionId);
    expect(pqDigest({
      chainId: 44005, registry: REGISTRY, action, merchantId: BigInt(p.merchantId), paramsHash: p.paramsHash,
      pqNonce: BigInt(p.pqNonce), deadline: BigInt(p.deadline),
    })).toBe(p.digest);
  });
});

describe("TS → Solidity vectors (pq-vectors.json) still reproduce", () => {
  const m = vectors.meta;
  const D = BigInt(m.deadline);
  const dig = (action: PQAction, merchantId: bigint, paramsHash: Hex, pqNonce: bigint) =>
    pqDigest({ chainId: m.chainId, registry: m.registry, action, merchantId, paramsHash, pqNonce, deadline: D });

  it("REGISTER + schedule/cancel/rotate digests and ML-DSA-65 sigs", () => {
    expect(pqKeyHash(vectors.keys.A.pk)).toBe(vectors.keys.A.hash);
    expect(dig("REGISTER", 0n, pqParamsHash.REGISTER(m.admin1, m.p1, vectors.keys.A.hash), 0n)).toBe(vectors.sigs.reg_m1_A.digest);
    expect(dig("SCHEDULE_PAYOUT", 1n, pqParamsHash.SCHEDULE_PAYOUT(m.p2), 1n)).toBe(vectors.sigs.sched_P2_n1_A.digest);
    expect(dig("CANCEL_PAYOUT_CHANGE", 1n, pqParamsHash.CANCEL_PAYOUT_CHANGE(), 2n)).toBe(vectors.sigs.cancel_n2_A.digest);
    expect(dig("ROTATE_KEY", 1n, pqParamsHash.ROTATE_KEY(vectors.keys.B.hash), 1n)).toBe(vectors.sigs.rotB_n1_B.digest);
    expect(mldsa65Verify(vectors.keys.A.pk, vectors.sigs.reg_m1_A.digest, vectors.sigs.reg_m1_A.sig)).toBe(true);
    expect(mldsa65Verify(vectors.keys.B.pk, vectors.sigs.reg_m1_A.digest, vectors.sigs.reg_m1_A.sig)).toBe(false);
  });
});

describe("chequeBook()", () => {
  it("produces count cheques with distinct nonces addressed to the registry", () => {
    const book = chequeBook(1n, { amount: 500_000n, interval: 120n, count: 3, cashWindow: 300n }, "0x0000000000000000000000000000000000001111", 1_800_000_000n);
    expect(book).toHaveLength(3);
    expect(new Set(book.map(c => c.nonce)).size).toBe(3);
    expect(book.every(c => c.typedData.message.to === REGISTRY)).toBe(true);
    expect(book[2].validAfter).toBe(1_800_000_240n);
  });
});

// Against the live deployment (opt-in: LIVE=1). Proves the deployed bytecode agrees with the shared package.
describe.runIf(process.env.LIVE === "1")("live Aevum", () => {
  const pub = createPublicClient({ chain: aevum, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
  it("tUSD8 DOMAIN_SEPARATOR and registry views match", async () => {
    expect(await pub.readContract({ address: TUSD8, abi: tusd8Abi, functionName: "DOMAIN_SEPARATOR" })).toBe(TUSD8_DOMAIN_SEPARATOR);
    const payer = "0x0000000000000000000000000000000000001111" as Address;
    expect(await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "chequeNonce", args: [1n, payer, 1_800_000_000n, 2] }))
      .toBe(chequeNonce(1n, payer, 1_800_000_000n, 2));
    const p = parity.pq.SCHEDULE_PAYOUT;
    expect(await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "pqDigest",
      args: [p.actionId, BigInt(p.merchantId), p.paramsHash, BigInt(p.pqNonce), BigInt(p.deadline)] })).toBe(p.digest);
    expect(await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "verifierLocked" })).toBe(DEPLOYMENT.verifierLocked);
  });
});
