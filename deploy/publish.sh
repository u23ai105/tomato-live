#!/usr/bin/env bash
# From the project root. Requires a pinned SSH host key and private configuration.
set -euo pipefail
umask 077
state="$HOME/.config/tomato-live"
ip=$(cat "$state/ip")
python3 -c 'import ipaddress,sys; assert ipaddress.IPv4Address(sys.argv[1]).is_global' "$ip"
[[ -s "$state/known_hosts" && -s "$state/runtime.env" ]] || { echo 'Missing trusted host or runtime configuration' >&2; exit 1; }
remote() {
  ssh -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 \
    -o "UserKnownHostsFile=$state/known_hosts" -i "$state/host" "ec2-user@$ip" "$@"
}
remote 'sudo test -d /opt/tomato && sudo docker compose version'
npm run build:release
docker save tomato-live:release | gzip -1 | remote 'sudo docker load'
# Whitelist deployable inputs. Neither source nor local test state is copied.
COPYFILE_DISABLE=1 tar -C deploy/runtime -cf - compose.yaml http.conf https.conf start.sh backup.sh check.sh certificate.sh timers.sh | remote 'sudo tar -xf - -C /opt/tomato'
remote 'sudo bash -c "cd /opt/tomato && umask 077 && cat >.env.new && mv .env.new .env"' <"$state/runtime.env"
remote 'sudo bash -c "cd /opt/tomato && bash start.sh"'
if [[ -f "$state/admin.env" ]] && ! remote 'sudo test -e /opt/tomato/.admin-created'; then
  remote 'sudo bash -c "cd /opt/tomato && set -a && source /dev/stdin && set +a && docker compose run --rm -T --no-deps -e ADMIN_LOGIN -e ADMIN_PASSWORD migrate node dist/db/create-admin.js && touch .admin-created"' <"$state/admin.env"
fi
remote "sudo bash -c 'cd /opt/tomato && bash certificate.sh issue $ip && bash timers.sh && bash backup.sh'"
curl --retry 5 --retry-all-errors --max-time 10 -fsS "https://$ip/api/health"
echo " API available at https://$ip/docs"
