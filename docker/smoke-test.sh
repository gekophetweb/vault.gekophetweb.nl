#!/bin/sh
# End-to-end smoke test of the production stack, without the Cloudflare tunnel.
# Builds the images, starts app + db + backup on a throwaway project, registers a real user
# (client-side crypto, like the web app), logs in, creates an item, takes a backup, restores it
# into a scratch database and checks the security properties. Works in Git Bash on Windows and
# on Linux. Run from anywhere:
#
#   sh docker/smoke-test.sh
#
# LOCAL_PORT (default 3390) is only used for the published 127.0.0.1 port check.
set -eu

cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 # Git Bash: do not rewrite /paths passed to docker

PROJECT=vault-smoke
SMOKE_ENV=docker/.smoke-env
SMOKE_TUNNEL=docker/.smoke-tunnel
export LOCAL_PORT="${LOCAL_PORT:-3390}"
# Dummy tunnel token file; the path is relative to docker/compose.yml.
export TUNNEL_TOKEN_FILE=./.smoke-tunnel

dc() {
  docker compose -p "$PROJECT" --env-file "$SMOKE_ENV" -f compose.yaml -f docker/compose.local.yml "$@"
}
# Production only (no local override).
dc_prod() {
  docker compose -p "$PROJECT" --env-file "$SMOKE_ENV" -f compose.yaml "$@"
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
  rm -f "$SMOKE_ENV" "$SMOKE_TUNNEL"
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
ENV
printf '%s' "smoke-not-used" >"$SMOKE_TUNNEL"

echo "== production config publishes no ports"
if dc_prod config | grep -q 'ports:'; then fail "compose.yaml (production) has ports:"; fi
dc_prod config | grep -q -- '--token-file' || fail "cloudflared does not use the token file"
dc_prod config | grep -q 'smoke-not-used' && fail "tunnel token leaked into the resolved config"

echo "== build and start"
dc up -d --build --wait --wait-timeout 240 app db backup || fail "stack did not become healthy"

echo "== app is healthy"
cid=$(dc ps -q app)
[ "$(docker inspect --format '{{.State.Health.Status}}' "$cid")" = "healthy" ] || fail "app container is not healthy"

echo "== app has only its own variables"
dc exec -T app sh -c 'env | grep -E "^(POSTGRES_PASSWORD|POSTGRES_USER|TUNNEL_TOKEN)="' && fail "app received variables it does not need" || true

echo "== the server runs with the limited database user, and doesn't hold the superuser's password"
[ "$(dc exec -T app sh -c 'tr "\\0" "\\n" </proc/1/cmdline | tail -n 1' | tr -d '\r')" = "dist/main.mjs" ] || fail "the server isn't the container's first process"
dc exec -T -u node app cat /proc/1/environ | tr '\0' '\n' | grep -q "^DATABASE_URL=postgres://vault_app:" || fail "the server doesn't use vault_app"
if dc exec -T -u node app cat /proc/1/environ | grep -aq "$PGPASS"; then fail "the server holds the superuser's password"; fi
# A second process with the container's environment, like the healthcheck: root sees the password in it, the server's user must not.
environs() { dc exec -T app sh -c 'sleep 20 >/dev/null 2>&1 & sleep 1; exec env -i '"$1"' /bin/sh -c "cat /proc/[0-9]*/environ 2>/dev/null; true"'; }
environs "" | grep -aq "$PGPASS" || fail "the check below checks nothing"
if environs "/usr/bin/setpriv --reuid=node --regid=node --init-groups" | grep -aq "$PGPASS"; then fail "the server's user can read the superuser's password"; fi
users=$(dc exec -T db sh -c 'psql -tA -U "$POSTGRES_USER" -d vault -c "select distinct usename from pg_stat_activity where client_addr is not null"' | tr -d '\r')
[ "$users" = "vault_app" ] || fail "database connections from: $users"

echo "== runs as non-root"
user=$(dc exec -T app stat -c %u /proc/1 | tr -d '\r')
[ "$user" = "1000" ] || fail "the server runs as user $user"

echo "== register, verify (test-only, straight in the db), login, create item"
EMAIL="smoke-$(rand_hex 4)@example.test"
export SMOKE_EMAIL="$EMAIL"
smoke() { dc run --rm --build -T -e SMOKE_EMAIL smoke "$@"; }
smoke register || fail "register"
psql_db() { dc exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -tA -U "$POSTGRES_USER" "$@"' sh "$@"; }
psql_db -d vault -c "update users set email_verified_at = now() where email_verified_at is null" >/dev/null || fail "mark verified"
smoke login-and-item || fail "login and item"
# The sync epoch and revision this client last saw, for the restore check at the end.
before_restore=$(smoke sync-state | tail -n 1 | tr -d '\r')
case "$before_restore" in
  *" "*) ;;
  *) fail "sync-state printed '$before_restore'" ;;
esac

