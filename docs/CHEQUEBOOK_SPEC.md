# Chequebook — spec for Aevum Builder Challenge #1 (QDay / DoraHacks)

> **One-liner:** post-dated stablecoin cheques with a **post-quantum payout seal**. A customer writes a small book of dated tUSD8 cheques to a business in one sitting. Each cheque can only be cashed on or after its date, for its exact amount. It always lands at the business's **sealed payout address**, which can only be set or changed with the business's **ML-DSA-65** key, verified on-chain by the ML-DSA-65 verifier already deployed on Aevum. The business gets a signed webhook for every cheque that cashes, bounces or is cancelled, and every cheque has a public receipt.
>
> **Builder:** Cage4D (solo) · DoraHacks: `cage4d` · Stack: Solidity + Foundry, Next.js/TypeScript, viem, PostgreSQL · Dev env: WSL
>
> **Build in phases (§11).** Complete one phase at a time. At the end of each phase, **stop**, post a Phase Report, and wait for the builder to reply **"proceed"**. Never start a later phase early.
>
> **Not a vault.** Nothing in this project stores customer funds or enforces spend limits from a balance. A cheque's tUSD8 passes through `ChequeRegistry` and is forwarded to the sealed payout address **in the same transaction**. A test asserts that the contract's tUSD8 balance is 0 after every call.

---

## 0. Why post-quantum is load-bearing here (not decoration)

- **A chequebook is a forward commitment of money.** A business holding 12 months of cheques from hundreds of customers holds a year of future income. QDay's own thesis is that assets held over long horizons must be protected against quantum attack *today*.
- **The single point of failure is the payout route.** Whoever controls "where cheques pay" controls all future income at once. That's the "we've changed our bank details" fraud, and also the target of a future quantum attacker. Once an ECDSA key has signed on-chain, its public key is exposed, and a quantum computer could derive the private key from it.
- **So in Chequebook, the payout route is sealed with ML-DSA-65:**
  1. Registering a business, setting its payout address and changing it all require an **ML-DSA-65 signature from the business's PQ key**, verified on-chain by the ML-DSA-65 verifier already deployed on Aevum (`0x3066c6fff86d50FcEC743A6CD9f363e710919919`, eth-act/ml-dsa-fv v3, as used by another entry).
  2. Cheques are written **to the registry** using `receiveWithAuthorization`, which only the named recipient (the registry) can submit. **There is no way to cash a cheque except through the seal.**
  3. The business's everyday ECDSA wallet can create plans and read data, but **cannot redirect money**.
  4. A payout change takes effect only after a delay (24 h; 2 min in the demo), emits an on-chain event, and triggers webhooks and customer notices. Customers can cancel any future cheque during the delay.
- **Without ML-DSA, the product doesn't work as designed.** The seal is the only thing standing between a stolen ECDSA key and every customer's future cheques.
- **Honest limits** (state in docs and pitch):
  - The customer's cheque signatures are ECDSA, because tUSD8 verifies EIP-3009 signatures that way.
  - The customer's wallet is not made quantum-safe.
  - What's quantum-safe is **the routing of the business's future income**: the long-horizon asset.
  - *Could-have:* a customer paying from an ML-DSA account (Signatory-style, answering tUSD8 via ERC-1271) would make both ends post-quantum without changing Chequebook.

---

## 1. What was taken from the other runs (Grok, Gemini)

| Source | Taken | Left out, and why |
|---|---|---|
| Gemini — PulseHook | Signed webhooks with retries; an indexer that polls over HTTPS in ≤1,000-block chunks; split-screen demo | Gasless checkout: the starter kit has it, and cheques are gasless for the payer anyway |
| Grok — Receipt Standard | Structured events, a public receipt page, CSV export | Becoming a cross-app standard (scope) |
| Gemini — PayeeSeal / Grok — CoP Registry | Verified merchant name (DNS TXT), shown before signing, **plus the ML-DSA seal on the payout route** (§0) | A chain-wide registry product |
| Grok — Offer Board | Plan links: merchant creates a plan, customer accepts by signing cheques | Open marketplace |
| Grok — Unlock on Pay | The demo merchant site flips "Plan active until …" from the webhook | NFTs, content delivery |
| Grok — Permit Rotation | The safety claim, made literal: zero allowance, ever | Permits themselves (they create allowances) |
| Grok — Subcontractor Split | Could-have: a sealed route that splits a payment to up to 3 addresses (the split is part of the seal) | Must-have (time) |
| Gemini — chain gotchas | §8 applied, plus a published ABI, bytecode hashes and a verify script | — |
| Gemini — BountyGate / ERC-8004 | Not used | ERC-8004 isn't open for this challenge |

