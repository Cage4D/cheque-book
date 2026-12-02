# Chequebook. Run inside WSL with Node 22 (nvm use) and Foundry.
.PHONY: verify-domain drill proof dev install build test test-fork coverage gas check-opcodes vectors spikes verify deploy-aevum sync-addresses seed-demo parity db-start db-migrate api-dev test-backend api-smoke demo-all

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

# ── local backend (Postgres 18 in .dev/pg on :5433; no docker needed) ──
db-start:
	@[ -d .dev/pg ] || (mkdir -p .dev && /usr/lib/postgresql/18/bin/initdb -D .dev/pg -U cage --auth=trust >/dev/null && printf "port = 5433\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '$(CURDIR)/.dev'\n" >> .dev/pg/postgresql.conf)
	/usr/lib/postgresql/18/bin/pg_ctl -D .dev/pg -l .dev/pg.log -w start || true
	-/usr/lib/postgresql/18/bin/createdb -h 127.0.0.1 -p 5433 -U cage chequebook 2>/dev/null

db-migrate:
	cd packages/jobs && set -a && . ../../.env && set +a && pnpm migrate:deploy

api-dev:
	pnpm --filter @chequebook/api dev

# Local stack without Docker: Postgres + API + a ticker doing what cron-job.org does in production
dev:
	./scripts/dev.sh

# jobs (relayer nonce lock) + api (supertest on an Aevum fork); needs db-start, anvil, network
test-backend:
	pnpm --filter @chequebook/jobs test
	pnpm --filter @chequebook/api test

api-smoke:
	pnpm --silent --filter @chequebook/scripts api-smoke $(API_BASE)

# cron-job.org tick jobs (needs CRONJOB_API_KEY in .env): make cron-setup | cron-status | cron-pause | cron-resume
cron-%:
	pnpm --silent --filter @chequebook/scripts cron-jobs $*

# §12 steps 3–6 + route events on the deployed stack, hands-off (cron ticks do the work)
demo-all:
	pnpm --silent --filter @chequebook/scripts demo-flow $(API_BASE)

# Q-Day drill on the live API (refreshes the replay specimen first)
drill:
	pnpm --silent --filter @chequebook/scripts drill $(API_BASE)

# Regenerate docs/PROOF.md from deployments/aevum-44005/*.json (+ receipts for gas)
proof:
	pnpm --silent --filter @chequebook/scripts proof

# DNS badge for Northwind: make verify-domain DOMAIN=northwind.example.com (publish the TXT record first)
verify-domain:
	pnpm --silent --filter @chequebook/scripts verify-domain $(DOMAIN) $(API_BASE)
