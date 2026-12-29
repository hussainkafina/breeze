#!/usr/bin/env bash
# Updates a server from breeze-api:0.133.0-ssh3 or -ssh4 to 0.133.0-ssh5: HTTPS
# device pages of ONE organization use connections that stay open.
#
#   bash update.sh "Organization name"   update; put back if it does not start
#   bash update.sh off                   back to the version before
#
# Needs ssh4.diff (contrib/ssh4/index.diff) next to it.
set -euo pipefail
cd "$(dirname "$0")"
here=$PWD
stop() { echo "STOPPED: $1 Nothing was changed."; exit 1; }
[ -n "${1:-}" ] || stop 'write the name of the organization after update.sh, in quotes.'

for file in Dockerfile apply.mjs ssh4.diff ssh5.diff; do
  [ -s "$file" ] || stop "$file was not downloaded. Run the whole command again."
done

cd "${BREEZE_DIR:-$HOME/breeze}"
now="$(sed -nE 's/^BREEZE_API_IMAGE_REF=breeze-api:0\.133\.0-(ssh[345])$/\1/p' .env)"
[ -n "$now" ] || stop 'this server does not run 0.133.0-ssh3 or -ssh4.'
use() { sed -i "s|^BREEZE_API_IMAGE_REF=breeze-api:0.133.0-ssh[345]\$|BREEZE_API_IMAGE_REF=breeze-api:0.133.0-$1|" .env; }
restart() { docker compose up -d --no-deps --wait --wait-timeout 300 api; }

if [ "$now" = ssh5 ]; then base="$(cat "$here/base")"; else base=$now; fi
if [ "$1" = off ]; then
  [ "$now" = ssh5 ] || stop 'this update is not installed.'
  use "$base"
  restart
  echo "DONE: back to $base."
  exit 0
fi

found="$(docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1 -v name="$1"' sh "$1" \
  <<<"SELECT id FROM organizations WHERE lower(trim(name)) = lower(trim(:'name')) AND deleted_at IS NULL;")" || stop 'the organizations could not be read.'
[[ "$found" =~ ^[0-9a-f-]{36}$ ]] || stop "there is not exactly one organization named \"$1\"."

docker build -q --build-arg "BASE=breeze-api:0.133.0-$base" --build-arg "ORG_ID=$found" -t breeze-api:0.133.0-ssh5 "$here" || stop 'the new version could not be made.'
echo "$base" >"$here/base"
[ "$now" = ssh5 ] || cp -p .env .env.before-ssh5
use ssh5
if restart && docker compose exec -T api printenv TUNNEL_KEEP_OPEN_ORGS | grep -qx "$found"; then
  echo "UPDATE OK: faster HTTPS pages are on for \"$1\" only."
else
  docker compose logs --tail=20 api || true
  use "$base"
  restart
  echo 'PUT BACK THE OLD VERSION. Send the lines above to Claude.'
  exit 1
fi
