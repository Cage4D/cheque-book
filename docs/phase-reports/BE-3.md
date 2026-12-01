# Phase Report: BE-3 DB + API on Vercel

**Result:** exit criteria met, on the deployed stack (Vercel + Neon + Aevum).

| Exit criterion | Evidence |
|---|---|
| Deployed to Vercel with Neon; `/v1/docs` up | **https://chequebook-api.vercel.app/v1/docs** (OpenAPI 3.1 at `/v1/openapi.json`, 24 paths) |
| A cheque book stores and validates on the deployed URL | `scripts/api-smoke.ts`: a 3-cheque book was stored (`cmx4mmoz9000008js3kjrvct3`), read back with matching nonces, and a duplicate was rejected `BOOK_EXISTS` |
| Bad signatures rejected | One forged cheque → the **whole book** is rejected `INVALID_SIGNATURE`. A forged ML-DSA-65 signature → `INVALID_PQ_SIGNATURE`, rejected before any gas is spent |
| A PQ payout change submitted via the API is mined | **Schedule** [`0xf476e4b4…8f72`](https://explorer-test.qday.info/tx/0xf476e4b40abe52d8add64e05e00e964e75c3a42d28b35a83001f3f57e4378f72) (3,903,859 gas) → **cancel** [`0x790b8828…9608`](https://explorer-test.qday.info/tx/0x790b882829dfb211cd26e6da1cae56359266766040cc98da5c055c1ac1029608) (3,881,870 gas). Both were sent by the deployed API's relayer. Northwind's payout is unchanged, and its `pqNonce` is now 3 |

## Built
| Path | What |
|---|---|
| `prisma/schema.prisma`, `prisma/migrations/*` | §6 models, plus `RelayerState`, `JobRun`, `RateLimit` (serverless), `FaucetClaim` and `MerchantDraft` (name + public key from prepare-register). Prisma 7, client generated into `packages/jobs/src/generated` (gitignored) |
| `packages/jobs` | `env` (Zod-validated), `db` (Prisma + `@prisma/adapter-pg`, one pool per instance), `chain`, `errors` |
| `packages/jobs/src/relayer.ts` | **`sendRelayerTx`**, the protocol from §8.2, described below |
| `packages/jobs/src/indexer.ts` | The registry-event pass of the BE-4 index tick, described below |
| `apps/api` | NestJS 12 (ESM). Explicit injection, no decorator metadata, so it works under esbuild, tsx, vitest and Vercel |
| `apps/api/api/index.mjs`, `vercel.json`, `build.mjs` | One esbuild bundle served by one Vercel function. `/v1/*` is rewritten to it; `maxDuration` is 60 s |
| `scripts/api-smoke.ts` | `make api-smoke`: the end-to-end check above, writing `deployments/aevum-44005/api-smoke.json` |

### How `sendRelayerTx` works
Every transaction the backend sends goes through this one function:
1. Take `pg_advisory_xact_lock` for the sending address.
2. Use the larger of the database's next nonce and the chain's pending nonce.
3. Sign the transaction.
4. Insert the `RelayerTx` row and the caller's own changes, in the same database transaction.
5. Broadcast, then commit.

If the broadcast fails, everything rolls back and the nonce isn't used.

### How the indexer pass works
- It reads registry events in 900-block chunks.
- Each chunk is applied under a try-lock and a cursor check, so two overlapping runs can't both apply it.
- Merchant and plan rows are kept as a mirror of the chain.
- Cheque statuses update from cashed, bounced and cancelled events.
- The ML-DSA public key is recovered from the register or rotate transaction's calldata.
- Until the BE-4 tick exists, the API calls this on demand when a lookup misses.

### Endpoints live in BE-3
- **Public:**
  - `GET /health`, `GET /config`
  - `GET /plans/:id`: on-demand catch-up from the chain, with the ML-DSA seal link
  - `GET /merchants/:id/public`
  - `GET /receipts/:tx/:logIndex`: rebuilt from the chain
  - `POST /merchants/pq/self-test`: checks a key and signature against the deployed adapter, which catches the BE-0 MCOPY risk
- **Cheques:**
  - `POST /chequebooks` runs the full §7.3 checks. ECDSA is checked locally; ERC-1271 is checked on-chain only when the payer is a contract. High-s and bad v are rejected; nonces are checked against `authorizationState`; a low balance gives a warning.
  - `GET /chequebooks/:id`, `GET /chequebooks?payer=`
  - `POST …/cheques/:i/cancel`: verifies the CancelAuthorization signature and sets the cheque to `CANCEL_REQUESTED`.
- **Auth:**
  - SIWE `nonce` / `verify` / `logout`. Nonces are single-use (10 min); `chainId` must be 44005, and the domain must be the frontend's or the API's.
  - The session is an httpOnly JWT cookie (12 h), `SameSite=None; Secure` on HTTPS.
- **Merchant** (`me`, `prepare-register`, `name`, `pq/prepare`, `payout-change`, `payout-change/cancel`, `pq/rotate`, `plans`, `chequebooks`, `deliveries`):
  - PQ actions verify ML-DSA-65 with noble off-chain, simulate, then relay without waiting for the receipt.
  - Only one PQ action per merchant can be in flight; a pending one is cleared on the spot if it has already been mined.
- **`PUT /merchants/me/webhook`:**
  - https only, and the host must not resolve to a private address (SSRF guard)
  - the secret (`whsec_…`) is returned once and stored AES-256-GCM encrypted
- **Demo:** `POST /demo/faucet` sends 0.6 tUSD8 + 0.01 tQDAY, once per address. The claim row is written in the same database transaction as the first send.
- **Every route:**
  - Zod-validated
  - errors are `{ error: { code, message } }`
  - amounts are strings with a `display` twin
  - addresses are lowercase
  - rate-limited from Postgres: 60/min/IP by default, tighter buckets for auth, faucet and self-test

## Tests
- **`packages/jobs` (3 tests, local anvil + a throwaway Postgres DB):**
  - **100 concurrent `sendRelayerTx` calls get nonces exactly 0…99** and all are mined
  - a rejected broadcast leaves no row and doesn't consume its nonce
  - it self-heals when the chain is ahead of the database
- **`apps/api` (15 tests, supertest on an anvil fork of Aevum with the real registry, tUSD8 and verifier):**
  - config, OpenAPI and docs
  - plan catch-up, including public-key recovery
  - the §7.3 checks: a forged cheque, tampered terms, high-s, bad v, a wrong cheque set, a bad startTime, a duplicate book, the low-balance warning
  - cancel: valid, bad signature, repeated
  - SIWE: unauthenticated, wrong chain, foreign domain, replayed nonce, wrong signer
  - **a real ML-DSA-65 schedule and cancel mined through the relayer (over 3M gas each)**, with a forged PQ signature and a replay of the consumed nonce rejected before any gas
  - `NOT_MERCHANT`, prepare-register digest parity, and the self-test against the real verifier
  - webhook SSRF: http, 10/8 and 127/8 targets are refused
  - the faucet's once-per-address rule
  - rate limits per bucket and IP
- **Test isolation:** each run creates `chequebook_t_<random>`, applies migrations with `prisma migrate deploy`, and drops only that database. Prisma refuses `migrate reset` when an AI agent runs it unless the user explicitly consents, so I used per-run databases instead.
- **CI:** a new `backend` job runs both suites with a Postgres service, anvil, and a fork of Aevum.

## Deployment
| Piece | Value |
|---|---|
| Vercel project | `chequebook-api` (team cage4ds-projects), Git-linked to `Cage4D/cheque-book`, root `apps/api`, Node 22.x; every push to `main` deploys to production |
| Production URL | https://chequebook-api.vercel.app/v1 |
| Database | Neon (free) via the Vercel Marketplace. It provides `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` |
| Migrations | Run in the **production** build step (`DIRECT_URL=$DATABASE_URL_UNPOOLED prisma migrate deploy`), never in preview builds or on cold start. Spec §11 is updated |
| Env vars | 17 variables, production only, with keys and secrets marked **sensitive**. They were pushed from `.env` with the Vercel CLI, so no secret appeared in chat |
| Live `/health` | `ok`; relayer has 0.292 tQDAY |

### Balances after BE-3
| Key | Balance |
|---|---|
| Treasury | 0.522 tQDAY, 1.99 tUSD8 |
| Relayer | 0.292 tQDAY |
| Attestor | 0.02 tQDAY |
| Demo funder | 0.1 tQDAY, 3 tUSD8 |
| Demo admin | 0.045 tQDAY |

## Notes / open issues
- **Not in BE-3** (later phases, as planned):
  - tick routes, txtrack, cash/cancel relaying and webhook delivery (BE-4); `webhook/test` also comes with the dispatcher
  - `/demo/nudge` (BE-4)
  - the drill, DNS verification and CSV export (BE-5)
- **Until the BE-4 `txtrack` tick exists**, relayer rows stay `PENDING` in the database. The PQ guard resolves its own rows on demand.
- **`FRONTEND_ORIGIN`** is `http://localhost:3000` until the frontend is deployed. Update the Vercel env var then, and multiple origins are allowed, comma-separated.
- **Bundle size:** the function bundle is 9.8 MB (Nest + Prisma + viem + noble). Cold start is about 1.5 s on the first `/health`.
- **Neon env vars apply to Preview too.** Preview builds don't migrate, and production-only secrets mean previews can't send transactions.
