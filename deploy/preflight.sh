#!/usr/bin/env bash
# Read-only. The EC2 call is explicitly a permission dry run.
set -euo pipefail
export AWS_DEFAULT_REGION=ap-south-1 AWS_PAGER=""
aws freetier get-account-plan-state --region us-east-1 --output json | python3 -c '
import datetime as dt, json, sys
p=json.load(sys.stdin)
balance=p["accountPlanRemainingCredits"]
expiry=dt.datetime.fromisoformat(p["accountPlanExpirationDate"].replace("Z","+00:00"))
deadline=dt.datetime(2027,2,1,tzinfo=dt.timezone.utc)
if p["accountPlanType"]!="FREE" or p["accountPlanStatus"]!="ACTIVE" or expiry<deadline:
    sys.exit("Active Free Plan through the evaluation window required")
if balance["unit"]!="USD" or float(balance["amount"])<40:
    sys.exit("Below the planning reserve")
print("Free plan active, expiry and credit reserve checks passed")
'
[[ $(aws ec2 describe-instance-types --instance-types t3.small --query 'InstanceTypes[0].FreeTierEligible' --output text) == True ]]
image=$(aws ec2 describe-images --owners amazon --filters 'Name=name,Values=al2023-ami-2023.*-kernel-6.1-x86_64' 'Name=state,Values=available' 'Name=free-tier-eligible,Values=true' --query 'sort_by(Images,&CreationDate)[-1].ImageId' --output text)
[[ "$image" == ami-* ]]
args=(--image-id "$image" --count 1 --instance-type t3.small --credit-specification CpuCredits=standard
      --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1
      --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"VolumeType":"gp3","VolumeSize":20,"Encrypted":true,"DeleteOnTermination":true}}]'
      --user-data file://deploy/bootstrap.sh)
response=$(aws ec2 run-instances --dry-run "${args[@]}" 2>&1 || true)
[[ $response == *DryRunOperation* ]] || { echo 'Launch preflight failed' >&2; exit 1; }
echo 'Mumbai t3.small image and launch permissions checked. No instance created.'
