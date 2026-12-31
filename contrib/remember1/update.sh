#!/usr/bin/env bash
# Updates a server from breeze-web:0.133.0-ssh1 to 0.133.0-remember1: the
# sign-in page offers "Remember this device". Only the web container changes.
#
#   bash update.sh       update; put back if it does not start
#   bash update.sh off   back to ssh1
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
stop() { echo "STOPPED: $1 Nothing was changed."; exit 1; }
echo 'b4d5c84cd8e4c93c01dcc339db9c80874a7a3cb34c55dae0a1dff9d8a50da1a7  web-dist.tar.xz' | sha256sum -c --status || stop 'the download is not complete. Run the whole command again.'
[ -s Dockerfile ] || stop 'Dockerfile was not downloaded. Run the whole command again.'

cd "${BREEZE_DIR:-$HOME/breeze}"
now="$(sed -nE 's/^BREEZE_WEB_IMAGE_REF=breeze-web:0\.133\.0-(ssh1|remember1)$/\1/p' .env)"
[ -n "$now" ] || stop 'this server does not run the web version 0.133.0-ssh1.'
use() { sed -i "s#^BREEZE_WEB_IMAGE_REF=breeze-web:0.133.0-.*#BREEZE_WEB_IMAGE_REF=breeze-web:0.133.0-$1#" .env; }
restart() { docker compose up -d --no-deps --wait --wait-timeout 180 web; }

if [ "${1:-}" = off ]; then
  [ "$now" = remember1 ] || stop 'this update is not installed.'
  use ssh1
  restart
  echo 'DONE: back to the version before.'
  exit 0
fi

docker build -q -t breeze-web:0.133.0-remember1 "$here" || stop 'the new version could not be made.'
[ "$now" = remember1 ] || cp -p .env .env.before-remember1
use remember1
if restart; then
  echo 'UPDATE OK: "Remember this device" is on the sign-in page.'
else
  docker compose logs --tail=20 web || true
  use ssh1
  restart
  echo 'PUT BACK THE OLD VERSION. Send the lines above to Claude.'
  exit 1
fi
