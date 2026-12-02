# Chequebook — BACKEND spec (contracts · shared package · API · worker)

> Companion to `aevum-chequebook-spec.md` (product spec). This file covers **only the backend**. The frontend is built in a separate session against the API and shared package defined here (§7, §5).
>
> **Builder:** Cage4D (solo) · Dev env: **WSL (Ubuntu)**; keep all project files on the WSL filesystem · Target: QDay Aevum testnet (chain 44005)
>
> **Deploy target (rev. 2026-12-01, after BE-1):** serverless on **Vercel (free/Hobby)**. The API runs as Vercel functions, the database is **Neon Postgres**, and the "worker" is a set of **idempotent tick endpoints** that **cron-job.org** calls every minute. There is **no in-memory state**: relayer nonces are serialised with a **Postgres advisory lock**. Local dev is `make dev` (no Docker; rev. BE-5). This revision changes §1, §3, §6–§11 and the BE-3/BE-4/BE-5 rows of §13.
>
> **Build in phases (§13).** Complete one phase at a time. At the end of each phase, **stop**, post a Phase Report, and wait for the builder to reply **"proceed"**. Never start a later phase early. If anything in this spec turns out to be wrong on the real chain (ABI, encoding, token behaviour), **stop and report** rather than improvising.

---

## 1. What the backend must deliver

1. **`ChequeRegistry` contract** on Aevum: PQ-sealed merchant payout routes (ML-DSA-65 verified on-chain), plans, cheque cashing via tUSD8 `receiveWithAuthorization` with pass-through to the sealed payout, on-chain bounce records, gasless cancel. It **never ends a transaction holding tUSD8**.
2. **`@chequebook/shared` package:** EIP-712 typed data, nonce derivation, PQ digest builder, ML-DSA-65 helpers, ABIs, addresses, Zod schemas. The frontend and backend use the *same* code.
3. **REST API (NestJS on Vercel functions):** plan links, cheque book submission and validation, cancel, receipts, merchant auth (SIWE), PQ action preparation and submission, webhooks config, CSV, drill, health.
4. **Worker as tick endpoints (same Vercel deployment, `packages/jobs`):** each tick is a stateless, idempotent HTTP call that cron-job.org makes every minute (§8).
   - indexer: HTTPS polling, ≤1,000-block chunks
   - relayer: cash due cheques, retry bounces, activate payout changes, track and replace txs
   - webhook dispatcher: HMAC signing, retries
   - DNS attestor: runs inside the `/merchants/me/domain/verify` request
5. **Demo merchant receiver** ("Northwind Hosting"): verifies webhooks and exposes status for the split-screen demo.
6. **Scripts and proof:** deploy, verify script (explorer verification is broken), and a script per demo event that prints tx hashes for the README.

**Not in the backend:** UI and browser key storage. The browser generates and stores the ML-DSA key card; **the server never sees a PQ private key**.

---

## 2. Chain facts and hard rules (backend-relevant)

