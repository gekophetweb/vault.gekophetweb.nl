#!/bin/sh
# Update the production stack to the newest release, safe to run from cron.
#
#   sh docker/update.sh                  update to the newest release tag (does nothing when already there)
#   sh docker/update.sh --branch main    follow a branch instead of release tags
#   sh docker/update.sh --skip-ci-check  also install code whose tests did not pass on GitHub (by hand, in a hurry)
#   sh docker/update.sh --skip-signature-check  also install a release tag without a valid signature (by hand)
#   sh docker/update.sh --rebuild        also rebuild and pull fresh images when the code did not change
#
# What it does, in order:
#   1. Takes a lock, so two runs never overlap.
#   2. Fetches origin and picks the target: the newest tag (version order), or origin/<branch>.
#      It never moves backwards and stops when the checkout has local changes to tracked files
#      or has diverged from the target. A new release tag must be signed with a key in
#      /etc/vault/allowed_signers (docs/deploy.md, "Signed releases"); a branch has no signature to check. New code is only taken when its tests passed on GitHub (the
#      CI jobs in CI_JOBS): it stops when they failed or can't be looked up (this needs curl), and
#      waits for the next run while they are still running.
#   3. Takes a manual backup (`backup.sh once`) when the update contains a database migration.
#   4. Checks out the target and runs `docker compose up -d --build --wait`.
#   5. On failure without a migration, goes back to the previous commit and rebuilds that. With a
#      migration it does not roll back (the old code may not run on the migrated schema): it exits
#      with an error and leaves the backup from step 3 for a restore (docs/deploy.md).
#   6. Removes dangling images.
#
# It prints nothing when there is nothing to do, so cron only mails (or logs) real updates and
# errors. Exit status is non-zero on any failure. Example crontab entry (daily at 04:15, after
# the 03:00 backup):
#
#   15 4 * * * sh /srv/vault/docker/update.sh >> /srv/vault/update.log 2>&1
#
# Environment: UPDATE_WAIT_TIMEOUT (seconds to wait for healthy containers, default 300),
# UPDATE_ALLOWED_SIGNERS (the file with the release keys, default /etc/vault/allowed_signers).
set -eu

# cron starts with a minimal PATH; docker and git usually live in one of these.
PATH="${PATH:-}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export PATH

cd "$(dirname "$0")/.."

BRANCH=""
REBUILD=0
CI_CHECK=1
SIGNATURE_CHECK=1
# Outside the checkout, so a release can't bring its own key.
ALLOWED_SIGNERS="${UPDATE_ALLOWED_SIGNERS:-/etc/vault/allowed_signers}"
# The jobs of .github/workflows/ci.yml that must have passed.
CI_JOBS="check e2e"
WAIT_TIMEOUT="${UPDATE_WAIT_TIMEOUT:-300}"

while [ $# -gt 0 ]; do
  case "$1" in
    --branch)
      [ $# -ge 2 ] || { echo "update: --branch needs a name" >&2; exit 2; }
      BRANCH=$2
      shift 2
      ;;
    --rebuild)
      REBUILD=1
      shift
      ;;
    --skip-ci-check)
      CI_CHECK=0
      shift
      ;;
    --skip-signature-check)
      SIGNATURE_CHECK=0
      shift
      ;;
    -h | --help)
      sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "update: unknown option $1 (see --help)" >&2
      exit 2
      ;;
  esac
done

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') update: $*"; }
fail() {
  log "FAILED: $*" >&2
  exit 1
}

# The outcome of the CI job $2 for commit $1, as GitHub Actions (app 15368) reported it: passed, running, failed,
# missing or unknown. A public repository needs no login for this.
ci_result() {
  json=$(curl -fsS --max-time 30 -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$CI_REPO/commits/$1/check-runs?check_name=$2&app_id=15368&per_page=100") || { echo unknown; return; }
  found=$(printf '%s' "$json" | grep -o '"conclusion": *[^,} ]*' | sed 's/.*: *//; s/"//g')
  case "$found" in
    "") echo missing ;;
    *failure* | *timed_out* | *action_required* | *startup_failure*) echo failed ;;
    *null*) echo running ;;
    *success*) echo passed ;;
    *) echo failed ;; # cancelled, skipped: nothing passed
  esac
}

