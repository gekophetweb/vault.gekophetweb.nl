#!/bin/sh
# Test of docker/update.sh: a local origin, release tags with real SSH signatures, and a stand-in for `docker` that only
# notes which release "runs". Nothing outside a temporary folder is touched, and there is no network. Needs git (2.34 or
# newer) and ssh-keygen; works on Linux and in Git Bash.
#
#   sh docker/update-test.sh              all of it
#   sh docker/update-test.sh deploy       only updates that fail or are cut off
#   sh docker/update-test.sh tags         only tags without a signature
#   sh docker/update-test.sh gone         only the name that is shown, and releases that are gone
#   sh docker/update-test.sh backup       only an update while something is wrong with the backups
set -eu

SCRIPT="$(cd "$(dirname "$0")" && pwd)/update.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
trap 'exit 1' INT TERM HUP
mkdir -p "$WORK/bin" "$WORK/home" "$WORK/state"
export STATE="$WORK/state" HOME="$WORK/home" GIT_CONFIG_GLOBAL="$WORK/home/.gitconfig" GIT_CONFIG_NOSYSTEM=1 PATH="$WORK/bin:$PATH"
unset SSH_AUTH_SOCK || true
git config --global user.name release
git config --global user.email release@example.test
git config --global core.autocrlf false
git config --global init.defaultBranch main
git config --global gpg.format ssh
git config --global user.signingkey "$WORK/key"
ssh-keygen -q -t ed25519 -N '' -C release -f "$WORK/key"
export UPDATE_ALLOWED_SIGNERS="$WORK/allowed_signers"
echo "release@example.test $(cut -d' ' -f1,2 "$WORK/key.pub")" >"$UPDATE_ALLOWED_SIGNERS"

# `compose up` hangs, fails for the releases named in the file `fail`, or "runs" the code that is checked out. It notes the
# version it is told to show.
cat >"$WORK/bin/docker" <<'STUB'
#!/bin/sh
case "$*" in
  "compose up"*" backup") echo backup-up >>"$STATE/backup-ups" ;;
  *"backup.sh health") [ ! -f "$STATE/unhealthy" ] || { echo "the last weekly copy failed"; exit 1; } ;;
  "compose up"*)
    echo up >>"$STATE/ups"
    if [ -f "$STATE/hang" ]; then
      touch "$STATE/hanging"
      sleep 3
      exit 1
    fi
    if [ -f "$STATE/fail" ] && grep -qxF "$(cat app.txt)" "$STATE/fail"; then exit 1; fi
    cat app.txt >"$STATE/running"
    printf '%s' "${APP_VERSION:-}" >"$STATE/shown"
    ;;
  *backup.sh*) echo backup >>"$STATE/backups" ;;
esac
STUB
chmod +x "$WORK/bin/docker"

