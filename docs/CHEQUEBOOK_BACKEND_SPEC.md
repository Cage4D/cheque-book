# Chequebook — BACKEND spec (contracts · shared package · API · worker)

> Companion to `aevum-chequebook-spec.md` (product spec). This file covers **only the backend**. The frontend is built in a separate session against the API and shared package defined here (§7, §5).
>
> **Builder:** Cage4D (solo) · Dev env: **WSL (Ubuntu)**; keep all project files on the WSL filesystem · Target: QDay Aevum testnet (chain 44005)
>
> **Build in phases (§13).** Complete one phase at a time. At the end of each phase, **stop**, post a Phase Report, and wait for the builder to reply **"proceed"**. Never start a later phase early. If anything in this spec turns out to be wrong on the real chain (ABI, encoding, token behaviour), **stop and report** rather than improvising.

---

## 1. What the backend must deliver

1. **`ChequeRegistry` contract** on Aevum: PQ-sealed merchant payout routes (ML-DSA-65 verified on-chain), plans, cheque cashing via tUSD8 `receiveWithAuthorization` with pass-through to the sealed payout, on-chain bounce records, gasless cancel. It **never ends a transaction holding tUSD8**.
2. **`@chequebook/shared` package:** EIP-712 typed data, nonce derivation, PQ digest builder, ML-DSA-65 helpers, ABIs, addresses, Zod schemas. The frontend and backend use the *same* code.
3. **REST API (NestJS):** plan links, cheque book submission and validation, cancel, receipts, merchant auth (SIWE), PQ action preparation and submission, webhooks config, CSV, drill, health.
4. **Worker (NestJS app, same repo):**
   - indexer: HTTPS polling, ≤1,000-block chunks
   - relayer: cash due cheques, retry bounces, activate payout changes, submit PQ actions
   - webhook dispatcher: HMAC signing, retries
   - DNS attestor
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
├─ packages/shared/           TypeScript: typed data, digests, ABIs, addresses, zod
├─ apps/api/                  NestJS REST API
├─ apps/worker/               NestJS standalone app (@nestjs/schedule)
├─ prisma/schema.prisma       shared by api + worker
├─ scripts/                   ts scripts: pq-spike, demo flows, verify
├─ docker-compose.yml         postgres + api + worker
├─ Makefile                   build, test, deploy-aevum, verify, demo-*
├─ NOTICE · LICENSE (MIT) · README.md · docs/
```

**Tooling:** Node 22, pnpm, Foundry, Prisma, Zod, viem, `@noble/post-quantum` (`ml_dsa65`), Postgres 16 (local, or the compose service).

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
- An "invalid signature" coming back from the token is also caught as a bounce. To prevent that, **the API validates every cheque signature before storing it** (§7.3), and the worker simulates (`eth_call`) before sending.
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
```

---

## 7. REST API (NestJS, prefix `/v1`, JSON, Zod-validated, OpenAPI at `/v1/docs`)

### 7.1 Conventions
- Addresses lowercase on output.
- Amounts as **strings** in base units, plus a `display` field (e.g. `"0.50"`).
- Errors: `{ error: { code, message } }` with stable codes (`INVALID_SIGNATURE`, `PLAN_INACTIVE`, …).
- CORS restricted to the frontend origin; rate limit 60 req/min/IP (drill: 1 per 30 s/IP).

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
| `POST /merchants/me/payout-change` | body `{ newPayout, deadline, pqSig }` → relayer submits `schedulePayoutChange` (server checks the sig off-chain first with noble) → `{ relayerTx }` |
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

---

## 8. Worker (NestJS standalone, single instance)

All loops are idempotent and safe to restart. Use `SELECT … FOR UPDATE SKIP LOCKED` via Prisma `$queryRaw` to claim work.

