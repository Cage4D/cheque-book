import { decodeEventLog, decodeFunctionData, keccak256, parseAbiItem, toHex, type Hex, type Log } from "viem";
import { chequeRegistryAbi, DEPLOYMENT, REGISTRY, TUSD8 } from "@chequebook/shared";
import { db, Prisma } from "./db.ts";
import { pub, explorerTx } from "./chain.ts";
import { env } from "./env.ts";
import { enqueueWebhook, type WebhookType } from "./webhooks.ts";
import { domainHash } from "./dns.ts";

export const REGISTRY_CURSOR = "registry";
const AUTH_CANCELED = parseAbiItem("event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)");

/** Bounce retry backoff (spec §8.1): 1, 5, 15 min, then hourly; demo: next tick (~60 s). */
export function bounceBackoffMs(bounceCount: number, demo = env().DEMO_MODE): number {
  if (demo) return 60_000;
  return [60_000, 300_000, 900_000][bounceCount - 1] ?? 3_600_000;
}

export function amountDisplay6(v: bigint): string {
  const whole = v / 1_000_000n, frac = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole}.${frac.padEnd(2, "0")}`;
}

type Decoded = { log: Log; source: "registry" | "token"; name: string; args: Record<string, any> };

const lower = (a: string) => a.toLowerCase();
const ZERO32 = "0x" + "0".repeat(64);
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
 * One bounded indexer pass (spec §8.1 "index"): ChequeRegistry events + tUSD8 AuthorizationCanceled for our
 * nonces, in ≤ LOG_CHUNK-block chunks up to head − CONFIRMATIONS. Safe to run concurrently: each chunk re-checks
 * the cursor under pg_try_advisory_xact_lock and applies ChainEvents + mirrors + webhook enqueues + cursor in ONE
 * DB transaction. Network reads happen outside it.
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

    const [regLogs, tokLogs] = await Promise.all([
      pub().getLogs({ address: REGISTRY, fromBlock: from, toBlock: to }),
      pub().getLogs({ address: TUSD8, event: AUTH_CANCELED, fromBlock: from, toBlock: to }),
    ]);
    const decoded: Decoded[] = [];
    for (const log of regLogs) {
      try {
        const d = decodeEventLog({ abi: chequeRegistryAbi, data: log.data, topics: log.topics });
        decoded.push({ log, source: "registry", name: d.eventName, args: (d.args ?? {}) as Record<string, any> });
      } catch { /* not ours */ }
    }
    for (const log of tokLogs) decoded.push({ log, source: "token", name: "AuthorizationCanceled", args: log.args as Record<string, any> });
    decoded.sort((a, b) => Number(a.log.blockNumber! - b.log.blockNumber!) || a.log.logIndex! - b.log.logIndex!);

    // network reads outside the DB transaction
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
  return { processed: events, chunks, head, skipped, ms: Date.now() - started };
}

/** The cheque row (if this book came through our API) + its merchant, for webhook routing and payload. */
async function chequeCtx(tx: Prisma.TransactionClient, nonce: string) {
  return tx.cheque.findUnique({ where: { nonce: lower(nonce) }, include: { book: { include: { plan: true } } } });
}

function chequeData(d: Decoded, c: Awaited<ReturnType<typeof chequeCtx>>, extra: Record<string, unknown> = {}) {
  const amount: bigint | undefined = d.args.amount ?? c?.book.plan.amount;
  return {
    merchantId: c?.book.plan.merchantId ?? null, planId: d.args.planId !== undefined ? Number(d.args.planId) : c?.book.planId ?? null,
    chequebookId: c?.bookId ?? null, payer: lower(d.args.from ?? d.args.authorizer ?? c?.book.payer ?? ""), index: d.args.i !== undefined ? Number(d.args.i) : c?.i ?? null,
    nonce: lower(d.args.nonce), amount: amount?.toString() ?? null, amountDisplay: amount !== undefined ? amountDisplay6(amount) : null,
    txHash: d.log.transactionHash, blockNumber: d.log.blockNumber!.toString(), explorerUrl: explorerTx(d.log.transactionHash!), ...extra,
  };
}

async function applyEvent(tx: Prisma.TransactionClient, d: Decoded, pks: Map<string, Hex | null>, at: Date) {
  const { log, name, args } = d;
  const id = `${log.transactionHash}:${log.logIndex}`;
  const hook = (merchantId: number | null | undefined, type: WebhookType, data: Record<string, unknown>) =>
    merchantId ? enqueueWebhook(tx, merchantId, id, type, data, at) : Promise.resolve(false);

  if (d.source === "token") {
    // only nonces that belong to books we hold; a direct cancel on tUSD8 by the payer counts too
    const c = await chequeCtx(tx, args.nonce);
    if (!c) return;
    const created = await tx.chainEvent.createMany({ data: [{ id, blockNumber: log.blockNumber!, txHash: log.transactionHash!, logIndex: log.logIndex!, name, args: json(args), planId: c.book.planId, merchantId: c.book.plan.merchantId }], skipDuplicates: true });
    if (!created.count) return;
    const upd = await tx.cheque.updateMany({ where: { id: c.id, status: { notIn: ["CANCELLED", "CASHED"] } }, data: { status: "CANCELLED", cancelTx: log.transactionHash!, nextAttemptAt: null } });
    if (upd.count) await hook(c.book.plan.merchantId, "cheque.cancelled", chequeData(d, c));
    return;
  }

  let merchantId = args.id !== undefined ? Number(args.id) : args.merchantId !== undefined ? Number(args.merchantId) : null;
  let planId = args.planId !== undefined ? Number(args.planId) : null;
  if (args.nonce !== undefined && (merchantId === null || planId === null)) {
    // cheque events: tag the ChainEvent with plan + merchant (ChequeCancelled carries neither)
    const c = await chequeCtx(tx, args.nonce);
    if (c) { planId ??= c.book.planId; merchantId ??= c.book.plan.merchantId; }
    else if (planId !== null) merchantId = (await tx.plan.findUnique({ where: { id: planId } }))?.merchantId ?? null;
  }
  const created = await tx.chainEvent.createMany({
    data: [{ id, blockNumber: log.blockNumber!, txHash: log.transactionHash!, logIndex: log.logIndex!, name, args: json(args), merchantId, planId }],
    skipDuplicates: true,
  });
  if (created.count === 0) return; // already applied (idempotent replay)
  const routeData = (extra: Record<string, unknown>) => ({ merchantId, txHash: log.transactionHash, blockNumber: log.blockNumber!.toString(), explorerUrl: explorerTx(log.transactionHash!), ...extra });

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
      await hook(merchantId, "route.change_scheduled", routeData({ newPayout: lower(args.newPayout), activeAt: new Date(Number(args.pendingAt) * 1000).toISOString() }));
      break;
    case "RouteChangeCancelled":
      await tx.merchant.update({ where: { id: merchantId! }, data: { pendingPayout: null, pendingAt: null } });
      await hook(merchantId, "route.change_cancelled", routeData({}));
      break;
    case "RouteChanged":
      await tx.merchant.update({ where: { id: merchantId! }, data: { payout: lower(args.newPayout), pendingPayout: null, pendingAt: null } });
      await hook(merchantId, "route.changed", routeData({ oldPayout: lower(args.oldPayout), newPayout: lower(args.newPayout) }));
      break;
    case "PQKeyRotated": {
      const pk = pks.get(log.transactionHash!);
      await tx.merchant.update({ where: { id: merchantId! }, data: { pqKeyHash: args.newHash, pqPublicKey: pk ? Buffer.from(pk.slice(2), "hex") : null } });
      await hook(merchantId, "pq.key_rotated", routeData({ oldHash: args.oldHash, newHash: args.newHash }));
      break;
    }
    case "DomainSet": {
      // the badge counts only if the attested hash is the merchant's CURRENT domain
      const m = await tx.merchant.findUnique({ where: { id: merchantId! } });
      const matches = !!m?.domain && args.domainHash !== ZERO32 && domainHash(m.domain) === args.domainHash;
      await tx.merchant.update({ where: { id: merchantId! }, data: { domainVerifiedAt: matches ? at : null } });
      break;
    }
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
    case "ChequeCashed": {
      const c = await chequeCtx(tx, args.nonce);
      await tx.cheque.updateMany({ where: { nonce: lower(args.nonce) }, data: { status: "CASHED", cashTx: log.transactionHash!, nextAttemptAt: null } });
      const plan = await tx.plan.findUnique({ where: { id: planId! } });
      await hook(plan?.merchantId, "cheque.cashed", chequeData(d, c, { payout: lower(args.payout) }));
      break;
    }
    case "ChequeBounced": {
      const c = await chequeCtx(tx, args.nonce);
      const n = Number(args.bounceCount);
      await tx.cheque.updateMany({
        where: { nonce: lower(args.nonce), status: { in: ["UPCOMING", "CASHING", "BOUNCED"] } },
        data: { status: "BOUNCED", attempts: n, nextAttemptAt: new Date(Math.max(Date.now(), at.getTime()) + bounceBackoffMs(n)) },
      });
      const plan = await tx.plan.findUnique({ where: { id: planId! } });
      await hook(plan?.merchantId, "cheque.bounced", chequeData(d, c, { bounceCount: n, reasonHash: args.reasonHash, nextAttemptAt: c ? new Date(Math.max(Date.now(), at.getTime()) + bounceBackoffMs(n)).toISOString() : null }));
      break;
    }
    case "ChequeCancelled": {
      const c = await chequeCtx(tx, args.nonce);
      if (!c) break;
      const upd = await tx.cheque.updateMany({ where: { id: c.id, status: { notIn: ["CANCELLED", "CASHED"] } }, data: { status: "CANCELLED", cancelTx: log.transactionHash!, nextAttemptAt: null } });
      if (upd.count) await hook(c.book.plan.merchantId, "cheque.cancelled", chequeData(d, c));
      else await tx.cheque.update({ where: { id: c.id }, data: { cancelTx: log.transactionHash! } });
      break;
    }
  }
}

/** On-demand catch-up for API reads (bounded; the index tick keeps it current). */
export async function catchUp(budgetMs = 8_000) {
  return indexRegistry({ maxChunks: 50, budgetMs });
}
