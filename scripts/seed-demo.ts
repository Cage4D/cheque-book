/**
 * Seed the demo merchant "Northwind Hosting" on Aevum (idempotent; safe to re-run).
 *  1. top up DEMO_ADMIN with gas from DEPLOYER (treasury) if below MIN_ADMIN_GAS
 *  2. load or create the Northwind ML-DSA-65 key card (.secrets/northwind.keycard.json, gitignored)
 *  3. registerMerchant (digest cross-checked against the deployed registry; key self-tested via the adapter)
 *  4. createPlan "Starter": 0.5 tUSD8 every 2 min × 3, cashWindow 300 s
 * Writes deployments/aevum-44005/seed.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, toHex, hexToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  aevum, chequeRegistryAbi, pqVerifierAdapterAbi, mldsa65Keygen, mldsa65Sign, pqDigest, pqKeyHash, pqParamsHash,
  PQ_ACTIONS, REGISTRY, PQ_ADAPTER,
} from "@chequebook/shared";

const root = new URL("..", import.meta.url).pathname;
const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} missing in .env`); return v as Hex; };
const RPC = process.env.RPC_URL ?? aevum.rpcUrls.default.http[0];
const pub = createPublicClient({ chain: aevum, transport: http(RPC) });
const treasury = privateKeyToAccount(env("DEPLOYER_PRIVATE_KEY"));
const admin = privateKeyToAccount(env("DEMO_ADMIN_PRIVATE_KEY"));
const payout = privateKeyToAccount(env("DEMO_PAYOUT_PRIVATE_KEY")).address;
const wallet = (a: typeof admin) => createWalletClient({ account: a, chain: aevum, transport: http(RPC) });
const MIN_ADMIN_GAS = parseEther("0.03"), TOP_UP = parseEther("0.05");
const PLAN = { amount: 500_000n, interval: 120n, count: 3, cashWindow: 300n, name: "Starter" };

const outPath = join(root, "deployments/aevum-44005/seed.json");
const out: any = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : {};
const save = () => writeFileSync(outPath, JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
const url = (h: Hex) => `${aevum.blockExplorers.default.url}/tx/${h}`;
async function mined(label: string, hash: Hex) {
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rc.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  console.log(`${label}: ${hash} gasUsed=${rc.gasUsed} block=${rc.blockNumber}`);
  return { hash, gasUsed: rc.gasUsed, block: rc.blockNumber, url: url(hash) };
}

// 1. gas for the admin
const adminBal = await pub.getBalance({ address: admin.address });
if (adminBal < MIN_ADMIN_GAS) {
  out.fundAdmin = await mined("fund demo admin", await wallet(treasury).sendTransaction({ to: admin.address, value: TOP_UP, type: "legacy" }));
  save();
}
console.log(`admin ${admin.address} balance ${formatEther(await pub.getBalance({ address: admin.address }))} tQDAY`);

// 2. key card (public + secret, testnet demo only; never sent to the server)
const cardPath = join(root, ".secrets/northwind.keycard.json");
mkdirSync(join(root, ".secrets"), { recursive: true });
let card: { scheme: string; publicKey: Hex; secretKey: Hex; pqKeyHash: Hex; createdAt: string };
if (existsSync(cardPath)) card = JSON.parse(readFileSync(cardPath, "utf8"));
else {
  const kp = mldsa65Keygen();
  card = { scheme: "ML-DSA-65", publicKey: toHex(kp.publicKey), secretKey: toHex(kp.secretKey), pqKeyHash: pqKeyHash(kp.publicKey), createdAt: new Date().toISOString() };
  writeFileSync(cardPath, JSON.stringify(card, null, 2) + "\n");
  chmodSync(cardPath, 0o600);
  console.log(`new key card → ${cardPath}`);
}

// 3. register
let merchantId = (await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchantIdOf", args: [admin.address] })) as bigint;
if (merchantId === 0n) {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const paramsHash = pqParamsHash.REGISTER(admin.address, payout, card.pqKeyHash);
  const digest = pqDigest({ chainId: 44005, registry: REGISTRY, action: "REGISTER", merchantId: 0n, paramsHash, pqNonce: 0n, deadline });
  const onchainDigest = await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "pqDigest", args: [PQ_ACTIONS.REGISTER, 0n, paramsHash, 0n, deadline] });
  if (onchainDigest !== digest) throw new Error(`digest mismatch: shared ${digest} vs registry ${onchainDigest}`);
  const sig = mldsa65Sign(hexToBytes(card.secretKey), digest);
  // key self-test through the deployed adapter → verifier (catches the MCOPY path before spending gas)
  const ok = await pub.readContract({ address: PQ_ADAPTER, abi: pqVerifierAdapterAbi, functionName: "verify", args: [card.publicKey, digest, sig] });
  if (!ok) throw new Error("ML-DSA-65 self-test failed on Aevum; generate a new key card");
  const args = [card.publicKey, payout, deadline, sig] as const;
  const gas = await pub.estimateContractGas({ account: admin, address: REGISTRY, abi: chequeRegistryAbi, functionName: "registerMerchant", args });
  out.register = await mined("registerMerchant", await wallet(admin).writeContract({
    address: REGISTRY, abi: chequeRegistryAbi, functionName: "registerMerchant", args, type: "legacy", gas: (gas * 12n) / 10n,
  }));
  merchantId = (await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchantIdOf", args: [admin.address] })) as bigint;
  Object.assign(out, { merchantId, admin: admin.address, payout, pqKeyHash: card.pqKeyHash, name: "Northwind Hosting" });
  save();
} else console.log(`already registered: merchant ${merchantId}`);

// 4. plan
if (!out.plan) {
  const args = [merchantId, PLAN.amount, PLAN.interval, PLAN.count, PLAN.cashWindow, PLAN.name] as const;
  const { result: planId } = await pub.simulateContract({ account: admin, address: REGISTRY, abi: chequeRegistryAbi, functionName: "createPlan", args });
  const gas = await pub.estimateContractGas({ account: admin, address: REGISTRY, abi: chequeRegistryAbi, functionName: "createPlan", args });
  out.plan = { planId, ...PLAN, ...(await mined("createPlan", await wallet(admin).writeContract({
    address: REGISTRY, abi: chequeRegistryAbi, functionName: "createPlan", args, type: "legacy", gas: (gas * 12n) / 10n,
  }))) };
  save();
} else console.log(`plan already created: ${out.plan.planId}`);

const m = await pub.readContract({ address: REGISTRY, abi: chequeRegistryAbi, functionName: "merchants", args: [merchantId] }) as any[];
console.log(`merchant ${merchantId}: admin ${m[0]} payout ${m[2]} pqKeyHash ${m[1]} pqNonce ${m[5]}`);
