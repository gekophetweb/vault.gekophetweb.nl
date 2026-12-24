#!/bin/sh
# Upgrades the PostgreSQL data in a Docker volume to the major version of postgres:latest.
#
#   sh docker/pg-upgrade.sh <volume> [env-file]
#
#   <volume>    the data volume, e.g. vault_pgdata (production) or docker_pgdata-dev (dev);
#               `docker volume ls` lists them.
#   [env-file]  where POSTGRES_USER is set (production: .env). Without it, POSTGRES_USER from the
#               environment is used, else "postgres".
#
# Stop the stack first (`docker compose down`; volumes are kept). Then:
#   1. finds the newest older cluster in the volume. Its version comes from the data itself, so no
#      version is pinned here: it runs that postgres:<old major> next to postgres:latest;
#   2. moves a pre-18 cluster (at the volume root) to <old major>/docker, the layout since 18;
#   3. dumps everything (pg_dumpall: roles with their password hashes, every database) and loads it
#      into a fresh cluster of the new major, in <new major>/docker on the same volume;
#   4. compares the row count of every table in every database, old against new.
# The old cluster is left untouched in <old major>/docker, for rollback; remove it once the upgraded
# stack works (the script prints the command). On any failure the new cluster is removed again and
# the old one stays as it was, so the script can simply be run again.
set -eu
export MSYS_NO_PATHCONV=1 # Git Bash: do not rewrite /paths passed to docker

fail() { echo "pg-upgrade: $*" >&2; exit 1; }
say() { echo "pg-upgrade: $*"; }

vol="${1:-}"
[ -n "$vol" ] || fail "usage: sh docker/pg-upgrade.sh <volume> [env-file]"
user="${POSTGRES_USER:-postgres}"
if [ -n "${2:-}" ]; then
  [ -f "$2" ] || fail "no such env file: $2"
  u=$(sed -n 's/^[[:space:]]*POSTGRES_USER[[:space:]]*=[[:space:]]*//p' "$2" | tail -n 1 | tr -d "\"'\r")
  [ -n "$u" ] && user="$u"
fi
case "$user" in *[!A-Za-z0-9_]*|"") fail "unexpected POSTGRES_USER: $user" ;; esac

docker volume inspect "$vol" >/dev/null 2>&1 || fail "no such volume: $vol"
running=$(docker ps --filter "volume=$vol" --format '{{.Names}}')
[ -z "$running" ] || fail "stop what uses $vol first (docker compose down): $running"

NEW=postgres:latest
say "pulling $NEW"
docker pull -q "$NEW" >/dev/null
new_major=$(docker run --rm --entrypoint postgres "$NEW" -V | sed -n 's/^postgres (PostgreSQL) \([0-9][0-9]*\).*/\1/p')
[ -n "$new_major" ] || fail "could not read the version of $NEW"

