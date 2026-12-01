# Aevum deployment: source verification

The explorer's verification is broken, so this was reproduced with `make verify` (scripts/verify.ts) using Version: 0.8.28+commit.7893614a.Linux.g++, shanghai, optimizer 200 runs.
Sources are at commit `f97d42ab1934b89e6c94f281892409abdf241d96`.

| Contract | Address | Creation tx = solc bytecode ‖ args | Runtime = solc (immutables masked) | keccak256(runtime) | std-JSON sha256 |
|---|---|---|---|---|---|
| MLDSA65VerifierAdapter | [`0xc16ad6ec8ec9705f552035c5d2f73f212edc3259`](https://explorer-test.qday.info/address/0xc16ad6ec8ec9705f552035c5d2f73f212edc3259) | ✅ | ✅ | `0x195393e716ad662c2de4da28bc2b2ead6294be94c5f9cd840832cca42eb48062` | `195282774d2d6d4f…` |
| ChequeRegistry | [`0x2eaa68a154b7c8535012b678fd863921b0c84aff`](https://explorer-test.qday.info/address/0x2eaa68a154b7c8535012b678fd863921b0c84aff) | ✅ | ✅ | `0x3b664327ad85019b655637d28fcadbfc8f131fc3de0ead9c075b76472fa5dd8b` | `53df833e897c060a…` |

To reproduce it yourself: `solc --standard-json < deployments/aevum-44005/<Name>.input.json`, then compare the result against `eth_getCode` and the creation tx input.
