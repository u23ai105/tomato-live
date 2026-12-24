#!/usr/bin/env bash
# Additive schema changes only. Never roll the database back under active writers.
set -Eeuo pipefail
cd /opt/tomato
umask 077
install -d -m 700 previous
bash backup.sh
dumps=(backups/tomato-*.dump)
latest=${dumps[${#dumps[@]}-1]}
cp "$latest" previous/db.dump
cp compose.yaml start.sh check.sh https.conf previous/
docker image tag tomato-live:release tomato-live:previous
reload_edge() {
  cp https.conf edge/https.conf
  docker compose exec -T edge nginx -t
  docker compose exec -T edge nginx -s reload
}
recover() {
  echo 'Activation failed. Restoring prior image and configuration.' >&2
  cp previous/{compose.yaml,start.sh,check.sh,https.conf} .
  docker image tag tomato-live:previous tomato-live:release
  bash start.sh
  reload_edge
}
trap 'systemctl start tomato-check.timer' EXIT
systemctl stop tomato-check.timer tomato-check.service
trap 'trap - ERR; recover; exit 1' ERR
cp update/{compose.yaml,start.sh,check.sh,https.conf} .
docker image tag tomato-live:candidate tomato-live:release
bash start.sh
reload_edge
# Allow Nginx to forget the previous API address.
sleep 6
bash check.sh
curl -kfsS --max-time 8 https://127.0.0.1/api/health/ready >/dev/null
trap - ERR
