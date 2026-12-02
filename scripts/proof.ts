/**
 * `make proof`: regenerates docs/PROOF.md from the recorded runs (deployments/aevum-44005/*.json + the Foundry
 * broadcast), reading gas and status from the actual receipts on Aevum. Nothing is typed in by hand except the
 * BE-0 spike hashes (their JSON lives in gitignored scripts/out).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, type Hex } from "viem";
import { aevum, DEPLOYMENT } from "@chequebook/shared";

const root = new URL("..", import.meta.url).pathname;
const dir = join(root, "deployments/aevum-44005");
const read = (f: string) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), "utf8")) : null);
const pub = createPublicClient({ chain: aevum, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });
const url = (h: string) => `${aevum.blockExplorers.default.url}/tx/${h}`;
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;

type Row = { step: string; what: string; hash?: string; expect?: "success" | "reverted" };
async function line(r: Row) {
  if (!r.hash) return `| ${r.step} | ${r.what} | n/a | n/a | n/a |`;
  const rc = await pub.getTransactionReceipt({ hash: r.hash as Hex });
  const st = rc.status === "success" ? "✅ success" : "⛔ reverted (mined)";
  if (r.expect && rc.status !== r.expect) throw new Error(`${r.step}: expected ${r.expect}, got ${rc.status} (${r.hash})`);
  return `| ${r.step} | ${r.what} | [\`${short(r.hash)}\`](${url(r.hash)}) | ${rc.gasUsed.toLocaleString("en-US")} | ${st} |`;
}

const run = JSON.parse(readFileSync(join(root, "contracts/broadcast/Deploy.s.sol/44005/run-latest.json"), "utf8"));
const seed = read("seed.json"), smoke = read("api-smoke.json"), flow = read("demo-flow.json"), drill = read("drill.json"), verify = read("verify.json");
if (!seed || !flow || !drill) throw new Error("missing seed.json / demo-flow.json / drill.json: run make seed-demo, make demo-all, make drill");

const main: Row[] = [
  { step: "1 register", what: "Northwind registers; the first payout is **sealed with ML-DSA-65**, verified on-chain", hash: seed.register.hash, expect: "success" },
  { step: "2 create-plan", what: `Plan ${seed.plan.planId} "${seed.plan.name}": 0.5 tUSD8 every ${seed.plan.interval} s × ${seed.plan.count}, cash window ${seed.plan.cashWindow} s`, hash: seed.plan.hash, expect: "success" },
  { step: "3 write-cheques", what: `3 EIP-712 cheques signed by \`${flow.steps.writeCheques.payer}\`, stored via the API (book \`${flow.steps.writeCheques.bookId}\`): off-chain, no allowance` },
  { step: "4 cash-1", what: "Relay tick: `tryCash` → tUSD8 `receiveWithAuthorization` → forwarded to the sealed payout", hash: flow.steps.cash1.tx, expect: "success" },
  { step: "5 bounce-2", what: "The payer's wallet is empty on the date → `ChequeBounced` recorded on-chain (no revert, nothing charged)", hash: flow.steps.bounce2.tx, expect: "success" },
  { step: "5 retry-2", what: "The payer tops up; the next tick after the backoff cashes it", hash: flow.steps.retry2.cashTx, expect: "success" },
  { step: "6 cancel-3", what: "Gasless cancel: the payer signed `CancelAuthorization`, the relayer submitted it", hash: flow.steps.cancel3.tx, expect: "success" },
  { step: "7 drill-forged", what: "Stolen **ECDSA admin key** + **forged** ML-DSA signature → `BadPQSignature`", hash: drill.results[0].txHash, expect: "reverted" },
  { step: "7 drill-replay", what: `Stolen ECDSA key replays a **real** PQ signature (its pqNonce is spent; deadline still valid) → \`BadPQSignature\``, hash: drill.results[1].txHash, expect: "reverted" },
  { step: "8 schedule-payout", what: "Northwind schedules a payout change with its ML-DSA-65 key card (verified on-chain)", hash: flow.route.scheduleB.hash, expect: "success" },
  { step: "8 activate-payout", what: `After the ${DEPLOYMENT.routeDelay} s delay, the relay tick activates it → \`route.changed\``, hash: flow.route.activateTx, expect: "success" },
];
const extra: Row[] = [
  { step: "deploy", what: "MLDSA65VerifierAdapter", hash: DEPLOYMENT.txs.adapter, expect: "success" },
  { step: "deploy", what: "ChequeRegistry (routeDelay 120 s)", hash: DEPLOYMENT.txs.registry, expect: "success" },
  { step: "deploy", what: "`lockVerifier()`: the owner can never swap the PQ verifier", hash: DEPLOYMENT.txs.lockVerifier ?? undefined, expect: "success" },
  { step: "route", what: "PQ-signed change scheduled, then **cancelled during the delay**", hash: flow.route.scheduleA.hash, expect: "success" },
  { step: "route", what: "`cancelPayoutChange` (ML-DSA-65)", hash: flow.route.cancelA.hash, expect: "success" },
  ...(smoke?.pq ? [
    { step: "API (BE-3)", what: "First PQ payout change relayed by the deployed API", hash: smoke.pq.schedule.hash, expect: "success" as const },
    { step: "API (BE-3)", what: "…and its cancel", hash: smoke.pq.cancel.hash, expect: "success" as const },
  ] : []),
  { step: "drill specimen", what: "PQ-signed schedule with a 23 h deadline (later replayed by drill-replay)", hash: drill.specimen.schedule.hash, expect: "success" },
  { step: "drill specimen", what: "…cancelled right away, so its nonce is spent", hash: drill.specimen.cancel.hash, expect: "success" },
  { step: "BE-0 spike", what: "Raw ML-DSA-65 verify call to the deployed verifier (returned 1)", hash: "0xe59d3721e012bdb2073ca283f7262aa8b65d37342e967295fe96b2188ff4cbcb", expect: "success" },
  { step: "BE-0 spike", what: "EIP-3009 `receiveWithAuthorization` pass-through (test receiver)", hash: "0xc218f53d18a41e0ace3ab6f80b05fbd1cb4fc3b9eda252371f81eb87dd6b384c", expect: "success" },
  { step: "BE-0 spike", what: "EIP-3009 `cancelAuthorization`", hash: "0xb1bf65b2bf8efecea4870b3b97ed882866f59efd965f9988fc754328a9f05269", expect: "success" },
];

const head = "| Step | What happened | Tx | Gas | Status |\n|---|---|---|---|---|";
const md = `# Proof (Aevum testnet, chain 44005)

Generated by \`make proof\` from the recorded runs in \`deployments/aevum-44005/\`. Every row's status and gas are read back from the chain receipt; the generator fails if a status doesn't match what's expected.

| | |
|---|---|
| ChequeRegistry | [\`${DEPLOYMENT.registry}\`](${aevum.blockExplorers.default.url}/address/${DEPLOYMENT.registry}) |
| MLDSA65VerifierAdapter | [\`${DEPLOYMENT.adapter}\`](${aevum.blockExplorers.default.url}/address/${DEPLOYMENT.adapter}) → eth-act/ml-dsa-fv ML-DSA-65 v3 at \`0x3066c6fff86d50FcEC743A6CD9f363e710919919\` |
| tUSD8 | \`0x456569838f1d43009A91ebA4263147Afd7233483\` |
| Contract sources | commit \`${DEPLOYMENT.sourceCommit.slice(0, 7)}\`; reproduced from source by \`make verify\` (${verify ? verify.contracts.map((c: any) => `${c.name}: creation ${c.creationMatch ? "✅" : "❌"} runtime ${c.runtimeMatch ? "✅" : "❌"}`).join("; ") : "not run"}) |
| API | https://chequebook-api.vercel.app/v1 (Vercel + Neon; ticks from cron-job.org every 60 s) |

## Spec §12 demo sequence
${head}
${(await Promise.all(main.map(line))).join("\n")}

- **Steps 3–6 were hands-off:** \`make demo-all\` (${flow.startedAt} → ${flow.finishedAt}). Only the cron-job.org ticks cashed, bounced, retried, cancelled and activated.
- **Webhooks:** the Northwind site received and **verified** (HMAC + timestamp) webhooks for ${flow.northwind.verifiedTypes.filter((t: string) => t !== "ping").map((t: string) => `\`${t}\``).join(", ")}.
- **Drill:** run at ${drill.at}. The payout was unchanged afterwards (\`payoutUnchanged: ${drill.payoutUnchanged}\`).

## Also on-chain
${head}
${(await Promise.all(extra.map(line))).join("\n")}
`;
writeFileSync(join(root, "docs/PROOF.md"), md);
console.log(`wrote docs/PROOF.md (${main.length + extra.length} transactions checked)`);
