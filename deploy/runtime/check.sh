#!/usr/bin/env bash
set -euo pipefail
# Don't treat a capacity shortage as a stalled worker. Unmatched work is
# rescheduled. Only a continuously overdue job counts as a processing failure.
sql() { docker compose exec -T db psql -U tomato -d tomato -Atqc "$1"; }
[[ $(sql 'SELECT 1') == 1 ]]
if [[ $(docker compose ps --status running -q worker | wc -l) -lt 2 ]]; then
  docker compose up -d --no-deps worker
fi
# Running containers can be hung. Only restart both when the DB responds
# and no successful poll has been observed for a full minute.
poll_ok=$(sql "SELECT EXISTS (SELECT 1 FROM worker_heartbeats WHERE last_poll > now()-interval '60 seconds')")
if [[ "$poll_ok" == f ]]; then
  echo 'No worker has completed a queue poll in 60s. Restarting workers.' >&2
  docker compose restart worker
  exit 1
fi
if [[ $(sql "SELECT EXISTS (SELECT 1 FROM dispatch_jobs WHERE finished_at IS NULL AND due_at < now()-interval '90 seconds' AND (lease_until IS NULL OR lease_until < now()))") == t ]]; then
  echo "Dispatch job overdue by over 90s. Check the queue and worker logs." >&2
  exit 1
fi
if ! curl --fail --silent --max-time 8 --insecure https://127.0.0.1/api/health >/dev/null; then
  # The probe runs only over loopback. Check the API before recycling the edge.
  if ! docker compose exec -T api node -e "fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.ok?0:1))"; then
    docker compose restart api
  else
    docker compose restart edge
  fi
  exit 1
fi
openssl x509 -checkend 86400 -noout -in certs/live/tomato/fullchain.pem
[[ $(df --output=pcent /var/lib/docker | tail -1 | tr -cd '0-9') -lt 85 ]] || { echo 'Disk above 85%' >&2; exit 1; }
