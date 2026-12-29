#!/usr/bin/env bash
# Updates a server from breeze-api:0.133.0-ssh3 to 0.133.0-ssh4 and lets device
# pages use port 3900 of the device too (the remote console of a server).
#
#   bash update.sh        update; everything is put back if it does not work
#   bash update.sh off    back to ssh3, without port 3900
#
# Run from the folder it was downloaded to. Needs device-web-pages.sh "on".
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
override=docker-compose.override.yml
stop() { echo "STOPPED: $1"; exit 1; }

cd "${BREEZE_DIR:-$HOME/breeze}"
image() { sed -i "s|^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[34]\$|BREEZE_API_IMAGE_REF=breeze-api:0.133.0-$1|" .env; }
grep -q '^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[34]$' .env || stop 'this server does not run 0.133.0-ssh3. Nothing was changed.'
if [ -e "$override" ] && ! cmp -s "$override" "$here/port-3900.yml"; then
  stop "there is a $override of your own. Nothing was changed."
fi
! grep -q '^COMPOSE_FILE=' .env && [ -z "${COMPOSE_FILE:-}" ] || stop 'COMPOSE_FILE is set. Nothing was changed.'
suffix="$(sed -nE 's/^TUNNEL_SITE_ADDRESS="\*\.([a-z0-9.-]+)(, .*)?"$/\1/p' .env)"
[ -n "$suffix" ] || stop 'device web pages are not switched on. Nothing was changed.'
address() { sed -i "s|^TUNNEL_SITE_ADDRESS=.*|TUNNEL_SITE_ADDRESS=\"$1\"|" .env; }
restart() { docker compose up -d --no-deps --wait --wait-timeout 300 api caddy; }

off() {
  image ssh3
  address "*.$suffix"
  rm -f "$override"
  restart
}

# Breeze's device pages answer on both ports, with a trusted certificate.
check() {
  local port code
  for port in 443 3900; do
    for _ in $(seq 10); do
      code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' --resolve "check.$suffix:$port:127.0.0.1" "https://check.$suffix:$port/")" || code=000
      [ "$code" = 000 ] || [ "$code" -ge 500 ] || continue 2
      sleep 3
    done
    echo "Port $port answered: $code"
    return 1
  done
}

if [ "${1:-}" = off ]; then
  off
  echo 'DONE: back to the version before, without port 3900.'
  exit 0
fi

docker build -q -t breeze-api:0.133.0-ssh4 "$here"
both="*.$suffix, *.$suffix:3900"
docker compose exec -T -e "TUNNEL_SITE_ADDRESS=$both" caddy \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null >/dev/null 2>&1 || stop 'Caddy does not accept the new address. Nothing was changed.'
cp -p .env .env.before-ssh4
image ssh4
address "$both"
cp "$here/port-3900.yml" "$override"
if docker compose config -q && restart && check; then
  echo 'UPDATE OK'
else
  docker compose logs --tail=20 api caddy || true
  off
  echo 'PUT BACK THE OLD VERSION. Send the lines above to Claude.'
  exit 1
fi
