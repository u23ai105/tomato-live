#!/usr/bin/env bash
# Update an existing installation with a locally tested, backward-compatible release.
set -euo pipefail
umask 077
[[ ${1:-} == --compatible ]] || { echo 'Review migrations and run bash deploy/update.sh --compatible'; exit 2; }
source deploy/preflight.sh
state="$HOME/.config/tomato-live"
ip=$(cat "$state/ip")
instance=$(cat "$state/instance")
group=$(cat "$state/group")
[[ -s "$state/known_hosts" && -s "$state/host" ]]
[[ $(aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].PublicIpAddress' --output text) == "$ip" ]]
[[ $(aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].SecurityGroups[].GroupId' --output text) == "$group" ]]
[[ $(aws ec2 describe-instance-credit-specifications --instance-ids "$instance" --query 'InstanceCreditSpecifications[0].CpuCredits' --output text) == standard ]]
docker tag tomato-live:release tomato-live:candidate
remote() {
  ssh -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 \
    -o "UserKnownHostsFile=$state/known_hosts" -i "$state/host" "ec2-user@$ip" "$@"
}
cidr=$(curl --max-time 10 -fsS https://checkip.amazonaws.com | python3 -c '
import ipaddress,sys
ip=ipaddress.IPv4Address(sys.stdin.read().strip())
assert ip.is_global
print(str(ip)+"/32")')
rule=$(aws ec2 authorize-security-group-ingress --group-id "$group" --protocol tcp --port 22 --cidr "$cidr" \
  --query 'SecurityGroupRules[0].SecurityGroupRuleId' --output text)
cleanup() {
  aws ec2 revoke-security-group-ingress --group-id "$group" --security-group-rule-ids "$rule" >/dev/null || {
    echo 'Failed to revoke maintenance SSH ingress. Close the temporary rule immediately.' >&2
    exit 1
  }
  echo 'Temporary SSH rule removed'
}
trap cleanup EXIT
trap 'exit 1' INT HUP TERM
sleep 3
remote 'sudo install -d -m 700 /opt/tomato/update'
COPYFILE_DISABLE=1 tar -C deploy/runtime -cf - compose.yaml start.sh check.sh https.conf activate.sh | remote 'sudo tar -xf - -C /opt/tomato/update'
docker save tomato-live:candidate | gzip -1 | remote 'sudo docker load'
# Use a transient service so the cutover can complete if the SSH session drops.
remote 'sudo systemd-run --unit=tomato-update --wait --collect /bin/bash /opt/tomato/update/activate.sh'
curl --retry 5 --retry-all-errors --max-time 10 -fsS "https://$ip/api/health/ready"
echo
remote 'sudo systemctl is-active tomato-check.timer tomato-renewal.timer tomato-backup.timer'
remote "sudo docker exec tomato-db-1 psql -U tomato -d tomato -c \"SELECT count(*) AS fresh_workers FROM worker_heartbeats WHERE last_poll>now()-interval '20 seconds'\""
mkdir -p "$state/archives"
dump="$state/archives/pre-update-$(date -u +%Y%m%d-%H%M%S).dump"
remote 'sudo cat /opt/tomato/previous/db.dump' >"$dump.part"
docker run --rm -i --platform linux/amd64 postgis/postgis:16-3.5 pg_restore -l <"$dump.part" >/dev/null
mv "$dump.part" "$dump"
echo 'Off-host backup catalog verified'