---

## 2. Hard rules (disqualifiers first)

| # | Rule | When (UTC) | Source |
|---|---|---|---|
| R1 | Core building must happen in the window; adding tUSD8 to an existing product doesn't count | Nov 16 06:00 → Dec 11 08:00 | qday.io/builder-challenge |
| R2 | Submit on DoraHacks (dorahacks.io/hackathon/qday); aim for **Dec 10** | **Dec 11, 2026 08:00** | same |
| R3 | All contracts, payments and transfers on **Aevum testnet 44005**; tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483` (6 dp) | at submission | starter kit |
| R4 | Submit contract addresses + explorer links, the exact deployed commit, tx hashes, and a short video or live URL | at submission | starter kit |
| R5 | MIT/Apache license; credit the ML-DSA verifier and any borrowed code; `NOTICE` lists dependencies | at submission | challenge FAQ |
| R6 | Explorer verification is broken: ship `make verify`, standard-JSON input, ABI, bytecode hashes | at submission | starter kit |
| R7 | **Demo Day:** if in the top 5, attend live (no pre-recorded video) | **Dec 15, 2026 06:00** | challenge FAQ |
| R8 | Ask on Discord: multiple submissions allowed? AI tools allowed? Calling another deployed verifier contract is fine? | before Dec 3 | not addressed |

---

## 3. Problem and buyer

- **Problem 1:** stablecoins are push-only, so renewals fail when customers forget, and forgotten renewals look like cancellations. Today's fixes are open allowances (risky) or money held in contracts (custody).
- **Problem 2:** once recurring income exists, "change the payout address" is the single most valuable attack on it. Today that's done by phishing; in the long run, by quantum key recovery.
- **Buyers:** small SaaS and hosting businesses, landlords and service businesses billing monthly in stablecoins. They pay **~0.5% per cashed cheque**, or a flat monthly fee per active chequebook. Customers pay nothing.
- **First 100 users:** indie SaaS founders billing in USDC; Aevum builders who want recurring billing via plan links + webhooks.
- **After the hackathon:** QDay mainnet builder program. When QDay ships native ML-DSA accounts (2027 roadmap), the seal moves from an app-level check to the business's own account.
- **Market size:** unknown.

---

## 4. Judge path (≤ 60–75 s, fresh browser, works muted)

Split screen. **Left:** the customer app. **Right:** the "Northwind Hosting" demo site and its live webhook log.

1. Open the plan link **"Northwind Hosting · 0.5 tUSD8 every 2 min × 3"**. Badges: **northwind.dev ✓** and **Payout sealed with ML-DSA-65 ✓** (hover: verified on-chain, tx link).
2. **Write 3 cheques.** Three wallet signatures, each shown first as a cheque preview ("Signing cheque 2 of 3").
3. Cheque #1 reaches its date and cashes. **Left:** "Cashed" with an explorer link. **Right:** webhook `cheque.cashed` (signature ✓); the site shows "Plan active until …".
4. **Q-Day drill.** A banner says *"An attacker has stolen Northwind's normal wallet key."* Click **Redirect payouts to attacker**. The transaction is mined and **reverts: `PQSealRequired`** (explorer link).
5. Northwind changes its payout address **legitimately** with its ML-DSA-65 key card. The verifier check succeeds on-chain (gas shown). Status: *"New payout address active in 2 min."* The webhook `route.change_scheduled` arrives, and the customer sees a notice with a **Cancel my remaining cheques** button.
6. *(Optional)* Cancel cheque #3 (gasless) → `cheque.cancelled`.

**Result card:** "1 cashed · 1 cancelled · 1 redirect attempt blocked · **0 allowances · 0 tUSD8 held · payout route sealed with ML-DSA-65**."

---

## 5. Scope

**Must:**
- ChequeRegistry: PQ-sealed merchants and payout routes, plans, `tryCash` via `receiveWithAuthorization` with an on-chain bounce record, cancel.
- A browser ML-DSA-65 key card for the merchant.
- Plan links; signing N cheques.
- Relayer, indexer, signed webhooks.
- Receipt page; Q-Day drill; demo merchant site; docs, Docker, verify script.

**Should:** DNS domain verification, CSV export, bounce retry within the window, customer route-change notices.
**Could:** split routes (up to 3 addresses), cheques from an ML-DSA (ERC-1271) payer account, email reminders.
**Won't:** custody, allowances, ERC-8004, x402, the paymaster (until documented), mainnet.

---

## 6. How a cheque works

tUSD8 is USDC-style (Circle FiatToken v2.2 per another entry) with EIP-3009. Its EIP-712 domain is name **"tUSD8"**, version **"2"**, chainId 44005.

A cheque is a signed **`ReceiveWithAuthorization`**:

| Field | Value |
|---|---|
| `from` | the customer |
| `to` | **ChequeRegistry** (so only the registry can submit it) |
| `value` | `plan.amount` |
| `validAfter` | `start + i × interval` (the cheque date) |
| `validBefore` | `validAfter + plan.cashWindow` |
| `nonce` | `keccak256(abi.encode(planId, from, startTime, i))` |

- **Cashing.** `tryCash(...)` checks the cheque against the plan, then calls `tUSD8.receiveWithAuthorization(...)` inside `try/catch`.
  - On success, it forwards `value` to `merchants[plan.merchantId].payout` in the same transaction and emits `ChequeCashed`.
  - On failure (low balance), it emits `ChequeBounced(attempt, reason)` without reverting, then retries until `validBefore`.
- **Cancelling.** The customer signs `CancelAuthorization`; the relayer submits it via `cancel()`, which emits `ChequeCancelled`. The customer pays no gas.
- **No bypass.** Unlike `transferWithAuthorization`, `receiveWithAuthorization` requires `msg.sender == to`, so the seal can't be skipped.
- **Safety properties** (docs and video):
  - exact amount
  - no cashing before the date
  - expiry on every cheque
  - gasless cancel
  - no allowance
  - balance 0 after every transaction
  - money only reaches a payout address sealed with ML-DSA-65
  - a payout change has a delay, during which customers can cancel
  - a bounce can never charge twice

---

## 7. Contracts (Foundry, `evm_version = "shanghai"`, legacy txs)

### `IMLDSA65Verifier`
An interface matching the deployed verifier at `0x3066…9919`. **P0 must confirm its ABI** from the eth-act/ml-dsa-fv repo and the Signatory entry's usage, and measure gas on Aevum (another entry reports about **3.71M gas** per check).

### `ChequeRegistry`
```solidity
struct Merchant {
    address admin;        // everyday ECDSA wallet: create plans, cannot redirect money
    bytes   pqPublicKey;  // ML-DSA-65 public key (1,952 bytes) — or a pointer contract if the verifier needs one
    address payout;       // sealed payout address
    address pendingPayout;
    uint64  pendingAt;    // when the pending payout becomes active
    uint256 pqNonce;      // replay protection for PQ-signed actions
    bytes32 domainHash;   // set by attestor after DNS check (Should)
}
struct Plan { uint256 merchantId; uint256 amount; uint64 interval; uint16 count; uint64 cashWindow; bool active; string name; }
uint64 public constant ROUTE_DELAY = 24 hours; // constructor arg; 120 s on the demo deployment
```

| Function | Who | PQ? | Notes |
|---|---|---|---|
| `registerMerchant(pqPublicKey, payout, pqSig)` | anyone (becomes admin) | **ML-DSA-65** | `pqSig` covers `("Chequebook/register", chainid, registry, admin, payout)`: proves possession of the key and seals the first route |
| `schedulePayoutChange(merchantId, newPayout, deadline, pqSig)` | anyone (relayer ok) | **ML-DSA-65** | sets `pendingPayout`, `pendingAt = now + ROUTE_DELAY`; emits `RouteChangeScheduled` |
| `activatePayout(merchantId)` | anyone | — | after `pendingAt`; emits `RouteChanged` |
| `cancelPayoutChange(merchantId, deadline, pqSig)` | anyone | **ML-DSA-65** | |
| `rotatePQKey(merchantId, newKey, deadline, sigOld, sigNew)` | anyone | **both keys** | crypto-agility |
| `setPayout(...)` via admin ECDSA | — | — | **doesn't exist**: the drill shows this path reverting with `PQSealRequired` (a guarded admin function that always reverts with that error, so the attempt is visible on the explorer) |
| `createPlan(merchantId, amount, interval, count, cashWindow, name)` | merchant admin | — | can't affect where money goes |
| `deactivatePlan(planId)` | merchant admin | — | |
| `tryCash(planId, from, startTime, i, validAfter, validBefore, v, r, s)` | anyone (relayer) | — | §6; forwards to the sealed payout |
| `cancel(from, nonce, v, r, s)` | anyone | — | |
| `setDomain(merchantId, domainHash)` | attestor | — | Should |

**PQ digest:** `keccak256(abi.encode("Chequebook/v1", chainid, address(this), action, merchantId, params, pqNonce, deadline))`, signed with ML-DSA-65 (empty context). The format must match the verifier's expected message encoding; P0 confirms this.

**Tests:**
- **Unit:** every function, both pass and revert.
- **Drill tests:**
  - an admin-only key can't redirect
  - a replayed PQ signature fails
  - a payout change before the delay doesn't route money
  - a cheque can't be cashed via tUSD8 directly (`receiveWithAuthorization` caller check)
- **Fuzz:** cross-plan and cross-merchant cheques; dates.
- **Invariant:** registry tUSD8 balance == 0.
- **Fork tests:** run against the real verifier and tUSD8 bytecode.

---

## 8. Off-chain services (Next.js API routes + one worker + PostgreSQL)

**Database tables:** merchants, plans, chequebooks, cheques (signed v, r, s; status; attempts), events (tx_hash:log_index), webhook_deliveries, cursor.

**Worker** (one Node process, every ~20 s):
1. **Indexer:** `eth_getLogs` over HTTPS in chunks of **≤1,000 blocks**, with the cursor stored in Postgres.
2. **Relayer:** cashes cheques that are due (retrying bounces until `validBefore`), calls `activatePayout` when a change comes due, and submits PQ-signed merchant actions.
3. **Webhooks:**
   - event types: `cheque.cashed`, `cheque.bounced`, `cheque.cancelled`, `route.change_scheduled`, `route.changed`
   - HMAC-SHA256 header with a timestamp
   - idempotency key = `tx_hash:log_index`
   - 6 retries with exponential backoff
   - every delivery logged

**Merchant PQ key card:** an ML-DSA-65 keypair generated in the browser with `@noble/post-quantum` (`ml_dsa65`), encrypted with a passphrase (scrypt → AES-GCM), stored in IndexedDB, and downloadable as a JSON key card. It's **never sent to the server**. PQ actions are signed in the browser; the relayer only submits the signed payload.

**Domain verification (Should):** a DNS TXT record checked by the server; the attestor posts `setDomain`. The attestor is a trusted server, and the docs say so.

**Hosting:** Vercel for the web app; the worker on an always-on host or via an external per-minute cron. **No WebSocket RPC; legacy transactions.** The relayer pays tQDAY (Discord and web faucets). Cheques are 0.5 tUSD8. Note that PQ actions cost about 3.7M gas each, so keep the deployer and relayer funded.

---

## 9. Frontend (Next.js App Router)

| Route | What it does |
|---|---|
| `/` | pitch + "Try the demo" |
| `/p/[planId]` | plan link with merchant name, ✓ domain, **✓ ML-DSA-65 sealed payout** (link to the seal tx), schedule; cheque previews + "Signing cheque n of N" |
| `/book/[id]` | cheque statuses (Upcoming / Cashed / Bounced → retrying / Cancelled / Expired), route-change notices, cancel buttons |
| `/merchant` | register (creates the PQ key card), create plans, schedule or cancel payout changes (PQ), webhook URL + secret, delivery log, CSV |
| `/drill` | Q-Day drill: "stolen ECDSA key" vs "ML-DSA-65 key card" side by side, with tx links |
| `/r/[txHash]/[logIndex]` | public receipt |
| `/demo-merchant` | Northwind Hosting: verifies webhooks, shows plan status and route notices |

**Copy rules:**
- Plain words, e.g. *"Only Northwind's post-quantum key can change where your cheques pay. Changes take 24 h and you'll be told first."*
- Never say "quantum-proof"; say *"payout route protected by a post-quantum signature."*

---

## 10. Documentation deliverables

- `README.md`: problem, 60-second demo, live link, video, addresses + explorer links, deployed commit, tx hashes for cashed / bounced / cancelled / **PQ seal** / **blocked redirect**.
- `docs/ARCHITECTURE.md`
- `docs/WORKFLOWS.md`: register + seal, write cheques, cash, bounce, cancel, payout change with delay, drill.
- `docs/SECURITY.md`: threat model; why the payout route is the long-horizon asset; ML-DSA-65 gas numbers; honest limits from §0.
- `docs/WEBHOOKS.md`: payloads and signature verification.
- `NOTICE` (credit eth-act/ml-dsa-fv and @noble/post-quantum), Docker + compose, `make verify`.

---

## 11. Build plan: phases with review checkpoints

**Checkpoint protocol:** one phase at a time → when its exit criteria are met, post a **Phase Report** (what was built, files changed, how to test, tx links, open issues) → commit and tag `phase-N` → **stop and wait for "proceed"**. If you hit a blocker or need to deviate from this spec, stop early and ask.

| Phase | Dates (UTC) | Work | Exit criteria |
|---|---|---|---|
| **P0 Spike (go/no-go, two checks)** | Nov 30–Dec 1 | (a) Sign an ML-DSA-65 message in the browser/Node with `@noble/post-quantum` and verify it **on Aevum** through the deployed verifier; record gas and the exact encoding. (b) Sign one EIP-3009 `ReceiveWithAuthorization` to a test receiver contract and cash it on Aevum; check `cancelAuthorization` and the events | Both txs on 44005. **If either fails, stop and report.** Fallbacks: deploy our own copy of the verifier (MIT, credited); use `transferWithAuthorization` with the seal enforced off-chain (weaker, and the docs would say so) |
| **P1 Contracts** | Dec 2–3 (QoreChain deadline Dec 2; keep it light) | ChequeRegistry + tests + invariant | `forge test` green, ≥90% coverage |
| **P2 Deploy + scripts** | Dec 4 | Deploy (demo `ROUTE_DELAY` 120 s); scripts: register + seal, plan, cheques, cash, bounce, cancel, blocked redirect, PQ payout change | Explorer links for each |
| **P3 Worker** | Dec 5 | Indexer, relayer, webhooks | Demo merchant receives verified webhooks for all 5 event types |
| **P4 Frontend** | Dec 6–7 | Plan link, cheque book, merchant + PQ key card, drill, receipts, split-screen demo | 60–75 s path works from a fresh browser |
| **P5 Should-haves + polish** | Dec 8 | DNS verification, CSV, copy + accessibility | — |
| **P6 Docs, video, submit** | Dec 9–10 | §10 docs; ≤2:30 video (aha before 1:00); clarity test; slides; bug bash; **submit Dec 10** | Submission confirmed |
| Demo Day | Dec 15 06:00 | Live if in the top 5 | — |

---

## 12. Pitch (≤ 2:30 video, six slides)

1. **Problem:** stablecoin bills get paid only when customers remember. And once you *do* have recurring income, "we changed our bank details" becomes the most valuable attack on it.
2. **Demo:** write cheques → one cashes → the stolen-key redirect fails → a PQ-signed change goes through with notice.
3. **Who it's for:** small SaaS, hosting and landlords. Market size: unknown.
4. **Business model:** ~0.5% per cashed cheque; first 100 users; any outreach replies as traction.
5. **Why Aevum / QDay:** "A year of future income is a long-horizon asset. On Aevum, its payout route is sealed with ML-DSA-65 and verified on-chain by QDay's post-quantum verifier, and tUSD8's dated EIP-3009 transfers make cheques work with no allowance and no custody."
6. **What's next:** move the seal into QDay's native ML-DSA accounts (2027 roadmap); paymaster for gasless cancel; split routes.

---

## 13. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Deployed verifier ABI or encoding differs from expectations | Med | P0(a) first; fallback: deploy our own copy (credited) |
| tUSD8 lacks `receiveWithAuthorization` / `cancelAuthorization` | Low–Med | P0(b); fallback in P0 row |
| ~3.7M gas per PQ action drains relayer gas | Low | PQ only on register and route changes, never per cheque; claim faucets daily |
| Judges compare the drill with Signatory's | Med | Different asset: Signatory protects a spending account; Chequebook protects the *routing of future income* across many customers. Say so in one line |
| N signatures feel heavy | Med | Cheque previews + counter; demo uses 3 |
| Bandwidth (QoreChain Dec 2) | High | Should items are cut first |
