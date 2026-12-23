#!/usr/bin/env bash
# Creates resources that consume AWS credits. Run only after selecting the one-host plan.
set -euo pipefail
umask 077
[[ ${1:-} == --launch ]] || { echo "Use deploy/preflight.sh for a read-only check"; exit 2; }
state="$HOME/.config/tomato-live"
mkdir -p "$state"
[[ ! -e "$state/instance" && ! -e "$state/group" ]] || { echo "Inspect the existing deployment first"; exit 1; }
source deploy/preflight.sh
active=$(aws ec2 describe-instances --filters Name=tag:Project,Values=tomato-live Name=instance-state-name,Values=pending,running,stopping,stopped --query 'length(Reservations)' --output text)
[[ "$active" == 0 ]] || { echo "Tagged host already exists"; exit 1; }
vpc=$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
[[ $vpc == vpc-* ]]
cidr=$(curl -fsS https://checkip.amazonaws.com | python3 -c 'import ipaddress,sys; a=ipaddress.IPv4Address(sys.stdin.read().strip()); assert a.is_global; print(str(a)+"/32")')
tag='[{Key=Project,Value=tomato-live},{Key=Name,Value=tomato-eval}]'
[[ -f "$state/host" ]] || ssh-keygen -q -t ed25519 -N '' -C tomato-eval -f "$state/host"
aws ec2 import-key-pair --key-name tomato-eval --public-key-material "fileb://$state/host.pub" --tag-specifications "ResourceType=key-pair,Tags=$tag" >/dev/null
group=$(aws ec2 create-security-group --group-name tomato-eval --description 'Tomato evaluation' --vpc-id "$vpc" --tag-specifications "ResourceType=security-group,Tags=$tag" --query GroupId --output text)
echo "$group" >"$state/group"
aws ec2 authorize-security-group-ingress --group-id "$group" --protocol tcp --port 22 --cidr "$cidr" >/dev/null
for port in 80 443; do
  aws ec2 authorize-security-group-ingress --group-id "$group" --protocol tcp --port "$port" --cidr 0.0.0.0/0 >/dev/null
done
instance=$(aws ec2 run-instances "${args[@]}" --security-group-ids "$group" --key-name tomato-eval \
  --tag-specifications "ResourceType=instance,Tags=$tag" "ResourceType=volume,Tags=$tag" \
  --query 'Instances[0].InstanceId' --output text)
echo "$instance" >"$state/instance"
aws ec2 wait instance-running --instance-ids "$instance"
allocation=$(aws ec2 allocate-address --domain vpc --tag-specifications "ResourceType=elastic-ip,Tags=$tag" --query AllocationId --output text)
echo "$allocation" >"$state/allocation"
aws ec2 associate-address --allocation-id "$allocation" --instance-id "$instance" >/dev/null
aws ec2 describe-addresses --allocation-ids "$allocation" --query 'Addresses[0].PublicIp' --output text >"$state/ip"
echo "Host created. Verify the SSH fingerprint against the EC2 console before release."
