import { db } from "./db.ts";
import { env } from "./env.ts";
import { indexRegistry } from "./indexer.ts";
import { relayPass } from "./relay.ts";
import { txtrackPass } from "./txtrack.ts";
import { webhooksPass } from "./webhooks.ts";

export const TICK_JOBS = ["index", "relay", "txtrack", "webhooks"] as const;
export type TickJob = (typeof TICK_JOBS)[number] | "all";

const runners: Record<(typeof TICK_JOBS)[number], (budgetMs: number) => Promise<{ processed: number }>> = {
  index: budgetMs => indexRegistry({ maxChunks: 5, budgetMs }),
  relay: relayPass,
  txtrack: txtrackPass,
  webhooks: webhooksPass,
};

/** Run one job, recording JobRun (for /health). Never throws: the result says ok/error so cron sees 200. */
async function runOne(job: (typeof TICK_JOBS)[number], budgetMs: number) {
  const t0 = Date.now();
  await db().jobRun.upsert({ where: { job }, create: { job, lastStartedAt: new Date(), lastOk: true }, update: { lastStartedAt: new Date() } });
  try {
    const r = await runners[job](budgetMs);
    await db().jobRun.update({ where: { job }, data: { lastFinishedAt: new Date(), lastOk: true, lastError: null, processed: r.processed } });
    return { job, ok: true, ms: Date.now() - t0, ...r };
  } catch (e: any) {
    const msg = String(e?.shortMessage ?? e?.message ?? e).slice(0, 500);
    await db().jobRun.update({ where: { job }, data: { lastFinishedAt: new Date(), lastOk: false, lastError: msg } }).catch(() => {});
    console.error(`tick ${job} failed: ${msg}`);
    return { job, ok: false, error: msg, ms: Date.now() - t0, processed: 0 };
  }
}

/** One tick. `all` runs index → relay → txtrack → webhooks, splitting the budget. */
export async function runTick(job: TickJob, budgetMs = env().TICK_BUDGET_MS) {
  if (job !== "all") return runOne(job, budgetMs);
  const deadline = Date.now() + budgetMs;
  const results = [];
  for (const j of TICK_JOBS) results.push(await runOne(j, Math.max(2_000, Math.floor((deadline - Date.now()) / 2))));
  return { job: "all", ok: results.every(r => r.ok), processed: results.reduce((n, r) => n + (r.processed ?? 0), 0), results };
}