echo "== security headers on /"
smoke headers || fail "security headers"

# A team as it is before the backup: the restore must renew its sync epoch too.
psql_db -d vault -c "insert into teams (id, sync_epoch) values (gen_random_uuid(), 'before-restore')" >/dev/null || fail "create team"

echo "== backup once"
dc exec -T backup /usr/local/bin/backup.sh once || fail "backup.sh once"
latest=$(dc exec -T backup sh -c 'ls -1 /backups/manual/*.dump | tail -n 1' | tr -d '\r')
[ -n "$latest" ] || fail "no dump found"
size=$(dc exec -T backup sh -c "wc -c < '$latest'" | tr -d '\r ')
[ "${size:-0}" -gt 1000 ] || fail "dump is empty or tiny ($size bytes)"
if dc exec -T backup sh -c 'ls /backups/*/.vault-*.tmp' >/dev/null 2>&1; then fail "temp files left behind"; fi
dc exec -T backup /usr/local/bin/backup.sh health || fail "backup healthcheck is unhealthy right after start"

echo "== a failing dump exits non-zero and leaves nothing behind"
if dc exec -T -e PGPASSWORD=wrong backup /usr/local/bin/backup.sh once >/dev/null 2>&1; then fail "backup.sh once succeeded with a wrong password"; fi
count=$(dc exec -T backup sh -c 'ls /backups/manual | wc -l' | tr -d '\r ')
[ "$count" = "1" ] || fail "failed dump left files behind ($count entries in manual/)"

echo "== restore round trip into a scratch database"
want=$(psql_db -d vault -c "select count(*) from items" | tr -d '\r')
[ "${want:-0}" -ge 1 ] || fail "source db has no items"
psql_db -d postgres -c "create database scratch" >/dev/null || fail "create scratch db"
dc exec -T db sh -c "pg_restore --no-owner -U \"\$POSTGRES_USER\" -d scratch '$latest'" || fail "pg_restore"
got=$(psql_db -d scratch -c "select count(*) from items" | tr -d '\r')
[ "$got" = "$want" ] || fail "restored items count $got, expected $want"
psql_db -d postgres -c "drop database scratch" >/dev/null

echo "== db is not reachable from the edge network"
if docker run --rm --network "${PROJECT}_edge" --entrypoint sh postgres:latest -c 'getent hosts db >/dev/null 2>&1 || pg_isready -h db -t 3 >/dev/null 2>&1'; then
  fail "db resolves or answers on the edge network"
fi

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

echo "== stopping the app is graceful (inside the 20 s grace period, exit code 0)"
start=$(date +%s)
dc stop app >/dev/null || fail "stop app"
took=$(($(date +%s) - start))
code=$(docker inspect --format '{{.State.ExitCode}}' "$cid")
[ "$code" = "0" ] || fail "app exited with code $code"
[ "$took" -lt 20 ] || fail "stopping the app took ${took}s"


echo "== documented restore: drop and recreate the database, restore, same items"
dc exec -T db sh -c '
  psql -U "$POSTGRES_USER" -d postgres \
    -c "drop database if exists \"$POSTGRES_DB\" with (force)" \
    -c "create database \"$POSTGRES_DB\"" &&
  pg_restore --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB" '"$latest"' &&
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "UPDATE users SET sync_epoch = gen_random_uuid()::text;" \
    -c "UPDATE teams SET sync_epoch = gen_random_uuid()::text;" \
    -c "UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL;"' >/dev/null || fail "documented restore failed"
after=$(psql_db -d vault -c "select count(*) from items" | tr -d '\r')
[ "$after" = "$want" ] || fail "items after restore: $after, expected $want"

echo "== after the restore every team has a new sync epoch"
teams=$(psql_db -d vault -c "select count(*) from teams" | tr -d '\r')
[ "$teams" = "1" ] || fail "teams after restore: $teams, expected 1"
stale=$(psql_db -d vault -c "select count(*) from teams where sync_epoch = 'before-restore'" | tr -d '\r')
[ "$stale" = "0" ] || fail "$stale team(s) kept the sync epoch from before the restore"

echo "== after the restore no session from the dump works"
sessions=$(psql_db -d vault -c "select count(*) from sessions" | tr -d '\r')
[ "${sessions:-0}" -ge 1 ] || fail "the dump holds no session, so this checks nothing"
live=$(psql_db -d vault -c "select count(*) from sessions where revoked_at is null" | tr -d '\r')
[ "$live" = "0" ] || fail "$live session(s) from the dump still work"

echo "== after the restore a client with the old epoch gets reset:true"
dc up -d --wait --wait-timeout 120 app || fail "app did not come back after the restore"
dc exec -T app node dist/operator.mjs grant "$EMAIL" >/dev/null || fail "grant an operator"
# shellcheck disable=SC2086 # two words: epoch and revision
smoke expect-reset $before_restore || fail "a client with the pre-restore epoch was not reset"

echo "SMOKE OK"
