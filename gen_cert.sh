#!/usr/bin/env bash
# Creates a local CA + a localhost certificate signed by it (in ./certs).
# Trusting the CA once removes the browser warning (see README).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p certs && cd certs

if [[ ! -f ca.key ]]; then
  openssl genrsa -out ca.key 4096
  openssl req -x509 -new -key ca.key -sha256 -days 3650 -out ca.crt \
    -subj "/CN=JARVIS Local CA"
fi

openssl genrsa -out localhost.key 2048
openssl req -new -key localhost.key -out localhost.csr -subj "/CN=localhost"
SAN="DNS:localhost,DNS:jarvis.localhost,DNS:$(hostname),IP:127.0.0.1,IP:::1"
for ip in $(hostname -I); do SAN+=",IP:${ip}"; done
cat > localhost.ext <<EXT
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=${SAN}
EXT
openssl x509 -req -in localhost.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out localhost.crt -days 825 -sha256 -extfile localhost.ext
rm -f localhost.csr localhost.ext
chmod 600 ca.key localhost.key
echo "Certificates written to $(pwd)"