# --- 1. Lock -------------------------------------------------------------------------------
# mkdir is atomic; the pid file lets the next run clear a lock left by a killed run.
LOCK=.git/vault-update.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  pid=$(cat "$LOCK/pid" 2>/dev/null || echo "")
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    log "another update is running (pid $pid), skipping"
    exit 0
  fi
  rm -rf "$LOCK"
  mkdir "$LOCK" || fail "cannot take the lock $LOCK"
fi
echo $$ >"$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT
trap 'exit 1' INT TERM HUP

[ -f .env ] || fail "no .env in $(pwd)"
command -v docker >/dev/null 2>&1 || fail "docker not found in PATH"

# --- 2. Pick the target --------------------------------------------------------------------
git diff --quiet HEAD -- || fail "the checkout has local changes to tracked files; commit or discard them first"

git fetch --quiet --tags --force --prune origin || fail "git fetch failed"

if [ -n "$BRANCH" ]; then
  git rev-parse --verify --quiet "refs/remotes/origin/$BRANCH" >/dev/null || fail "no branch origin/$BRANCH"
  TARGET_NAME="origin/$BRANCH"
  TARGET=$(git rev-parse "refs/remotes/origin/$BRANCH^{commit}")
else
  TARGET_NAME=$(git tag --sort=-v:refname | head -n 1)
  [ -n "$TARGET_NAME" ] || fail "no release tags found on origin"
  TARGET=$(git rev-parse "refs/tags/$TARGET_NAME^{commit}")
fi

CURRENT=$(git rev-parse HEAD)
CURRENT_NAME=$(git describe --tags --always HEAD)

CODE_CHANGED=1
if [ "$CURRENT" = "$TARGET" ] || git merge-base --is-ancestor "$TARGET" "$CURRENT"; then
  # Already there, or ahead of it: never move backwards.
  CODE_CHANGED=0
elif ! git merge-base --is-ancestor "$CURRENT" "$TARGET"; then
  fail "HEAD ($CURRENT_NAME) and $TARGET_NAME have diverged; update by hand"
fi

if [ "$CODE_CHANGED" -eq 0 ] && [ "$REBUILD" -eq 0 ]; then
  exit 0 # nothing to do, stay quiet for cron
fi

# Made by the owner of the release key: whoever can push to GitHub can also set a tag there.
if [ "$CODE_CHANGED" -eq 1 ] && [ -z "$BRANCH" ] && [ "$SIGNATURE_CHECK" -eq 1 ]; then
  [ -s "$ALLOWED_SIGNERS" ] || fail "no release key in $ALLOWED_SIGNERS, so the signature of $TARGET_NAME can't be checked; not updating (docs/deploy.md, \"Signed releases\")"
  # Only SSH signatures count: a PGP one would be checked against whatever keys this user happens to have.
  signature=$(git -c gpg.ssh.allowedSignersFile="$ALLOWED_SIGNERS" -c gpg.ssh.program=ssh-keygen -c gpg.minTrustLevel=fully \
    -c gpg.program=false -c gpg.openpgp.program=false -c gpg.x509.program=false verify-tag "refs/tags/$TARGET_NAME" 2>&1) ||
    fail "$TARGET_NAME has no valid signature of a key in $ALLOWED_SIGNERS; not updating. Git says: $(echo "$signature" | tail -n 1)"
  # The signature covers the name in the tag, not the name it was pushed under.
  [ "$(git for-each-ref --format='%(tag)' "refs/tags/$TARGET_NAME")" = "$TARGET_NAME" ] || fail "the tag $TARGET_NAME was signed under another name; not updating"
fi

