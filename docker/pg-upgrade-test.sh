#!/bin/sh
# Test of docker/pg-upgrade.sh with real databases: upgrades of throwaway volumes that go well, and that are cut off halfway
# as a reboot does. Needs Docker, and pulls postgres:17 and postgres:latest. Takes about two minutes.
#
#   sh docker/pg-upgrade-test.sh              all of it
#   sh docker/pg-upgrade-test.sh restore      one case: well, restore, move, stopped or unsure
set -eu
export MSYS_NO_PATHCONV=1

HERE="$(cd "$(dirname "$0")" && pwd)"
REAL=$(command -v docker)
T="vault-pgup-test-$$"
WORK=$(mktemp -d)
# </dev/null: a docker that reads its input would take the rest of the list.
cleanup() {
  "$REAL" ps -aq --filter "name=$T" | tr -d '\r' | while read -r c; do "$REAL" rm -f -v "$c" </dev/null >/dev/null 2>&1 || true; done
  "$REAL" volume ls -q --filter "name=$T" | tr -d '\r' | while read -r v; do
    "$REAL" ps -aq --filter "volume=$v" </dev/null | tr -d '\r' | while read -r c; do "$REAL" rm -f -v "$c" </dev/null >/dev/null 2>&1 || true; done
    "$REAL" volume rm "$v" </dev/null >/dev/null 2>&1 || true
  done
  rm -rf "${WORK:?}"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

# The script's own `docker`: the real one, but the command that has the text of the file `hang` in it never comes back.
mkdir -p "$WORK/bin" "$WORK/state"
export REAL STATE="$WORK/state"
cat >"$WORK/bin/docker" <<'STUB'
#!/bin/sh
if [ -s "$STATE/hang" ]; then
  case "$*" in *"$(cat "$STATE/hang")"*)
    [ ! -f "$STATE/first" ] || sh "$STATE/first"
    touch "$STATE/hanging"
    i=0
    while [ -f "$STATE/hang" ] && [ "$i" -lt 600 ]; do sleep 0.2; i=$((i + 1)); done
    exit 1
    ;;
  esac
fi
exec "$REAL" "$@"
STUB
chmod +x "$WORK/bin/docker"

FAILED=0
bad() {
  FAILED=1
  echo "  NOT OK: $*"
  sed 's/^/    | /' "$WORK/out" 2>/dev/null || true
}
title() { echo "$*"; }
d() { "$REAL" "$@"; }
NEW_MAJOR=$(d run --rm --entrypoint postgres postgres:latest -V | sed 's/[^0-9]*\([0-9]*\).*/\1/')
ready() {
  i=0
  until d exec "$1" pg_isready -q -h 127.0.0.1 >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 90 ] || return 1
    sleep 1
  done
}
sql() { d exec "$1" psql -X -At -U vault -d vault -c "$2" 2>&1 | tr -d '\r'; }
STATE_SQL="select (select count(*) from users) || ' ' || (select count(*) from pg_constraint where contype in ('p','f') and connamespace = 'public'::regnamespace)"

