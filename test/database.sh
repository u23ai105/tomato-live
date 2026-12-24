#!/usr/bin/env bash
set -euo pipefail
# Never use a developer's configured database for destructive integration fixtures.
export POSTGRES_PASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
container=$(docker run --rm -d --platform linux/amd64 -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgis/postgis:16-3.5)
trap 'docker stop -t 2 "$container" >/dev/null' EXIT
port=$(docker port "$container" 5432/tcp | cut -d: -f2)
export TOMATO_TEST_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:$port/postgres"
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then
    if [[ "${1:-}" == dashboard ]]; then
      shift
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      node --env-file-if-exists=.env test/dashboard.cjs "$@"
      exit 0
    fi
    if [[ "${1:-}" == support ]]; then
      shift
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      node --env-file-if-exists=.env test/support-demo.cjs "$@"
      exit 0
    fi
    if [[ "${1:-}" == proxy ]]; then
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      node test/edge.cjs
      exit 0
    fi
    if [[ "${1:-}" == simulate ]]; then
      shift
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      node test/simulator.cjs "$@"
      exit 0
    fi
    if [[ "${1:-}" == burst ]]; then
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      node test/burst.cjs
      exit 0
    fi
    if [[ "${1:-}" == rehearse ]]; then
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      TOMATO_REHEARSAL=true node --test --test-reporter=spec \
        --test-name-pattern='^(signed bytes|concurrent workers|acceptance waiting|standalone worker|SSE validates|support tools follow|dispatch walkthrough|readiness distinguishes)' \
        test/lifecycle.integration.cjs
      exit 0
    fi
    if [[ "${1:-}" == dispatch ]]; then
      DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
      node --test --test-name-pattern='dispatch walkthrough' test/lifecycle.integration.cjs
      exit 0
    fi
    node --test test/schema.integration.cjs
    node --test test/orders.integration.cjs
    docker exec "$container" createdb -U postgres dispatch_test
    export TOMATO_TEST_DATABASE_URL="${TOMATO_TEST_DATABASE_URL%/*}/dispatch_test"
    DATABASE_URL="$TOMATO_TEST_DATABASE_URL" node dist/db/migrate.js
    node --test test/lifecycle.integration.cjs
    exit 0
  fi
  sleep 1
done
echo 'Timed out waiting for PostgreSQL' >&2
exit 1
