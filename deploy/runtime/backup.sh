#!/usr/bin/env bash
set -euo pipefail
umask 077
mkdir -p backups
name="backups/tomato-$(date -u +%Y%m%d-%H%M%S).dump"
trap 'rm -f "$name.tmp"' EXIT
docker compose exec -T db pg_dump -U tomato -d tomato -Fc >"$name.tmp"
docker compose exec -T db pg_restore -l <"$name.tmp" >/dev/null
mv "$name.tmp" "$name"
find backups -type f -name 'tomato-*.dump' -mtime +6 -delete