# Tested before it runs here: a tag can be set on any commit (security review 2026-12-23, fourth round).
if [ "$CODE_CHANGED" -eq 1 ] && [ "$CI_CHECK" -eq 1 ]; then
  by_hand="look at it on GitHub, or run this with --skip-ci-check"
  # As configured, before any insteadOf rule.
  CI_REPO=$(git config --get remote.origin.url | sed -n 's#^\(https://\([^/@]*@\)\{0,1\}github\.com/\|\(ssh://\)\{0,1\}git@github\.com[:/]\)\([A-Za-z0-9_.-]*/[A-Za-z0-9_.-]*\)$#\4#p' | sed 's/\.git$//')
  [ -n "$CI_REPO" ] || fail "origin is not a GitHub repository, so the CI result of $TARGET_NAME can't be looked up; $by_hand"
  command -v curl >/dev/null 2>&1 || fail "curl not found: it is needed to look up the CI result of $TARGET_NAME; $by_hand"
  for job in $CI_JOBS; do
    case "$(ci_result "$TARGET" "$job")" in
      passed) ;;
      running)
        log "the CI job '$job' of $TARGET_NAME is still running; not updating yet"
        exit 0
        ;;
      failed) fail "the CI job '$job' of $TARGET_NAME did not pass; not updating ($by_hand)" ;;
      missing) fail "GitHub has no result of the CI job '$job' for $TARGET_NAME; not updating ($by_hand)" ;;
      *) fail "could not get the CI result of $TARGET_NAME from GitHub; not updating ($by_hand)" ;;
    esac
  done
fi

# --- 3. Backup before a migration ----------------------------------------------------------
MIGRATION=0
if [ "$CODE_CHANGED" -eq 1 ]; then
  log "updating $CURRENT_NAME -> $TARGET_NAME"
  git log --oneline --no-decorate "$CURRENT..$TARGET" | sed 's/^/  /'
  if [ -n "$(git diff --name-only "$CURRENT" "$TARGET" -- apps/server/drizzle)" ]; then
    MIGRATION=1
    log "the update contains a database migration: taking a manual backup first"
    docker compose exec -T backup backup.sh once || fail "backup failed; not updating"
  fi
else
  log "no new code ($CURRENT_NAME); rebuilding to pick up fresh images"
fi

# --- 4. Deploy -----------------------------------------------------------------------------
# Following a branch while it is checked out: move that branch (forward to update, back to roll
# back). Otherwise check the commit out detached, as a release tag is.
checkout() {
  if [ -n "$BRANCH" ] && [ "$(git branch --show-current)" = "$BRANCH" ]; then
    git reset --quiet --keep "$1"
  else
    git -c advice.detachedHead=false checkout --quiet "$1"
  fi
}

deploy() {
  # The web app shows this release tag; .git is not in the Docker build context.
  APP_VERSION="$(git describe --tags --exact-match 2>/dev/null || git describe --tags --abbrev=0 2>/dev/null || true)"
  export APP_VERSION
  docker compose up -d --build --remove-orphans --wait --wait-timeout "$WAIT_TIMEOUT"
}

if [ "$CODE_CHANGED" -eq 1 ]; then
  checkout "$TARGET" || fail "git checkout of $TARGET_NAME failed"
fi

if deploy; then
  log "up and healthy at $(git describe --tags --always HEAD)"
else
  log "the new version did not come up healthy" >&2
  docker compose ps >&2 || true
  docker compose logs --no-color --tail 40 app db >&2 || true
  # --- 5. Roll back ------------------------------------------------------------------------
  if [ "$CODE_CHANGED" -eq 0 ]; then
    fail "rebuild of $CURRENT_NAME failed (a new PostgreSQL major? see docs/deploy.md)"
  fi
  if [ "$MIGRATION" -eq 1 ]; then
    fail "not rolling back: $TARGET_NAME migrated the database. Fix forward, or restore the manual backup (docs/deploy.md)"
  fi
  log "rolling back to $CURRENT_NAME" >&2
  checkout "$CURRENT" || fail "rollback checkout failed; the checkout is at $TARGET_NAME"
  if deploy; then
    fail "rolled back to $CURRENT_NAME, which is up again; $TARGET_NAME needs a look"
  fi
  fail "rollback to $CURRENT_NAME did not come up healthy either"
fi

# --- 6. Clean up ---------------------------------------------------------------------------
docker image prune -f >/dev/null || log "image prune failed (ignored)"
