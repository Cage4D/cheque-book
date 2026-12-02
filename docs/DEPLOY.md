# Deploy

Production is serverless:
- **Vercel** (Hobby): API and tick routes
- **Neon** (free, via the Vercel Marketplace): Postgres
- **cron-job.org** (free): the every-minute ticks

Contracts are on QDay Aevum testnet (44005). Work in WSL with Node 22 (`nvm use`), pnpm and Foundry.

## 0. Keys and funds
1. `cp .env.example .env` and fill it in. Generate keys with `cast wallet new`, and secrets with `openssl rand -hex 32`. Keep `.env` mode 600 and back it up, along with `.secrets/`.
2. Claim the faucet once (Discord `/faucet` or faucet.qday.info) to the **deployer/treasury** key: 1 tQDAY + 5 tUSD8.
3. Fund the other keys by transfer from the treasury:

   | Key | Amount |
   |---|---|
   | relayer | 0.3 tQDAY |
   | attestor | 0.02 tQDAY |
   | demo funder | 0.1 tQDAY + 3 tUSD8 |
   | demo admin | 0.05 tQDAY (`make seed-demo` tops it up) |

## 1. Contracts
```bash
make test && make check-opcodes
make deploy-aevum        # adapter → registry (ROUTE_DELAY=120 for the demo) → lockVerifier()
make verify              # reproduce from standard-JSON with solc; writes deployments/aevum-44005/VERIFY.md
make sync-addresses      # writes packages/shared/src/{deployments,abis}.ts
make seed-demo           # Northwind Hosting: ML-DSA key card in .secrets/, register, plan "Starter"
```

## 2. Vercel project and Neon
1. Create a Vercel project from the GitHub repo with **Root Directory `apps/api`**. `apps/api/vercel.json` sets the install and build commands and `maxDuration` 60, and rewrites `/v1/*` to the function. Node 22 is pinned by `apps/api/package.json`.
2. In the project, open **Storage → Create Database → Neon (free)**, choose region **iad1**, connect it to **Production**, and keep the default prefix. This adds `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED`.
3. Set the production env vars from `.env` with the CLI, so values never leave your shell:
   ```bash
   cd apps/api && vercel link --project chequebook-api
   for k in RPC_URL CHAIN_ID CONFIRMATIONS LOG_CHUNK DEMO_MODE FRONTEND_ORIGIN TICK_BUDGET_MS PG_POOL_MAX RATE_LIMIT_PER_MIN; do printf %s "${!k}" | vercel env add $k production; done
   for k in RELAYER_PRIVATE_KEY ATTESTOR_PRIVATE_KEY DEMO_ADMIN_PRIVATE_KEY DEMO_FUNDER_PRIVATE_KEY WEBHOOK_SECRET_KEY JWT_SECRET TICK_SECRET; do printf %s "${!k}" | vercel env add $k production --sensitive; done
   ```
   (Run it after `set -a; . ../../.env; set +a`.) Also set `ENABLE_EXPERIMENTAL_COREPACK=1`, so the pinned pnpm is used.
4. Push to `main`. Production builds run `prisma migrate deploy` with `DATABASE_URL_UNPOOLED`; preview builds never migrate. Check `https://<app>.vercel.app/v1/health`.

## 3. Ticks (cron-job.org)
1. Create an API key at console.cron-job.org → Settings → API, and add `CRONJOB_API_KEY` to `.env`.
2. Run `make cron-setup`. It creates four jobs (index, relay, txtrack, webhooks) that `POST /v1/tick/<job>` every minute with `Authorization: Bearer $TICK_SECRET`, a 30 s timeout, and failure alerts. It's idempotent.
3. Run `make cron-status`. Within 2 minutes, `/v1/health` should show all four ticks fresh.
4. Between sessions, `make cron-pause` / `make cron-resume` let Neon suspend and save its free compute.

## 4. Demo data and proof
```bash
make demo-all            # §12 steps 3–6 + route events, hands-off (~13 min); writes deployments/aevum-44005/demo-flow.json
make drill               # Q-Day drill on the live API (2 mined reverts); writes deployments/aevum-44005/drill.json
make proof               # regenerates docs/PROOF.md from deployments/aevum-44005/*.json
```

## Local development (no Docker)
```bash
make dev                 # project-local Postgres (:5433) + API (:4000) + a ticker POSTing /v1/tick/all every 60 s
make test-backend        # jobs + API tests (Aevum fork via anvil, throwaway DB per run)
```
`.env` holds real testnet keys, so local ticks send real Aevum txs, but only for books in **your local** database.

## Current deployment
| Item | Value |
|---|---|
| API | https://chequebook-api.vercel.app/v1 (docs: `/v1/docs`) |
| Registry | `0x2eaa68A154b7C8535012B678fd863921b0C84aff` |
| Adapter | `0xC16Ad6ec8EC9705F552035C5d2f73F212EdC3259` |
| Vercel | project `chequebook-api` (team cage4ds-projects), Node 22 |
| cron-job.org | jobs #8984759–#8984762 |
