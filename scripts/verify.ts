/**
 * `make verify`: reproducible source verification without the (broken) explorer.
 *
 * For every contract created by contracts/broadcast/Deploy.s.sol/44005/run-latest.json:
 *  1. export the Solidity standard-JSON input (forge verify-contract --show-standard-json-input)
 *  2. compile it with plain solc 0.8.28 (no forge involved)
 *  3. CREATION check: on-chain creation tx input == compiled creation bytecode ‖ abi-encoded constructor args
 *  4. RUNTIME check: on-chain code == compiled runtime code, with only the immutable slots masked
 * Writes deployments/aevum-44005/{<Name>.input.json, verify.json, VERIFY.md}. Exit 1 on any mismatch.
 *
 * Env: RPC_URL (optional), SOLC (optional path to solc 0.8.28)
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, http, keccak256, type Hex } from "viem";
import { aevum } from "@chequebook/shared";

const root = new URL("..", import.meta.url).pathname;
const contractsDir = join(root, "contracts");
const outDir = join(root, "deployments", "aevum-44005");
const pub = createPublicClient({ chain: aevum, transport: http(process.env.RPC_URL ?? aevum.rpcUrls.default.http[0]) });

const solc = process.env.SOLC ?? [join(homedir(), ".svm/0.8.28/solc-0.8.28"), join(homedir(), ".local/share/svm/0.8.28/solc-0.8.28")]
  .find(existsSync);
if (!solc) throw new Error("solc 0.8.28 not found: run `forge build` once (svm installs it) or set SOLC=/path/to/solc");
const solcVersion = execFileSync(solc, ["--version"], { encoding: "utf8" }).trim().split("\n").pop()!;

const run = JSON.parse(readFileSync(join(contractsDir, "broadcast/Deploy.s.sol/44005/run-latest.json"), "utf8"));
const creates = run.transactions.filter((t: any) => t.transactionType === "CREATE");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const strip0x = (h: string) => h.replace(/^0x/, "").toLowerCase();

mkdirSync(outDir, { recursive: true });
const results: any[] = [];
let failed = false;

for (const tx of creates) {
  const name: string = tx.contractName;
  const address: Hex = tx.contractAddress;
  const art = JSON.parse(readFileSync(join(contractsDir, "out", `${name}.sol`, `${name}.json`), "utf8"));
  const [srcPath] = Object.keys(art.metadata.settings.compilationTarget);

  // 1. standard-JSON input
  const input = execFileSync("forge", ["verify-contract", "--show-standard-json-input", address, `${srcPath}:${name}`],
    { cwd: contractsDir, encoding: "utf8", maxBuffer: 64 << 20 });
  const inputPath = join(outDir, `${name}.input.json`);
  writeFileSync(inputPath, input);

  // 2. compile with plain solc
  const parsed = JSON.parse(input);
  parsed.settings.outputSelection = { [srcPath]: { [name]: ["evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"] } };
  const out = JSON.parse(execFileSync(solc, ["--standard-json"], { input: JSON.stringify(parsed), encoding: "utf8", maxBuffer: 256 << 20 }));
  const errs = (out.errors ?? []).filter((e: any) => e.severity === "error");
  if (errs.length) throw new Error(`${name}: solc errors: ${errs.map((e: any) => e.formattedMessage).join("\n")}`);
  const evm = out.contracts[srcPath][name].evm;
  const creation = strip0x(evm.bytecode.object);
  const runtime = strip0x(evm.deployedBytecode.object);

  // 3. creation check
  const chainTx = await pub.getTransaction({ hash: tx.hash });
  const txInput = strip0x(chainTx.input);
  const creationOk = txInput.startsWith(creation);
  const ctorArgs = creationOk ? txInput.slice(creation.length) : "";

  // 4. runtime check (mask immutables only)
  const onchain = strip0x((await pub.getCode({ address })) ?? "0x");
  const mask = (hex: string) => {
    const b = hex.split("");
    for (const refs of Object.values(evm.deployedBytecode.immutableReferences ?? {}) as { start: number; length: number }[][])
      for (const { start, length } of refs) for (let i = start * 2; i < (start + length) * 2; i++) b[i] = "0";
    return b.join("");
  };
  const runtimeOk = onchain.length === runtime.length && mask(onchain) === mask(runtime);
  const immutables = Object.values(evm.deployedBytecode.immutableReferences ?? {}).map((refs: any) =>
    `0x${onchain.slice(refs[0].start * 2, (refs[0].start + refs[0].length) * 2)}`);

  const ok = creationOk && runtimeOk;
  failed ||= !ok;
  results.push({
    name, address, source: srcPath, creationTx: tx.hash, block: Number(chainTx.blockNumber),
    creationMatch: creationOk, runtimeMatch: runtimeOk, constructorArgs: `0x${ctorArgs}`, immutables,
    runtimeKeccak: keccak256(`0x${onchain}`), runtimeSize: onchain.length / 2, standardInputSha256: sha256(input),
  });
  console.log(`${ok ? "OK  " : "FAIL"} ${name} ${address}  creation=${creationOk} runtime=${runtimeOk}  keccak(runtime)=${keccak256(`0x${onchain}`)}`);
}

const commit = execFileSync("git", ["log", "-1", "--format=%H", "--", "contracts/src", "contracts/foundry.toml"], { cwd: root, encoding: "utf8" }).trim();
const summary = {
  chainId: 44005, compiler: solcVersion, settings: { evmVersion: "shanghai", optimizer: true, runs: 200 },
  sourceCommit: commit, verifiedAt: new Date().toISOString(), contracts: results,
};
writeFileSync(join(outDir, "verify.json"), JSON.stringify(summary, null, 2) + "\n");
writeFileSync(join(outDir, "VERIFY.md"), [
  "# Aevum deployment: source verification",
  "",
  `The explorer's verification is broken, so this was reproduced with \`make verify\` (scripts/verify.ts) using ${solcVersion}, shanghai, optimizer 200 runs.`,
  `Sources are at commit \`${commit}\`.`,
  "",
  "| Contract | Address | Creation tx = solc bytecode ‖ args | Runtime = solc (immutables masked) | keccak256(runtime) | std-JSON sha256 |",
  "|---|---|---|---|---|---|",
  ...results.map(r => `| ${r.name} | [\`${r.address}\`](https://explorer-test.qday.info/address/${r.address}) | ${r.creationMatch ? "✅" : "❌"} | ${r.runtimeMatch ? "✅" : "❌"} | \`${r.runtimeKeccak}\` | \`${r.standardInputSha256.slice(0, 16)}…\` |`),
  "",
  "To reproduce it yourself: `solc --standard-json < deployments/aevum-44005/<Name>.input.json`, then compare the result against `eth_getCode` and the creation tx input.",
  "",
].join("\n"));
process.exit(failed ? 1 : 0);
