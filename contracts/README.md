# contracts

Foundry project for Aevum (chain 44005, **Shanghai**: `evm_version = "shanghai"`, legacy txs).

| Contract | Purpose |
|---|---|
| `src/ChequeRegistry.sol` | PQ-sealed payout routes, plans, cheque cashing / bounce / cancel |
| `src/pq/MLDSA65VerifierAdapter.sol` | `IPQVerifier` over eth-act/ml-dsa-fv ML-DSA-65 v3 (`pk ‖ sig ‖ digest`, returns 1/0) |
| `src/spike/SpikeReceiver.sol` | BE-0 spike only |

```
make test        # unit + fuzz + invariant (real ML-DSA-65 bytecode etched; offline)
make test-fork   # real tUSD8 + real verifier on an Aevum fork
make coverage
make check-opcodes
make vectors     # regenerate test/fixtures/pq-vectors.json (deterministic)
```
