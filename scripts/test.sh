#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-ballot-test-only}"
export COOKIE_SECURE=false
export OPTION_A=Male OPTION_B=Female
export CLAIM_IDLE_MS=2000
export VOTE_PORT="${VOTE_PORT:-18080}"
export RESULT_PORT="${RESULT_PORT:-18081}"
project="ballot-test-$$"
# Test settings come from the exports above, never the developer's local .env.
compose=(docker compose --env-file /dev/null -p "$project" -f docker-compose.yml -f compose.test.yml --profile test)
cleanup() {
  status=$?
  if ((status != 0)); then "${compose[@]}" logs --no-color --tail=100 || true; fi
  "${compose[@]}" down -v --remove-orphans
  exit "$status"
}
trap cleanup EXIT
"${compose[@]}" build
"${compose[@]}" run --rm --no-deps vote-test
"${compose[@]}" run --rm --no-deps result-test
"${compose[@]}" up -d --wait --wait-timeout 120 vote result worker redis db
"${compose[@]}" run --rm integration-test

# Hold messages pending while DB is unavailable, then restart workers.
"${compose[@]}" stop db worker
"${compose[@]}" exec -T redis redis-cli XADD votes '*' voter_id restart-test vote b
"${compose[@]}" exec -T redis redis-cli XREADGROUP GROUP vote-workers dead-worker COUNT 1 STREAMS votes '>'
"${compose[@]}" start worker
sleep 3
test "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$RESULT_PORT/healthz")" = 200
test "$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$RESULT_PORT/readyz")" = 503
"${compose[@]}" exec -T worker curl --fail --silent http://localhost:8080/healthz
if "${compose[@]}" exec -T worker curl --fail --silent http://localhost:8080/readyz; then
  echo 'Worker must not be ready while DB is unavailable'; exit 1
fi
"${compose[@]}" up -d --wait --wait-timeout 120 db worker result
"${compose[@]}" run --rm --no-deps integration-test python -c '
import time, psycopg
for attempt in range(120):
    with psycopg.connect() as conn:
        row = conn.execute("SELECT vote FROM votes WHERE id=%s", ("restart-test",)).fetchone()
    if row == ("b",):
        print("PASS: pending vote survives unavailable DB and worker restart")
        break
    time.sleep(0.5)
else:
    raise AssertionError("Pending vote was lost")
'
"${compose[@]}" restart redis db
"${compose[@]}" up -d --wait --wait-timeout 120 vote result worker redis db
"${compose[@]}" run --rm integration-test
echo "All app tests passed"
