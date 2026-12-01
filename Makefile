# Chequebook. Run inside WSL with Node 22 (nvm use) and Foundry.
.PHONY: install build test test-fork coverage gas check-opcodes vectors spikes verify deploy-aevum sync-addresses seed-demo parity

install:
	pnpm install
	git submodule update --init --recursive

build:
	cd contracts && forge build
	pnpm -r build

test:
	cd contracts && forge test

# Real tUSD8 + real ML-DSA-65 verifier on an Aevum fork (shanghai).
test-fork:
	cd contracts && FORK=true forge test --match-path 'test/fork/*' -vv

coverage:
	cd contracts && forge coverage --no-match-path 'test/fork/*' --report summary

gas:
	cd contracts && FORK=true forge test --match-path 'test/fork/*' -vv | grep -E '^\s+gas '

check-opcodes: build
	pnpm --silent --filter @chequebook/scripts check-opcodes

vectors:
	pnpm --filter @chequebook/scripts pq-vectors

spikes:
	pnpm spike:pq && pnpm spike:erc3009

# Reproducible verification of the Aevum deployment (explorer verification is broken).
verify:
	cd contracts && forge build
	pnpm --silent --filter @chequebook/scripts verify

deploy-aevum:
	cd contracts && set -a && . ../.env && set +a && forge script script/Deploy.s.sol --rpc-url aevum --legacy --slow --broadcast

sync-addresses:
	cd contracts && forge build
	pnpm --silent --filter @chequebook/scripts sync-addresses

# Solidity → TS and TS → Solidity parity (regenerates contracts/test/fixtures/parity.json).
parity:
	cd contracts && forge test --match-path test/Parity.t.sol
	pnpm --filter @chequebook/shared build
	pnpm --filter @chequebook/shared test

# Northwind Hosting demo merchant: register (ML-DSA-65) + "Starter" plan. Idempotent.
seed-demo:
	pnpm --silent --filter @chequebook/scripts seed-demo
