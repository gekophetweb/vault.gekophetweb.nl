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
# Make a backup first (docs/deploy.md, "PostgreSQL major versions"), and stop the stack
# (`docker compose down`; volumes are kept). Then:
#   1. finds the newest older cluster in the volume. Its version comes from the data itself, so no
#      version is pinned here: it runs that postgres:<old major> next to postgres:latest;
#   2. moves a pre-18 cluster (at the volume root) to <old major>/docker, the layout since 18;
#   3. dumps everything (pg_dumpall: roles with their password hashes, every database) and loads it
#      into a fresh cluster of the new major, in .pgup-new on the same volume;
#   4. compares the row count of every table in every database, old against new;
#   5. shuts the new cluster down and only then gives it its real name, <new major>/docker.
# Two runs on one volume never overlap: a container named pgup-lock-<volume> is there while one runs.
# The old cluster is left untouched in <old major>/docker, for rollback (docs/deploy.md); remove it once the upgraded
# stack works (the script prints the command). On any failure the new cluster is removed again and
# the old one stays as it was, so the script can simply be run again. Also when it was cut off (a
# reboot, a dropped connection): what it left is cleared first. `sh docker/pg-upgrade-test.sh` tests it.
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
# Two PostgreSQL servers on the same data destroy it, and from two containers they don't see each other.
nothing_uses_it() {
  running=$(docker ps --filter "volume=$vol" --format '{{.Names}}') || fail "could not ask Docker what uses $vol"
  [ -z "$running" ] || fail "stop what uses $vol first (docker compose down): $running"
}
nothing_uses_it

NEW=postgres:latest
say "pulling $NEW"
docker pull -q "$NEW" >/dev/null
new_major=$(docker run --rm --entrypoint postgres "$NEW" -V | sed -n 's/^postgres (PostgreSQL) \([0-9][0-9]*\).*/\1/p')
[ -n "$new_major" ] || fail "could not read the version of $NEW"

