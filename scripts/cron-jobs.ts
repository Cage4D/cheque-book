/**
 * cron-job.org jobs for the tick routes (spec §11): one per job, POST every minute, Bearer TICK_SECRET.
 *   pnpm --filter @chequebook/scripts cron-jobs setup    # create or update (idempotent; matched by title)
 *   pnpm --filter @chequebook/scripts cron-jobs status   # last status / next run for each job
 *   pnpm --filter @chequebook/scripts cron-jobs pause    # disable (e.g. to save Neon compute hours)
 *   pnpm --filter @chequebook/scripts cron-jobs resume
 * Env (.env): CRONJOB_API_KEY, TICK_SECRET, API_BASE (default https://chequebook-api.vercel.app).
 * API: https://docs.cron-job.org/rest-api.html (100 requests/day; PUT /jobs max 1/s and 5/min).
 * Secrets are read from .env and never printed.
 */
const API = "https://api.cron-job.org";
const KEY = process.env.CRONJOB_API_KEY;
const TICK_SECRET = process.env.TICK_SECRET;
const BASE = (process.env.API_BASE ?? "https://chequebook-api.vercel.app").replace(/\/$/, "");
const JOBS = ["index", "relay", "txtrack", "webhooks"] as const;
const title = (j: string) => `chequebook-tick-${j}`;
if (!KEY) { console.error("CRONJOB_API_KEY missing in .env (console.cron-job.org → Settings → API)"); process.exit(2); }

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(API + path, {
    method, headers: { authorization: `Bearer ${KEY}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const STATUS = ["unknown", "OK", "DNS error", "connect failed", "HTTP error", "timeout", "too much data", "invalid URL", "internal error", "unknown", "challenge page"];

function jobBody(j: string, enabled = true) {
  if (!TICK_SECRET) throw new Error("TICK_SECRET missing in .env");
  return {
    url: `${BASE}/v1/tick/${j}`, title: title(j), enabled, saveResponses: false, requestMethod: 1 /* POST */, requestTimeout: 30, redirectSuccess: false,
    schedule: { timezone: "UTC", expiresAt: 0, hours: [-1], mdays: [-1], minutes: [-1], months: [-1], wdays: [-1] },
    extendedData: { headers: { Authorization: `Bearer ${TICK_SECRET}`, "Content-Type": "application/json" }, body: "{}" },
    notification: { onFailure: true, onFailureCount: 3, onSuccess: true, onDisable: true },
  };
}

async function existing(): Promise<Map<string, any>> {
  const { jobs } = await call("GET", "/jobs");
  return new Map((jobs as any[]).filter(x => String(x.title).startsWith("chequebook-tick-")).map(x => [x.title, x]));
}

const cmd = process.argv[2] ?? "status";
const have = await existing();
if (cmd === "setup") {
  for (const j of JOBS) {
    const cur = have.get(title(j));
    if (cur) { await call("PATCH", `/jobs/${cur.jobId}`, { job: jobBody(j) }); console.log(`updated ${title(j)} (#${cur.jobId})`); }
    else { const { jobId } = await call("PUT", "/jobs", { job: jobBody(j) }); console.log(`created ${title(j)} (#${jobId})`); await sleep(1_500); }
  }
} else if (cmd === "pause" || cmd === "resume") {
  for (const [t, x] of have) { await call("PATCH", `/jobs/${x.jobId}`, { job: { enabled: cmd === "resume" } }); console.log(`${cmd}d ${t}`); }
} else {
  for (const j of JOBS) {
    const x = have.get(title(j));
    if (!x) { console.log(`${title(j)}: missing`); continue; }
    console.log(`${title(j)} #${x.jobId}: enabled=${x.enabled} last=${STATUS[x.lastStatus] ?? x.lastStatus} ${x.lastDuration ?? "-"}ms at ${x.lastExecution ? new Date(x.lastExecution * 1000).toISOString() : "-"} next=${x.nextExecution ? new Date(x.nextExecution * 1000).toISOString() : "-"} url=${x.url}`);
  }
}