| Fact / rule | Consequence |
|---|---|
| Chain 44005 · RPC `https://rpc-test.qday.info` (HTTPS only, **no WebSocket**) · explorer `https://explorer-test.qday.info` | viem `http()` transport only; poll everything |
| **Shanghai EVM** (no MCOPY / TSTORE / TLOAD / blobs) | `evm_version = "shanghai"`; no OpenZeppelin `*Transient`; CI step checks the bytecode for forbidden opcodes |
| Send **legacy (type 0)** txs | `forge script --legacy`; viem `type: "legacy"` |
| `eth_getLogs` fails over >1,000 blocks | indexer chunks ≤ 1,000 (use 900) |
| Gas ~1 gwei; tQDAY from Discord `/faucet` (1 tQDAY + 5 tUSD8, once) and `faucet.qday.info` | ML-DSA verification ≈ 3.7M gas, so a PQ action costs ≈ 0.004 tQDAY; keep the relayer funded |
| Explorer source verification is broken | ship `make verify` (standard-JSON + bytecode-hash comparison) |
| tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483`: 6 dp, EIP-2612, EIP-3009; EIP-712 domain name **"tUSD8"**, version **"2"** | used for all cheque signatures |
| ML-DSA-65 verifier deployed at `0x3066c6fff86d50FcEC743A6CD9f363e710919919` (eth-act/ml-dsa-fv v3, per another entry) | **ABI and message encoding confirmed in P0** before anything depends on them |
| All activity on Aevum; repo MIT; `NOTICE` credits eth-act/ml-dsa-fv, @noble/post-quantum, the starter kit if reused | — |
| Submission needs addresses + explorer links, deployed commit, tx hashes, video or live URL | §12 scripts produce these |

---

## 3. Repo layout (pnpm workspace)

```
chequebook/
├─ contracts/                 Foundry (shanghai)
│  ├─ src/ChequeRegistry.sol
│  ├─ src/interfaces/{IERC3009.sol, IPQVerifier.sol}
│  ├─ src/pq/MLDSA65VerifierAdapter.sol
│  ├─ test/ (unit, fuzz, invariant, fork)
│  ├─ script/ (Deploy.s.sol, Demo*.s.sol)
│  └─ foundry.toml
├─ packages/shared/           TypeScript: typed data, digests, ABIs, addresses, zod (also used by the frontend)
├─ packages/jobs/             tick jobs (indexer, relayer, tx tracker, webhooks, expiry), relayer nonce lock,
│                             chain + Prisma clients; no timers, no module-level mutable state
├─ apps/api/                  NestJS REST API + tick controller; Vercel entry `api/index.ts`, `vercel.json`
├─ prisma/schema.prisma       shared by api + jobs
├─ scripts/                   ts scripts: pq-spike, pq-vectors, demo flows, verify, check-opcodes
├─ scripts/dev.sh             LOCAL DEV ONLY (`make dev`, no Docker): Postgres + api + a ticker that POSTs /v1/tick/all every 60 s
├─ Makefile                   build, test, deploy-aevum, verify, demo-*
├─ NOTICE · LICENSE (MIT) · README.md · docs/
```

`apps/worker` (an empty BE-0 placeholder) is removed; its jobs live in `packages/jobs` and are exposed by the API's tick routes (§7.7).

**Tooling:** Node 22, pnpm, Foundry, Prisma (+ `@prisma/adapter-neon` on Vercel), Zod, viem, `@noble/post-quantum` (`ml_dsa65`). Postgres: **Neon** in production; Postgres 16 via compose locally.

---

## 4. Contracts

### 4.1 Interfaces
```solidity
interface IERC3009 {
    function receiveWithAuthorization(address from, address to, uint256 value,
        uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external;
    function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external;
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}

/// Thin adapter so ChequeRegistry never depends on the raw verifier ABI.
interface IPQVerifier {
    function verify(bytes calldata publicKey, bytes32 digest, bytes calldata signature) external view returns (bool);
    function scheme() external pure returns (bytes32); // keccak256("ML-DSA-65")
}
```
`MLDSA65VerifierAdapter` wraps the deployed verifier, using exactly the encoding P0 confirms (raw message vs. pre-hash, context string, public key format). If the deployed verifier can't be used, deploy our own copy of eth-act/ml-dsa-fv (MIT, credited) behind the same adapter.

### 4.2 Storage
```solidity
IERC20     public immutable token;      // tUSD8
IPQVerifier public pqVerifier;          // adapter
uint64     public immutable routeDelay; // 24h prod; 120s demo deployment
address    public attestor;             // DNS attestor (domain badges only; cannot move money)
address    public owner;                // can only set attestor / pqVerifier (see 4.6)

struct Merchant {
    address admin;          // everyday ECDSA wallet
    bytes32 pqKeyHash;      // keccak256(ML-DSA-65 public key, 1,952 bytes); key itself is passed in calldata
    address payout;         // sealed payout
    address pendingPayout;
    uint64  pendingAt;
    uint64  pqNonce;
    bytes32 domainHash;
}
struct Plan {
    uint256 merchantId; uint256 amount; uint64 interval; uint16 count; uint64 cashWindow; bool active;
}
mapping(uint256 => Merchant) public merchants;  // ids start at 1
mapping(uint256 => Plan)     public plans;
mapping(bytes32 => uint8)    public bounceCount; // by cheque nonce
uint256 public merchantCount; uint256 public planCount;
```

### 4.3 PQ digests (ML-DSA-65 signs these 32 bytes)
```
PQ_DOMAIN = keccak256("Chequebook/v1")
digest = keccak256(abi.encode(PQ_DOMAIN, block.chainid, address(this), action, merchantId, keccak256(params), pqNonce, deadline))
```

| action (bytes32) | params (abi.encode) | merchantId / nonce |
|---|---|---|
| `REGISTER` | `(admin, payout, pqKeyHash)` | 0 / 0 |
| `SCHEDULE_PAYOUT` | `(newPayout)` | id / current |
| `CANCEL_PAYOUT_CHANGE` | `()` | id / current |
| `ROTATE_KEY` | `(newPqKeyHash)` | id / current (signed by the old key **and** the new key) |

Each successful PQ action increments `pqNonce`; `deadline` must be ≥ `block.timestamp`.

### 4.4 Functions

| Function | Caller | Checks | Effect / event |
|---|---|---|---|
| `registerMerchant(bytes pqPublicKey, address payout, uint64 deadline, bytes pqSig)` | the admin wallet itself (`msg.sender` = admin) | payout ≠ 0; PQ sig over REGISTER | new id; `MerchantRegistered(id, admin, payout, pqKeyHash)` |
| `schedulePayoutChange(uint256 id, address newPayout, bytes pqPublicKey, uint64 deadline, bytes pqSig)` | **anyone** (relayer) | keccak(pk) == pqKeyHash; valid sig; deadline | `pendingPayout`, `pendingAt = now + routeDelay`; `RouteChangeScheduled(id, newPayout, pendingAt)` |
| `cancelPayoutChange(uint256 id, bytes pqPublicKey, uint64 deadline, bytes pqSig)` | anyone | as above | `RouteChangeCancelled(id)` |
| `activatePayout(uint256 id)` | anyone | pending ≠ 0 && now ≥ pendingAt | `RouteChanged(id, old, new)` |
| `rotatePQKey(uint256 id, bytes oldPk, bytes newPk, uint64 deadline, bytes sigOld, bytes sigNew)` | anyone | both sigs over ROTATE_KEY | `PQKeyRotated(id, oldHash, newHash)` |
| `createPlan(uint256 id, uint256 amount, uint64 interval, uint16 count, uint64 cashWindow, string name)` | merchant admin | amount > 0; 1 ≤ count ≤ 12; interval ≥ 60; cashWindow ≥ 60 | `PlanCreated(planId, id, amount, interval, count, cashWindow, name)` |
| `deactivatePlan(uint256 planId)` | merchant admin | — | `PlanDeactivated(planId)` |
| `tryCash(uint256 planId, address from, uint64 startTime, uint16 i, uint8 v, bytes32 r, bytes32 s)` | anyone (relayer) | plan active; `i < count`; derive `validAfter = startTime + i*interval`, `validBefore = validAfter + cashWindow`, `nonce = keccak256(abi.encode(planId, from, startTime, i))`; `now ≥ validAfter` else **revert `NotDue`**; `now < validBefore` else revert `Expired` | `try token.receiveWithAuthorization(from, this, amount, validAfter, validBefore, nonce, v, r, s)`: on success, `token.transfer(merchant.payout, amount)` → `ChequeCashed(planId, from, i, amount, payout, nonce)`; on catch, `bounceCount[nonce]++` → `ChequeBounced(planId, from, i, nonce, bounceCount, reasonHash)` (no revert) |
| `cancel(address from, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)` | anyone (relayer) | — | `token.cancelAuthorization(...)` (reverts propagate) → `ChequeCancelled(from, nonce)` |
| `setDomain(uint256 id, bytes32 domainHash)` | attestor | — | `DomainSet(id, domainHash)` |
| `setAttestor(address)` / `setPQVerifier(address)` | owner | `setPQVerifier` is **disabled after a one-time lock** (`lockVerifier()`), so the owner can't swap in a fake verifier mid-demo | events |

**Design notes:**
- `tryCash` never reverts on a balance shortfall; it records a bounce. It reverts for timing or plan errors (`NotDue`, `Expired`, `PlanInactive`, `BadIndex`) so those never look like bounces.
- An invalid signature or an already-used nonce **reverts** (`BadChequeSignature` / `ChequeUsed`, the on-chain pre-check added in BE-1) instead of bouncing. **The API still validates every cheque signature before storing it** (§7.3), and the relay tick simulates (`eth_call`) before sending.
- Reentrancy: tUSD8 is a plain FiatToken with no hooks; still use checks-effects-interactions and `nonReentrant` (non-transient implementation; Shanghai).

**Errors:** `NotAdmin, BadPQKey, BadPQSignature, PQDeadlinePassed, NoPendingChange, RouteDelayActive, PlanInactive, BadIndex, NotDue, Expired, ZeroAddress, VerifierLocked`.

### 4.5 Q-Day drill support
No special contract code is needed. The drill (worker endpoint, §7.6) uses the **demo merchant's admin ECDSA key** (testnet-only) to call `schedulePayoutChange` with a **forged ML-DSA signature** (→ `BadPQSignature`), then replays an **old valid PQ signature** (→ `BadPQSignature`, because the nonce changed). Both are sent with an explicit gas limit so the reverts are mined and visible on the explorer.

> This supersedes the product spec's `PQSealRequired` wording; update the frontend copy to use these error names.

### 4.6 Tests (Foundry)
- **Unit:** every function, both success and revert. The PQ path uses real ML-DSA-65 vectors generated by `scripts/pq-vectors.ts` (noble) and committed as JSON fixtures.
- **Fuzz:**
  - a cheque's `(planId, from, startTime, i)` tampered → token sig check fails → bounce (and the API layer rejects it first)
  - cross-plan replay fails
  - early cash → `NotDue`
- **Invariant:** `token.balanceOf(address(registry)) == 0` after every handler call; payout only changes via `activatePayout` after `routeDelay`.
- **Fork** (`anvil --fork-url https://rpc-test.qday.info --hardfork shanghai`): run against the real tUSD8 and the real verifier.
- **Gas report:** register, schedule, cash, bounce, cancel (numbers go in `docs/SECURITY.md`).
- **Coverage target:** ≥ 90% lines on `ChequeRegistry`.

---

## 5. `@chequebook/shared` (TypeScript, consumed by API, worker and frontend)

- `chains.ts`: `aevum` viem chain (id 44005, RPC, explorer, legacy tx default).
- `addresses.ts`: tUSD8, verifier, adapter, registry (filled from `contracts/broadcast` by `scripts/sync-addresses.ts`).
- `abis.ts`: generated from Foundry artifacts.
- `cheque.ts`:
  - `chequeNonce(planId, from, startTime, i)`
  - `chequeDates(plan, startTime, i)`
  - `receiveAuthTypedData({from, value, validAfter, validBefore, nonce})` with domain `{ name: "tUSD8", version: "2", chainId: 44005, verifyingContract: TUSD8 }`, primaryType `ReceiveWithAuthorization`, `to = REGISTRY`
  - `cancelAuthTypedData({authorizer, nonce})`
- `pq.ts`:
  - `pqDigest(action, merchantId, params, pqNonce, deadline)` (must match §4.3 byte for byte)
  - `mldsa65Keygen()`, `mldsa65Sign(secretKey, digest)` using the encoding confirmed in P0
  - `pqKeyHash(pk)`
- `schemas.ts`: Zod for every API request/response (§7) and webhook payload (§9).
- **Tests (vitest):** digests and nonces match Solidity, using vectors exported from Foundry tests (parity tests).

---

## 6. Database (Prisma, PostgreSQL)

```prisma
model Merchant {
  id            Int      @id            // on-chain merchantId
  admin         String   @unique        // lowercase address
  name          String
  payout        String
  pendingPayout String?
  pendingAt     DateTime?
  pqKeyHash     String
  pqPublicKey   Bytes                  // public only; needed by relayer for PQ actions
  domain        String?
  domainVerifiedAt DateTime?
  webhookUrl    String?
  webhookSecret String?                // encrypted at rest (AES-GCM, key from env)
  plans         Plan[]
  createdAt     DateTime @default(now())
}
model Plan {
  id Int @id                          // on-chain planId
  merchantId Int
  merchant Merchant @relation(fields: [merchantId], references: [id])
  name String; amount BigInt; interval Int; count Int; cashWindow Int; active Boolean
  books Chequebook[]
}
model Chequebook {
  id        String @id @default(cuid())
  planId    Int
  plan      Plan @relation(fields: [planId], references: [id])
  payer     String
  startTime BigInt
  cheques   Cheque[]
  createdAt DateTime @default(now())
  @@unique([planId, payer, startTime])
}
model Cheque {
  id String @id @default(cuid())
  bookId String
  book Chequebook @relation(fields: [bookId], references: [id])
  i Int; nonce String @unique; validAfter BigInt; validBefore BigInt
  v Int; r String; s String
  status ChequeStatus @default(UPCOMING)
  attempts Int @default(0)
  nextAttemptAt DateTime?
  cashTx String?; cancelTx String?
  cancelSig Json?                       // {v,r,s} when payer requests cancel
}
enum ChequeStatus { UPCOMING CASHING CASHED BOUNCED CANCEL_REQUESTED CANCELLED EXPIRED }
model ChainEvent {
  id String @id                         // `${txHash}:${logIndex}`
  blockNumber BigInt; txHash String; logIndex Int
  name String; args Json; merchantId Int?; planId Int?
  createdAt DateTime @default(now())
}
model WebhookDelivery {
  id String @id @default(cuid())
  merchantId Int; eventId String; url String
  attempt Int; status Int?; ok Boolean; error String?
  nextAttemptAt DateTime?; deliveredAt DateTime?
  @@unique([merchantId, eventId, attempt])
}
model RelayerTx {
  hash String @id; nonce Int; kind String; ref String
  status String                         // PENDING | MINED_OK | MINED_REVERT | REPLACED
  gasPrice BigInt; sentAt DateTime @default(now()); minedBlock BigInt?
}
model Cursor { key String @id; block BigInt }
model AuthNonce { nonce String @id; createdAt DateTime @default(now()) }

// Serverless additions (no in-memory state anywhere)
model RelayerState {                    // one row per relayer address; updated only under the advisory lock (§8.2)
  address   String @id
  nextNonce Int
  updatedAt DateTime @updatedAt
}
model JobRun {                          // last run of each tick, for /health and overlap diagnostics
  job String @id                        // index | relay | txtrack | webhooks | expiry
  lastStartedAt DateTime; lastFinishedAt DateTime?; lastOk Boolean; lastError String?; processed Int @default(0)
}
model RateLimit {                       // fixed-window counters (replaces an in-memory limiter)
  key String @id                        // `${route}:${ip}:${windowStart}`
  count Int; expiresAt DateTime
}
```

`Cheque.status` gains no new values. `CASHING` now means "a relayer tx is in flight" (set in the same DB transaction that records the `RelayerTx`), and the tx tracker moves it on.

---

## 7. REST API (NestJS, prefix `/v1`, JSON, Zod-validated, OpenAPI at `/v1/docs`)

### 7.1 Conventions
- Addresses lowercase on output.
- Amounts as **strings** in base units, plus a `display` field (e.g. `"0.50"`).
- Errors: `{ error: { code, message } }` with stable codes (`INVALID_SIGNATURE`, `PLAN_INACTIVE`, …).
- CORS restricted to the frontend origin; rate limit 60 req/min/IP (drill: 1 per 30 s/IP). The limiter is **stored in Postgres** (`RateLimit`, a single upsert per request), not in memory. IP comes from `x-forwarded-for` (set by Vercel). Expired rows are deleted by the `expiry` tick.
- Runtime: one Vercel function (`api/index.ts`) wraps the Nest app. The app instance may be cached across warm invocations, but **nothing correctness-relevant may live in it** (no queues, timers, locks, counters or nonce caches).

### 7.2 Public
| Method & path | Purpose |
|---|---|
| `GET /health` | `{ chainId, lastIndexedBlock, headBlock, lagBlocks, relayer: { address, balanceTqday }, queues: { dueCheques, pendingWebhooks } }` |
| `GET /config` | chainId, rpc, explorer, addresses, routeDelay, tUSD8 domain |
| `GET /plans/:planId` | plan + merchant `{ name, domain, domainVerified, payout, pqSealed: true, sealTx }` + `startTimeSuggestion` |
| `POST /chequebooks` | body `{ planId, payer, startTime, cheques: [{ i, v, r, s }] }`; see §7.3 |
| `GET /chequebooks/:id` | book + cheques with status, dates, tx links |
| `GET /chequebooks?payer=0x…` | payer's books |
| `POST /chequebooks/:id/cheques/:i/cancel` | body `{ v, r, s }` (CancelAuthorization sig); validated, then queued |
| `GET /receipts/:txHash/:logIndex` | receipt rebuilt from `ChainEvent` (+ on-chain re-read) |
| `GET /merchants/:id/public` | name, domain badge, payout, pending change (for customer notices) |

### 7.3 `POST /chequebooks` validation
1. Plan exists and is active; `1 ≤ cheques.length = plan.count`; every `i` present once.
2. `startTime ≥ now − 60 s` and `≤ now + 30 days`.
3. For each cheque, rebuild `validAfter`, `validBefore` and `nonce` with `@chequebook/shared`, then `verifyTypedData` (viem) against `payer`. **Reject the whole book on any failure.**
4. Each nonce is unused on-chain (`authorizationState`) and not already in the DB.
5. Warn (don't reject) if the payer's current tUSD8 balance is below the first cheque.

→ `201 { id, cheques: [...] }`

### 7.4 Merchant auth (SIWE / EIP-4361)
`POST /auth/nonce` → `{ nonce }` · `POST /auth/verify { message, signature }` → httpOnly JWT cookie (12 h) for the **admin address** · `POST /auth/logout`.

### 7.5 Merchant (authenticated as the merchant admin)
| Method & path | Purpose |
|---|---|
| `GET /merchants/me` | profile, payout, pending change, domain, webhook status |
| `POST /merchants/prepare-register` | body `{ pqPublicKey, payout, name }` → `{ digest, deadline, pqKeyHash }`. The browser signs `digest` with ML-DSA-65; **the admin wallet sends `registerMerchant` itself** (msg.sender must be the admin). API indexes the result. |
| `POST /merchants/me/name` | store display name (off-chain) |
| `POST /merchants/me/pq/prepare` | body `{ action: "SCHEDULE_PAYOUT"\|"CANCEL_PAYOUT_CHANGE"\|"ROTATE_KEY", params }` → `{ digest, pqNonce, deadline }` |
| `POST /merchants/me/payout-change` | body `{ newPayout, deadline, pqSig }` → server checks the sig off-chain first with noble, then **sends `schedulePayoutChange` within the request** (nonce lock, §8.2); returns `{ relayerTx }` without waiting for the receipt. The same applies to the two routes below |
| `POST /merchants/me/payout-change/cancel` | body `{ deadline, pqSig }` → relayer submits |
| `POST /merchants/me/pq/rotate` | body `{ newPqPublicKey, deadline, sigOld, sigNew }` → relayer submits |
| `GET /merchants/me/plans`, `GET /merchants/me/chequebooks` | lists (plans are created by the admin wallet directly; API indexes them) |
| `PUT /merchants/me/webhook` | body `{ url }` → returns `{ secret }` **once**; regenerating rotates it |
| `POST /merchants/me/webhook/test` | sends a `ping` event |
| `GET /merchants/me/deliveries?limit=` | delivery log |
| `GET /merchants/me/events.csv` | cashed / bounced / cancelled / route events (CSV) |
| `POST /merchants/me/domain` | body `{ domain }` → `{ txtName: "_chequebook.<domain>", txtValue: "chequebook-verify=<admin>" }` |
| `POST /merchants/me/domain/verify` | DNS check (`dns.promises.resolveTxt`) → attestor submits `setDomain` |

### 7.6 Demo endpoints (enabled only when `DEMO_MODE=true`)
| Method & path | Purpose |
|---|---|
| `POST /demo/drill` | runs attacks A (forged PQ sig) and B (replayed PQ sig) with the demo admin key; returns `[{ attack, txHash, revertError }]` |
| `POST /demo/faucet` | sends ≤ 0.6 tUSD8 + 0.01 tQDAY once per address from the demo funder (judge convenience) |
| `POST /demo-merchant/webhook` | Northwind receiver: verifies HMAC + timestamp (±5 min), stores, updates "plan active until" |
| `GET /demo-merchant/status` | `{ activeUntil, lastEvents[], routeNotice }` (split-screen panel) |
| `POST /demo/nudge` | runs one `relay` + `index` pass immediately (the same idempotent code as the ticks), so the judge path doesn't wait up to 60 s for the next cron call. Rate limit 1 per 10 s globally. Safe to call at any time |

### 7.7 Tick routes (called by cron-job.org; not public)
| Method & path | Runs (§8.1) |
|---|---|
| `POST /tick/index` | indexer |
| `POST /tick/relay` | cash, cancel, route activation, expiry sweep |
| `POST /tick/txtrack` | tx tracker (receipts, replacement) |
| `POST /tick/webhooks` | webhook deliveries |
| `POST /tick/all` | all of the above in order (used by the local `ticker` and as a fallback) |

- Auth: `Authorization: Bearer ${TICK_SECRET}` (constant-time compare). Anything else → 401.
- Response: `{ job, ok, processed, ms, skipped?: "locked" }`. A tick returns **200 even when it processed nothing**, so cron-job.org only alerts on real failures (non-2xx or timeout).
- Every tick is **idempotent and safe to run concurrently** with itself and with any other tick (§8.2). Overlaps are expected: cron retries, a slow previous run, `/demo/nudge`.

---

## 8. Worker = stateless tick endpoints (Vercel + cron-job.org)

There is no long-running process. Each job is a function in `packages/jobs` that does **one bounded pass** and returns. It is triggered by the tick routes (§7.7), which cron-job.org calls every 60 s (locally, by the compose `ticker`). All state lives in Postgres. Every pass must be **idempotent, restart-safe and concurrency-safe**: a function can be killed at any instruction (timeout, cold-start eviction), and two copies of the same tick can run at once.

**Time budget:** each pass stops picking up new work after **20 s** and returns. This keeps it inside cron-job.org's request timeout (~30 s) and the Vercel function `maxDuration` (set to 60 s in `vercel.json`). Work left over is picked up next minute. **No pass ever waits for a receipt**: it sends and returns, and `txtrack` resolves the result.

### 8.1 Jobs
| Job (tick) | What one pass does |
|---|---|
| **index** (`/tick/index`) | `pg_try_advisory_xact_lock(INDEXER)`. If it's held, return `skipped: "locked"`. Then loop up to **5 chunks** within the budget: `from = cursor+1`, `to = min(head − CONFIRMATIONS(2), from+899)`; `getLogs` for the registry (all events) and tUSD8 `AuthorizationUsed` / `AuthorizationCanceled` filtered to our nonces; decode → upsert `ChainEvent` (id `txHash:logIndex`, so replays are no-ops) → update the `Cheque` / `Merchant` / `Plan` mirrors → insert `WebhookDelivery` rows → advance the cursor, **all in one DB transaction per chunk** |
| **relay: cash** (`/tick/relay`) | claim ≤ **10** cheques with status ∈ {UPCOMING, BOUNCED}, `validAfter < now < validBefore`, `nextAttemptAt ≤ now` (`FOR UPDATE SKIP LOCKED`), set `nextAttemptAt = now + 90 s` (a lease, so an overlapping pass skips them) and commit. For each: `simulateContract(tryCash)`. If the simulation reverts (`NotDue`, `ChequeUsed`, …), map it to a status and skip. Otherwise send (§8.2; legacy, gas = simulated × 1.2) and set `CASHING`. Bounce backoff after `ChequeBounced`: 1, 5, 15 min, then hourly (**demo: next tick, i.e. ~60 s**) until `validBefore`, then EXPIRED |
| **relay: cancel** | `CANCEL_REQUESTED` → same claim/lease pattern → `cancel()` → wait for the event via the indexer |
| **relay: route** | merchants with `pendingAt ≤ now` and no in-flight `activatePayout` `RelayerTx` → `activatePayout(id)` |
| **relay: expiry** | `UPCOMING`/`BOUNCED` with `validBefore ≤ now` → `EXPIRED` (+ webhook `cheque.expired`). Also deletes expired `RateLimit` and `AuthNonce` rows |
| **PQ submit** | not a tick: the API request sends `schedulePayoutChange` / `cancelPayoutChange` / `rotatePQKey` itself (§7.5) under the same nonce lock |
| **txtrack** (`/tick/txtrack`) | for `PENDING` `RelayerTx`: read the receipt. Mined → `MINED_OK` / `MINED_REVERT` (the indexer drives cheque status; a revert puts the cheque back to UPCOMING/BOUNCED with backoff). No receipt after 120 s → re-send the **same nonce** with gasPrice × 1.25 under the nonce lock, and mark the old row `REPLACED` |
| **webhooks** (`/tick/webhooks`) | claim due `WebhookDelivery` rows (`SKIP LOCKED`, lease 60 s), POST each with a **8 s** timeout, at most **6 concurrently**, within the budget (§9) |

The 1-minute granularity means:
- A cheque cashes within about 60–90 s of its date, rather than within 15 s.
- The demo plan uses **`cashWindow ≥ 300 s`**, so a bounce gets at least one retry before expiry.
- `/demo/nudge` (§7.6) gives the judge path instant feedback.

### 8.2 Relayer nonce: Postgres advisory lock (no in-process mutex)
Every send (relay ticks, PQ submits, replacements, drill, demo faucet) goes through one function, `sendRelayerTx(kind, ref, request)`:
1. Open a DB transaction, then `SELECT pg_advisory_xact_lock(hashtext('relayer:' || address))`. This serialises every sender across all concurrent function instances.
2. `nonce = max(RelayerState.nextNonce, getTransactionCount(address, "pending"))`. Reading the chain's pending count lets it self-heal after a crash between broadcast and commit.
3. Sign locally (viem account; legacy; explicit `nonce`, `gas`, `gasPrice`).
4. Insert `RelayerTx(hash, nonce, kind, ref, PENDING)`. Set `RelayerState.nextNonce = nonce + 1`. Apply the caller's status change, e.g. `Cheque → CASHING`.
5. `eth_sendRawTransaction`. If it fails, throw, so the whole DB transaction rolls back and the nonce is not consumed. If it succeeds, commit; the lock is released at commit.

Notes:
- The transaction is held open only for the sign and broadcast, about 1 s. Set the Prisma interactive-transaction timeout to 15 s.
- `pg_advisory_xact_lock` is transaction-scoped, so it works through Neon's **pooled** (PgBouncer transaction-mode) endpoint. Never use session-level advisory locks.
- If a broadcast succeeds but the commit fails, the tx is on-chain with no `RelayerTx` row. Step 2 then skips its nonce, and the indexer still records the effect, because it is driven by events.

### 8.3 Low-gas alarm and health
If the relayer has less than 0.05 tQDAY, `/health` reports `degraded`. `/health` also reports `JobRun.lastFinishedAt` per tick, and is `degraded` if any tick is older than 3 min. cron-job.org's failure notifications point at the tick routes. Logs are Vercel function logs: no secrets, while amounts and addresses are fine.

---

## 9. Webhooks

**Events:** `cheque.cashed`, `cheque.bounced`, `cheque.cancelled`, `cheque.expired`, `route.change_scheduled`, `route.change_cancelled`, `route.changed`, `pq.key_rotated`, `ping`.

```json
{
  "id": "0xabc…:3",
  "type": "cheque.cashed",
  "createdAt": "2026-12-06T10:04:12Z",
  "chainId": 44005,
  "data": {
    "merchantId": 1, "planId": 2, "chequebookId": "ck_…", "payer": "0x…", "index": 0,
    "amount": "500000", "amountDisplay": "0.50", "payout": "0x…",
    "txHash": "0x…", "blockNumber": "123456", "explorerUrl": "https://explorer-test.qday.info/tx/0x…"
  }
}
```

- **Headers:** `X-Chequebook-Id`, `X-Chequebook-Timestamp` (unix seconds), `X-Chequebook-Signature: v1=hex(HMAC_SHA256(secret, timestamp + "." + rawBody))`.
- **Delivery:** POST, **8 s** timeout (so a pass stays within its tick budget); success = 2xx. Retries at 30 s, 2 m, 10 m, 30 m, 2 h, 6 h (6 attempts), then give up and log. Each retry runs on the first `webhooks` tick at or after its `nextAttemptAt`, so the effective resolution is ~1 min. A delivery is claimed with a 60 s lease, so it is at-least-once; consumers dedupe on `id`.
- **SSRF guard:** resolve the host and reject private, loopback and link-local ranges **before** each POST (not only when the URL is saved), so a DNS rebind can't get past the check.
- **Idempotency:** consumers dedupe on `id`.
- **Docs:** `docs/WEBHOOKS.md` includes a 15-line Node verification snippet (the demo receiver uses it).

---

## 10. Security

- **Keys in env only** (never committed):
  - `RELAYER_PRIVATE_KEY` (gas only; holds no tUSD8)
  - `ATTESTOR_PRIVATE_KEY` (can only set domain badges)
  - `DEMO_ADMIN_PRIVATE_KEY` and `DEMO_FUNDER_PRIVATE_KEY` (testnet, demo only)
  - `WEBHOOK_SECRET_KEY` (encrypts merchant webhook secrets)
  - `JWT_SECRET`
  - `TICK_SECRET` (bearer token for the tick routes; stored in Vercel env and in the cron-job.org job headers only)
  - In production these live in **Vercel project env vars** (Production scope), never in `vercel.json` or the repo.
- **Tick routes** are the only unauthenticated-looking surface that spends gas. They require `TICK_SECRET`, and every action they take is one the protocol already allows anyone to do (cash a due cheque, activate a matured route). So a leaked `TICK_SECRET` can cost gas, but can't move money anywhere new.
- **The server never handles PQ private keys or customer ECDSA keys.** It verifies signatures (ECDSA via viem, ML-DSA via noble) *before* spending gas.
- **What compromised server keys can and can't do:**
  - A compromised relayer can't steal: cheques only pay the sealed payout, and payout changes need ML-DSA.
  - A compromised attestor can only mislabel domains.
  - The contract owner can't change the verifier after `lockVerifier()`.
- **Input validation:** Zod on every route; webhook URLs must be `https://` (and `http://localhost` in dev); block private IP ranges to prevent SSRF.
- **Hygiene:** no secrets in logs; amounts and addresses are fine.

### Config (`.env.example`)
```
DATABASE_URL=postgresql://cage:***@localhost:5432/chequebook   # Neon: the POOLED url (…-pooler…), ?sslmode=require
DIRECT_URL=postgresql://cage:***@localhost:5432/chequebook     # Neon: the direct (non-pooled) url, for prisma migrate only
TICK_SECRET=
TICK_BUDGET_MS=20000
RPC_URL=https://rpc-test.qday.info
CHAIN_ID=44005
TUSD8_ADDRESS=0x456569838f1d43009A91ebA4263147Afd7233483
MLDSA65_VERIFIER=0x3066c6fff86d50FcEC743A6CD9f363e710919919
REGISTRY_ADDRESS=            # filled after deploy
PQ_ADAPTER_ADDRESS=
CONFIRMATIONS=2
LOG_CHUNK=900
DEMO_MODE=true
FRONTEND_ORIGIN=http://localhost:3000
RELAYER_PRIVATE_KEY=
ATTESTOR_PRIVATE_KEY=
DEMO_ADMIN_PRIVATE_KEY=
DEMO_FUNDER_PRIVATE_KEY=
WEBHOOK_SECRET_KEY=
JWT_SECRET=
```

---

## 11. Deployment

**Production: Vercel (Hobby/free) + Neon (free) + cron-job.org (free).**

| Piece | Setup |
|---|---|
| **Vercel project** | root `apps/api`; `api/index.ts` exports the cached Nest handler; `vercel.json` rewrites `/v1/(.*)` → `/api`, sets `functions.api/index.ts.maxDuration = 60` and the region nearest the Neon DB. Build: `pnpm --filter @chequebook/api build` + `prisma generate`. All env vars from §10 go in the Vercel project (Production) |
| **Neon** | one project/branch `main`. `DATABASE_URL` = **pooled** connection string (Prisma 7 via `@prisma/adapter-pg`); `DIRECT_URL` = direct string for migrations. Migrations run in the **production build step** (`prisma migrate deploy` with `DIRECT_URL=$DATABASE_URL_UNPOOLED`, set up by the Vercel Neon integration), never on cold start and never in preview builds. A Neon **branch** per preview is optional |
| **cron-job.org** | four jobs, **every 1 min**: `POST https://<app>.vercel.app/v1/tick/{index,relay,txtrack,webhooks}` with header `Authorization: Bearer <TICK_SECRET>`; timeout 30 s; failure notifications on. (Vercel Hobby's built-in cron is daily-only, so it isn't used) |
| **Frontend** | separate Vercel project; `FRONTEND_ORIGIN` set to its URL |

- **Free-tier limits to respect:**
  - Neon free compute **auto-suspends when idle**, and the first query after that pays a cold start of about 0.5–1 s. The per-minute ticks keep it mostly warm. This may eat into Neon's monthly free compute hours, so check usage after the first day and drop `txtrack` or `webhooks` to every 2 min if needed.
  - Vercel Hobby is for non-commercial use (fine for a hackathon demo). Function invocations and duration from ~6 ticks/min are well within its free quota.
- **No always-on host is needed.** Nothing relies on in-memory state (§7.1, §8), so any number of function instances can run at once.
- **Local dev (`make dev`, no Docker; rev. BE-5):** `scripts/dev.sh` starts a project-local Postgres (`.dev/pg`, port 5433), applies migrations, runs the API on :4000, and runs a ticker loop that POSTs `/v1/tick/all` every 60 s with `TICK_SECRET`, doing what cron-job.org does in production. It works from a clean clone with `.env` filled in. Docker was dropped because production is serverless and nothing needs a container.
- **Deploy order:**
  1. `make deploy-aevum` (adapter → registry with `routeDelay=120`)
  2. `scripts/sync-addresses.ts`
  3. `lockVerifier()`
  4. Create the Neon DB and run `prisma migrate deploy`
  5. `vercel deploy --prod` (env set)
  6. Create the cron-job.org jobs, then check `/v1/health` shows every tick ran within 3 min
  7. Seed the demo merchant: register with a PQ key, plan "Starter · 0.5 tUSD8 every 2 min × 3", **cashWindow 300 s**
- **Funding:** the relayer, attestor, demo admin and demo funder keys are funded by transfers from the BE-0 treasury key (one faucet claim). `/health` warns below 0.05 tQDAY.

---

## 12. Proof scripts (produce README tx hashes)

`make demo-all` runs these against Aevum and writes `docs/PROOF.md` (tx hash + explorer link + gas for each):

1. `register` (ML-DSA-65 verified on-chain)
2. `create-plan`
3. `write-cheques` (3 sigs from a test payer, stored via the API)
4. `cash-1` (cashed)
5. `bounce-2` (payer emptied → bounced) then `retry-2` (topped up → cashed)
6. `cancel-3`
7. `drill-forged` + `drill-replay` (mined reverts)
8. `schedule-payout` (PQ) → `activate-payout`

---

## 13. Phases with review checkpoints

**Checkpoint protocol:** one phase at a time → when its exit criteria are met, post a **Phase Report** (what was built, files changed, how to run and test, tx links, gas numbers, open issues) → commit and tag `be-phase-N` → **stop and wait for "proceed"**. If you hit a blocker or need to deviate from this spec, stop early and ask.

| Phase | Target date (UTC) | Work | Exit criteria |
|---|---|---|---|
| **BE-0 Spike (go/no-go)** | Nov 30–Dec 1 | Workspace scaffold. `scripts/pq-spike.ts`: generate an ML-DSA-65 key with noble, sign a 32-byte digest, call the deployed verifier via `eth_call` **and** in a tx on Aevum; find the exact ABI and encoding (raw vs. pre-hashed, context, pk format) from eth-act/ml-dsa-fv / Signatory. `scripts/erc3009-spike.ts`: sign `ReceiveWithAuthorization` to a tiny test receiver contract, cash it on Aevum; test `cancelAuthorization` + `authorizationState` | Both work on 44005, with tx hashes + gas in the report. **If either fails: stop.** Report the fallback options (deploy own verifier copy; or `transferWithAuthorization` with the seal enforced off-chain, a weaker claim) |
| **BE-1 Contracts** | Dec 2–3 | §4 contracts + adapter (P0 encoding), unit/fuzz/invariant/fork tests, gas report, forbidden-opcode check | `forge test` green, ≥90% coverage, invariant passes |
| **BE-2 Deploy + shared** | Dec 4 | Deploy to Aevum (demo routeDelay 120 s), `lockVerifier`, `make verify`; `@chequebook/shared` with parity tests against Foundry vectors | Addresses in shared; parity tests green; register + plan tx links |
| **BE-3 DB + API on Vercel** | Dec 5 | Prisma schema/migrations (§6 incl. `RelayerState`, `JobRun`, `RateLimit`) on **Neon**; §7 endpoints (public, auth, merchant, demo); OpenAPI; Postgres-backed rate limiter; Vercel entry (`api/index.ts`, `vercel.json`) with a cached Nest app holding no state; `sendRelayerTx` with the advisory lock (§8.2), used by the PQ submit routes; API tests (supertest against local Postgres) incl. bad-signature rejection | **Deployed to Vercel** with Neon: `https://<app>.vercel.app/v1/docs` up; a cheque book stores and validates on the deployed URL; bad sigs rejected; a PQ payout change submitted via the API is mined (tx link) |
| **BE-4 Ticks + webhooks** | Dec 6 | `packages/jobs` (§8.1: index, relay, txtrack, webhooks, expiry) behind `/v1/tick/*` with `TICK_SECRET`, 20 s budget, leases + `SKIP LOCKED`; §9 webhooks; demo receiver; `/demo/nudge`; cron-job.org jobs live. **Concurrency tests:** (a) 2–4 copies of each tick fired in parallel → no duplicate sends, no nonce gaps or reuse; (b) a pass killed mid-way (after broadcast, before commit; and before broadcast) → the next pass self-heals with no duplicate cash; (c) 100 parallel `sendRelayerTx` on a local chain → nonces strictly consecutive | `make demo-all` steps 3–6 run hands-off **on the deployed Vercel + cron-job.org stack**; receiver shows verified webhooks for cashed / bounced / cancelled / route events; `/v1/health` shows all ticks fresh |
| **BE-5 Drill, DNS, CSV, hardening, local dev, docs** | Dec 7 | Drill endpoint; DNS attestor (inside the verify request); CSV; SSRF guard (resolve before every POST); docker-free `make dev` (postgres + api + ticker); `docs/PROOF.md`, `ARCHITECTURE.md` (Vercel/Neon/cron diagram, free-tier limits), `WORKFLOWS.md`, `SECURITY.md` (incl. `TICK_SECRET` and leaked-secret impact), `WEBHOOKS.md`, `DEPLOY.md` (exact Vercel / Neon / cron-job.org steps), `NOTICE` | `make dev` works from a clean clone (local); production URL serves the full judge path; PROOF.md has every tx; backend handed to the frontend session |

The frontend (separate session) runs Dec 6–8 against the BE-3 API, with polish Dec 8–9 and **submission Dec 10**.

---

## 14. Open questions (ask in QDay Discord; record the answers in the README)

1. Is calling another team's / eth-act's deployed verifier fine, or should we deploy our own copy?
2. Are multiple submissions per team allowed? Are AI coding tools allowed?
3. Will QDay publish the paymaster or session-key addresses before Dec 11? (Optional future integration: gasless cancel.)
