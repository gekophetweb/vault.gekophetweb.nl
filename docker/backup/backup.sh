#!/bin/sh
# Daily pg_dump of the vault database.
#   backup.sh         run forever: dump every day at 03:00 container time (UTC unless TZ is set)
#   backup.sh once    take one dump now and exit
# Connection comes from the environment (PGHOST, PGUSER, PGPASSWORD, PGDATABASE); nothing is baked in.
# Layout: $BACKUP_DIR/daily/vault-YYYYMMDD-HHMMSS.dump (newest 14 kept)
#         $BACKUP_DIR/weekly/...                         (Sunday's dump copied here, newest 8 kept)
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
RUN_AT="${BACKUP_AT:-03:00}"

log() { echo "backup: $*"; }

# Keep only the newest $2 files matching *.dump in directory $1.
rotate() {
  dir=$1
  keep=$2
  ls -1 "$dir"/*.dump 2>/dev/null | sort -r | tail -n +"$((keep + 1))" | while IFS= read -r old; do
    rm -f -- "$old"
    log "removed $old"
  done
}

dump_once() {
  mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly"
  stamp=$(date +%Y%m%d-%H%M%S)
  final="$BACKUP_DIR/daily/vault-$stamp.dump"
  tmp="$BACKUP_DIR/daily/.vault-$stamp.tmp"
  trap 'rm -f -- "$tmp"' EXIT
  # Dump to a temp name and rename only on success, so a half-written file never looks like a backup.
  if ! pg_dump -Fc --no-owner -f "$tmp"; then
    log "pg_dump FAILED" >&2
    return 1
  fi
  if [ ! -s "$tmp" ]; then
    log "dump is empty" >&2
    return 1
  fi
  mv -- "$tmp" "$final"
  trap - EXIT
  log "wrote $final ($(wc -c <"$final") bytes)"
  if [ "$(date +%u)" = "7" ]; then
    cp -- "$final" "$BACKUP_DIR/weekly/.week.tmp"
    mv -- "$BACKUP_DIR/weekly/.week.tmp" "$BACKUP_DIR/weekly/vault-$stamp.dump"
    log "weekly copy kept"
  fi
  rotate "$BACKUP_DIR/daily" "$KEEP_DAILY"
  rotate "$BACKUP_DIR/weekly" "$KEEP_WEEKLY"
}

# Seconds from now until the next HH:MM (today if still ahead, otherwise tomorrow).
seconds_until() {
  h=$(echo "${1%:*}" | sed "s/^0*//")
  m=$(echo "${1#*:}" | sed "s/^0*//")
  now=$(( $(date +%-H) * 3600 + $(date +%-M) * 60 + $(date +%-S) ))
  target=$(( ${h:-0} * 3600 + ${m:-0} * 60 ))
  [ "$target" -gt "$now" ] || target=$((target + 86400))
  echo $((target - now))
}

case "${1:-loop}" in
  once)
    dump_once
    ;;
  loop)
    log "scheduled daily at $RUN_AT (keeping $KEEP_DAILY daily, $KEEP_WEEKLY weekly)"
    while :; do
      wait=$(seconds_until "$RUN_AT")
      log "next dump in ${wait}s"
      sleep "$wait"
      # A failed dump exits non-zero: it shows up in `docker compose ps`, and the restart policy resumes the schedule.
      dump_once || { log "dump failed, exiting (the restart policy brings the schedule back)" >&2; exit 1; }
    done
    ;;
  *)
    echo "usage: backup.sh [loop|once]" >&2
    exit 2
    ;;
esac
