# Architecture

Chequebook is three things:
- **contracts on QDay Aevum** (chain 44005)
- **a stateless API on Vercel** with a Neon Postgres mirror
- **one-minute ticks** fired by cron-job.org

It holds no state in memory anywhere; Postgres and the chain are the only state.

```mermaid
flowchart LR
  subgraph Browser
    FE["Frontend (separate session)"]
    KC["ML-DSA-65 key card<br/>(IndexedDB, never sent)"]
    W["Payer / admin wallet (ECDSA)"]
  end
  subgraph Vercel["Vercel (Hobby): one Node 22 function"]
    API["NestJS API /v1/*<br/>plans · chequebooks · SIWE · PQ actions · receipts · CSV · drill"]
    TICK["/v1/tick/{index,relay,txtrack,webhooks}<br/>Bearer TICK_SECRET"]
    NW["Northwind demo site<br/>/v1/demo-merchant/*"]
  end
  CRON["cron-job.org<br/>4 jobs, every 60 s"] -->|POST + Bearer| TICK
  DB[("Neon Postgres<br/>mirror + queues + leases<br/>+ advisory-lock nonces")]
  subgraph Aevum["QDay Aevum (Shanghai EVM)"]
    REG["ChequeRegistry<br/>0x2eaa…4aff"]
    AD["MLDSA65VerifierAdapter<br/>0xC16A…3259"]
    V["eth-act ML-DSA-65 verifier v3<br/>0x3066…9919"]
    T["tUSD8 (FiatToken v2.2, EIP-3009)<br/>0x4565…3483"]
  end
  FE --> API
  KC -. "signs PQ digests" .-> FE
  W -. "signs cheques / SIWE" .-> FE
  API <--> DB
  TICK <--> DB
  API -- "relayer txs (PQ actions)" --> REG
  TICK -- "tryCash / cancel / activatePayout" --> REG
  TICK -- "getLogs ≤ 900 blocks" --> REG
  TICK -- "signed webhooks" --> NW
  REG --> AD --> V
  REG -- "receiveWithAuthorization → transfer(payout)" --> T
```

## On-chain
| Contract | Role |
|---|---|
| `ChequeRegistry` | Merchants, each with a **payout route sealed by ML-DSA-65**; plans; cheques cashed through `tryCash` (tUSD8 `receiveWithAuthorization` → forwarded to the sealed payout in the **same tx**); on-chain bounce records; gasless cancel. Ends every tx holding 0 tUSD8 |
| `MLDSA65VerifierAdapter` | `IPQVerifier` over the deployed eth-act/ml-dsa-fv v3 verifier: `staticcall(pk ‖ sig ‖ digest)` and require the word `1` |
| ML-DSA-65 verifier (third party) | FIPS 204 `ML-DSA.Verify` with an empty context. About 3.7M gas per verify |
| tUSD8 | FiatToken v2.2 with EIP-3009. Its EIP-712 domain is `("tUSD8", "2", 44005, token)` |

A cheque is a signed `ReceiveWithAuthorization` naming the registry as `to`, so **only the registry can cash it**:
- `nonce = keccak256(abi.encode(planId, payer, startTime, i))`
- `validAfter = startTime + i·interval`
- `validBefore = validAfter + cashWindow`

## Off-chain
| Piece | Where | Notes |
|---|---|---|
| `@chequebook/shared` | `packages/shared` | Typed data, nonces, PQ digests, ML-DSA helpers, ABIs, addresses, Zod schemas. Used by the frontend **and** the backend; tested for parity against Solidity |
| `@chequebook/jobs` | `packages/jobs` | Prisma client, the relayer (advisory-lock nonces), indexer, relay, txtrack, webhooks, DNS, SSRF guard, AES-GCM. No timers and no module-level mutable state |
| API | `apps/api` | NestJS 12 bundled by esbuild into `dist/vercel.mjs` and served by `api/index.mjs`. Zod validation and OpenAPI at `/v1/docs` |
| Database | Neon (prod), local Postgres (dev) | The chain is the source of truth. The DB mirrors it and holds queues, leases, rate limits and delivery logs |
| Ticks | cron-job.org → `/v1/tick/*` | Bounded (20 s), idempotent passes, safe to run concurrently |

## Concurrency model
- **Relayer nonce.**
  - Every transaction goes through `sendRelayerTx`, which takes `pg_advisory_xact_lock(hashtext('relayer:'||address))`.
  - The nonce is `max(db.nextNonce, chain pending)`. The tx is signed, the `RelayerTx` row and the caller's own changes are inserted, then it broadcasts and commits.
  - If the broadcast fails, everything rolls back, so the nonce isn't used.
  - A `dedupe` check under the same lock refuses a second pending tx with the same kind and ref.
- **Work claiming.** Due work is claimed with `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED) RETURNING`, which sets a lease (`nextAttemptAt`). Overlapping ticks never take the same row, and a pass that dies leaves the lease to expire.
- **Indexer.** It reads ≤ 900-block chunks over the network, then applies them under `pg_try_advisory_xact_lock` with a cursor check. In one DB transaction it writes the `ChainEvent` upserts, the mirror updates, the webhook enqueues and the cursor.
- **Webhooks.** Deliveries are leased rows, so delivery is at-least-once, and the payload is stored at enqueue so every attempt sends the same body.

## Free-tier limits
| Service | Plan | Where the limit bites |
|---|---|---|
| Vercel | Hobby | About 6 function invocations a minute (4 ticks plus traffic), well within quota. Hobby is for non-commercial use. Built-in cron is daily only, hence cron-job.org |
| Neon | Free | Ticks every minute keep compute awake around the clock, which uses roughly 2 weeks of the free compute budget. Pause between sessions with `make cron-pause` / `make cron-resume` |
| cron-job.org | Free | 1-minute granularity. The REST API allows 100 requests a day (`make cron-status` uses one) |
| Aevum | Testnet | About 1 gwei gas price. A PQ action costs about 0.004 tQDAY |
