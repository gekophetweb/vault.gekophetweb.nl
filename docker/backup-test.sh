#!/bin/sh
# Test of docker/backup/backup.sh and of the restore steps in docs/deploy.md, on a small disk that fills up. One throwaway
# container of postgres:latest without a network. Needs Docker.
#
#   sh docker/backup-test.sh
set -eu
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
N="vault-backup-test-$$"
trap 'docker rm -f -v "$N" >/dev/null 2>&1 || true' EXIT
trap 'exit 1' INT TERM HUP
docker run -d --name "$N" --network none --tmpfs /backups:size=40m,mode=1777 -e POSTGRES_USER=vault -e POSTGRES_DB=vault \
  -e POSTGRES_PASSWORD=throwaway postgres:latest >/dev/null
i=0
until docker exec "$N" pg_isready -q -h 127.0.0.1 >/dev/null 2>&1; do
  i=$((i + 1))
  [ "$i" -le 90 ] || { echo "postgres didn't start" >&2; exit 1; }
  sleep 1
done
docker exec -i "$N" sh -c 'cat >/usr/local/bin/backup.sh' <docker/backup/backup.sh
# The block of the guide that drops the database, as it is run in the db container.
tr -d '\r' <docs/deploy.md | sed -n "/^docker compose exec db sh -c '\$/,/' &&\$/p" | sed "1d; \$s/' &&\$//" |
  docker exec -i "$N" sh -c 'cat >/restore.sh; grep -q "drop database" /restore.sh' || { echo "no restore steps found in docs/deploy.md" >&2; exit 1; }

status=0
docker exec -i "$N" sh <<'IN' || status=$?
export PGHOST=/var/run/postgresql PGUSER=vault PGDATABASE=vault POSTGRES_USER=vault POSTGRES_DB=vault
psql -qX -v ON_ERROR_STOP=1 -c "create table users(sync_epoch text); create table teams(sync_epoch text); create table sessions(revoked_at timestamptz)" \
  -c "create table items as select g, (select string_agg(md5(random()::text || g || x), '') from generate_series(1, 60) x) p from generate_series(1, 4500) g"
FAILED=0
bad() { FAILED=1; echo "  NOT OK: $*"; sed 's/^/    | /' /tmp/out; }
# Only the clock is a stand-in: each run of the loop is one day, and `sleep` returns at once.
mkdir -p /t
cat >/t/date <<'D'
#!/bin/sh
[ "$*" = "+%u" ] && exec cat /t/weekday
[ "$*" = "+%Y%m%d-%H%M%S" ] && exec cat /t/now
exec /usr/bin/date "$@"
D
printf '#!/bin/sh\n[ -f /t/ran ] && { kill -TERM $PPID; exit; }\ntouch /t/ran\n' >/t/sleep
chmod +x /t/date /t/sleep
export BACKUP_RETRIES=1 KEEP_WEEKLY=2 KEEP_DAILY=2
day() { # date, day of the week
  echo "$1-030000" >/t/now
  echo "$2" >/t/weekday
  rm -f /t/ran
  PATH=/t:$PATH timeout 60 sh /usr/local/bin/backup.sh loop >/tmp/out 2>&1 || true
}
healthy() { sh /usr/local/bin/backup.sh health >>/tmp/out 2>&1; }
# Room for one more dump and a half.
tight() {
  rm -f /backups/filler
  one=$(($(wc -c <"$(ls /backups/daily/*.dump | head -n 1)") / 1024))
  fill=$(($(df -k --output=avail /backups | tail -n 1) - one - one / 2))
  [ "$fill" -le 0 ] || head -c "${fill}k" /dev/zero >/backups/filler
}
weekly() { ls /backups/weekly | tr '\n' ' '; }
whole() { for f in /backups/daily/*.dump /backups/weekly/*.dump; do pg_restore -f /dev/null "$f" 2>/dev/null || bad "$f can't be read"; done; }
rows() { psql -X -At -c "select count(*) from items" 2>&1 | head -n 1; }
restore() { sed "s#/backups/daily/<file>.dump#$1#g" /restore.sh >/tmp/restore.sh; sh /tmp/restore.sh >/tmp/out 2>&1; }

echo "a Sunday with room for everything"
day 20270103 7
[ "$(weekly)" = "vault-20270103-030000.dump " ] || bad "weekly: $(weekly)"
healthy || bad "unhealthy"
whole

# Security audit 2026-12-29, fifteenth round, finding 22: the copy that was cut short pushed out a good one.
echo "a Sunday when the copy doesn't fit: said, not kept, and the good one stays"
tight
day 20270110 7
[ "$(weekly)" = "vault-20270103-030000.dump " ] || bad "weekly: $(weekly)"
grep -q "weekly copy FAILED" /tmp/out || bad "nothing said"
if healthy; then bad "healthy"; fi
whole
# Security audit 2026-12-31, sixteenth round, finding 20: an update makes the container anew, and it forgot this.
rm -f /tmp/backup-*
if healthy; then bad "healthy in a new container"; fi

echo "the next day there is room: that day's dump becomes the weekly one"
rm -f /backups/filler
rm -f /backups/daily/vault-20270103-030000.dump
day 20270111 1
[ "$(weekly)" = "vault-20270103-030000.dump vault-20270111-030000.dump " ] || bad "weekly: $(weekly)"
healthy || bad "unhealthy"
whole
day 20270112 2
[ "$(weekly)" = "vault-20270103-030000.dump vault-20270111-030000.dump " ] || bad "weekly on an ordinary day: $(weekly)"

echo "the restore steps: a dump that was cut short leaves the database as it is"
head -c 3000000 /backups/daily/vault-20270112-030000.dump >/tmp/short.dump
if restore /tmp/short.dump; then bad "no error"; fi
[ "$(rows)" = 4500 ] || bad "$(rows) rows left of 4500"
echo "and a good one is restored"
psql -qX -c "drop table if exists items; create table items(g int)"
restore /backups/daily/vault-20270112-030000.dump || bad "an error"
[ "$(rows)" = 4500 ] || bad "$(rows) rows instead of 4500"

echo "no room for the note either: it is kept in the container"
ln -s /nowhere/note /backups/.weekly-failed
mv /backups/weekly /backups/weekly-away && touch /backups/weekly
day 20270117 7
[ -e /tmp/backup-weekly-failed ] || bad "no note"
if healthy; then bad "healthy"; fi
[ "$FAILED" -eq 0 ]
IN
[ "$status" -eq 0 ] || { echo "backup.sh: FAILED"; exit 1; }
echo "backup.sh: all good"