# In the volume: "root <ver>" for a pre-18 cluster at the root, "dir <major> <ver>" for <major>/docker.
inv() {
  docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c '
    [ -s /v/PG_VERSION ] && echo "root $(cat /v/PG_VERSION)"
    for f in /v/*/docker/PG_VERSION; do
      [ -s "$f" ] || continue
      d=${f#/v/}; echo "dir ${d%%/*} $(cat "$f")"
    done; true'
}
listing=$(inv)
if echo "$listing" | grep -q "^dir $new_major "; then
  say "$vol already has PostgreSQL $new_major data; nothing to do"
  exit 0
fi
old_major=""
layout=""
if echo "$listing" | grep -q '^root '; then
  old_major=$(echo "$listing" | sed -n 's/^root \([0-9]*\).*/\1/p')
  layout=root
else
  old_major=$(echo "$listing" | sed -n 's/^dir [0-9]* \([0-9]*\).*/\1/p' | sort -n | tail -n 1)
  layout=dir
fi
[ -n "$old_major" ] || { say "$vol holds no PostgreSQL data; nothing to upgrade (a fresh install starts by itself)"; exit 0; }
[ "$old_major" -lt "$new_major" ] || fail "$vol holds PostgreSQL $old_major, newer than $NEW ($new_major)"
OLD="postgres:$old_major"
say "$vol: PostgreSQL $old_major -> $new_major (user $user)"

if [ "$layout" = root ]; then
  say "moving the $old_major cluster from the volume root to $old_major/docker"
  docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c "
    set -e
    mkdir /v/.pgup-move
    chown \"\$(stat -c %u:%g /v)\" /v/.pgup-move
    chmod \"\$(stat -c %a /v)\" /v/.pgup-move
    find /v -mindepth 1 -maxdepth 1 ! -name .pgup-move -exec mv -t /v/.pgup-move {} +
    mkdir -p /v/$old_major
    mv /v/.pgup-move /v/$old_major/docker"
fi

tag=$$
old_c="pgup-old-$tag"
new_c="pgup-new-$tag"
dump=".pgup-dump-$tag.sql" # at the volume root, which both containers mount
ok=0
cleanup() {
  docker rm -f -v "$old_c" "$new_c" >/dev/null 2>&1 || true
  # The postgres:<18 images declare a volume at .../data, which leaves an empty dir behind.
  docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c "
    rm -f /v/$dump; rmdir /v/data 2>/dev/null
    [ $ok = 1 ] || rm -rf /v/$new_major; true" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

wait_ready() { # container; ready once it listens on TCP, i.e. after the image's init phase
  i=0
  until docker exec "$1" pg_isready -q -h 127.0.0.1 >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 120 ] || { docker logs --tail 30 "$1" >&2 || true; fail "$1 did not become ready"; }
    sleep 1
  done
}

# Row count of every table in every database, one "db|schema.table|n" line each.
COUNTS="select table_schema || '.' || table_name || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema') order by 1"
counts() { # container
  for db in $(docker exec "$1" psql -X -At -U "$user" -d postgres -c "select datname from pg_database where not datistemplate order by 1"); do
    docker exec "$1" psql -X -At -U "$user" -d "$db" -c "$COUNTS" | sed "s/^/$db|/"
  done
}

say "starting $OLD on the old data"
docker pull -q "$OLD" >/dev/null
# Neither database is on a network: this script reaches them with `docker exec` only.
docker run -d --name "$old_c" --network none -v "$vol":/var/lib/postgresql \
  -e PGDATA="/var/lib/postgresql/$old_major/docker" "$OLD" >/dev/null
wait_ready "$old_c"
before=$(counts "$old_c")
[ -n "$before" ] || fail "no tables found in the old cluster: is POSTGRES_USER ($user) right?"

say "dumping"
docker exec "$old_c" sh -c "pg_dumpall -U '$user' > '/var/lib/postgresql/$dump'" || fail "pg_dumpall failed"

say "starting $NEW on a fresh cluster"
# The superuser is created by initdb; the dump's ALTER ROLE then restores its own password hash.
# The volume is mounted elsewhere with an explicit PGDATA: at the default path the image refuses to
# initialise while older data is present, which is right everywhere except here.
pass=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
[ ${#pass} -eq 48 ] || fail "could not make a random password"
docker run -d --name "$new_c" --network none -v "$vol":/pgvol -e PGDATA="/pgvol/$new_major/docker" \
  -e POSTGRES_USER="$user" -e POSTGRES_DB=postgres \
  -e POSTGRES_PASSWORD="$pass" "$NEW" >/dev/null
wait_ready "$new_c"

say "restoring"
# The superuser exists already (initdb made it): drop the dump's CREATE ROLE for it, keep the rest.
docker exec "$new_c" sh -c "sed -e '/^CREATE ROLE \"\\{0,1\\}$user\"\\{0,1\\};\$/d' '/pgvol/$dump' |
  psql -X -q -v ON_ERROR_STOP=1 -U '$user' -d postgres >/dev/null" || fail "restore failed"

after=$(counts "$new_c")
if [ "$before" != "$after" ]; then
  echo "$before" >&2; echo "---" >&2; echo "$after" >&2
  fail "row counts differ between the old and the new cluster; the old data is untouched"
fi
say "every table matches ($(echo "$after" | wc -l | tr -d ' ') tables)"
ok=1

cat <<EOF
pg-upgrade: done. $vol now holds PostgreSQL $new_major data; start the stack again.
pg-upgrade: The PostgreSQL $old_major data is still in $old_major/docker on the volume. Once the upgraded
pg-upgrade: stack works, free its space with:
pg-upgrade:   docker run --rm -v $vol:/v --entrypoint rm $NEW -rf /v/$old_major
EOF
