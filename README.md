# Chequebook

**Post-dated stablecoin cheques with a post-quantum payout seal**, on QDay Aevum testnet (chain 44005).

A customer writes a small book of dated **tUSD8** cheques to a business in one sitting. Each cheque:
- can only be cashed on or after its date, for exactly its amount
- always lands at the business's **payout address, sealed with ML-DSA-65** and verified on-chain

Changing that address needs the business's post-quantum key, takes effect only after a delay, and triggers notices. A stolen everyday wallet key can't redirect a single cheque.

- **API:** https://chequebook-api.vercel.app/v1 (docs: `/v1/docs`)
- **Frontend:** built in a separate session (link to be added)
- **Builder:** Cage4D, Aevum Builder Challenge #1 (QDay / DoraHacks)

## Why post-quantum matters here
- **The long-horizon asset is the payout route.** A year of cheques from many customers is a year of future income, and whoever controls "where cheques pay" controls all of it.
- **How that route gets attacked:** today by phishing, and later by quantum key recovery against any ECDSA key that has signed on-chain.
- **What protects it:** Chequebook puts that one decision behind **ML-DSA-65** (FIPS 204), verified on-chain by the eth-act/ml-dsa-fv verifier deployed on Aevum.

See [docs/SECURITY.md](docs/SECURITY.md) for the threat model and honest limits. In short, customer cheque signatures are still ECDSA, because tUSD8 requires it.

## How it works
- **A cheque is an EIP-3009 `ReceiveWithAuthorization` to the registry.** Only the registry can cash it, it forwards to the sealed payout in the same tx, and it never holds tUSD8.
- **No allowance, no custody, no deposit.** Bounces are recorded on-chain and retried; a bounce never charges twice.
- **Cancel is gasless:** the payer signs, and the relayer submits.
- **Payout changes:**
  - Each one needs an ML-DSA-65 signature at the merchant's current `pqNonce`.
  - It waits out a delay (24 h in production, 120 s in the demo).
  - It emits webhooks so customers can cancel the rest of their cheques.
- **Signed webhooks:** HMAC-signed, with retries and a delivery log. The demo merchant "Northwind Hosting" verifies them live.
- **Q-Day drill:** someone holding the stolen ECDSA admin key tries a forged ML-DSA signature and a replayed one. Both are **mined reverts** with `BadPQSignature`.

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Flows: [docs/WORKFLOWS.md](docs/WORKFLOWS.md) · API: [docs/API.md](docs/API.md) · Webhooks: [docs/WEBHOOKS.md](docs/WEBHOOKS.md) · Deploy: [docs/DEPLOY.md](docs/DEPLOY.md)

## Deployment (Aevum 44005)
| Contract | Address |
|---|---|
| ChequeRegistry | [`0x2eaa68A154b7C8535012B678fd863921b0C84aff`](https://explorer-test.qday.info/address/0x2eaa68A154b7C8535012B678fd863921b0C84aff) |
| MLDSA65VerifierAdapter | [`0xC16Ad6ec8EC9705F552035C5d2f73F212EdC3259`](https://explorer-test.qday.info/address/0xC16Ad6ec8EC9705F552035C5d2f73F212EdC3259) |
| ML-DSA-65 verifier (eth-act/ml-dsa-fv v3, third party) | `0x3066c6fff86d50FcEC743A6CD9f363e710919919` |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483` |

- **Contract sources:** commit `f97d42a`; deploy commit `137b563`. The verifier is locked.
- **Source verification:** the explorer's is broken, so `make verify` reproduces both contracts from source; see [deployments/aevum-44005/VERIFY.md](deployments/aevum-44005/VERIFY.md).
- **Every demo transaction** with explorer links and gas: [docs/PROOF.md](docs/PROOF.md).

## Repo
```
contracts/          Foundry (shanghai): ChequeRegistry, MLDSA65VerifierAdapter, tests (unit/fuzz/invariant/fork)
packages/shared/    @chequebook/shared: typed data, PQ digests, ML-DSA helpers, ABIs, Zod (used by the frontend too)
packages/jobs/      Prisma, advisory-lock relayer, indexer, relay/txtrack/webhook ticks
apps/api/           NestJS API on Vercel (one function) + tick routes + Northwind demo site
scripts/            spikes, vectors, verify, seed, demo flow, drill, proof, cron-job.org setup, make dev
docs/               specs, phase reports, architecture, security, workflows, webhooks, API, deploy, PROOF
```

## Run it
```bash
nvm use 22 && pnpm install && git submodule update --init
make test            # contracts: unit + fuzz + invariant (real ML-DSA-65 bytecode)
make test-fork       # contracts against real tUSD8 + verifier on an Aevum fork
make test-backend    # jobs + API on an Aevum fork with a throwaway Postgres DB
make dev             # local API + ticker, no Docker
```

MIT licensed. Third-party credits are in [NOTICE](NOTICE).
