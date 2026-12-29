#!/usr/bin/env bash
# Updates a server from breeze-api:0.133.0-ssh5 to 0.133.0-ssh6: the faster HTTPS
# device pages stay on when files are large or a device refuses connections, and
# unchanged scripts are not fetched again. Same organization as chosen for ssh5.
#
#   bash update.sh       update; put back if it does not start
#   bash update.sh off   back to ssh5
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
stop() { echo "STOPPED: $1 Nothing was changed."; exit 1; }
for file in Dockerfile apply.mjs ssh6.diff; do
  [ -s "$file" ] || stop "$file was not downloaded. Run the whole command again."
done

cd "${BREEZE_DIR:-$HOME/breeze}"
now="$(sed -nE 's/^BREEZE_API_IMAGE_REF=breeze-api:0\.133\.0-(ssh[56])$/\1/p' .env)"
[ -n "$now" ] || stop 'this server does not run 0.133.0-ssh5.'
use() { sed -i "s|^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[56]\$|BREEZE_API_IMAGE_REF=breeze-api:0.133.0-$1|" .env; }
restart() { docker compose up -d --no-deps --wait --wait-timeout 300 api; }

if [ "${1:-}" = off ]; then
  [ "$now" = ssh6 ] || stop 'this update is not installed.'
  use ssh5
  restart
  echo 'DONE: back to ssh5.'
  exit 0
fi

docker build -q -t breeze-api:0.133.0-ssh6 "$here" || stop 'the new version could not be made.'
[ "$now" = ssh6 ] || cp -p .env .env.before-ssh6
use ssh6
if restart && [ -n "$(docker compose exec -T api printenv TUNNEL_KEEP_OPEN_ORGS)" ]; then
  echo 'UPDATE OK: ssh6 is running, for the same organization as before.'
else
  docker compose logs --tail=20 api || true
  use ssh5
  restart
  echo 'PUT BACK THE OLD VERSION. Send the lines above to Claude.'
  exit 1
fi
