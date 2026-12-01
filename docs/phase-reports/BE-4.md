# Phase Report: BE-4 Ticks + webhooks

**Result:** exit criteria met on the deployed stack (Vercel + Neon + cron-job.org + Aevum).

| Exit criterion | Evidence |
|---|---|
| `make demo-all` steps 3–6 run hands-off on the deployed stack | `scripts/demo-flow.ts` ran end to end in 13 minutes with **no nudges**. Only the cron-job.org ticks cashed, bounced, retried, cancelled and activated. Result: `deployments/aevum-44005/demo-flow.json` |
| Receiver shows verified webhooks for cashed / bounced / cancelled / route events | The Northwind site verified **`cheque.cashed`, `cheque.bounced`, `cheque.cancelled`, `route.change_scheduled`, `route.change_cancelled`, `route.changed`**, plus `ping`. Each passed HMAC and the ±5 min check, and duplicates were ignored. It showed "plan active until 12:52:35Z" and a route notice |
| `/v1/health` shows all ticks fresh | `status: ok`, `staleTicks: []`, indexer lag about 30 blocks (about one tick) |
| Concurrency tests | Overlapping ticks, and passes killed before or after broadcast. All pass (below) |

## Demo run on Aevum (book `cmx4ovevj000c08l5edjqr9cs`, plan 1 "Starter": 0.5 tUSD8 / 2 min × 3)
| §12 step | What happened (only cron ticks act) | Tx | Gas |
|---|---|---|---|
| 3 write-cheques | A payer holding exactly 0.5 tUSD8 signed 3 cheques, stored via the API. It also signed a gasless CancelAuthorization for #3 | n/a | n/a |
| 6 cancel-3 | The relay tick sent `registry.cancel` → `CANCELLED` | [`0xf0b0de78…a345`](https://explorer-test.qday.info/tx/0xf0b0de78250a358dea526b3e034eb8420608ed5e132a7d076fae0477401da345) | 78,284 |
| 4 cash-1 | The relay tick sent `tryCash` on cheque #1's date → `CASHED` | [`0xc5ee665b…04e6`](https://explorer-test.qday.info/tx/0xc5ee665b28293e2f657167d3ec4f00f4b45eaf340fd6c94eb8c1fa458a5804e6) | 134,361 |
| 5 bounce-2 | The wallet was empty → `ChequeBounced` recorded on-chain (bounceCount 1) | [`0xc1f5d778…a090`](https://explorer-test.qday.info/tx/0xc1f5d778301f82c2525d16103c8ed43cb5dcc5cf6e077d9f1cbe7c735a23a090) | 127,612 |
| 5 retry-2 | The payer topped up; the next tick after the 60 s demo backoff → `CASHED` | [`0xdb8de11a…a6a1`](https://explorer-test.qday.info/tx/0xdb8de11ae1f1d8f2ea50d09856385c8117164ca27b990221004a9c6344d5a6a1) | 117,261 |
| route | PQ schedule (ML-DSA-65 verified on-chain), relayed by the API | [`0xa7c99ed4…97f6`](https://explorer-test.qday.info/tx/0xa7c99ed4eaf9f1e404c8d6603a1b0397e579b04596f98f12f5224775bd3497f6) | 3,904,783 |
| route | PQ cancel during the delay | [`0x8054f939…09c5`](https://explorer-test.qday.info/tx/0x8054f939a043e2b79009b8d5afa9c424f035111d1fe8378e575ccdc5aab809c5) | 3,880,526 |
| route | PQ schedule again | [`0x514eacd7…a7b5`](https://explorer-test.qday.info/tx/0x514eacd78c0de3d44f30aeb17ba83bfb45904db968640e2872d6d2245529a7b5) | 3,903,475 |
| route | **`activatePayout` sent by the relay tick after 120 s** → `route.changed` | [`0x1b8f13cf…27d5`](https://explorer-test.qday.info/tx/0x1b8f13cf308271e7f500c445a12cfefe214f3630409cce1259f36dafc79f27d5) | 28,902 |

Northwind's payout is back at its original address `0x8c1e…7b93`. Each run alternates between its two payout keys, and recycles the demo tUSD8 to the treasury at the start.

## Built
| Path | What |
|---|---|
| `packages/jobs/src/indexer.ts` | Registry events plus tUSD8 `AuthorizationCanceled` for our nonces, in (block, logIndex) order. Each status change enqueues its webhook **in the same DB transaction**, and only on a real change, so a registry cancel (which emits two events) produces one `cheque.cancelled` |
| `packages/jobs/src/relay.ts` | Described below |
| `packages/jobs/src/txtrack.ts` | Mined → `MINED_OK`/`MINED_REVERT`. A reverted cash or cancel goes back for a retry. With no receipt after 120 s, the same nonce is re-sent at +25% gas price (calldata is stored on `RelayerTx`), or the row is marked `REPLACED` if that nonce was already used |
| `packages/jobs/src/webhooks.ts` | §9 payloads, stored at enqueue so every attempt sends the same body. Signature `v1=HMAC_SHA256(secret, ts + "." + body)`, 8 s timeout, at most 6 in parallel, 60 s lease (at-least-once), retries at 30 s / 2 m / 10 m / 30 m / 2 h / 6 h. The SSRF check runs again before every POST. Also contains `verifyWebhook` for receivers |
| `packages/jobs/src/ticks.ts` | `runTick(job)`. Records `JobRun` for `/health` and never throws, so cron only alerts on real outages |
| `packages/jobs/src/relayer.ts` | Adds `dedupe`, described below. Stores to/data/value/gas, and has test-only fault hooks |
| `apps/api` | Routes, described below |
| `scripts/cron-jobs.ts` | `make cron-setup / cron-status / cron-pause / cron-resume`: the cron-job.org REST API, idempotent by job title. `TICK_SECRET` is read from `.env` and never printed |
| `scripts/demo-flow.ts` | `make demo-all` |
| Schema | `WebhookDelivery.type/payload`, `RelayerTx.to/data/value/gas`, `DemoReceiver`, `DemoReceiverEvent` (migration `ticks_webhooks_receiver`) |

### What one relay tick does
1. **Expiry** → `EXPIRED`, with a `cheque.expired` webhook.
2. **Cancel** → `registry.cancel`.
3. **Route** → `activatePayout`.
4. **Cash** → `tryCash`. The registry's revert tells us what to do: `NotDue` → retry later, `Expired` → expire, `ChequeUsed` → leave it to the indexer.

Each item is claimed with one atomic `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED) RETURNING` that sets a lease. Every send is simulated first, with gas set to the simulation × 1.2.

### Relayer `dedupe`
Inside the advisory-locked transaction, `sendRelayerTx` refuses to send if a `PENDING` tx with the same kind and ref already exists. Since every send holds the same lock, two sends can't race past that check.

### New API routes
- `POST /v1/tick/{index,relay,txtrack,webhooks,all}`: Bearer `TICK_SECRET` (constant-time compare); 200 even when idle.
- Northwind site `/v1/demo-merchant/{config,webhook,status}`:
  - it keeps its own secret, set by its admin
  - it verifies the HMAC over the raw body and checks the timestamp
  - it ignores duplicate ids
  - it shows "plan active until" and route notices
- `POST /v1/demo/nudge`: one relay + index pass, rate-limited to 1 per 10 s globally.
- `POST /v1/merchants/me/webhook/test`: a signed ping sent inline.

### cron-job.org (live)
Four jobs run every minute (UTC), POST with the Bearer header, 30 s timeout, alert after 3 failures:

| Job | Id |
|---|---|
| `chequebook-tick-index` | #8984759 |
| `chequebook-tick-relay` | #8984760 |
| `chequebook-tick-txtrack` | #8984761 |
| `chequebook-tick-webhooks` | #8984762 |

Each tick takes about 0.7–1.3 s. Every job reported OK from its first run.

## Tests
`apps/api`: **24 passing** (15 from BE-3 plus 9 new). `packages/jobs`: 3 passing. All run on an Aevum fork with a throwaway database. The app listens on a real port, so webhooks go over HTTP to the in-app receiver.

- **Tick routes:** missing or wrong bearer → 401; unknown job → 404; an idle tick returns 200; `/health` shows the ticks fresh.
- **Webhook test:** a signed ping is verified; a forged signature is rejected with 401.
- **Lifecycle driven only by `/tick/all`:**
  - cash → cancel → bounce (on-chain, `attempts=1`) → no retry before the backoff → retry cashes it
  - the registry holds 0 tUSD8 throughout
  - every webhook is verified, and there is exactly one `cheque.cancelled`
- **Expiry:** a book whose windows pass untouched → 3 × `EXPIRED` and 3 × `cheque.expired`.
- **Route:** a PQ schedule → `route.change_scheduled` → after the delay, the tick auto-activates (exactly one `ACTIVATE` tx) → `route.changed`.
- **(a) Overlapping ticks:** 4 relay ticks in parallel over 6 due cheques → **6 cash txs, one per cheque**, relayer nonces with no reuse or gaps. 3 index ticks in parallel → no duplicate events. 3 webhook ticks in parallel → **one delivery per event**.
- **(b) Killed after broadcast, before commit:**
  - the database rolls back, while the tx is already on-chain
  - after the lease expires, the next pass simulates, gets `ChequeUsed`, and **does not send again**
  - the indexer marks the cheque cashed from the single `ChequeCashed`
  - the relayer nonce self-heals
- **(b) Killed before broadcast:** nothing is sent; a pass inside the lease skips the cheque; after the lease there is **exactly one** send, and the cheque is cashed.
- **(c) 100 parallel `sendRelayerTx`:** consecutive nonces (from BE-3).

## Bugs found and fixed in this phase
- **Stale chain head:** viem cached `getBlockNumber` for 4 s (`cacheTime`). The tests' frozen clock exposed it; in production it would have made each tick see a head up to 4 s old. The client now uses `cacheTime: 0`.
- **Demo-script race on the payout cancel:** waiting for the `route.change_scheduled` webhook (about two ticks) took longer than the 120 s route delay, so the relay tick **correctly** activated the change before the cancel. The script now cancels as soon as the schedule tx is mined.
- **Demo-script race on the bounce:** emptying the payer's wallet between ticks raced the relay tick. The payer now holds exactly one cheque's worth, so cheque #2 always bounces.
- **Demo-script network error:** one `ECONNRESET` in my local watcher. It now retries transient network errors.

## Balances after BE-4
- Treasury: 0.51 tQDAY, 0.99 tUSD8. Another 1.0 tUSD8 sits at Northwind's payout `0x8c1e…7b93`; the next `make demo-all` recycles it.
- Relayer: 0.275 tQDAY. One demo run costs it about 0.012 tQDAY, almost all from the 3 PQ verifications.
- Demo funder: 0.1 tQDAY, 3 tUSD8. Demo admin: 0.045 tQDAY.

## Notes / open issues
- **Neon free compute:** ticking every minute keeps Neon awake around the clock, at roughly 0.25 compute units × 24 h a day. Neon's free plan covers about 2 weeks of that, which is enough until the Dec 15 Demo Day. Pause the jobs between sessions to save it: `make cron-pause`, then `make cron-resume`.
- **cron-job.org API quota:** 100 requests a day. `make cron-status` uses one.
- **Bounce tx not exposed by the API:** the cheque view doesn't include the bounce tx hash (the demo script reads it from chain logs). I'd add `lastBounceTx` to the cheque view in BE-5 for receipts and PROOF.md.
- **BE-5 scope:** the drill endpoint, DNS attestor, CSV export, local docker-compose with the `ticker`, the full docs set and PROOF.md.
