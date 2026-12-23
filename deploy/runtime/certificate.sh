#!/usr/bin/env bash
# On first install, expose the ACME webroot before enabling TLS.
set -euo pipefail
mkdir -p edge acme certs
certbot() {
  docker run --rm -v "$PWD/certs:/etc/letsencrypt" -v "$PWD/acme:/var/www/acme" \
    certbot/certbot:v5.12.1 "$@"
}
case "${1:-}" in
  issue)
    ip=${2:?Pass the public IPv4 address}
    python3 -c 'import ipaddress,sys; assert ipaddress.IPv4Address(sys.argv[1]).is_global' "$ip"
    sed "s/PUBLIC_IP/$ip/g" http.conf >edge/http.conf
    docker compose up -d edge
    certbot certonly --non-interactive --agree-tos --register-unsafely-without-email \
      --cert-name tomato --preferred-profile shortlived --webroot -w /var/www/acme --ip-address "$ip"
    cp https.conf edge/
    ;;
  renew) certbot renew --non-interactive --quiet ;;
  dry-run) certbot renew --dry-run --non-interactive; exit 0 ;;
  *) echo 'Usage: certificate.sh issue IP | renew | dry-run' >&2; exit 2 ;;
esac
docker compose exec -T edge nginx -t
docker compose exec -T edge nginx -s reload
