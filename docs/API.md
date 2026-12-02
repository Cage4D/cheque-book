# API handoff (for the frontend session)

**Base:** `https://chequebook-api.vercel.app/v1`
- Interactive docs: `/v1/docs`
- OpenAPI 3.1: `/v1/openapi.json`

Request bodies are validated with the same Zod schemas exported from `@chequebook/shared` (`zCreateChequebook`, `zPqPrepare`, …), so the frontend can validate before sending.

## Conventions
- JSON in and out. Errors are `{ error: { code, message } }` with stable codes (listed below).
- Amounts are **strings in base units** (tUSD8 has 6 dp) plus an `amountDisplay` (`"0.50"`). Addresses are **lowercase**. Times are ISO-8601, or unix seconds as strings for on-chain values (`validAfter`).
- **Auth** is SIWE, giving an httpOnly cookie `cb_session` (12 h). Cross-site from the frontend: use `fetch(..., { credentials: "include" })`.
  - CORS allows `FRONTEND_ORIGIN`, which is currently `http://localhost:3000`. **Tell me the deployed frontend origin** and I'll add it to the Vercel env.
- **Rate limits** return 429 `RATE_LIMITED`: 60 requests/min/IP; the drill 1 per 30 s; the faucet 3 per min and once per address.

## Use `@chequebook/shared` (browser-safe)
| Need | Export |
|---|---|
| Chain + addresses | `aevum`, `REGISTRY`, `TUSD8`, `TUSD8_DOMAIN`, `PQ_ADAPTER`, `DEPLOYMENT` |
| Cheques to sign | `chequeBook(planId, plan, payer, startTime)` returns `[{ i, nonce, validAfter, validBefore, typedData }]`. Pass `typedData` to `signTypedData` |
| Cancel signature | `cancelAuthTypedData({ authorizer, nonce })` |
| ML-DSA key card | `mldsa65Keygen()`, `mldsa65Sign(secretKey, digest)`, `pqKeyHash(pk)` (noble; ctx "") |
| ABIs | `chequeRegistryAbi`, `tusd8Abi`, `pqVerifierAdapterAbi` |

## Public
| Method & path | Use |
|---|---|
| `GET /config` | chainId, rpc, explorer, addresses, `routeDelay`, `tusd8Domain`, `demoMode` |
| `GET /plans/:planId` | Plan link: `{ …plan, amountDisplay, merchant: { name, domain, domainVerified, payout, pqSealed, pqKeyHash, sealTx, sealTxUrl, pendingChange }, startTimeSuggestion }` |
| `POST /chequebooks` | `{ planId, payer, startTime, cheques:[{i,v,r,s}] }` → 201 `{ id, cheques[], plan, merchant, warnings }`. Errors: `INVALID_SIGNATURE` (whole book rejected), `BAD_CHEQUE_SET`, `BAD_START_TIME`, `NONCE_USED`, `BOOK_EXISTS`, `PLAN_INACTIVE` |
| `GET /chequebooks/:id` | Book plus each cheque's `{ status, dueAt, expiresAt, attempts, nextAttemptAt, cashTxUrl, cancelTxUrl, lastBounceTxUrl }`. Status is one of `UPCOMING`, `CASHING`, `CASHED`, `BOUNCED`, `CANCEL_REQUESTED`, `CANCELLED`, `EXPIRED` |
| `GET /chequebooks?payer=0x…` | The payer's books |
| `POST /chequebooks/:id/cheques/:i/cancel` | `{v,r,s}` from `cancelAuthTypedData` → 202. Errors: `CANCEL_NOT_ALLOWED`, `INVALID_SIGNATURE` |
| `GET /receipts/:txHash/:logIndex` | A public receipt for any Chequebook event, rebuilt from the chain |
| `GET /merchants/:id/public` | Badges and any pending route change, for customer notices |
| `POST /merchants/pq/self-test` | `{ pqPublicKey, digest, pqSig }` → `{ ok }`, checked against the deployed verifier. Call it when creating a key card |

