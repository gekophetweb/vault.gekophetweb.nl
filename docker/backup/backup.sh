#!/bin/sh
# Daily pg_dump of the vault database.
#   backup.sh         run forever: dump every day at 03:00 container time (UTC unless TZ is set)
#   backup.sh once    take one manual dump now (into manual/, no rotation, no weekly copy) and exit
#   backup.sh health  exit 0 when a daily dump is less than 26 h old (or the container is younger than 26 h)
# Connection comes from the environment (PGHOST, PGUSER, PGPASSWORD, PGDATABASE); nothing is baked in.
# Layout: $BACKUP_DIR/daily/vault-YYYYMMDD-HHMMSS.dump  (newest 14 kept)
#         $BACKUP_DIR/weekly/...                          (Sunday's dump copied here, newest 8 kept; when that fails, the
#                                                          next day's, and the health check says so until then)
#         $BACKUP_DIR/manual/...                          (`once`, never rotated)
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
RUN_AT="${BACKUP_AT:-03:00}"
RETRIES="${BACKUP_RETRIES:-5}"
RETRY_DELAY="${BACKUP_RETRY_DELAY:-300}"
MAX_AGE="${BACKUP_MAX_AGE:-93600}" # 26 h
STARTED_FILE="${BACKUP_STARTED_FILE:-/tmp/backup-started}"
# With the dumps: in the container it was gone with every update, and that week's copy was never made (security audit
# 2026-12-31, sixteenth round). The second one is for when that disk has no room for a file without anything in it.
WEEKLY_FAILED="$BACKUP_DIR/.weekly-failed"
WEEKLY_FAILED_TMP="${BACKUP_WEEKLY_FAILED_FILE:-/tmp/backup-weekly-failed}"

log() { echo "backup: $*"; }

# Keep only the newest $2 files matching *.dump in directory $1.
rotate() {
  ls -1 "$1"/*.dump 2>/dev/null | sort -r | tail -n +"$(($2 + 1))" | while IFS= read -r old; do
    rm -f -- "$old"
    log "removed $old"
  done
}

# One dump into directory $1 (a temp file, renamed only when complete and non-empty). Prints the final path.
dump_to() {
  dir=$1
  mkdir -p "$dir"
  stamp=$(date +%Y%m%d-%H%M%S)
  final="$dir/vault-$stamp.dump"
  tmp="$dir/.vault-$stamp.tmp"
  # No rights in it either: they name the app's database user, which a new server doesn't have yet (the app sets them).
  if ! pg_dump -Fc --no-owner --no-privileges -f "$tmp"; then
    rm -f -- "$tmp"
    log "pg_dump FAILED" >&2
    return 1
  fi
  if [ ! -s "$tmp" ]; then
    rm -f -- "$tmp"
    log "dump is empty" >&2
    return 1
  fi
  mv -- "$tmp" "$final"
  log "wrote $final ($(wc -c <"$final") bytes)"
}

weekly_failed() { [ -e "$WEEKLY_FAILED" ] || [ -e "$WEEKLY_FAILED_TMP" ]; }

# The newest daily dump, copied to weekly/. Every step is checked by hand: `set -e` does nothing in a function whose result is
# tested, and a copy cut short on a full disk was kept, and pushed out a good one (security audit 2026-12-29, fifteenth round).
weekly() {
  newest=$(ls -1 "$BACKUP_DIR"/daily/*.dump | sort | tail -n 1)
  tmp="$BACKUP_DIR/weekly/.vault-week.tmp"
  if mkdir -p "$BACKUP_DIR/weekly" && cp -- "$newest" "$tmp" && cmp -s -- "$newest" "$tmp" &&
    mv -- "$tmp" "$BACKUP_DIR/weekly/$(basename "$newest")"; then
    rm -f -- "$WEEKLY_FAILED" "$WEEKLY_FAILED_TMP"
    log "weekly copy kept"
    rotate "$BACKUP_DIR/weekly" "$KEEP_WEEKLY"
    return 0
  fi
  rm -f -- "$tmp"
  touch "$WEEKLY_FAILED" 2>/dev/null || touch "$WEEKLY_FAILED_TMP"
  log "weekly copy FAILED: is the disk full? The older ones are kept; tomorrow's dump is tried" >&2
}

daily() {
  dump_to "$BACKUP_DIR/daily" || return 1
  rotate "$BACKUP_DIR/daily" "$KEEP_DAILY"
  # The day's dump is there: no reason to make another one when the copy fails.
  if [ "$(date +%u)" = "7" ] || weekly_failed; then weekly || true; fi
}

# Up to $RETRIES attempts with $RETRY_DELAY seconds between them. A sleep that is interrupted by
# `docker stop` exits through the TERM trap.
daily_with_retries() {
  n=1
  while :; do
    if daily; then return 0; fi
    if [ "$n" -ge "$RETRIES" ]; then
      log "GIVING UP after $n failed attempts: NO BACKUP was made today. Check the database and this log." >&2
      return 1
    fi
    log "attempt $n failed, retrying in ${RETRY_DELAY}s" >&2
    n=$((n + 1))
    sleep "$RETRY_DELAY" &
    sleeper=$!
    wait "$sleeper" || true
  done
}

# Seconds from now until the next HH:MM (today if still ahead, otherwise tomorrow).
seconds_until() {
  h=$(echo "${1%:*}" | sed 's/^0*//')
  m=$(echo "${1#*:}" | sed 's/^0*//')
  now=$(( $(date +%-H) * 3600 + $(date +%-M) * 60 + $(date +%-S) ))
  target=$(( ${h:-0} * 3600 + ${m:-0} * 60 ))
  [ "$target" -gt "$now" ] || target=$((target + 86400))
  echo $((target - now))
}

case "${1:-loop}" in
  once)
    dump_to "$BACKUP_DIR/manual"
    ;;
  health)
    if weekly_failed; then echo "the last weekly copy failed: is the disk full?"; exit 1; fi
    now=$(date +%s)
    started=$(cat "$STARTED_FILE" 2>/dev/null || echo "$now")
    [ $((now - started)) -le "$MAX_AGE" ] && exit 0
    newest=$(ls -1t "$BACKUP_DIR"/daily/*.dump 2>/dev/null | head -n 1 || true)
    [ -n "$newest" ] || { echo "no daily dump yet"; exit 1; }
    age=$((now - $(stat -c %Y "$newest")))
    [ "$age" -le "$MAX_AGE" ] || { echo "newest daily dump is ${age}s old"; exit 1; }
    ;;
  loop)
    date +%s >"$STARTED_FILE"
    # Leftovers of a dump that was killed half way (never renamed, so never mistaken for a backup).
    find "$BACKUP_DIR" -name '.vault-*.tmp' -type f -delete 2>/dev/null || true
    sleeper=
    trap '[ -z "$sleeper" ] || kill "$sleeper" 2>/dev/null; log "stopping"; exit 0' TERM INT
    log "scheduled daily at $RUN_AT (keeping $KEEP_DAILY daily, $KEEP_WEEKLY weekly)"
    while :; do
      wait_s=$(seconds_until "$RUN_AT")
      log "next dump in ${wait_s}s"
      sleep "$wait_s" &
      sleeper=$!
      wait "$sleeper" || true
      # Giving up is logged loudly and the next day tries again; the healthcheck turns unhealthy after 26 h.
      daily_with_retries || true
    done
    ;;
  *)
    echo "usage: backup.sh [loop|once|health]" >&2
    exit 2
    ;;
esac
