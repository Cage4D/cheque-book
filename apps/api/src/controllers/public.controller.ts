import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { decodeEventLog, formatEther, isHash, type Hex } from "viem";
import { z } from "zod";
import {
  aevum, chequeRegistryAbi, DEPLOYMENT, MLDSA65_VERIFIER, PQ_ADAPTER, pqVerifierAdapterAbi, REGISTRY, TUSD8, TUSD8_DOMAIN,
  zPqSelfTest,
} from "@chequebook/shared";
import { AppError, db, env, explorerTx, pub, relayerAccount, REGISTRY_CURSOR } from "@chequebook/jobs";
import { amountDisplay, nowSec, parse, ser } from "../common/http.ts";
import { RateLimit } from "../common/rate-limit.ts";
import { getMerchant, getPlan } from "../services/lookup.ts";
import { merchantPublic, planView } from "../services/views.ts";

const zId = z.coerce.number().int().positive();

@Controller()
export class PublicController {
  @Get("health")
  async health() {
    const e = env();
    const relayer = relayerAccount().address;
    const [head, bal, cursor, due, hooks, jobs] = await Promise.all([
      pub().getBlockNumber(),
      pub().getBalance({ address: relayer }),
      db().cursor.findUnique({ where: { key: REGISTRY_CURSOR } }),
      db().cheque.count({ where: { status: { in: ["UPCOMING", "BOUNCED"] }, validAfter: { lt: nowSec() }, validBefore: { gt: nowSec() } } }),
      db().webhookDelivery.count({ where: { ok: false, nextAttemptAt: { not: null } } }),
      db().jobRun.findMany(),
    ]);
    const lastIndexed = cursor?.block ?? DEPLOYMENT.deployBlock - 1n;
    const staleTicks = jobs.filter(j => !j.lastFinishedAt || Date.now() - j.lastFinishedAt.getTime() > 180_000).map(j => j.job);
    const lowGas = bal < 50_000_000_000_000_000n;
    return ser({
      status: lowGas || staleTicks.length ? "degraded" : "ok",
      chainId: e.CHAIN_ID, headBlock: head, lastIndexedBlock: lastIndexed, lagBlocks: head - lastIndexed,
      relayer: { address: relayer.toLowerCase(), balanceTqday: formatEther(bal), lowGas },
      queues: { dueCheques: due, pendingWebhooks: hooks },
      ticks: Object.fromEntries(jobs.map(j => [j.job, { lastFinishedAt: j.lastFinishedAt, ok: j.lastOk, processed: j.processed }])),
      staleTicks,
    });
  }

  @Get("config")
  config() {
    const e = env();
    return ser({
      chainId: e.CHAIN_ID, rpc: aevum.rpcUrls.default.http[0], explorer: aevum.blockExplorers.default.url,
      addresses: { tusd8: TUSD8, verifier: MLDSA65_VERIFIER, adapter: PQ_ADAPTER, registry: REGISTRY },
      routeDelay: Number(DEPLOYMENT.routeDelay), deployBlock: DEPLOYMENT.deployBlock, verifierLocked: DEPLOYMENT.verifierLocked,
      tusd8Domain: TUSD8_DOMAIN, demoMode: e.DEMO_MODE,
    });
  }

  @Get("plans/:planId")
  async plan(@Param("planId") raw: string) {
    const p = await getPlan(parse(zId, raw));
    const now = Number(nowSec());
    return { ...planView(p), merchant: merchantPublic(p.merchant), startTimeSuggestion: now + 30 };
  }

  @Get("merchants/:id/public")
  async merchant(@Param("id") raw: string) {
    return merchantPublic(await getMerchant(parse(zId, raw)));
  }

  /** Receipt rebuilt from the chain (and the ChainEvent mirror when indexed). */
  @Get("receipts/:txHash/:logIndex")
  async receipt(@Param("txHash") txHash: string, @Param("logIndex") li: string) {
    if (!isHash(txHash)) throw new AppError("BAD_REQUEST", "txHash must be a 32-byte hex");
    const logIndex = parse(z.coerce.number().int().min(0), li);
    const rc = await pub().getTransactionReceipt({ hash: txHash as Hex }).catch(() => null);
    if (!rc) throw new AppError("NOT_FOUND", "transaction not found", 404);
    const log = rc.logs.find(l => l.logIndex === logIndex && l.address.toLowerCase() === REGISTRY.toLowerCase());
    if (!log) throw new AppError("NOT_FOUND", "no Chequebook event at that log index", 404);
    const d = decodeEventLog({ abi: chequeRegistryAbi, data: log.data, topics: log.topics });
    const args = d.args as Record<string, any>;
    const [block, head] = await Promise.all([pub().getBlock({ blockNumber: rc.blockNumber }), pub().getBlockNumber()]);
    const planId = args.planId !== undefined ? Number(args.planId) : undefined;
    const plan = planId ? await db().plan.findUnique({ where: { id: planId }, include: { merchant: true } }) : null;
    return ser({
      id: `${txHash.toLowerCase()}:${logIndex}`, event: d.eventName, args,
      amountDisplay: typeof args.amount === "bigint" ? amountDisplay(args.amount) : undefined,
      txHash: txHash.toLowerCase(), blockNumber: rc.blockNumber, timestamp: new Date(Number(block.timestamp) * 1000).toISOString(),
      confirmations: head - rc.blockNumber + 1n, explorerUrl: explorerTx(txHash),
      plan: plan ? planView(plan) : null, merchant: plan ? merchantPublic(plan.merchant) : null,
    });
  }

  /** Check a key card against the DEPLOYED verifier before registering (MCOPY-path guard, BE-0). */
  @Post("merchants/pq/self-test")
  @RateLimit({ bucket: "pq-self-test", max: 10, windowSec: 60 })
  async selfTest(@Body() body: unknown) {
    const b = parse(zPqSelfTest, body);
    const ok = await pub().readContract({ address: PQ_ADAPTER, abi: pqVerifierAdapterAbi, functionName: "verify", args: [b.pqPublicKey as Hex, b.digest, b.pqSig as Hex] });
    return { ok };
  }
}