## Merchant (cookie required)
| Method & path | Use |
|---|---|
| `POST /auth/nonce` → `POST /auth/verify {message, signature}` → `POST /auth/logout` | SIWE. The message `domain` must be the frontend host, `chainId` 44005, and the nonce from `/auth/nonce`. `verify` returns `{ address, merchantId \| null }` |
| `GET /merchants/me` | Profile and webhook status (`NOT_MERCHANT` 404 if this wallet isn't registered) |
| `POST /merchants/prepare-register` | `{ pqPublicKey, payout, name }` → `{ digest, deadline, pqKeyHash }`. The key card signs `digest`; **the admin wallet then sends `registerMerchant(pk, payout, deadline, pqSig)` itself** (`chequeRegistryAbi`). The name is applied when it's indexed |
| `POST /merchants/me/name` | Rename |
| `POST /merchants/me/pq/prepare` | `{ action: "SCHEDULE_PAYOUT", params:{newPayout} }`, or `"CANCEL_PAYOUT_CHANGE"`, or `"ROTATE_KEY"` with `{newPqPublicKey}` → `{ digest, pqNonce, deadline }` (15 min) |
| `POST /merchants/me/payout-change` | `{ newPayout, deadline, pqSig }` → `{ relayerTx: { hash, explorerUrl } }`. The ML-DSA signature is checked before gas is spent (`INVALID_PQ_SIGNATURE`). It doesn't wait for mining |
| `POST /merchants/me/payout-change/cancel` | `{ deadline, pqSig }` |
| `POST /merchants/me/pq/rotate` | `{ newPqPublicKey, deadline, sigOld, sigNew }` |
| `GET /merchants/me/plans` · `GET /merchants/me/chequebooks?limit=` | Lists. Plans are created by the admin wallet calling `createPlan` directly; the indexer picks them up within about a minute |
| `PUT /merchants/me/webhook` | `{ url }` → `{ url, secret }`. The secret is shown **once** |
| `POST /merchants/me/webhook/test` · `GET /merchants/me/deliveries` | Send a ping; view the delivery log |
| `POST /merchants/me/domain` → `POST /merchants/me/domain/verify` | DNS badge: returns `{ txtName, txtValue }`; verify triggers the attestor |
| `GET /merchants/me/events.csv` | CSV export |

## Demo (`DEMO_MODE=true`)
| Method & path | Use |
|---|---|
| `POST /demo/faucet` | `{ address }` → 0.6 tUSD8 + 0.01 tQDAY, once per address |
| `POST /demo/drill` | Q-Day drill → `{ results:[{ attack, txHash, explorerUrl, status:"reverted", revertError:"BadPQSignature", gasUsed }…], payoutUnchanged }` |
| `POST /demo/nudge` | Runs one cash + index pass now, so the judge doesn't wait for the minute tick (global 1 per 10 s) |
| `GET /demo-merchant/status` | Northwind site panel: `{ activeUntil, lastEvents[], routeNotice }` |

## Timing to design for
- **Ticks run every 60 s.** A due cheque cashes about 60–120 s after `dueAt`, because the relay sends it and the next index tick marks it. Use `POST /demo/nudge` in the judge path for instant feedback, then poll `GET /chequebooks/:id` every 3–5 s.
- **Payout changes** activate after `routeDelay` (120 s in the demo), plus up to one tick.
- **Error codes:**
  - `BAD_REQUEST` `UNAUTHORIZED` `FORBIDDEN` `NOT_FOUND` `CONFLICT` `RATE_LIMITED` `INTERNAL`
  - `INVALID_SIGNATURE` `PLAN_INACTIVE` `PLAN_NOT_FOUND` `BAD_CHEQUE_SET` `BAD_START_TIME` `NONCE_USED` `BOOK_EXISTS`
  - `MERCHANT_NOT_FOUND` `NOT_MERCHANT` `INVALID_PQ_SIGNATURE` `PQ_DEADLINE` `NO_PENDING_CHANGE`
  - `CHAIN_REVERT` `RELAYER_UNAVAILABLE` `FAUCET_USED` `DEMO_DISABLED` `CANCEL_NOT_ALLOWED`
  - `DNS_RECORD_NOT_FOUND` `NO_DOMAIN` `DRILL_UNAVAILABLE`
