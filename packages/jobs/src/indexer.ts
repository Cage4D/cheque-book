import { decodeEventLog, decodeFunctionData, getAddress, keccak256, toHex, type Hex, type Log } from "viem";
import { chequeRegistryAbi, DEPLOYMENT, REGISTRY } from "@chequebook/shared";
import { db, Prisma } from "./db.ts";
import { pub } from "./chain.ts";
import { env } from "./env.ts";

export const REGISTRY_CURSOR = "registry";

/** Bounce retry backoff (spec §8.1): 1, 5, 15 min, then hourly; demo: next tick (~60 s). */
export function bounceBackoffMs(bounceCount: number, demo = env().DEMO_MODE): number {
  if (demo) return 60_000;
  return [60_000, 300_000, 900_000][bounceCount - 1] ?? 3_600_000;
}

type Decoded = { log: Log; name: string; args: Record<string, any> };

const lower = (a: string) => a.toLowerCase();
const json = (args: Record<string, any>) =>
  JSON.parse(JSON.stringify(args, (_, v) => (typeof v === "bigint" ? v.toString() : typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : v)));

/** Recover pk bytes from the tx that emitted MerchantRegistered / PQKeyRotated (direct calls only). */
async function pqKeyFromTx(hash: Hex, fn: "registerMerchant" | "rotatePQKey"): Promise<Hex | null> {
  try {
    const tx = await pub().getTransaction({ hash });
    const d = decodeFunctionData({ abi: chequeRegistryAbi, data: tx.input });
    if (d.functionName !== fn) return null;
    return (fn === "registerMerchant" ? d.args[0] : d.args[2]) as Hex;
  } catch {
    return null;
  }
}

/**
 * One bounded indexer pass over ChequeRegistry events (spec §8.1 "index"; the tick in BE-4 calls this too).
 * Safe to run concurrently: each chunk re-checks the cursor under pg_try_advisory_xact_lock and applies
 * everything (ChainEvent upserts + mirrors + cursor) in ONE DB transaction. Network reads happen outside it.
 */
