#!/usr/bin/env bash
# Updates a server from breeze-api:0.133.0-ssh2 to 0.133.0-ssh3, and puts ssh2
# back if ssh3 does not start. Run from the folder it was downloaded to.
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
docker build -q -t breeze-api:0.133.0-ssh3 .
cd "${BREEZE_DIR:-$HOME/breeze}"
use() { sed -i "s|^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[23]\$|BREEZE_API_IMAGE_REF=breeze-api:0.133.0-$1|" .env; }
grep -q '^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[23]$' .env || { echo 'This server does not run 0.133.0-ssh2. Nothing was changed.'; exit 1; }
echo '== Device pages that failed in the last 2 hours, by reason:'
docker compose logs --since 2h --no-log-prefix api 2>/dev/null | grep -o '\[tunnel-host\] dispatch failed.*reason=.*' | sed 's/tunnel=[^ ]* //' | sort | uniq -c || true
use ssh3
if docker compose up -d --no-deps --wait --wait-timeout 300 api; then
  echo "UPDATE OK"
else
  use ssh2
  docker compose up -d --no-deps api
  echo "PUT BACK THE OLD VERSION ($here is not in use)"
  exit 1
fi
