# Phase Report: BE-1 Contracts

**Result:** exit criteria met.
- `forge test` is green: 45 tests pass offline, and the fork suite passes 3/3 with `FORK=true`.
- `ChequeRegistry` coverage: **100% of lines** (148/148) and 97% of branches.
- The invariants pass over 256 runs × 500 calls.
- No forbidden opcodes in any contract.

## Built
| Path | What |
|---|---|
| `contracts/src/interfaces/IERC3009.sol`, `IPQVerifier.sol` | as in §4.1 |
| `contracts/src/pq/MLDSA65VerifierAdapter.sol` | Uses the encoding confirmed in BE-0: `staticcall(verifier, pk ‖ sig ‖ digest)` and checks the result is one 32-byte word equal to 1. Wrong lengths, a revert or odd return data all give `false`, never a revert |
| `contracts/src/ChequeRegistry.sol` | §4.2–4.4, plus the changes listed below |
| `packages/shared/src/pq.ts` | `pqDigest`, `pqParamsHash`, `pqKeyHash`, `mldsa65Keygen/Sign/Verify`, `verifierCalldata`. Browser-safe (no `Buffer`) |
| `scripts/pq-vectors.ts` → `contracts/test/fixtures/pq-vectors.json` | 19 deterministic ML-DSA-65 signatures (noble, ctx="") |
| `contracts/test/fixtures/mldsa65_v3.hex` | The verifier bytecode, byte-identical to the one on Aevum. Unit tests place it at the real address |
| `contracts/test/{Adapter,ChequeRegistry,Fuzz}.t.sol`, `invariant/`, `fork/`, `mocks/` | the test suites |
| `scripts/check-opcodes.ts`, `Makefile`, `.github/workflows/contracts.yml` | Shanghai opcode gate, build/test targets, CI |

## Changes from the spec (please review)
1. **Pre-checks in `tryCash`** (you chose this in-session). Before calling the token, `tryCash` now:
   - checks the cheque's EIP-712 signature against tUSD8's `DOMAIN_SEPARATOR`, using ERC-1271 for contract wallets and `ecrecover` with low-s and v ∈ {27, 28} otherwise, as FiatToken v2.2 does
   - checks `authorizationState`
   - reverts with **`BadChequeSignature`** or **`ChequeUsed`** if either fails.

   So `ChequeBounced` only ever means the token rejected a valid, unused cheque, which in practice means insufficient balance. The fuzz case "tampered cheque" now ends in `BadChequeSignature` (a revert), not a bounce.
2. **The `NotDue` boundary is strict: `now <= validAfter` → `NotDue`.** The spec says `now ≥ validAfter` passes, but FiatToken requires `now > validAfter`. With the spec's rule, the boundary second would show up as a false bounce. The fork test proves the real tUSD8 rejects at exactly `validAfter`.
3. **New errors** for checks the spec requires but doesn't name:
   - `NotOwner`, `NotAttestor` (permission checks)
   - `InvalidPlan` (createPlan bounds)
   - `AlreadyRegistered` (one merchant per admin, matching `Merchant.admin @unique` in the DB)
   - `BadChequeSignature`, `ChequeUsed` (the pre-checks above)
   - `ForwardFailed`, `Reentrancy`
4. **Encodings I chose where the spec was silent.** `@chequebook/shared` must match these, and the parity test covers them:
   - Action ids are `keccak256("REGISTER")` and so on.
   - `CANCEL_PAYOUT_CHANGE` params hash is `keccak256("")`.
   - `REGISTER` signs nonce 0, and the merchant's `pqNonce` starts at **1** after registering.
   - `ROTATE_KEY`: both keys sign the same digest.
5. **Extra view functions** for the API, worker and frontend: `pqDigest(...)`, `chequeNonce(...)`, `chequeWindow(...)`, `merchantIdOf(admin)`. There is also a `PQVerifierLocked` event; it isn't called `VerifierLocked` because that name is taken by the error.
6. **`cancelPayoutChange` with nothing pending** reverts `NoPendingChange` *before* the PQ check, so it doesn't spend 3.7M gas.

## Tests
- **Unit (40):**
  - every function, both success and every revert
  - PQ paths use the real verifier bytecode and the real ML-DSA-65 vectors
  - parity: the digests built in TypeScript equal `reg.pqDigest` for all actions
  - drill cases: forged signature, replayed signature, admin key with no PQ signature, cross-merchant replay
  - the token can't be called directly to cash a cheque, a payout change before the delay doesn't route money, and the old key stops working after rotation
- **Fuzz (4 × 256 runs):**
  - a tampered `(startTime, i)` never cashes
  - cross-plan replay fails
  - timing: at or before `validAfter` → `NotDue`; at or after `validBefore` → `Expired`
  - exactly the plan amount is paid, or the cheque bounces; never a partial payment
- **Invariant (256 × 500 calls):**
  - the registry's tUSD8 balance is 0
  - the payout changes only through `activatePayout` after `routeDelay`
  - value conservation: what payers lose equals what payouts receive
  - the handler mixes cash, bounce, cancel, schedule, cancel-change, activate (some calls wait out the delay) and a forged redirect by an attacker holding the admin key

  The invariant suite uses a mock PQ verifier for speed. Unit and fork tests use the real one.
- **Fork (`make test-fork`): the real tUSD8 and the real verifier on Aevum state.** It runs register → plan → the not-yet-valid boundary → bypass rejected → cash → bounce → retry → cancel, then forged and replayed PQ signatures, schedule, cancel-change, activate, and rotate.

## Gas (fork, registry call frame only; an on-chain tx adds 21k + calldata, ≈ +105k for PQ calls)
| Function | Gas |
|---|---|
| `registerMerchant` (1 ML-DSA-65 verify) | 3,972,572 |
| `schedulePayoutChange` | 3,864,611 |
| `cancelPayoutChange` | 3,846,682 |
| `rotatePQKey` (2 verifies) | 7,655,418 |
| `activatePayout` | 33,702 |
| `createPlan` | 118,359 |
| `tryCash`: cashed | 161,861 |
| `tryCash`: bounced | 130,384 |
| `cancel` | 81,096 |

`tryCash` costs about 48k more than the BE-0 spike receiver. That is the pre-check (`DOMAIN_SEPARATOR` + `authorizationState` + `ecrecover`), the reentrancy lock, and the plan/merchant storage reads.

## How to run
```
nvm use 22 && pnpm install && git submodule update --init
make test         # offline
make test-fork    # needs RPC
make coverage
make check-opcodes
```

## Open issues
- `src/spike/SpikeReceiver.sol` is kept for the BE-0 scripts and is excluded from coverage. It can be deleted after BE-2.
- The `Reentrancy` branch is the one uncovered branch. It can't be reached with tUSD8, which has no hooks.
- The MCOPY note from BE-0 still applies: self-test new keys with `eth_call` at registration (BE-3 API).
