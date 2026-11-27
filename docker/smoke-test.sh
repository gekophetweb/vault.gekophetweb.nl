#!/bin/sh
# End-to-end smoke test of the production stack, without the Cloudflare tunnel.
# Builds the images, starts app + db + backup on a throwaway project, registers a real user
# (client-side crypto, like the web app), logs in, creates an item, takes a backup and checks
# the security properties. Works in Git Bash on Windows and on Linux. Run from anywhere.
#
#   sh docker/smoke-test.sh
#
# LOCAL_PORT (default 3390) is only used for the published 127.0.0.1 port check.
set -eu

cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 # Git Bash: do not rewrite /paths passed to docker

PROJECT=vault-smoke
SMOKE_ENV=docker/.smoke.env
export LOCAL_PORT="${LOCAL_PORT:-3390}"
# Relative to docker/compose.yml (env_file: ${ENV_FILE}).
export ENV_FILE=./.smoke.env

dc() {
  docker compose -p "$PROJECT" --env-file "$SMOKE_ENV" -f docker/compose.yml -f docker/compose.local.yml "$@"
}

fail() {
  echo "SMOKE FAILED: $*" >&2
  exit 1
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- app logs ---" >&2
    dc logs --no-color --tail 60 app >&2 2>/dev/null || true
  fi
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$SMOKE_ENV"
  exit "$status"
}
trap cleanup EXIT INT TERM

rand_hex() { openssl rand -hex "$1"; }
rand_b64url() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }

PGPASS=$(rand_hex 16)
cat >"$SMOKE_ENV" <<ENV
POSTGRES_USER=vault
POSTGRES_PASSWORD=$PGPASS
POSTGRES_DB=vault
DATABASE_URL=postgres://vault:$PGPASS@db:5432/vault
JWT_SECRET=$(rand_hex 32)
SERVER_ENC_KEY=$(rand_b64url 32)
PRELOGIN_SECRET=$(rand_hex 24)
SMTP_URL=smtp://127.0.0.1:1
MAIL_FROM=vault@example.test
APP_ORIGIN=https://vault.example.test
TUNNEL_TOKEN=smoke-not-used
ENV

echo "== build and start"
dc up -d --build --wait --wait-timeout 240 app db backup || fail "stack did not become healthy"

echo "== app is healthy"
cid=$(dc ps -q app)
[ "$(docker inspect --format '{{.State.Health.Status}}' "$cid")" = "healthy" ] || fail "app container is not healthy"

echo "== runs as non-root"
user=$(dc exec -T app id -u)
[ "$user" != "0" ] || fail "app runs as root"

echo "== register, verify (test-only, straight in the db), login, create item"
EMAIL="smoke-$(rand_hex 4)@example.test"
export SMOKE_EMAIL="$EMAIL"
smoke() { dc run --rm --build -T -e SMOKE_EMAIL smoke "$@"; }
smoke register || fail "register"
dc exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "update users set email_verified_at = now() where email_verified_at is null"' >/dev/null || fail "mark verified"
smoke login-and-item || fail "login and item"

echo "== security headers on /"
smoke headers || fail "security headers"

echo "== backup once"
dc exec -T backup /usr/local/bin/backup.sh once || fail "backup.sh once"
latest=$(dc exec -T backup sh -c 'ls -1 /backups/daily/*.dump | tail -n 1' | tr -d '\r')
[ -n "$latest" ] || fail "no dump found"
size=$(dc exec -T backup sh -c "wc -c < '$latest'" | tr -d '\r ')
[ "${size:-0}" -gt 1000 ] || fail "dump is empty or tiny ($size bytes)"
dc exec -T backup sh -c "pg_restore --list '$latest' | grep -q 'TABLE DATA public items'" || fail "dump has no items table data"
dc exec -T backup sh -c 'ls /backups/daily/*.tmp /backups/.tmp* 2>/dev/null' && fail "temp files left behind" || true

echo "== db has no published ports"
db_ports=$(docker port "$(dc ps -q db)" 2>/dev/null || true)
[ -z "$db_ports" ] || fail "db has published ports: $db_ports"
if dc port db 5432 2>/dev/null | tr -d '\015' | grep -Eq ':[1-9][0-9]*$'; then fail "db port 5432 is published"; fi

echo "== app is published on 127.0.0.1 only (local override)"
published=$(dc port app 3000 | tr -d '\r')
case "$published" in
  127.0.0.1:*) ;;
  *) fail "app published on '$published', expected 127.0.0.1" ;;
esac

echo "SMOKE OK"
