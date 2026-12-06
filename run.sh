#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ -f certs/localhost.crt ]] || ./gen_cert.sh
[[ -f .env ]] || { echo "Missing .env - copy .env.example to .env and add your keys."; exit 1; }
PORT="${PORT:-8443}"
echo "JARVIS online at https://localhost:${PORT}"
for ip in $(hostname -I); do [[ $ip == *:* ]] || echo "  LAN: https://${ip}:${PORT}"; done
exec .venv/bin/uvicorn server:app --host "${HOST:-0.0.0.0}" --port "$PORT" \
  --ssl-keyfile certs/localhost.key --ssl-certfile certs/localhost.crt