export async function indexRegistry(opts: { maxChunks?: number; budgetMs?: number } = {}) {
  const started = Date.now();
  const maxChunks = opts.maxChunks ?? 5, budget = opts.budgetMs ?? env().TICK_BUDGET_MS;
  const e = env();
  let chunks = 0, events = 0, skipped: string | undefined;
  const head = await pub().getBlockNumber();
  const safeHead = head - BigInt(e.CONFIRMATIONS);

  while (chunks < maxChunks && Date.now() - started < budget) {
    const cur = await db().cursor.findUnique({ where: { key: REGISTRY_CURSOR } });
    const from = (cur?.block ?? DEPLOYMENT.deployBlock - 1n) + 1n;
    if (from > safeHead) break;
    const to = from + BigInt(e.LOG_CHUNK) - 1n < safeHead ? from + BigInt(e.LOG_CHUNK) - 1n : safeHead;

    const logs = await pub().getLogs({ address: REGISTRY, fromBlock: from, toBlock: to });
    const decoded: Decoded[] = [];
    for (const log of logs) {
      try {
        const d = decodeEventLog({ abi: chequeRegistryAbi, data: log.data, topics: log.topics });
        decoded.push({ log, name: d.eventName, args: (d.args ?? {}) as Record<string, any> });
      } catch { /* not ours */ }
    }
    // pre-fetch what needs the network (outside the DB transaction)
    const pks = new Map<string, Hex | null>();
    for (const d of decoded) {
      if (d.name === "MerchantRegistered") pks.set(d.log.transactionHash!, await pqKeyFromTx(d.log.transactionHash!, "registerMerchant"));
      if (d.name === "PQKeyRotated") pks.set(d.log.transactionHash!, await pqKeyFromTx(d.log.transactionHash!, "rotatePQKey"));
    }
    const times = new Map<bigint, Date>();
    for (const d of decoded) {
      const bn = d.log.blockNumber!;
      if (!times.has(bn)) times.set(bn, new Date(Number((await pub().getBlock({ blockNumber: bn })).timestamp) * 1000));
    }

    const applied = await db().$transaction(async tx => {
      const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('indexer:registry')) AS locked`;
      if (!locked) return "locked" as const;
      const now = await tx.cursor.findUnique({ where: { key: REGISTRY_CURSOR } });
      if ((now?.block ?? DEPLOYMENT.deployBlock - 1n) !== from - 1n) return "raced" as const;
      for (const d of decoded) await applyEvent(tx, d, pks, times.get(d.log.blockNumber!)!);
      await tx.cursor.upsert({ where: { key: REGISTRY_CURSOR }, create: { key: REGISTRY_CURSOR, block: to }, update: { block: to } });
      return "ok" as const;
    }, { timeout: 15_000, maxWait: 5_000 });
    if (applied !== "ok") { skipped = applied; break; }
    chunks++;
    events += decoded.length;
  }
  return { chunks, events, head, skipped, ms: Date.now() - started };
}

async function applyEvent(tx: Prisma.TransactionClient, d: Decoded, pks: Map<string, Hex | null>, at: Date) {
  const { log, name, args } = d;
  const id = `${log.transactionHash}:${log.logIndex}`;
  const merchantId = args.id !== undefined ? Number(args.id) : args.merchantId !== undefined ? Number(args.merchantId) : null;
  const planId = args.planId !== undefined ? Number(args.planId) : null;
  const created = await tx.chainEvent.createMany({
    data: [{ id, blockNumber: log.blockNumber!, txHash: log.transactionHash!, logIndex: log.logIndex!, name, args: json(args), merchantId, planId }],
    skipDuplicates: true,
  });
  if (created.count === 0) return; // already applied (idempotent replay)

  switch (name) {
    case "MerchantRegistered": {
      const admin = lower(args.admin);
      const draft = await tx.merchantDraft.findUnique({ where: { admin } });
      // prefer the key from calldata; fall back to the draft key only if it hashes to the on-chain pqKeyHash
      const draftPk = draft?.pqPublicKey ? toHex(draft.pqPublicKey) : null;
      const pqPublicKey = pks.get(log.transactionHash!) ?? (draftPk && keccak256(draftPk) === args.pqKeyHash ? draftPk : null);
      await tx.merchant.upsert({
        where: { id: merchantId! },
        create: {
          id: merchantId!, admin, name: draft?.name ?? `Merchant #${merchantId}`, payout: lower(args.payout), pqKeyHash: args.pqKeyHash,
          pqPublicKey: pqPublicKey ? Buffer.from(pqPublicKey.slice(2), "hex") : null, registerTx: log.transactionHash!,
        },
        update: { admin, payout: lower(args.payout), pqKeyHash: args.pqKeyHash, registerTx: log.transactionHash! },
      });
      break;
    }
    case "RouteChangeScheduled":
      await tx.merchant.update({ where: { id: merchantId! }, data: { pendingPayout: lower(args.newPayout), pendingAt: new Date(Number(args.pendingAt) * 1000) } });
      break;
    case "RouteChangeCancelled":
      await tx.merchant.update({ where: { id: merchantId! }, data: { pendingPayout: null, pendingAt: null } });
      break;
    case "RouteChanged":
      await tx.merchant.update({ where: { id: merchantId! }, data: { payout: lower(args.newPayout), pendingPayout: null, pendingAt: null } });
      break;
    case "PQKeyRotated": {
      const pk = pks.get(log.transactionHash!);
      await tx.merchant.update({ where: { id: merchantId! }, data: { pqKeyHash: args.newHash, pqPublicKey: pk ? Buffer.from(pk.slice(2), "hex") : null } });
      break;
    }
    case "DomainSet":
      await tx.merchant.update({ where: { id: merchantId! }, data: { domainVerifiedAt: args.domainHash === "0x" + "0".repeat(64) ? null : at } });
      break;
    case "PlanCreated":
      await tx.plan.upsert({
        where: { id: planId! },
        create: {
          id: planId!, merchantId: Number(args.merchantId), name: args.name, amount: args.amount, interval: Number(args.interval),
          count: Number(args.count), cashWindow: Number(args.cashWindow), active: true, createTx: log.transactionHash!,
        },
        update: {},
      });
      break;
    case "PlanDeactivated":
      await tx.plan.update({ where: { id: planId! }, data: { active: false } });
      break;
    case "ChequeCashed":
      await tx.cheque.updateMany({ where: { nonce: lower(args.nonce) }, data: { status: "CASHED", cashTx: log.transactionHash!, nextAttemptAt: null } });
      break;
    case "ChequeBounced": {
      const n = Number(args.bounceCount);
      await tx.cheque.updateMany({
        where: { nonce: lower(args.nonce), status: { in: ["UPCOMING", "CASHING", "BOUNCED"] } },
        data: { status: "BOUNCED", attempts: n, nextAttemptAt: new Date(at.getTime() + bounceBackoffMs(n)) },
      });
      break;
    }
    case "ChequeCancelled":
      await tx.cheque.updateMany({ where: { nonce: lower(args.nonce) }, data: { status: "CANCELLED", cancelTx: log.transactionHash!, nextAttemptAt: null } });
      break;
  }
}

/** On-demand catch-up for API reads (bounded; the BE-4 tick keeps it current). */
export async function catchUp(budgetMs = 8_000) {
  return indexRegistry({ maxChunks: 50, budgetMs });
}

export const checksum = (a: string) => getAddress(a);
