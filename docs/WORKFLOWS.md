# Workflows

Each flow lists who signs what and which transactions hit Aevum. Endpoints are under `https://chequebook-api.vercel.app/v1` (see [API.md](API.md)).

## 1. Register a merchant and seal the payout route (ML-DSA-65)
1. The browser generates an ML-DSA-65 key card (noble `ml_dsa65`). The secret key **never leaves the browser**.
2. The admin wallet signs in with SIWE: `POST /auth/nonce`, then `POST /auth/verify`, which sets an httpOnly session cookie.
3. `POST /merchants/prepare-register { pqPublicKey, payout, name }` returns `{ digest, deadline, pqKeyHash }`.
   - `digest = keccak256(abi.encode(PQ_DOMAIN, 44005, registry, keccak256("REGISTER"), 0, keccak256(abi.encode(admin, payout, pqKeyHash)), 0, deadline))`
4. Optional but recommended: `POST /merchants/pq/self-test { pqPublicKey, digest, pqSig }`. This checks the key against the **deployed** verifier, which catches the MCOPY edge case in [SECURITY.md](SECURITY.md).
5. **The admin wallet itself** sends `registerMerchant(pk, payout, deadline, pqSig)`, so `msg.sender` becomes the admin. The verifier checks ML-DSA-65 on-chain (about 4.0M gas), and the indexer picks it up.

## 2. Write a cheque book (payer)
1. `GET /plans/:id` returns the plan, the merchant badges (domain ✓, "payout sealed with ML-DSA-65" plus the seal tx) and a `startTimeSuggestion`.
2. The payer signs `count` EIP-712 `ReceiveWithAuthorization` messages, built by `chequeBook()` in `@chequebook/shared`. There's **no allowance and no deposit**.
3. `POST /chequebooks { planId, payer, startTime, cheques:[{i,v,r,s}] }`. The API rebuilds every nonce and date, verifies every signature (ERC-1271 for contract wallets), checks nonces on-chain, and **rejects the whole book on any failure**. A balance below the first cheque gives a `LOW_BALANCE` warning.

## 3. Cash (relay tick, hands-off)
- **Timing:** at the first tick after `validAfter`, the relay simulates `tryCash`, sends it, and sets the cheque to `CASHING`.
- **On chain:** the registry pulls exactly `amount` via `receiveWithAuthorization` and **forwards it to the sealed payout in the same tx**, emitting `ChequeCashed`.
- **Afterwards:** the next index tick sets `CASHED` and enqueues `cheque.cashed`.

## 4. Bounce and retry
- **Bounce:** if the payer can't cover a valid, unused cheque, `tryCash` records `ChequeBounced(bounceCount, reasonHash)` and **doesn't revert**. The cheque becomes `BOUNCED`.
- **Retry schedule:** 1, 5 and 15 min, then hourly. In demo mode it retries on the next tick (about 60 s). Retries continue until `validBefore`; after that the cheque becomes `EXPIRED` (`cheque.expired`).
- **No double charge:** a bounce never consumes the authorization, so a cheque can't be charged twice.
- **Errors that are not bounces:** a bad signature, a used nonce, or a cheque that isn't due yet **revert** instead (`BadChequeSignature`, `ChequeUsed`, `NotDue`), so they never look like bounces.

## 5. Cancel a future cheque (gasless for the payer)
1. The payer signs an EIP-712 `CancelAuthorization` and sends `POST /chequebooks/:id/cheques/:i/cancel`. The cheque becomes `CANCEL_REQUESTED`.
2. The relay tick sends `registry.cancel`, which calls tUSD8 `cancelAuthorization`. The cheque becomes `CANCELLED`, and a `cheque.cancelled` webhook goes out.
3. A cancel the payer makes directly on tUSD8 is also picked up, from tUSD8's `AuthorizationCanceled` event.

## 6. Change the payout address (PQ-sealed, delayed)
1. `POST /merchants/me/pq/prepare { action: "SCHEDULE_PAYOUT", params: { newPayout } }` returns a digest at the **current** `pqNonce`.
2. The key card signs the digest, then `POST /merchants/me/payout-change { newPayout, deadline, pqSig }`. The server verifies the signature off-chain first, then the relayer sends `schedulePayoutChange` (about 3.9M gas).
3. `RouteChangeScheduled` sets `pendingAt = now + routeDelay` (120 s in the demo, 24 h in production) and sends a `route.change_scheduled` webhook. Customers can cancel their remaining cheques during the delay.
4. Either:
   - **cancel the change:** `POST /merchants/me/payout-change/cancel`, which sends `route.change_cancelled`
   - **or let it activate:** the relay tick calls `activatePayout` once `pendingAt` passes, which sends `route.changed`

## 7. Rotate the ML-DSA key
`POST /merchants/me/pq/rotate { newPqPublicKey, deadline, sigOld, sigNew }`. The **old and new** keys sign the same `ROTATE_KEY` digest, and both are verified on-chain (about 7.7M gas). A `pq.key_rotated` webhook goes out.

## 8. Q-Day drill
`POST /demo/drill` simulates an attacker who stole the demo merchant's **everyday ECDSA admin key**:
- **A:** `schedulePayoutChange` to the attacker with a **forged** ML-DSA signature → **mined revert `BadPQSignature`**.
- **B:** a **replay** of the merchant's last real PQ-signed change → **mined revert `BadPQSignature`**, because the `pqNonce` has moved on.

Both are sent with explicit gas so the reverts appear on the explorer. The payout is unchanged. (This replaces the product spec's `PQSealRequired` wording.)

## 9. Domain badge
1. `POST /merchants/me/domain { domain }` returns the TXT record `_chequebook.<domain> = "chequebook-verify=<admin>"`.
2. Publish the record, then `POST /merchants/me/domain/verify`. The server resolves the TXT record, and the attestor key sends `setDomain(id, keccak256(domain))`.
3. The badge only counts while the hash matches the merchant's current domain.

## 10. Webhooks
See [WEBHOOKS.md](WEBHOOKS.md).
