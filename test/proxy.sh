#!/usr/bin/env bash
set -euo pipefail
# Use a temporary TLS endpoint and a deliberately small bucket for a repeatable 429.
dir=$(mktemp -d)
proxy=''
cleanup() {
  if [[ -n "$proxy" ]]; then docker stop -t 1 "$proxy" >/dev/null; fi
  rm -f "$dir"/{key.pem,cert.pem,openssl.cnf,default.conf}
  rmdir "$dir"
}
trap cleanup EXIT
cat > "$dir/openssl.cnf" <<'CFG'
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=localhost
[ext]
subjectAltName=DNS:localhost,IP:127.0.0.1
CFG
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -config "$dir/openssl.cnf" \
  -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
sed -e 's/500r\/s/1r\/s/' -e 's/burst=1000/burst=5/' \
  -e 's/127.0.0.1:3000/host.docker.internal:'"$1"'/' \
  -e 's/listen 8080;/listen 8080 ssl; ssl_certificate \/tmp\/tls\/cert.pem; ssl_certificate_key \/tmp\/tls\/key.pem;/' \
  deploy/nginx.conf > "$dir/default.conf"
proxy=$(docker run -d --rm -p 127.0.0.1::8080 -v "$dir:/tmp/tls:ro" \
  -v "$dir/default.conf:/etc/nginx/conf.d/default.conf:ro" nginx:alpine)
port=$(docker port "$proxy" 8080/tcp | cut -d: -f2)
export PROXY_URL="https://127.0.0.1:$port"
for attempt in {1..20}; do
  if curl --cacert "$dir/cert.pem" -fs "$PROXY_URL/api/health" >/dev/null; then
    NODE_EXTRA_CA_CERTS="$dir/cert.pem" node test/proxy.cjs
    exit 0
  fi
  sleep 0.25
done
docker logs "$proxy" >&2
exit 1
