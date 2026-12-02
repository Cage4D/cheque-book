#!/usr/bin/env bash
# Local dev stack without Docker (spec §11, rev. BE-5): Postgres (project-local, :5433) + API (:4000) + a ticker
# that does what cron-job.org does in production: POST /v1/tick/all every 60 s with the TICK_SECRET bearer.
# Needs Node 22 (nvm use), pnpm, PostgreSQL server binaries (pg_ctl/initdb), and a filled-in .env.
# NOTE: .env keys are real testnet keys; local ticks send real Aevum txs for books in YOUR LOCAL database only.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "missing .env (cp .env.example .env and fill it in)"; exit 1; }
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
[ -x "$PG_BIN/pg_ctl" ] || { echo "PostgreSQL server binaries not found (set PG_BIN)"; exit 1; }
PORT="${PORT:-4000}"

if [ ! -d .dev/pg ]; then
  mkdir -p .dev
  "$PG_BIN/initdb" -D .dev/pg -U cage --auth=trust >/dev/null
  printf "port = 5433\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = '%s/.dev'\n" "$PWD" >> .dev/pg/postgresql.conf
fi
"$PG_BIN/pg_isready" -q -h 127.0.0.1 -p 5433 || "$PG_BIN/pg_ctl" -D .dev/pg -l .dev/pg.log -w start >/dev/null
"$PG_BIN/createdb" -h 127.0.0.1 -p 5433 -U cage chequebook 2>/dev/null || true

set -a; . ./.env; set +a
export DATABASE_URL="postgresql://cage@127.0.0.1:5433/chequebook" DIRECT_URL="postgresql://cage@127.0.0.1:5433/chequebook" PORT
pnpm --silent --filter @chequebook/jobs generate >/dev/null
pnpm --silent --filter @chequebook/jobs migrate:deploy

pnpm --silent --filter @chequebook/api exec tsx src/main.ts &
API_PID=$!
trap 'kill $API_PID 2>/dev/null; pkill -P $API_PID 2>/dev/null; exit 0' INT TERM EXIT
for i in $(seq 1 60); do curl -sf "http://localhost:$PORT/v1/config" >/dev/null && break; sleep 1; done
echo "API up: http://localhost:$PORT/v1/docs  (ticking every ${TICK_EVERY:-60} s; Ctrl-C to stop)"
while true; do
  curl -s -X POST -H "authorization: Bearer $TICK_SECRET" "http://localhost:$PORT/v1/tick/all" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(new Date().toISOString(),"tick",j.ok?"ok":"FAILED",(j.results||[]).map(r=>`${r.job}:${r.processed}`).join(" "))}catch{console.log("tick: bad response",s.slice(0,200))}})'
  sleep "${TICK_EVERY:-60}"
done
