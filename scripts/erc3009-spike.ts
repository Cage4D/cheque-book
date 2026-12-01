/**
 * BE-0 spike (b): EIP-3009 on Aevum with tUSD8.
 *
 * 1. deploy SpikeReceiver(tUSD8, payout) — a tiny pass-through receiver (contracts/src/spike)
 * 2. cheque A: sign ReceiveWithAuthorization(to = receiver) → receiver.cash() → tokens forwarded to payout
 *    checks: authorizationState false→true, receiver balance 0 after, payout +value, AuthorizationUsed event
 * 3. negatives (eth_call): EOA calls token.receiveWithAuthorization directly (caller ≠ payee),
 *    replay of cheque A, a not-yet-valid cheque
 * 4. cheque B: sign ReceiveWithAuthorization, then CancelAuthorization → receiver.cancel()
 *    checks: authorizationState true, AuthorizationCanceled event, cashing B now fails
 *
 * Env: SPIKE_PRIVATE_KEY (payer + gas payer; needs tQDAY and ≥ 0.02 tUSD8), RPC_URL (optional).
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import {
  createPublicClient, createWalletClient, http, parseAbi, parseSignature, keccak256, toHex,
  decodeEventLog, type Hex, type Address,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { aevum, TUSD8, TUSD8_DOMAIN } from "@chequebook/shared";

const RPC = process.env.RPC_URL ?? "https://rpc-test.qday.info";
const pk = process.env.SPIKE_PRIVATE_KEY as Hex | undefined;
if (!pk) { console.error("SPIKE_PRIVATE_KEY is required (funded with tQDAY + tUSD8)."); process.exit(2); }
const account = privateKeyToAccount(pk);
const chain = { ...aevum, id: Number(process.env.CHAIN_ID ?? aevum.id) }; // fork rehearsal keeps 44005
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const explorer = (h: Hex) => `${aevum.blockExplorers.default.url}/tx/${h}`;

const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address,bytes32) view returns (bool)",
  "function receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const art = JSON.parse(readFileSync(new URL("../contracts/out/SpikeReceiver.sol/SpikeReceiver.json", import.meta.url), "utf8"));
const rxAbi = art.abi;

const VALUE = 10_000n; // 0.01 tUSD8 (6 dp)
const payout = privateKeyToAccount(generatePrivateKey()).address; // fresh address: proves forwarding
const report: Record<string, any> = { payer: account.address, payout, value: VALUE.toString(), txs: {} };

async function send(label: string, p: Promise<Hex>) {
  const hash = await p;
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  console.log(`${label}: ${rc.status} gasUsed=${rc.gasUsed} ${hash}`);
  report.txs[label] = { hash, status: rc.status, gasUsed: rc.gasUsed.toString(), block: rc.blockNumber.toString(), url: explorer(hash) };
  if (rc.status !== "success") throw new Error(`${label} reverted`);
  return rc;
}
async function expectRevert(label: string, fn: () => Promise<unknown>) {
  try { await fn(); console.log(`NEGATIVE ${label}: UNEXPECTEDLY SUCCEEDED`); report[`neg_${label}`] = "succeeded(!)"; }
  catch (e: any) { const m = (e.shortMessage ?? e.message).split("\n").slice(0, 2).join(" "); console.log(`negative ${label}: reverted ✓ (${m})`); report[`neg_${label}`] = m; }
}

const signReceive = async (to: Address, validAfter: bigint, validBefore: bigint, nonce: Hex) =>
  parseSignature(await wallet.signTypedData({
    domain: TUSD8_DOMAIN, primaryType: "ReceiveWithAuthorization",
    types: { ReceiveWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
    ] },
    message: { from: account.address, to, value: VALUE, validAfter, validBefore, nonce },
  }));
const signCancel = async (nonce: Hex) =>
  parseSignature(await wallet.signTypedData({
    domain: TUSD8_DOMAIN, primaryType: "CancelAuthorization",
    types: { CancelAuthorization: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }] },
    message: { authorizer: account.address, nonce },
  }));
const bal = (a: Address) => pub.readContract({ address: TUSD8, abi: tokenAbi, functionName: "balanceOf", args: [a] });
const used = (n: Hex) => pub.readContract({ address: TUSD8, abi: tokenAbi, functionName: "authorizationState", args: [account.address, n] });

console.log(`payer ${account.address}  tQDAY ${await pub.getBalance({ address: account.address })}  tUSD8 ${await bal(account.address)}`);
if ((await bal(account.address)) < 2n * VALUE) throw new Error("payer needs ≥ 0.02 tUSD8");

// 1. deploy receiver
const deployHash = await wallet.deployContract({ abi: rxAbi, bytecode: art.bytecode.object, args: [TUSD8, payout], type: "legacy" });
const drc = await send("deploy SpikeReceiver", Promise.resolve(deployHash));
const receiver = drc.contractAddress!;
report.receiver = receiver;
console.log(`receiver ${receiver}`);

// 2. cheque A
const now = BigInt(Math.floor(Date.now() / 1000));
const nonceA = keccak256(toHex(randomBytes(32)));
const vaA = now - 120n, vbA = now + 3600n;
const sA = await signReceive(receiver, vaA, vbA, nonceA);
console.log(`authorizationState(A) before: ${await used(nonceA)}`);
const payBefore = await bal(account.address);
const cashRc = await send("cash cheque A (receiveWithAuthorization)", wallet.writeContract({
  address: receiver, abi: rxAbi, functionName: "cash", type: "legacy",
  args: [account.address, VALUE, vaA, vbA, nonceA, Number(sA.v), sA.r, sA.s],
}));
const evA = cashRc.logs.filter(l => l.address.toLowerCase() === TUSD8.toLowerCase())
  .map(l => { try { return decodeEventLog({ abi: tokenAbi, ...l }).eventName; } catch { return "?"; } });
console.log(`  token events: ${evA.join(", ")}`);
report.chequeA = {
  nonce: nonceA, tokenEvents: evA, authStateAfter: await used(nonceA),
  receiverBalanceAfter: (await bal(receiver)).toString(), payoutBalanceAfter: (await bal(payout)).toString(),
  payerDelta: (payBefore - (await bal(account.address))).toString(),
};
console.log(`  authorizationState(A) after: ${report.chequeA.authStateAfter}  receiver bal ${report.chequeA.receiverBalanceAfter}  payout bal ${report.chequeA.payoutBalanceAfter}`);

// 3. negatives (eth_call)
await expectRevert("direct-call-by-EOA (caller must be payee)", () => pub.simulateContract({
  account, address: TUSD8, abi: tokenAbi, functionName: "receiveWithAuthorization",
  args: [account.address, receiver, VALUE, vaA, vbA, keccak256(toHex(randomBytes(32))), Number(sA.v), sA.r, sA.s],
}));
await expectRevert("replay cheque A", () => pub.simulateContract({
  account, address: receiver, abi: rxAbi, functionName: "cash", args: [account.address, VALUE, vaA, vbA, nonceA, Number(sA.v), sA.r, sA.s],
}));
const nonceE = keccak256(toHex(randomBytes(32)));
const sE = await signReceive(receiver, now + 3600n, now + 7200n, nonceE);
await expectRevert("not-yet-valid cheque", () => pub.simulateContract({
  account, address: receiver, abi: rxAbi, functionName: "cash", args: [account.address, VALUE, now + 3600n, now + 7200n, nonceE, Number(sE.v), sE.r, sE.s],
}));

// 4. cheque B: sign then cancel
const nonceB = keccak256(toHex(randomBytes(32)));
const sB = await signReceive(receiver, vaA, vbA, nonceB);
const sC = await signCancel(nonceB);
console.log(`authorizationState(B) before cancel: ${await used(nonceB)}`);
const cancelRc = await send("cancelAuthorization cheque B (via receiver)", wallet.writeContract({
  address: receiver, abi: rxAbi, functionName: "cancel", type: "legacy", args: [account.address, nonceB, Number(sC.v), sC.r, sC.s],
}));
const evB = cancelRc.logs.filter(l => l.address.toLowerCase() === TUSD8.toLowerCase())
  .map(l => { try { return decodeEventLog({ abi: tokenAbi, ...l }).eventName; } catch { return "?"; } });
report.chequeB = { nonce: nonceB, tokenEvents: evB, authStateAfter: await used(nonceB) };
console.log(`  token events: ${evB.join(", ")}  authorizationState(B) after: ${report.chequeB.authStateAfter}`);
await expectRevert("cash cancelled cheque B", () => pub.simulateContract({
  account, address: receiver, abi: rxAbi, functionName: "cash", args: [account.address, VALUE, vaA, vbA, nonceB, Number(sB.v), sB.r, sB.s],
}));

mkdirSync(new URL("./out", import.meta.url), { recursive: true });
writeFileSync(new URL("./out/erc3009-spike.json", import.meta.url), JSON.stringify(report, null, 2));
console.log("\nSPIKE (b) OK");
