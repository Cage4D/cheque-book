# Phase Report: BE-2 Deploy + shared

**Result:** exit criteria met.
- The addresses are in `@chequebook/shared`.
- Parity tests are green in both directions, plus an opt-in check against live Aevum.
- Register and plan tx links are below.
- `make verify` reproduces both contracts' bytecode from source.

## Aevum deployment (chain 44005)
| Item | Value |
|---|---|
| **ChequeRegistry** | [`0x2eaa68A154b7C8535012B678fd863921b0C84aff`](https://explorer-test.qday.info/address/0x2eaa68A154b7C8535012B678fd863921b0C84aff) |
| **MLDSA65VerifierAdapter** | [`0xC16Ad6ec8EC9705F552035C5d2f73F212EdC3259`](https://explorer-test.qday.info/address/0xC16Ad6ec8EC9705F552035C5d2f73F212EdC3259) → verifier `0x3066…9919` |
| Settings | `routeDelay = 120 s` (demo); token tUSD8; **verifier locked** |
| Roles | owner = treasury `0xA78f…F9B2`; attestor `0x67b1…97AA` |
| Contract sources | commit `f97d42a`; deploy script + broadcast in `137b563` |

| Tx | Hash | Gas |
|---|---|---|
| Deploy adapter | [`0x62b997f4…e19e`](https://explorer-test.qday.info/tx/0x62b997f49f1fd289be10b1c27fc0036224612e06a3deadbb8426546ed97be19e) | 240,958 |
| Deploy registry | [`0xd7772446…4918`](https://explorer-test.qday.info/tx/0xd7772446b22a44ffb96174c56679dc998ca178e18a032afcd63d2e8bc0554918) | 2,403,645 |
| `lockVerifier()` | [`0x706f93cc…81c`](https://explorer-test.qday.info/tx/0x706f93cc448623b63709c142c3e4b7e5e346b060fc022262e4ec08685032c81c) | 29,751 |
| Fund demo admin (0.05 tQDAY) | [`0x023a9f86…ceb1`](https://explorer-test.qday.info/tx/0x023a9f863a7be71fdb8f29b3b1561a7986aff7955f6403215ccebf4089c2ceb1) | 21,000 |
| **`registerMerchant`**: Northwind, ML-DSA-65 verified on-chain | [`0xe2b6aa0c…5710`](https://explorer-test.qday.info/tx/0xe2b6aa0c60c23096336efac9224c9811c7a948fb32c8e72d895349de589e5710) | **4,013,535** |
| **`createPlan`**: "Starter", 0.5 tUSD8 / 120 s × 3, cashWindow 300 s | [`0x84eb8568…fa23`](https://explorer-test.qday.info/tx/0x84eb856862a6c2d1c20d53d76dbd49b814706cddbe8ccbbbfd667f666d79fa23) | 118,371 |

### Demo merchant
**Northwind Hosting** is merchant **1**, with plan **1**.
- Admin: `0x9b72…DeA7`
- Sealed payout: `0x8C1E…7B93`
- `pqKeyHash`: `0xba1b0a48…5df8`
- The ML-DSA-65 key card is at `.secrets/northwind.keycard.json` (gitignored, mode 600; a testnet demo key).

### Verification (`make verify` → `deployments/aevum-44005/VERIFY.md`)
- The standard-JSON input for each contract is exported and compiled with **plain solc 0.8.28** (shanghai, 200 runs).
- **The creation tx input equals solc's bytecode plus the constructor args**, and **the runtime code equals solc's output** with only the immutable slots masked. Both contracts pass both checks.
- Negative control: changing one comment in the source makes the check fail.

| Contract | keccak256(runtime) |
|---|---|
| ChequeRegistry | `0x3b664327ad85019b655637d28fcadbfc8f131fc3de0ead9c075b76472fa5dd8b` |
| MLDSA65VerifierAdapter | `0x195393e716ad662c2de4da28bc2b2ead6294be94c5f9cd840832cca42eb48062` |

## Built
| Path | What |
|---|---|
| `contracts/script/Deploy.s.sol` | adapter → registry → `lockVerifier()`. It guards on chain id and on the verifier's code size. `make deploy-aevum` |
| `scripts/verify.ts` | `make verify` (above) |
| `scripts/sync-addresses.ts` | `make sync-addresses`: generates `shared/src/deployments.ts` (addresses, deploy block, route delay, roles, tx hashes, source commit) from the broadcast, checked against on-chain reads. Also generates `shared/src/abis.ts` from Foundry artifacts plus a tUSD8 subset |
| `packages/shared/src/cheque.ts` | `chequeNonce`, `chequeDates`, `receiveAuthTypedData`, `cancelAuthTypedData`, `chequeBook` |
| `packages/shared/src/schemas.ts` | base Zod primitives + `zCreateChequebook`, `zPqPublicKey`, `zPqSignature` (the full route schemas come in BE-3) |
| `packages/shared/src/addresses.ts` | `REGISTRY`, `PQ_ADAPTER`, `TUSD8_DOMAIN`, and the pinned `TUSD8_DOMAIN_SEPARATOR` |
| `contracts/test/Parity.t.sol` → `test/fixtures/parity.json` | Solidity-computed vectors using the **deployed** registry address and the real tUSD8 domain (the formula is checked to equal the on-chain `DOMAIN_SEPARATOR`) |
| `packages/shared/test/parity.test.ts` | vitest suite, described below |
| `scripts/seed-demo.ts` | `make seed-demo` (idempotent) |
| CI | adds a parity-fixture drift check and the shared package's build + test |

### What the parity tests cover
- **Solidity → TypeScript:** 9 cheques across 3 plans, including edge values: nonce, dates, and the ReceiveWithAuthorization and CancelAuthorization EIP-712 digests. Also all 4 PQ digests.
- **TypeScript → Solidity:** the `pq-vectors.json` vectors still reproduce, and the ML-DSA-65 signatures still verify.
- **Live check (`LIVE=1`):** tUSD8's `DOMAIN_SEPARATOR`, and the deployed registry's `chequeNonce`, `pqDigest` and `verifierLocked`, all match the shared package. All 17 tests passed.

### How `seed-demo` works
1. Tops up the admin's gas from the treasury.
2. Creates a key card.
3. **Cross-checks the shared `pqDigest` against `registry.pqDigest`.**
4. **Self-tests the new key through the deployed adapter → verifier before spending gas** (the MCOPY mitigation from BE-0).
5. Registers the merchant and creates the plan.

## How to run
```
make test               # 46 forge tests (fork suite skipped offline)
make parity             # regenerate parity.json + shared typecheck + vitest
pnpm --filter @chequebook/shared test:live
make verify
make sync-addresses
make seed-demo          # no-op now (already seeded)
```

## Balances after BE-2
- Treasury: 0.9421 tQDAY, 4.99 tUSD8.
- Demo admin: 0.0450 tQDAY.
- Relayer, attestor and funder: unfunded. They get funded by transfer in BE-3/BE-4, when they first send transactions.

## Notes / open issues
- **The demo plan uses `cashWindow = 300 s`**, per the serverless revision (ticks run once a minute, so a bounce needs time for a retry).
- `.env.example` now lists every variable. `.env` holds the role keys and generated secrets (`TICK_SECRET`, `JWT_SECRET`, `WEBHOOK_SECRET_KEY`), is gitignored, and has mode 600. **Back up `.env` and `.secrets/`.**
- `SpikeReceiver` is still in `src/spike`. It isn't deployed by `Deploy.s.sol`, and it can be deleted whenever you like.
- §14 open questions are still open: whether using the deployed verifier is fine, multiple submissions, and AI tools.
