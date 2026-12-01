/**
 * Fails if any contract we deploy contains an opcode Aevum (Shanghai) rejects.
 * Walks real code only: skips PUSH data and the trailing CBOR metadata; for creation code,
 * checks the constructor part and the runtime separately.
 * Usage: tsx scripts/check-opcodes.ts [Contract ...]   (default: every contract in contracts/src)
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";

const FORBIDDEN: Record<number, string> = { 0x5c: "TLOAD", 0x5d: "TSTORE", 0x5e: "MCOPY", 0x49: "BLOBHASH", 0x4a: "BLOBBASEFEE" };
const root = new URL("../contracts/", import.meta.url).pathname;

function srcContracts(dir: string): string[] {
  return readdirSync(dir).flatMap(f => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return srcContracts(p);
    return f.endsWith(".sol") ? [basename(f, ".sol")] : [];
  });
}

const stripMeta = (b: Buffer) => (b.length < 2 ? b : b.subarray(0, Math.max(0, b.length - 2 - b.readUInt16BE(b.length - 2))));

function scan(code: Buffer): string[] {
  const hits: string[] = [];
  for (let i = 0; i < code.length; i++) {
    const op = code[i];
    if (FORBIDDEN[op]) hits.push(`${FORBIDDEN[op]}@${i}`);
    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f;
  }
  return hits;
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : srcContracts(join(root, "src"));
let bad = 0;
for (const name of names) {
  const art = JSON.parse(readFileSync(join(root, "out", `${name}.sol`, `${name}.json`), "utf8"));
  const runtimeFull = Buffer.from(art.deployedBytecode.object.slice(2), "hex");
  if (runtimeFull.length === 0) continue; // interfaces
  const runtime = stripMeta(runtimeFull);
  const creation = Buffer.from(art.bytecode.object.slice(2), "hex");
  const at = creation.indexOf(runtime);
  const ctor = at > 0 ? creation.subarray(0, at) : stripMeta(creation);
  const hits = [...scan(runtime).map(h => `runtime ${h}`), ...scan(ctor).map(h => `ctor ${h}`)];
  console.log(`${hits.length ? "FAIL" : "ok  "} ${name} (${runtime.length} B runtime)${hits.length ? "  " + hits.join(", ") : ""}`);
  bad += hits.length;
}
if (bad) { console.error(`\n${bad} forbidden opcode(s): Aevum is Shanghai (no TLOAD/TSTORE/MCOPY/blob opcodes).`); process.exit(1); }