# A volume with 200 users of PostgreSQL 17: in 17/docker, or at the root as images before 18 keep it.
volume() { # name, "dir" or "root"
  d volume create "$T-$1" >/dev/null
  d run -d --name "$T-old" --network none -v "$T-$1":/var/lib/postgresql -e PGDATA="/var/lib/postgresql/17/docker" \
    -e POSTGRES_USER=vault -e POSTGRES_DB=vault -e POSTGRES_PASSWORD=throwaway postgres:17 >/dev/null
  ready "$T-old" || { bad "postgres:17 didn't start"; return; }
  sql "$T-old" "create table users(id int primary key); create table items(id int primary key, owner int references users); insert into users select generate_series(1,200); insert into items select g, 1 + g % 200 from generate_series(1,2000) g" >/dev/null
  d stop -t 60 "$T-old" >/dev/null
  d rm -v "$T-old" >/dev/null
  if [ "$2" = root ]; then
    d run --rm --name "$T-sh" -v "$T-$1":/v --entrypoint sh postgres:latest -c \
      'mv /v/17/docker/* /v/ && rmdir /v/17/docker /v/17 /v/data 2>/dev/null; chown 999:999 /v && chmod 700 /v'
  fi
}
upgrade() { cd "$HERE/.." && PATH="$WORK/bin:$PATH" POSTGRES_USER=vault exec sh docker/pg-upgrade.sh "$T-$1"; }
run() { # volume, exit status
  got=0
  (upgrade "$1") >"$WORK/out" 2>&1 || got=$?
  [ "$got" = "$2" ] || bad "exit status $got instead of $2"
}
says() { grep -qF -- "$1" "$WORK/out" || bad "nothing said about: $1"; }
# start_until <volume> <part of a docker command>: a run that waits at that command; its process id goes in $pid.
start_until() {
  echo "$2" >"$STATE/hang"
  (upgrade "$1") >"$WORK/out" 2>&1 &
  pid=$!
  tries=0
  while [ ! -f "$STATE/hanging" ] && [ "$tries" -lt 900 ]; do sleep 0.1; tries=$((tries + 1)); done
  [ -f "$STATE/hanging" ] || bad "never got to: $2"
}
no_hang() { rm -f "${STATE:?}/hang" "${STATE:?}/hanging" "${STATE:?}/first"; }
# The script and its databases are gone at once, as with a reboot.
cut_off() {
  start_until "$@"
  kill -KILL "$pid"
  wait "$pid" 2>/dev/null || true
  d ps -q --filter "volume=$T-$1" | tr -d '\r' | while read -r c; do d kill "$c" </dev/null >/dev/null; done
  no_hang
}
# What `docker compose up` does with this volume.
stack() { # volume, the users and keys it must have, or "refuses"
  d run -d --name "$T-stack" --network none -v "$T-$1":/var/lib/postgresql -e POSTGRES_USER=vault -e POSTGRES_DB=vault \
    -e POSTGRES_PASSWORD=throwaway postgres:latest >/dev/null
  if [ "$2" = refuses ]; then
    i=0
    while [ "$(d inspect -f '{{.State.Running}}' "$T-stack" | tr -d '\r')" = true ] && [ "$i" -lt 20 ]; do sleep 1; i=$((i + 1)); done
    [ "$i" -lt 20 ] || bad "the stack's database started, with $(sql "$T-stack" "$STATE_SQL") users and keys"
  elif ready "$T-stack"; then
    [ "$(sql "$T-stack" "$STATE_SQL")" = "$2" ] || bad "the stack has $(sql "$T-stack" "$STATE_SQL") users and keys instead of $2"
    if d logs "$T-stack" 2>&1 | grep -q "not properly shut down"; then bad "the new cluster wasn't shut down properly"; fi
  else
    bad "the stack's database didn't start"
  fi
  d rm -f -v "$T-stack" >/dev/null
}
left() { d run --rm --name "$T-sh" -v "$T-$1":/v --entrypoint sh postgres:latest -c 'ls -A /v' | tr -d '\r' | tr '\n' ' '; }

test_well() {
  title "an upgrade, and running it again"
  volume well dir
  run well 0
  says "every table matches"
  [ "$(left well)" = "17 $NEW_MAJOR " ] || bad "left on the volume: $(left well)"
  stack well "200 3"
  run well 0
  says "nothing to do"
}
# Security audit 2026-12-29, fifteenth round, finding 5: this counted as done, and the vault started without a user.
test_restore() {
  title "cut off while it restores: the stack doesn't start on it, and the next run does all of it"
  volume restore dir
  cut_off restore ON_ERROR_STOP
  stack restore refuses
  run restore 0
  says "every table matches"
  [ "$(left restore)" = "17 $NEW_MAJOR " ] || bad "left on the volume: $(left restore)"
  stack restore "200 3"
}
test_move() {
  title "a volume of before 18, cut off while its data moves to a folder of its own"
  volume move root
  # The first files are moved, PG_VERSION among them.
  echo "exec \"$REAL\" run --rm --name $T-sh -v $T-move:/v --entrypoint sh postgres:latest -c 'mkdir -p /v/.pgup-move && mv /v/PG_VERSION /v/base /v/.pgup-move/'" >"$STATE/first"
  cut_off move "/v/.pgup-move"
  run move 0
  says "every table matches"
  stack move "200 3"
}
test_stopped() {
  title "stopped by hand: an error, and only the old data is left"
  volume stopped dir
  start_until stopped ON_ERROR_STOP
  kill -TERM "$pid"
  no_hang
  if wait "$pid" 2>/dev/null; then bad "it ended without an error"; fi
  [ "$(left stopped)" = "17 " ] || bad "left on the volume: $(left stopped)"
}
test_unsure() {
  title "a new cluster next to the old one that this script didn't finish"
  volume unsure dir
  d run -d --name "$T-half" --network none -v "$T-unsure":/pgvol -e PGDATA="/pgvol/$NEW_MAJOR/docker" \
    -e POSTGRES_USER=vault -e POSTGRES_DB=vault -e POSTGRES_PASSWORD=throwaway postgres:latest >/dev/null
  ready "$T-half" || bad "postgres:latest didn't start"
  d stop "$T-half" >/dev/null
  d rm -v "$T-half" >/dev/null
  run unsure 1
  says "can't tell"
}

case "${1:-all}" in
  well | restore | move | stopped | unsure) "test_$1" ;;
  all)
    test_well
    test_restore
    test_move
    test_stopped
    test_unsure
    ;;
  *)
    echo "usage: sh docker/pg-upgrade-test.sh [well|restore|move|stopped|unsure]" >&2
    exit 2
    ;;
esac
[ "$FAILED" -eq 0 ] || { echo "pg-upgrade.sh: FAILED"; exit 1; }
echo "pg-upgrade.sh: all good"
