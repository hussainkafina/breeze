#!/usr/bin/env bash
# Gives the web pages of network devices their own address in Breeze (Network
# Proxy "host mode") under a free DuckDNS name, so that they can sign in.
#
#   bash device-web-pages.sh on NAME    NAME is the "name" of name.duckdns.org
#   bash device-web-pages.sh renew      renews the certificate (cron does this daily)
#   bash device-web-pages.sh off        back to how it was
#
# Breeze is restarted only once the DNS name and the certificate work.
set -euo pipefail
umask 077

BREEZE_DIR="${BREEZE_DIR:-$HOME/breeze}"
ACME_IMAGE='neilpang/acme.sh:3.1.7@sha256:28e41b1c19218550f516798877d701a2a9ca0903c67c2cd156df9a960da425b9'
ACME_VOLUME='breeze-tunnel-acme'
BEGIN='# BEGIN device-web-pages'
END='# END device-web-pages'
SELF="$(readlink -f "$0")"

say() { printf '\n== %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
acme() { docker run --rm -e DuckDNS_Token -v "$ACME_VOLUME:/acme.sh" "$ACME_IMAGE" "$@"; }
address_of() { getent ahostsv4 "$1" | awk 'NR == 1 { print $1 }' || true; }
remove_settings() { sed -i "/^$BEGIN\$/,/^$END\$/d" .env; }

cron_set() {
  local others
  others="$(crontab -l 2>/dev/null | grep -vF 'device-web-pages.sh renew' || true)"
  { [ -z "$others" ] || printf '%s\n' "$others"; [ $# = 0 ] || printf '%s\n' "$1"; } | crontab -
}

install_cert() {
  docker run --rm -v "$ACME_VOLUME:/acme.sh" --entrypoint tar "$ACME_IMAGE" -C /acme.sh/out -cf - cert.pem key.pem \
    | docker compose exec -T caddy sh -c 'umask 077 && mkdir -p /data/tunnel && tar -C /data/tunnel -xf -'
}

restart_breeze() { docker compose up -d --no-deps --wait --wait-timeout 300 api web caddy; }

off() {
  say 'Switching device web pages back to the old way'
  remove_settings
  cron_set
  restart_breeze
}

on() {
  local name="${1:-}" suffix domain ip token answer code
  name="${name%.duckdns.org}"
  [[ "$name" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die 'give the DuckDNS name in small letters, for example: on myname'
  suffix="$name.duckdns.org"
  command -v crontab >/dev/null || die 'crontab is not installed'
  if sed "/^$BEGIN\$/,/^$END\$/d" .env | grep -q '^TUNNEL_\(ORIGIN_TEMPLATE\|SITE_ADDRESS\|TLS_DIRECTIVE\|HOST_SUFFIX\)='; then
    die '.env already has TUNNEL_ settings of its own. Nothing was changed.'
  fi
  domain="$(docker compose exec -T caddy printenv CADDY_SITE_ADDRESS </dev/null | tr -d '\r')"
  ip="$(address_of "$domain")"
  [ -n "$ip" ] || die "no address found for $domain"

  read -rsp 'Paste the DuckDNS token (it stays hidden), then press Enter: ' token
  echo
  [[ "$token" =~ ^[0-9a-fA-F-]{36}$ ]] || die 'that does not look like a DuckDNS token. Nothing was changed.'

  say "Pointing $suffix at $ip"
  answer="$(printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip=%s"\n' "$name" "$token" "$ip" | curl -fsS -m 30 -K -)" || die 'DuckDNS did not answer. Nothing was changed.'
  [ "$answer" = OK ] || die 'DuckDNS refused it. Check the name and the token. Nothing was changed in Breeze.'
  for _ in $(seq 30); do
    [ "$(address_of "check.$suffix")" = "$ip" ] && break
    sleep 5
  done
  [ "$(address_of "check.$suffix")" = "$ip" ] || die "check.$suffix does not lead to $ip yet. Run this again in 10 minutes. Nothing was changed in Breeze."

  say 'Getting the certificate (this takes a minute or two)'
  export DuckDNS_Token="$token"
  code=0
  acme --issue --server letsencrypt --dns dns_duckdns -d "*.$suffix" || code=$?
  # 2: there is a valid certificate already.
  [ "$code" = 0 ] || [ "$code" = 2 ] || die 'no certificate. Nothing was changed in Breeze.'
  docker run --rm -v "$ACME_VOLUME:/acme.sh" --entrypoint mkdir "$ACME_IMAGE" -p /acme.sh/out
  acme --install-cert -d "*.$suffix" --ecc --fullchain-file /acme.sh/out/cert.pem --key-file /acme.sh/out/key.pem
  unset DuckDNS_Token
  install_cert
  docker compose exec -T -e "TUNNEL_SITE_ADDRESS=*.$suffix, *.*.$suffix" -e "TUNNEL_HOST_SUFFIX=$suffix" \
    -e 'TUNNEL_TLS_DIRECTIVE=tls /data/tunnel/cert.pem /data/tunnel/key.pem' \
    caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null || die 'Caddy does not accept the certificate. Nothing was changed in Breeze.'

  say 'Restarting Breeze with the new address'
  cp -p .env .env.before-device-web-pages
  remove_settings
  [ -z "$(tail -c1 .env)" ] || echo >> .env
  cat >> .env <<SETTINGS
$BEGIN
TUNNEL_ORIGIN_TEMPLATE=https://{id}.$suffix
TUNNEL_SITE_ADDRESS="*.$suffix, *.*.$suffix"
TUNNEL_HOST_SUFFIX=$suffix
TUNNEL_TLS_DIRECTIVE="tls /data/tunnel/cert.pem /data/tunnel/key.pem"
$END
SETTINGS
  if ! { docker compose config -q && restart_breeze && check "$domain" "$suffix"; }; then
    docker compose logs --tail=30 api caddy || true
    off
    die 'Breeze did not accept it, so it is back to how it was. Send the lines above to Claude.'
  fi
  cron_set "$((RANDOM % 60)) 3 * * * BREEZE_DIR='$BREEZE_DIR' bash '$SELF' renew >> '$(dirname "$SELF")/renew.log' 2>&1"
  say "DONE. Device web pages can now use $suffix"
}

# The app still answers, and the new address answers with a trusted certificate.
check() {
  local code=000
  for _ in $(seq 20); do
    if curl -fsS -m 10 -o /dev/null --resolve "$1:443:127.0.0.1" "https://$1/health"; then
      code="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' --resolve "check.$2:443:127.0.0.1" "https://check.$2/")" || code=000
      [ "$code" = 000 ] || [ "$code" -ge 500 ] || return 0
    fi
    sleep 3
  done
  echo "The new address answered: $code"
  return 1
}

renew() {
  date
  acme --cron
  install_cert
  docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --force
}

cd "$BREEZE_DIR"
[ -f .env ] && [ -f docker-compose.yml ] || die "Breeze is not in $BREEZE_DIR"
case "${1:-}" in
  on) on "${2:-}" ;;
  renew) renew ;;
  off) off; say 'DONE. Device web pages work the old way again.' ;;
  *) die 'use: on NAME, renew or off' ;;
esac
