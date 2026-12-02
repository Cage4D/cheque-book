# Security

## What is post-quantum here, and why it matters
A chequebook is a **forward commitment of money**: a merchant holding a year of cheques from many customers holds a year of future income. The single point of failure is the **payout route** ("where cheques pay"):
- Today it's attacked with "we changed our bank details" phishing.
- In the long run, by a quantum attacker who derives an ECDSA private key from the public key of any address that has already signed on-chain.

Chequebook seals that route with **ML-DSA-65** (FIPS 204), verified on-chain:
- **Who can change the payout:** setting or changing it needs an ML-DSA-65 signature from the merchant's PQ key over a domain-separated digest. The digest is bound to the chain id, the registry, the action, the merchant, the params, a per-merchant `pqNonce`, and a deadline.
- **What the everyday key can do:** the merchant's ECDSA admin wallet can create plans, but **can't redirect money**. The Q-Day drill shows this live (two mined reverts with `BadPQSignature`).
- **The delay:** a payout change only takes effect after `routeDelay` (24 h in production, 120 s in the demo). It emits events and webhooks, and customers can cancel their remaining cheques during the delay.
- **No other way to cash:** cheques are `ReceiveWithAuthorization` to the registry, so tUSD8 refuses anyone else (`caller must be the payee`). The registry forwards to the sealed payout in the same tx and never ends a tx holding tUSD8. This is an invariant test.

### Honest limits
- **Customer signatures are ECDSA,** because tUSD8 verifies EIP-3009 signatures that way. A customer's wallet isn't made quantum-safe.
- **What is quantum-safe is the routing of the merchant's future income.** That's the long-horizon asset.
- **Could-have:** a customer paying from an ML-DSA account (ERC-1271) would make both ends post-quantum. `tryCash` already supports ERC-1271 payers.

## Threat model
| Attacker has… | Can | Can't |
|---|---|---|
| The merchant's ECDSA admin key | Create or deactivate plans | **Change the payout** (needs ML-DSA), replay old PQ signatures (`pqNonce`), cash cheques to itself |
| The relayer key (server) | Spend relayer gas; send cheques that are due | Move money anywhere except the sealed payout; change routes (needs ML-DSA) |
| The attestor key | Mislabel or verify domains (cosmetic badge) | Move money |
| `TICK_SECRET` | Trigger ticks, spending relayer gas on actions **anyone** may already take: cashing due cheques, activating matured routes | Anything else. Ticks only take permissionless protocol actions |
| The contract owner | Change the attestor | Swap the PQ verifier: `lockVerifier()` was called at deploy ([tx](https://explorer-test.qday.info/tx/0x706f93cc448623b63709c142c3e4b7e5e346b060fc022262e4ec08685032c81c)) |
| A database compromise | Read cheques (which are public data once cashed) and webhook URLs | Read webhook secrets (AES-256-GCM with `WEBHOOK_SECRET_KEY`); forge PQ actions (the server verifies ML-DSA and the chain re-verifies) |
| A payer submitting garbage | Nothing. Every cheque signature is verified before storing, and the registry re-checks it on-chain | Make fake bounces (a bad signature or used nonce **reverts**; it doesn't bounce) |

## Keys and secrets
- **Where they live:** only in env (`.env` locally, gitignored, mode 600; Vercel production env vars, marked sensitive). They're never in the repo or in logs.
  - `RELAYER_PRIVATE_KEY`: gas only, holds no tUSD8
  - `ATTESTOR_PRIVATE_KEY`
  - `DEMO_ADMIN_PRIVATE_KEY`, `DEMO_FUNDER_PRIVATE_KEY`: testnet demo only
  - `WEBHOOK_SECRET_KEY`, `JWT_SECRET`, `TICK_SECRET`
- **What the server never handles:** PQ private keys or customer ECDSA keys. The Northwind demo key card is a testnet fixture in `.secrets/` (gitignored).
- **Sessions:** SIWE (EIP-4361) with single-use 10-minute nonces, `chainId` 44005, and the domain pinned to the frontend or API host. The result is an HS256 JWT in an httpOnly cookie (12 h), `SameSite=None; Secure` over HTTPS.
- **Rate limits:** 60 requests/min/IP, stored in Postgres; the drill is limited to 1 per 30 s per IP and 20 per hour; the faucet to once per address.

## Gas (Aevum, measured)
| Action | Gas |
|---|---|
| `registerMerchant` (1 ML-DSA-65 verify) | 4,013,535 (tx) |
| `schedulePayoutChange` / `cancelPayoutChange` | about 3.88–3.90M (tx) |
| `rotatePQKey` (2 verifies) | about 7.66M (fork) |
| Drill revert (forged or replayed signature; the verify still runs) | about 3.9M each |
| `tryCash` cashed / bounced | about 117–134k / 128k (tx) |
| `cancel` | 78k (tx) |
| `activatePayout` | 29k (tx) |
| Raw verifier call (BE-0 spike) | 3,799,740 (tx), about 3.69M of it execution |

At about 1 gwei, one PQ action costs about 0.004 tQDAY. PQ is only used for registration and route changes, never per cheque.

## Verifier notes
- The verifier at `0x3066…9919` is **byte-identical** to eth-act/ml-dsa-fv `MlDsaOpt/65/v3` (formally verified in Lean). See BE-0.
- **MCOPY:**
  - Aevum is a Shanghai chain and rejects MCOPY (`invalid opcode`). The v3 bytecode contains MCOPY at two sites, only on ExpandA's "sixth squeeze" path.
  - Whether that path runs depends only on the public key's ρ, and its probability is about 10⁻³⁸, so it's unreachable in practice.
  - If it were hit, the adapter's `staticcall` would fail, giving `false` and then `BadPQSignature`. That fails safe: no funds move.
  - `POST /merchants/pq/self-test` checks a new key against the deployed verifier before registering.
- **The owner can't swap the verifier mid-demo:** `lockVerifier()` is one-way.
- **Our contracts:** CI checks every one of our contracts for forbidden opcodes (`make check-opcodes`).

## Verification
Explorer source verification is broken, so `make verify` reproduces both contracts from their standard-JSON input with plain `solc` 0.8.28. The on-chain creation input must equal the compiled bytecode plus the constructor args, and the runtime code must match with only the immutable slots masked. See `deployments/aevum-44005/VERIFY.md`.
