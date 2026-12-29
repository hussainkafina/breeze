#!/usr/bin/env bash
# Updates a server from breeze-api:0.133.0-ssh6 to 0.133.0-ssh7, for every
# organization: a device that fails under parallel requests gets fewer at once,
# failed page files are asked for again, and two clearer messages.
#
#   bash update.sh       update; put back if it does not start
#   bash update.sh off   back to ssh6
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
stop() { echo "STOPPED: $1 Nothing was changed."; exit 1; }
for file in Dockerfile apply.mjs ssh7.diff; do
  [ -s "$file" ] || stop "$file was not downloaded. Run the whole command again."
done

cd "${BREEZE_DIR:-$HOME/breeze}"
now="$(sed -nE 's/^BREEZE_API_IMAGE_REF=breeze-api:0\.133\.0-(ssh[67])$/\1/p' .env)"
[ -n "$now" ] || stop 'this server does not run 0.133.0-ssh6.'
use() { sed -i "s|^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[67]\$|BREEZE_API_IMAGE_REF=breeze-api:0.133.0-$1|" .env; }
restart() { docker compose up -d --no-deps --wait --wait-timeout 300 api; }

if [ "${1:-}" = off ]; then
  [ "$now" = ssh7 ] || stop 'this update is not installed.'
  use ssh6
  restart
  echo 'DONE: back to ssh6.'
  exit 0
fi

docker build -q -t breeze-api:0.133.0-ssh7 "$here" || stop 'the new version could not be made.'
[ "$now" = ssh7 ] || cp -p .env .env.before-ssh7
use ssh7
if restart; then
  echo 'UPDATE OK: ssh7 is running.'
else
  docker compose logs --tail=20 api || true
  use ssh6
  restart
  echo 'PUT BACK THE OLD VERSION. Send the lines above to Claude.'
  exit 1
fi
