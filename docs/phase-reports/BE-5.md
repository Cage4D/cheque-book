# Phase Report: BE-5 Drill, DNS, CSV, hardening, local dev, docs

**Result:** exit criteria met, except **one item that needs you**: a live DNS badge needs a domain whose DNS you control. That item is built and tested, but not live.

| Exit criterion | Status |
|---|---|
| Local dev works from a clean clone | ✅ `make dev` (no Docker), verified from a fresh `git clone`: migrations, then the API, then the ticker running `/tick/all` OK every round |
| The production URL serves the full judge path (backend side) | ✅ Every endpoint the judge path needs is live at https://chequebook-api.vercel.app/v1. The frontend itself is a separate session |
| PROOF.md has every tx | ✅ [docs/PROOF.md](../PROOF.md): **23 transactions**, every §12 step (register → activate-payout, including both drill reverts). Status and gas are read back from the chain by `make proof` |
| Backend handed to the frontend session | ✅ [docs/API.md](../API.md): base URL, auth flow, every route, shared-package usage, timing, error codes |
| DNS badge live | ⏳ Needs a domain you control (see "Open"). Your Vercel account has no domains, and I won't attest a domain without a real TXT record |

## Changes from the plan
- **Docker dropped:** you asked why Docker was still around, given production is serverless. Nothing needs a container, so `docker-compose.yml` was never added. `make dev` (`scripts/dev.sh`) gives the same local stack: project-local Postgres, the API, and a ticker doing cron-job.org's job. Spec §3, §11 and the BE-5 row are updated.
- **Bug fixed: wrong Vercel region.** The function ran in **fra1** while Neon is in **iad1**, so every DB query crossed the Atlantic. Ticks took 6–24 s, and one index pass in 50 minutes hit the RPC timeout (the next tick caught up). `vercel.json` now pins `regions: ["iad1"]`. A full `/tick/all` now takes **0.6–2 s**. The per-RPC timeout is now 15 s.

## Built
| Path | What |
|---|---|
| `POST /v1/demo/drill` | Described below |
| `POST /v1/merchants/me/domain` and `/domain/verify` | The domain → TXT record `_chequebook.<domain> = chequebook-verify=<admin>` → DNS check (chunks joined) → the **attestor key** sends `setDomain(id, keccak256(domain))`. The indexer only sets `domainVerified` while the attested hash matches the merchant's **current** domain, so changing the domain drops the badge |
| `GET /v1/merchants/me/events.csv` | Cashed / bounced / cancelled / route / key-rotated / domain events, with RFC-4180 escaping. Cancelled events are now tagged with plan and merchant at index time |
| Cheque views | `lastBounceTx` / `lastBounceTxUrl` |
| `packages/jobs/src/dns.ts` | Normalizing, record check, `dnsHooks` for tests |
| `scripts/drill.ts` · `proof.ts` · `verify-domain.ts` · `dev.sh` | `make drill` · `make proof` · `make verify-domain DOMAIN=…` · `make dev` |
| Docs | `README.md`, `docs/ARCHITECTURE.md` (mermaid diagram, concurrency model, free-tier limits), `WORKFLOWS.md`, `SECURITY.md` (threat model incl. `TICK_SECRET`, gas, honest limits, MCOPY note), `WEBHOOKS.md` (15-line verifier), `DEPLOY.md`, `API.md` (handoff), `PROOF.md`, updated `NOTICE` |

### How the drill works
- **Attacker:** the demo merchant's everyday ECDSA key, the "stolen" one.
- **Attack A:** a forged ML-DSA signature.
- **Attack B:** a replay of the merchant's latest real PQ-signed `schedulePayoutChange`.
- **Mechanics:** it simulates first to report the exact registry error. Both are sent with explicit gas, so the reverts are **mined**. It refuses to send anything that would succeed.
- **Limits:** 1 per 30 s per IP, and 20 per hour in total.

## Live drill (Aevum)
| Attack | Tx | Gas | Result |
|---|---|---|---|
| Forged ML-DSA-65 signature, sent by the stolen admin key | [`0x43e2aacd…3e4b`](https://explorer-test.qday.info/tx/0x43e2aacd3d10b644ffbd802e02371339f39ce8f9bb5855084386d6e7fb653e4b) | 3,876,763 | ⛔ mined revert `BadPQSignature` |
| Replay of a real, deadline-valid PQ signature whose nonce is spent | [`0xe2fe616a…4f56`](https://explorer-test.qday.info/tx/0xe2fe616a15df8bfaac76c4a69cc76462a708d1dcfa2037e3b1b8484086374f56) | 3,877,379 | ⛔ mined revert `BadPQSignature` |

The payout was unchanged.

The replayed signature is a specimen that `make drill` creates first:
- It's a real PQ-signed change to Northwind's *current* payout, signed with a 23 h deadline: [`0xceeaf96c…`](https://explorer-test.qday.info/tx/0xceeaf96ce660d6b1660a4dca9b097a136d407fc21d8971416bd609b0b053a399).
- It's cancelled right away, so its nonce is spent.

That way the replay fails on the nonce (`BadPQSignature`) rather than on an expired deadline.

## Tests
`apps/api` has **27 passing**, run twice back to back (15 BE-3, 9 BE-4, 3 new). `packages/jobs` has 3 passing.
- **DNS:** `NO_DOMAIN`; an invalid hostname is rejected; a missing record or a wrong value gives `DNS_RECORD_NOT_FOUND`; a correct record split into chunks → `setDomain` sent by the attestor key → `domainVerified: true` via the indexer → changing the domain drops the badge.
- **Drill:** a real schedule and cancel first, then both attacks are mined reverts with `BadPQSignature`. Each uses more than 3M gas, so the verify really ran. The sender is the "stolen" key, the replay targets the real tx, the payout is unchanged, and a second call gets 429.
- **CSV and bounce link:** after a cash and a bounce, the cheque shows `lastBounceTx`. The CSV header is exact, the rows include cashed / bounced / route / domain events, amounts display as `0.50`, and a request without a session gets 401.
- **Two test fixes:**
  - **Indexer start point:** tests now start the indexer at the fork head. A day of chain history had made the bounded catch-up miss newly created test merchants; production isn't affected.
  - **Payer balance:** the kill tests' payer balance is isolated, because other tests' books were draining it.

## Balances
| Key | Balance |
|---|---|
| Treasury | 0.41 tQDAY, 0.99 tUSD8 (plus 1.0 tUSD8 at Northwind's payout, recycled by `make demo-all`) |
| Relayer | 0.267 tQDAY |
| Demo admin | 0.137 tQDAY (about 17 more drills) |
| Demo funder | 0.1 tQDAY, 3 tUSD8 |
| Attestor | 0.02 tQDAY |

## Open
- **DNS badge (needs you):** publish `TXT _chequebook.<sub>.<your-domain> = "chequebook-verify=0x9b72836534b6852b24680a756418ac6557dddea7"`, then run `make verify-domain DOMAIN=<sub>.<your-domain>` and `make proof`. Alternatively, add a domain to Vercel DNS and I can create the record through the connector.
- **`FRONTEND_ORIGIN`** is still `http://localhost:3000`. Set it to the deployed frontend URL in the Vercel env, then redeploy.
- **Neon free compute:** pause the cron jobs between sessions (`make cron-pause` / `make cron-resume`).
- **Spec §14 open questions** (Discord) are still unanswered.
