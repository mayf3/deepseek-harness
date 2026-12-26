#!/usr/bin/env bash
# Generate ephemeral loopback TLS material outside the checkout. No provider credentials are used.
set -euo pipefail
umask 077
: "${WTI_CORE_ROOT:?Specify the paired Core checkout}"
certificate_dir=$(mktemp -d "${TMPDIR:-/tmp}/wti-harness-tls.XXXXXXXX")
trap 'rm -f "$certificate_dir/cert.pem" "$certificate_dir/key.pem" "$certificate_dir/test.cnf"; rmdir "$certificate_dir"' EXIT
cat > "$certificate_dir/test.cnf" <<'CONF'
[req]
distinguished_name = dn
x509_extensions = localhost
prompt = no
[dn]
CN = localhost
[localhost]
subjectAltName = IP:127.0.0.1
CONF
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 \
  -config "$certificate_dir/test.cnf" -keyout "$certificate_dir/key.pem" -out "$certificate_dir/cert.pem"
WTI_EPHEMERAL_TLS="$certificate_dir" node --test "$@" "$(dirname "$0")/protected.test.mjs"
