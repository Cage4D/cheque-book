# Phase Report: BE-0 Spike (go/no-go)

**Result: GO.** Both spikes work on Aevum (chain 44005). The ML-DSA-65 verifier's interface and encoding are confirmed below.

## Built
| Path | What |
|---|---|
| `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.nvmrc` (22) | pnpm workspace (`packages/*`, `apps/*`, `scripts`) |
| `contracts/` | Foundry, `evm_version = "shanghai"`, solc 0.8.28, forge-std as a git submodule |
| `contracts/src/spike/SpikeReceiver.sol` | test receiver: `receiveWithAuthorization` → forward to payout in the same tx; `cancelAuthorization` relay. Its bytecode contains no forbidden opcodes |
| `packages/shared/src/{chains,addresses,index}.ts` | `aevum` chain, tUSD8 / verifier addresses, tUSD8 EIP-712 domain |
| `apps/api`, `apps/worker`, `prisma/` | empty placeholders (BE-3/BE-4) |
| `scripts/pq-spike.ts`, `scripts/erc3009-spike.ts` | the two spikes (output goes to `scripts/out/`, which git ignores) |
| `.env.example`, `LICENSE` (MIT), `NOTICE`, `.gitignore` | `.env` is gitignored (mode 600) |

**Run:** `nvm use 22 && pnpm install && (cd contracts && forge build) && pnpm spike:pq && pnpm spike:erc3009`. Both need `SPIKE_PRIVATE_KEY` in `.env`.

## Spike (a): ML-DSA-65 verifier

### Confirmed ABI and encoding
- The deployed code at `0x3066…9919` (23,422 B) is **byte-identical** to `eth-act/ml-dsa-fv` `MlDsaOpt/65/v3/opt.hex` (upstream commit `e60adfe`, checked at HEAD `2483b01`; SHA-256 `20b7b62d…291a`).
- **There is no Solidity ABI and no function selector.** It uses the EIP-8355 raw-calldata interface:
  - `calldata = pk (1952 B) ‖ σ (3309 B) ‖ M (any length)`
  - FIPS 204 **pure** `ML-DSA.Verify(pk, M, σ, ctx = "")`, not HashML-DSA. The pk is the raw FIPS 204 encoding.
  - It returns one 32-byte word: `1` if the signature is valid, `0` otherwise (including calldata < 5261 B). It never reverts for a bad signature.
  - It is stateless, so `STATICCALL` works.
- **Encoding to use:** `M = the 32-byte PQ digest`, so calldata is 5,293 B. Sign with noble `ml_dsa65.sign(digest, secretKey)` (default empty context).
- **Adapter (BE-1):** `staticcall(verifier, pk ‖ sig ‖ digest)`, then require `success && returndata.length == 32 && word == 1`.

### On Aevum
| Check | Result |
|---|---|
| `eth_call` valid / tampered sig / wrong message / short calldata | `1` / `0` / `0` / `0` |
| **tx** [`0xe59d3721…cbcb`](https://explorer-test.qday.info/tx/0xe59d3721e012bdb2073ca283f7262aa8b65d37342e967295fe96b2188ff4cbcb) (block 4588187) | success. **The verifier returned `1`**, confirmed with `debug_traceTransaction` (callTracer) |
| Gas | **3,799,740 total**: 21,000 intrinsic + 84,292 calldata + **≈3,694,448 verifier execution**. At 1 gwei that is ≈0.0038 tQDAY |

### Shanghai caveat
- The bytecode contains **MCOPY (Cancun) at 2 sites**, and Aevum rejects it. I probed it: `invalid opcode: MCOPY`.
- Upstream docs say MCOPY runs only on ExpandA's "sixth squeeze" path. That path depends only on the public key's ρ and has probability ≈10⁻³⁸, so it is unreachable in practice.
- Mitigation:
  - Self-test each new key with an `eth_call` at registration.
  - Run fork tests under `--hardfork shanghai`.
  - Record this in `docs/SECURITY.md`.

## Spike (b): EIP-3009 with tUSD8 on Aevum

### Token facts
- tUSD8 is a FiatTokenV2 proxy (impl `0xd6be708f…7597`).
- `name()` returns "tUSD8" and `version()` returns "2". It has 6 decimals, and balances are in storage slot 11.

### Setup
- Payer and gas payer: `0xA78f46D7…9F2B2`.
- Receiver: `0x49eac3a5…ed4c`.
- Payout: a fresh address, `0x3cf5b18a…4A5E`.

### Transactions
| Step | Tx | Gas |
|---|---|---|
| Deploy SpikeReceiver | [`0x86439363…785b`](https://explorer-test.qday.info/tx/0x86439363fc40d4e48d187c0be2c9e9cb83880ad54f6cef62dfd72e39dbb3785b) | 333,840 |
| **Cash cheque A** (`receiveWithAuthorization` + forward) | [`0xc218f53d…384c`](https://explorer-test.qday.info/tx/0xc218f53d18a41e0ace3ab6f80b05fbd1cb4fc3b9eda252371f81eb87dd6b384c) | **114,158** |
| **Cancel cheque B** (`cancelAuthorization` via receiver) | [`0xb1bf65b2…5269`](https://explorer-test.qday.info/tx/0xb1bf65b2bf8efecea4870b3b97ed882866f59efd965f9988fc754328a9f05269) | **73,427** |

### What the transactions showed
- **Cheque A:** the token emitted `AuthorizationUsed, Transfer, Transfer`. `authorizationState` went false → true. **The receiver's balance was 0 after the tx**, the payout received +10,000 (0.01 tUSD8), and the payer paid exactly 10,000.
- **Cheque B:** the token emitted `AuthorizationCanceled`, and `authorizationState` went false → true.

### Negative checks (eth_call on Aevum)
All reverted with the expected FiatTokenV2 reasons:
- `caller must be the payee`: a direct EOA call. **This confirms a cheque can't be cashed except through the contract it names.**
- `authorization is used or canceled`: a replay of A, and cashing the cancelled B.
- `authorization is not yet valid`: an early cheque.

These revert strings are what `tryCash` will see on a bounce, and they can feed `reasonHash`.

## Notes for BE-1
- Map the token's revert strings so the API and worker can tell the bounce reasons apart: "transfer amount exceeds balance" vs. the signature and timing reasons above.
- The spike key has 0.9948 tQDAY and 4.99 tUSD8 left. It came from your one faucet claim, so it will act as the deployer/treasury and fund the other role keys by transfer. **Back up `.env`.**
- The 0.01 tUSD8 sent to the throwaway payout address is unrecoverable. That was intentional, to prove forwarding.
- Node 22 was installed via nvm and is pinned in `.nvmrc`. The shell default is still Node 26.

## Open issues
- The MCOPY note above.
- §14 open questions are still unanswered: whether using the deployed verifier is fine, multiple submissions, and AI tools.