dev() { git -C "$WORK/dev" "$@"; }
push() { dev push -q origin main --tags; }
# commit <version> [migration]: new code on main, without a tag.
commit() {
  echo "$1" >"$WORK/dev/app.txt"
  if [ "${2:-}" = migration ]; then echo "-- $1" >"$WORK/dev/apps/server/drizzle/$1.sql"; fi
  dev add -A
  dev commit -qm "$1"
}
# release <version> [migration]: a signed release, on the origin.
release() {
  commit "$@"
  dev tag -s -m "$1" "$1"
  push
}
# A new origin with release 1.0.0, and a server that runs it and has been updated by this script before.
server() {
  rm -rf "$WORK/origin.git" "$WORK/dev" "$WORK/srv" "${STATE:?}"/*
  git init -q --bare "$WORK/origin.git"
  git init -q "$WORK/dev"
  mkdir -p "$WORK/dev/docker" "$WORK/dev/apps/server/drizzle"
  cp "$SCRIPT" "$WORK/dev/docker/update.sh"
  echo .env >"$WORK/dev/.gitignore"
  dev remote add origin "$WORK/origin.git"
  release 1.0.0
  git clone -q "$WORK/origin.git" "$WORK/srv"
  git -C "$WORK/srv" -c advice.detachedHead=false checkout -q 1.0.0
  touch "$WORK/srv/.env"
  if [ "${1:-}" != "before the note" ]; then git -C "$WORK/srv" rev-parse HEAD >"$WORK/srv/.git/vault-deployed"; fi
  echo 1.0.0 >"$STATE/running"
}

FAILED=0
bad() {
  FAILED=1
  echo "  NOT OK: $*"
  sed 's/^/    | /' "$STATE/out"
}
title() { echo "$*"; }
# run <exit status> <release that runs afterwards> [options of update.sh]
run() {
  want=$1 runs=$2
  shift 2
  got=0
  (cd "$WORK/srv" && sh docker/update.sh --skip-ci-check "$@") >"$STATE/out" 2>&1 || got=$?
  [ "$got" = "$want" ] || bad "exit status $got instead of $want"
  [ "$(cat "$STATE/running")" = "$runs" ] || bad "$(cat "$STATE/running") runs instead of $runs"
}
says() { grep -qF -- "$1" "$STATE/out" || bad "nothing said about: $1"; }
quiet() {
  ups=$(cat "$STATE/ups" 2>/dev/null || true)
  run 0 "$1"
  [ ! -s "$STATE/out" ] || bad "not quiet"
  [ "$(cat "$STATE/ups" 2>/dev/null || true)" = "$ups" ] || bad "deployed again"
}
count() { [ "$(wc -l <"$STATE/$1" | tr -d ' ')" = "$2" ] || bad "$1: $(cat "$STATE/$1") instead of $2"; }
# Stops a run while docker is busy, as a reboot does.
cut_off() {
  touch "$STATE/hang"
  (cd "$WORK/srv" && exec sh docker/update.sh --skip-ci-check) >"$STATE/out" 2>&1 &
  pid=$!
  tries=0
  while [ ! -f "$STATE/hanging" ] && [ "$tries" -lt 300 ]; do sleep 0.1; tries=$((tries + 1)); done
  kill -TERM "$pid"
  wait "$pid" || true
  rm -f "$STATE/hang" "$STATE/hanging"
}

# Security audit 2026-12-28, fourteenth round, finding 14: an update that failed or was cut off counted as done.
test_deploy() {
  title "a signed release is installed once, with a backup when it has a migration"
  server
  release 1.1.0 migration
  run 0 1.1.0
  count backups 1
  quiet 1.1.0

  title "a release that fails is rolled back, and tried again by the next run"
  server
  release 1.1.0
  echo 1.1.0 >"$STATE/fail"
  run 1 1.0.0
  says "rolled back to 1.0.0"
  run 1 1.0.0
  rm "$STATE/fail"
  run 0 1.1.0
  quiet 1.1.0

  title "a release with a migration that fails once is tried again by the next run, without another backup"
  server
  release 1.1.0 migration
  echo 1.1.0 >"$STATE/fail"
  run 1 1.0.0
  says "not rolling back"
  run 1 1.0.0
  says "not rolling back"
  rm "$STATE/fail"
  run 0 1.1.0
  count backups 1
  quiet 1.1.0

  title "after a failed migration, a next release that fails isn't rolled back either"
  server
  release 1.1.0 migration
  printf '1.1.0\n1.2.0\n' >"$STATE/fail"
  run 1 1.0.0
  release 1.2.0
  run 1 1.0.0
  says "not rolling back"
  rm "$STATE/fail"
  run 0 1.2.0
  quiet 1.2.0

  title "an update that was cut off is finished by the next run"
  server
  release 1.1.0
  cut_off
  run 0 1.1.0
  quiet 1.1.0

  title "when that fails, it goes back to the release that ran"
  server
  release 1.1.0
  cut_off
  echo 1.1.0 >"$STATE/fail"
  run 1 1.0.0
  says "rolled back to 1.0.0"

  title "a rebuild that failed is tried again by the next run"
  server
  echo 1.0.0 >"$STATE/fail"
  run 1 1.0.0 --rebuild
  run 1 1.0.0
  rm "$STATE/fail"
  run 0 1.0.0
  says "up and healthy"
  quiet 1.0.0

  title "a server from before the note of what runs deploys once more"
  server "before the note"
  run 0 1.0.0
  says "up and healthy"
  quiet 1.0.0
}

# Finding 13: a tag without a signature could stop all updates without a trace.
test_tags() {
  title "a tag without a signature on new code is refused, until a newer release"
  server
  commit evil
  dev tag 1.0.9
  push
  run 1 1.0.0
  says "1.0.9 has no valid signature"
  release 1.1.0
  run 0 1.1.0

  title "a tag without a signature on the code that runs is an error too, and gone once it is gone on the origin"
  server
  dev tag 999999.0.0
  release 1.1.0
  run 1 1.0.0
  says "999999.0.0 has no valid signature"
  dev push -q origin :refs/tags/999999.0.0
  dev tag -d 999999.0.0 >/dev/null
  run 0 1.1.0
  quiet 1.1.0

  title "it doesn't stop a rebuild, or finishing an update, and stays an error"
  server
  dev tag 999999.0.0
  push
  run 1 1.0.0 --rebuild
  says "up and healthy"
  says "999999.0.0 has no valid signature"
  touch "$WORK/srv/.git/vault-deploying"
  run 1 1.0.0
  says "up and healthy"
  says "999999.0.0 has no valid signature"
  quiet_skip=0
  (cd "$WORK/srv" && sh docker/update.sh --skip-signature-check) >"$STATE/out" 2>&1 || quiet_skip=$?
  [ "$quiet_skip" = 0 ] && [ ! -s "$STATE/out" ] || bad "not quiet with --skip-signature-check"

  title "on code beside the release that runs, it doesn't ask for an update by hand"
  server
  dev checkout -q --orphan other
  commit evil
  dev tag 999999.0.0
  dev push -q origin refs/tags/999999.0.0
  run 1 1.0.0
  says "999999.0.0 has no valid signature"
  if grep -q "update by hand" "$STATE/out"; then bad "asks for an update by hand"; fi

  title "a tag signed under another name is refused, also on the code that runs"
  server
  dev push -q origin refs/tags/1.0.0:refs/tags/999999.0.0
  run 1 1.0.0
  says "999999.0.0 was signed under another name"
}

shows() { [ "$(cat "$STATE/shown")" = "$1" ] || bad "shows '$(cat "$STATE/shown")' instead of '$1'"; }
# On the origin only: the PC that made the release still has it.
gone() { dev push -q origin ":refs/tags/$1"; }

# Security audit 2026-12-29, fifteenth round, finding 21: whoever can push could hold back a release by removing its tag, and
# have the old one shown as the new one.
test_gone() {
  title "a release shows its own name, whatever other tags are put on it"
  server
  release 1.0.48
  run 0 1.0.48
  shows 1.0.48
  release 1.0.49
  gone 1.0.49
  dev tag -a -m x "1.0.4$(printf '\342\200\213')9" "1.0.48^{commit}"
  dev tag 1.0.48.1 "1.0.48^{commit}"
  dev push -q origin "refs/tags/1.0.4$(printf '\342\200\213')9" refs/tags/1.0.48.1
  run 1 1.0.48 --rebuild
  shows 1.0.48
  dev push -q origin refs/tags/1.0.0:refs/tags/1.0.48.2
  run 1 1.0.48 --rebuild
  shows 1.0.48

  title "without a checked tag the commit is shown"
  server
  commit 1.1.0
  dev tag 1.1.0
  push
  run 0 1.1.0 --skip-signature-check
  shows "$(dev rev-parse --short HEAD)"
  commit next
  push
  run 0 next --branch main
  shows "$(dev rev-parse --short HEAD)"

  title "a release that was here and is gone is an error, until it is back"
  server
  release 1.1.0
  echo 1.1.0 >"$STATE/fail"
  run 1 1.0.0
  rm "$STATE/fail"
  gone 1.1.0
  run 1 1.0.0
  says "1.1.0 was on origin before and is gone"
  run 1 1.0.0
  says "1.1.0 was on origin before and is gone"
  run 1 1.0.0 --rebuild
  says "up and healthy"
  says "1.1.0 was on origin before and is gone"
  push
  run 0 1.1.0
  quiet 1.1.0

  title "also when it is the one that runs"
  gone 1.1.0
  run 1 1.1.0
  says "1.1.0 was on origin before and is gone"

  title "a newer release takes its place, and so does an older one when the owner says so"
  release 1.2.0
  gone 1.1.0
  run 0 1.2.0
  quiet 1.2.0
  gone 1.2.0
  run 1 1.2.0
  rm "$WORK/srv/.git/vault-release"
  quiet 1.2.0
}

# Security audit 2026-12-31, sixteenth round, finding 20: the new release was rolled back for it.
test_backup() {
  title "something is wrong with the backups: the release stays, and the run says what it is"
  server
  release 1.1.0
  touch "$STATE/unhealthy"
  run 1 1.1.0
  says "1.1.0 runs, but the backups need a look: the last weekly copy failed"
  if grep -q "rolling back" "$STATE/out"; then bad "rolled back"; fi
  count ups 1
  quiet 1.1.0
  title "and when the release itself fails, it is still rolled back"
  release 1.2.0
  echo 1.2.0 >"$STATE/fail"
  run 1 1.1.0
  says "rolled back to 1.1.0"
}

case "${1:-all}" in
  deploy) test_deploy ;;
  tags) test_tags ;;
  gone) test_gone ;;
  backup) test_backup ;;
  all)
    test_deploy
    test_tags
    test_gone
    test_backup
    ;;
  *)
    echo "usage: sh docker/update-test.sh [deploy|tags|gone|backup]" >&2
    exit 2
    ;;
esac
[ "$FAILED" -eq 0 ] || { echo "update.sh: FAILED"; exit 1; }
echo "update.sh: all good"
