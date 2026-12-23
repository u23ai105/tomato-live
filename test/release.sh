#!/usr/bin/env bash
# Only this script's randomly named Compose project and scratch directory are removed.
set -euo pipefail
umask 077
repo=$(pwd)
work=$(mktemp -d)
export COMPOSE_PROJECT_NAME="tomato-check-$$"
cp deploy/runtime/{compose.yaml,*.sh,*.conf} "$work/"
cd "$work"
cleanup() {
  if [[ -n "${driver:-}" ]]; then kill "$driver" 2>/dev/null || true; fi
  docker compose down --volumes >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
mkdir -p edge acme certs/live/tomato
for key in DB_PASSWORD JWT_SECRET RUNTIME_PASSWORD PAYMENT_WEBHOOK_SECRET; do
  echo "$key=$(openssl rand -hex 32)" >>.env
done
echo 'HTTP_BIND=127.0.0.1:0' >>.env
echo 'HTTPS_BIND=127.0.0.1:0' >>.env
openssl req -nodes -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days 1 \
  -subj /CN=localhost -addext 'subjectAltName=IP:127.0.0.1' -keyout certs/live/tomato/privkey.pem \
  -out certs/live/tomato/fullchain.pem
export NODE_EXTRA_CA_CERTS="$work/certs/live/tomato/fullchain.pem"
sed 's/PUBLIC_IP/127.0.0.1/g' http.conf >edge/http.conf
cp https.conf edge/
bash start.sh
docker compose up -d edge
export SIMULATOR_URL="https://$(docker compose port edge 443)"
for i in {1..25}; do
  if curl -fsS --cacert "$NODE_EXTRA_CA_CERTS" "$SIMULATOR_URL/docs" >/dev/null; then break; fi
  sleep 1
done
sql() { docker compose exec -T db psql -U tomato -d tomato -Atqc "$1"; }
docker compose stop worker
node --env-file=.env "$repo/scripts/run-simulator.mjs" --riders 4 --orders 8 >driver.log 2>&1 &
driver=$!
for i in {1..40}; do
  [[ $(sql "select count(*) from dispatch_jobs where finished_at is null") == 8 ]] && break
  sleep 1
done
if [[ $(sql "select count(*) from dispatch_jobs where finished_at is null") != 8 ]]; then
  cat driver.log; docker compose logs --tail=8 api; exit 1
fi
[[ $(sql "select count(*) from offers") == 0 ]]
echo "8 orders queued without workers"
docker compose start worker
if ! wait "$driver"; then cat driver.log; exit 1; fi
driver=''
cat driver.log
bash backup.sh
docker compose exec -T db createdb -U tomato restore_test
docker compose exec -T db pg_restore --exit-on-error --no-owner --no-privileges -U tomato -d restore_test <backups/*.dump
[[ $(docker compose exec -T db psql -U tomato -d restore_test -Atqc "SELECT count(*) FROM orders WHERE status='DELIVERED'") == 8 ]]
docker compose restart db
docker compose up -d --wait db
[[ $(sql "select count(*) from orders where status='DELIVERED'") == 8 ]]
for container in $(docker compose ps --all -q api worker); do
  [[ $(docker inspect -f '{{.RestartCount}}:{{.State.Running}}' "$container") == '0:true' ]] || {
    echo 'Unexpected app restart during database recovery' >&2; exit 1;
  }
done
curl -fsS --cacert "$NODE_EXTRA_CA_CERTS" "$SIMULATOR_URL/api/health" |grep -q '"ok"'
if [[ "${1:-}" == --load ]]; then
  # Move beyond the previous run's 60 s eligibility window. No timestamps or
  # active assignments are rewritten for the second workload.
  sleep 61
  node --env-file=.env "$repo/scripts/run-simulator.mjs" --riders 100 --orders 300 --seconds 120 --streams 300
  [[ $(sql "select count(*) from orders where status='DELIVERED'") == 308 ]]
  [[ $(sql "select count(*) from (select order_id from offers group by order_id having count(*)<>1) d") == 0 ]]
  [[ $(sql "select count(*) from riders where active+reserved<>0") == 0 ]]
  [[ $(sql "select count(*) from dispatch_jobs where finished_at is null") == 0 ]]
  sql "select round((percentile_cont(.95) within group (order by extract(epoch from f.offered_at-o.ready_at)*1000))::numeric) as p95_ms from orders o join offers f on f.order_id=o.id where o.total_paise=14950 and o.created_at>(select created_at from orders order by created_at limit 1 offset 7)"
fi
echo "Release, worker recovery, TLS, SSE, restart persistence and backup restore passed"
