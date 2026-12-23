#!/bin/bash
# EC2 user data for the selected Amazon Linux 2023 x86_64 host. Contains no credentials.
set -euo pipefail
dnf install -y docker openssl
systemctl enable --now docker
dir=/usr/local/lib/docker/cli-plugins
mkdir -p "$dir"
curl --retry 4 -fLsS https://github.com/docker/compose/releases/download/v2.39.4/docker-compose-linux-x86_64 -o "$dir/docker-compose"
echo "7af95166a730b87e172d4fc9aefea8725d3c6c7327d59149267b452114ddb7d4  $dir/docker-compose" | sha256sum --check
chmod 755 "$dir/docker-compose"
docker compose version
install -d -m 700 /opt/tomato