| Job | Every | What it does |
|---|---|---|
| **Indexer** | 10 s | `from = cursor+1`, `to = min(head − CONFIRMATIONS(2), from+899)`; `getLogs` for the registry address (all events) and the tUSD8 `AuthorizationUsed` / `AuthorizationCanceled` filtered to our nonces; decode → upsert `ChainEvent` → update `Cheque`, `Merchant` and `Plan` mirrors → enqueue webhooks → advance the cursor in the same DB transaction |
| **Relayer: cash** | 15 s | cheques with status ∈ {UPCOMING, BOUNCED}, `validAfter ≤ now < validBefore`, `nextAttemptAt ≤ now` → `simulateContract(tryCash)` → send (legacy, fixed gas from the simulation × 1.2) → status CASHING, record `RelayerTx`. On `ChequeBounced`: backoff 1, 5, 15 min, then hourly (demo: 30 s, 60 s) until `validBefore`, then EXPIRED |
| **Relayer: cancel** | 15 s | `CANCEL_REQUESTED` → `cancel()` → wait for the event |
| **Relayer: route** | 30 s | merchants with `pendingAt ≤ now` → `activatePayout(id)` |
| **Relayer: PQ submit** | on enqueue | send `schedulePayoutChange` / `cancelPayoutChange` / `rotatePQKey` from API requests |
| **Tx tracker** | 10 s | receipts for `PENDING` RelayerTx; if no receipt after 120 s, resend the same nonce with gasPrice × 1.25 (`REPLACED`) |
| **Webhooks** | 5 s | §9 |
| **Expiry sweeper** | 60 s | `UPCOMING`/`BOUNCED` with `validBefore < now` → `EXPIRED` (+ webhook `cheque.expired`) |

**Relayer nonce management:** one in-process mutex; read `getTransactionCount(pending)` on start, then increment locally; persist every send to `RelayerTx` before broadcasting.

**Low-gas alarm:** if relayer tQDAY < 0.05, `/health` reports `degraded` and logs a warning.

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
- **Delivery:** POST, 10 s timeout; success = 2xx. Retries at 30 s, 2 m, 10 m, 30 m, 2 h, 6 h (6 attempts), then give up and log.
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
- **The server never handles PQ private keys or customer ECDSA keys.** It verifies signatures (ECDSA via viem, ML-DSA via noble) *before* spending gas.
- **What compromised server keys can and can't do:**
  - A compromised relayer can't steal: cheques only pay the sealed payout, and payout changes need ML-DSA.
  - A compromised attestor can only mislabel domains.
  - The contract owner can't change the verifier after `lockVerifier()`.
- **Input validation:** Zod on every route; webhook URLs must be `https://` (and `http://localhost` in dev); block private IP ranges to prevent SSRF.
- **Hygiene:** no secrets in logs; amounts and addresses are fine.

### Config (`.env.example`)
```
DATABASE_URL=postgresql://cage:***@localhost:5432/chequebook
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

- `docker-compose.yml`: `postgres:16`, `api` (port 4000), `worker`; healthchecks; `prisma migrate deploy` on start.
- **Hosting:** the worker needs an **always-on** host (no serverless; in-memory locks and polling). Run api + worker + Postgres on one small always-on service (Railway / Fly / Render paid tier), or the builder's machine plus a tunnel for the demo window only. Document whichever is used.
- **Deploy order:** `make deploy-aevum` (adapter → registry with `routeDelay=120`) → `scripts/sync-addresses.ts` → `lockVerifier()` → seed the demo merchant (register with a PQ key, plan "Starter · 0.5 tUSD8 every 2 min × 3").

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
| **BE-3 DB + API** | Dec 5 | Prisma schema/migrations; §7 endpoints (public, auth, merchant, demo); OpenAPI; API tests (supertest) incl. bad-signature rejection | `/v1/docs` up; a cheque book stores and validates; bad sigs rejected |
| **BE-4 Worker + webhooks** | Dec 6 | §8 jobs + §9 webhooks + demo receiver; restart-safety test (kill mid-run, no duplicate sends) | `make demo-all` steps 3–6 run hands-off; receiver shows verified webhooks for cashed / bounced / cancelled / route events |
| **BE-5 Drill, DNS, CSV, hardening, Docker, docs** | Dec 7 | Drill endpoint; DNS attestor; CSV; SSRF guard; compose; `docs/PROOF.md`, `ARCHITECTURE.md`, `WORKFLOWS.md`, `SECURITY.md`, `WEBHOOKS.md`, `NOTICE` | `docker compose up` works from a clean clone; PROOF.md has every tx; backend handed to the frontend session |

The frontend (separate session) runs Dec 6–8 against the BE-3 API, with polish Dec 8–9 and **submission Dec 10**.

---

## 14. Open questions (ask in QDay Discord; record the answers in the README)

1. Is calling another team's / eth-act's deployed verifier fine, or should we deploy our own copy?
2. Are multiple submissions per team allowed? Are AI coding tools allowed?
3. Will QDay publish the paymaster or session-key addresses before Dec 11? (Optional future integration: gasless cancel.)
