#!/usr/bin/env bash
# Run from the runtime directory after supplying the release image and private .env.
set -euo pipefail
docker compose up -d --wait --wait-timeout 100 db
docker compose run --rm --no-deps migrate
docker compose exec -T db psql -v ON_ERROR_STOP=1 -U tomato -d tomato <<'SQL'
\getenv pw RUNTIME_PASSWORD
SELECT format('CREATE ROLE app_runtime LOGIN PASSWORD %L', :'pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_runtime') \gexec
GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON actors,creation_keys,order_events,dispatch_jobs,
 rider_locations,menu_items,offers,orders,payments,quota_windows,restaurants,riders,route_stops,worker_heartbeats TO app_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_runtime;
SQL
docker compose up -d --no-deps api worker
for i in {1..45}; do
  if docker compose exec -T api node -e "fetch('http://127.0.0.1:3000/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
    exit 0
  fi
  sleep 1
done
echo "Dispatch failed its readiness check" >&2
exit 1