# One run at a time: a second one took the first one's files away, or ran a database on the same data next to it (security audit
# 2026-12-31, sixteenth round). Only one container can have a name, for everyone on this Docker.
lock="pgup-lock-$vol"
locked=""
tag=$$
old_c="pgup-old-$tag"
new_c="pgup-new-$tag"
# What this script leaves on the volume while it runs. The postgres:<18 images declare a volume at .../data, which leaves an
# empty dir behind.
clear_volume() {
  docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c 'rm -rf /v/.pgup-new /v/.pgup-dump-*.sql; rmdir /v/data 2>/dev/null; true'
}
cleanup() {
  [ -n "$locked" ] || return 0
  docker rm -f -v "$old_c" "$new_c" >/dev/null 2>&1 || true
  clear_volume >/dev/null 2>&1 || true
  docker rm -f "$locked" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
tries=0
until locked=$(docker run -d --rm --name "$lock" --network none --entrypoint sleep "$NEW" infinity 2>/dev/null); do
  locked="" # Docker can give the id of a container that didn't start
  # Of a run that a reboot ended.
  docker ps -aq --filter "name=^$lock$" --filter status=exited --filter status=dead | while read -r c; do docker rm "$c" </dev/null >/dev/null 2>&1 || true; done
  tries=$((tries + 1))
  [ "$tries" -lt 5 ] || fail "another run is busy with $vol. Wait for it; if you are sure there is none: docker rm -f $lock"
  sleep 1
done
# Killed without a chance to clean up, this run must not hold the next one back.
(
  trap '' HUP INT TERM
  while kill -0 "$tag" 2>/dev/null; do sleep 1; done
  docker rm -f "$locked" # by its id: another run can have the name by now
) </dev/null >/dev/null 2>&1 &
nothing_uses_it

# In the volume: "root <ver>" for a pre-18 cluster at the root, or partly moved from there (step 2 was cut off), "dir <major>
# <ver>" for <major>/docker, "made <major>" for one that this script finished, "other <major>" for a folder without a cluster.
# Empty folders go: the image makes one for the new major before it refuses to start next to older data.
inv() {
  docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c '
    rmdir /v/[0-9]*/docker /v/[0-9]* 2>/dev/null
    for f in /v/PG_VERSION /v/.pgup-move/PG_VERSION; do
      [ -s "$f" ] && echo "root $(cat "$f")" && break
    done
    for d in /v/[0-9]*; do
      [ -d "$d" ] || continue
      if [ -s "$d/docker/PG_VERSION" ]; then echo "dir ${d#/v/} $(cat "$d/docker/PG_VERSION")"; else echo "other ${d#/v/}"; fi
      [ ! -e "$d/.pgup-made" ] || echo "made ${d#/v/}"
      if [ -s "$d/.pgup-made" ]; then
        # The old data as it was when this script was done with it: a server that starts on it, or stops, writes this file.
        read -r old was <"$d/.pgup-made"
        now=$(cksum <"/v/$old/docker/global/pg_control" 2>/dev/null) || now=""
        [ -z "$was" ] || [ -z "$now" ] || [ "$was" = "$now" ] || echo "used ${d#/v/} $old"
      fi
    done; true'
}
listing=$(inv) || fail "could not look in $vol"
if echo "$listing" | grep -q "^dir $new_major "; then
  # Before 0.1.49 this script made the new cluster under its real name at once. Cut off, it counted as done, and the vault
  # started empty (security audit 2026-12-29, fifteenth round).
  older=$(echo "$listing" | sed -n "/^dir $new_major /d; s/^root \([0-9]*\).*/\1/p; s/^dir [^ ]* \([0-9]*\).*/\1/p" | sort -n | tail -n 1)
  if [ -n "$older" ] && ! echo "$listing" | grep -qx "made $new_major"; then
    echo "pg-upgrade: $vol has PostgreSQL $new_major data next to the older $older data, and this script can't tell whether that
pg-upgrade: upgrade was finished. If the vault has all its users and items, remove the old data:
pg-upgrade:   docker run --rm -v $vol:/v --entrypoint rm $NEW -rf /v/$older
pg-upgrade: If users or items are missing, remove the new data, and run this script again. What was saved since goes with it:
pg-upgrade:   docker run --rm -v $vol:/v --entrypoint rm $NEW -rf /v/$new_major" >&2
    exit 1
  fi
  # Someone went back to the old version, and its data has what was saved since (security audit 2026-12-31, sixteenth round).
  used=$(echo "$listing" | sed -n "s/^used $new_major //p")
  if [ -n "$used" ]; then
    echo "pg-upgrade: PostgreSQL $used ran again on its data after $vol was upgraded to $new_major, so the two are no longer the same.
pg-upgrade: If you went back to $used and the vault ran on that, remove the $new_major data, and run this script again. What was saved
pg-upgrade: with $new_major goes with it:
pg-upgrade:   docker run --rm -v $vol:/v --entrypoint rm $NEW -rf /v/$new_major
pg-upgrade: If the vault ran on $new_major, and everything is in it, remove the $used data:
pg-upgrade:   docker run --rm -v $vol:/v --entrypoint rm $NEW -rf /v/$used" >&2
    exit 1
  fi
  say "$vol already has PostgreSQL $new_major data; nothing to do"
  exit 0
fi
if echo "$listing" | grep -qx "other $new_major"; then
  fail "$vol has a folder $new_major without PostgreSQL data in it; look what it is, and remove it"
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

dump=".pgup-dump-$tag.sql" # at the volume root, which both containers mount

# A run that was cut off could not clean up. Nothing uses the volume now (above), so these are its stopped containers.
for c in $(docker ps -aq --filter "volume=$vol" --filter "name=^pgup-(old|new)-"); do docker rm -v "$c" >/dev/null || true; done
clear_volume || fail "could not clear what an earlier run left on $vol"

say "pulling $OLD"
docker pull -q "$OLD" >/dev/null
nothing_uses_it
if [ "$layout" = root ]; then
  say "moving the $old_major cluster from the volume root to $old_major/docker"
  docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c "
    set -e
    mkdir -p /v/.pgup-move /v/$old_major
    chown \"\$(stat -c %u:%g /v)\" /v/.pgup-move
    chmod \"\$(stat -c %a /v)\" /v/.pgup-move
    find /v -mindepth 1 -maxdepth 1 ! -name .pgup-move ! -name '[0-9]*' -exec mv -t /v/.pgup-move {} +
    mv /v/.pgup-move /v/$old_major/docker"
fi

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
nothing_uses_it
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
docker run -d --name "$new_c" --network none -v "$vol":/pgvol -e PGDATA="/pgvol/.pgup-new/docker" \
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

# The old one too, so nothing changes in it after this.
docker stop -t 300 "$old_c" >/dev/null && [ "$(docker inspect -f '{{.State.ExitCode}}' "$old_c" | tr -d '\r')" = 0 ] ||
  fail "the old cluster did not shut down properly"
# On the disk before it gets the name that counts as done.
docker stop -t 300 "$new_c" >/dev/null && [ "$(docker inspect -f '{{.State.ExitCode}}' "$new_c" | tr -d '\r')" = 0 ] ||
  fail "the new cluster did not shut down properly"
docker run --rm -v "$vol":/v --entrypoint sh "$NEW" -c "
  set -e
  echo \"$old_major \$(cksum </v/$old_major/docker/global/pg_control)\" >/v/.pgup-new/.pgup-made
  rm -f /v/.pgup-dump-*.sql # it has the password hashes in it
  sync
  mv -T /v/.pgup-new /v/$new_major
  sync" || fail "could not put the new cluster in place"

cat <<EOF
pg-upgrade: done. $vol now holds PostgreSQL $new_major data; start the stack again.
pg-upgrade: The PostgreSQL $old_major data is still in $old_major/docker on the volume. Once the upgraded
pg-upgrade: stack works, free its space with:
pg-upgrade:   docker run --rm -v $vol:/v --entrypoint rm $NEW -rf /v/$old_major
EOF
