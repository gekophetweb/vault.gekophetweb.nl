#!/bin/sh
# Update the production stack to the newest release, safe to run from cron.
#
#   sh docker/update.sh                  update to the newest release tag (does nothing when it runs already)
#   sh docker/update.sh --branch main    follow a branch instead of release tags
#   sh docker/update.sh --skip-ci-check  also install code whose tests did not pass on GitHub (by hand, in a hurry)
#   sh docker/update.sh --skip-signature-check  also install a release tag without a valid signature (by hand)
#   sh docker/update.sh --rebuild        also rebuild and pull fresh images when the code did not change
#
# What it does, in order:
#   1. Takes a lock, so two runs never overlap.
#   2. Fetches origin and picks the target: the newest tag (version order), or origin/<branch>.
#      Tags that are gone on origin go here too. It never moves backwards and stops when the
#      checkout has local changes to tracked files or has diverged from the target. The newest tag
#      must be signed with a key in /etc/vault/allowed_signers (docs/deploy.md, "Signed releases"),
#      also when it is on code that is here already: it hides the releases below it. It is noted in
#      .git/vault-release: when a release that was here is gone from origin, and no newer one is there,
#      that is an error too, as whoever can push could hold it back that way. A branch has no
#      signature to check. New code is only taken when its tests passed on GitHub (the CI jobs in
#      CI_JOBS): it stops when they failed or can't be looked up (this needs curl), and waits for the
#      next run while they are still running.
#   3. Takes a manual backup (`backup.sh once`) when the update contains a database migration.
#   4. Checks out the target and runs `docker compose up -d --build --wait` for the app, the database
#      and the tunnel. Once those are healthy it notes the commit in .git/vault-deployed. A run that
#      finds another commit there than the one that is checked out, or a deploy that wasn't finished,
#      deploys what is checked out again. The backup comes after that: when something is wrong with it
#      the release stays, and the run ends with an error that says so.
#   5. On failure without a migration, goes back to the commit that was healthy last and rebuilds
#      that. With a migration it does not roll back (the old code may not run on the migrated
#      schema): it exits with an error and leaves the backup from step 3 for a restore
#      (docs/deploy.md). The next run tries again.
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
      sed -n '2,/^set -eu/p' "$0" | sed '$d; s/^# \{0,1\}//'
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

# Whether the tag $1 has a signature of a key in $ALLOWED_SIGNERS. Prints what git says.
# Only SSH signatures count: a PGP one would be checked against whatever keys this user happens to have.
check_signature() {
  git -c gpg.ssh.allowedSignersFile="$ALLOWED_SIGNERS" -c gpg.ssh.program=ssh-keygen -c gpg.minTrustLevel=fully \
    -c gpg.program=false -c gpg.openpgp.program=false -c gpg.x509.program=false verify-tag "refs/tags/$1" 2>&1
}
# The signature covers the name in the tag, not the name it was pushed under.
signed_as() { git for-each-ref --format='%(tag)' "refs/tags/$1"; }

# What the commit $1 is called here and in the web app: its newest release tag with a valid signature, else the commit itself.
# Anyone who can push can put another tag on it, and had 1.0.48 shown as "1.0.49" (security audit 2026-12-29, fifteenth round).
name_of() {
  found=""
  if [ -s "$ALLOWED_SIGNERS" ]; then
    found=$(git tag --points-at "$1" --sort=-v:refname | head -n 20 | while IFS= read -r tag; do
      if [ "$(signed_as "$tag")" = "$tag" ] && check_signature "$tag" >/dev/null; then
        printf '%s' "$tag"
        break
      fi
    done)
  fi
  if [ -n "$found" ]; then printf '%s' "$found"; else git rev-parse --short "$1"; fi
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

# --prune-tags: a tag that was removed on origin would otherwise stay the newest one here (security audit 2026-12-28, fourteenth round).
git fetch --quiet --tags --force --prune --prune-tags origin || fail "git fetch failed"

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
CURRENT_NAME=$(name_of HEAD)

# The newest signed release that was ever here.
RELEASE_FILE=.git/vault-release
SEEN_RELEASE=$(cat "$RELEASE_FILE" 2>/dev/null || true)

# What is wrong with the newest tag, or nothing. Releases are made by the owner of the release key: whoever can push to GitHub
# can also set a tag there, or remove one.
tag_problem() {
  if [ -n "$BRANCH" ] || [ "$SIGNATURE_CHECK" -eq 0 ]; then return; fi
  if [ ! -s "$ALLOWED_SIGNERS" ]; then
    echo "no release key in $ALLOWED_SIGNERS, so the signature of $TARGET_NAME can't be checked; not updating (docs/deploy.md, \"Signed releases\")"
    return
  fi
  if ! signature=$(check_signature "$TARGET_NAME"); then
    echo "$TARGET_NAME has no valid signature of a key in $ALLOWED_SIGNERS; not updating. Git says: $(echo "$signature" | tail -n 1)"
  elif [ "$(signed_as "$TARGET_NAME")" != "$TARGET_NAME" ]; then
    echo "the tag $TARGET_NAME was signed under another name; not updating"
  elif [ "$SEEN_RELEASE" = "$TARGET_NAME" ]; then
    return
  # $TARGET_NAME is the newest one there is, so a newer one that was here is gone.
  elif [ -n "$SEEN_RELEASE" ] && [ "$(printf '%s\n%s\n' "$SEEN_RELEASE" "$TARGET_NAME" | sort -V | tail -n 1)" = "$SEEN_RELEASE" ]; then
    echo "the release $SEEN_RELEASE was on origin before and is gone, so $TARGET_NAME is the newest now; not updating. If you didn't remove it, someone else can push to the repository: push that tag again from the PC that made it. If you did, remove $RELEASE_FILE"
  else
    echo "$TARGET_NAME" >"$RELEASE_FILE"
  fi
}
TAG_PROBLEM=$(tag_problem)

CODE_CHANGED=0
# Already there, or ahead of it: never move backwards.
if [ "$CURRENT" != "$TARGET" ] && ! git merge-base --is-ancestor "$TARGET" "$CURRENT"; then
  CODE_CHANGED=1
  [ -z "$TAG_PROBLEM" ] || fail "$TAG_PROBLEM"
  git merge-base --is-ancestor "$CURRENT" "$TARGET" || fail "HEAD ($CURRENT_NAME) and $TARGET_NAME have diverged; update by hand"
fi

# The commit that was healthy last, and a file that is there while a deploy isn't finished. What is checked out says nothing about
# what runs: an update that failed or was cut off has moved it already (security audit 2026-12-28, fourteenth round).
DEPLOYED_FILE=.git/vault-deployed
DEPLOYING_FILE=.git/vault-deploying
DEPLOYED=$(cat "$DEPLOYED_FILE" 2>/dev/null || true)
[ -n "$DEPLOYED" ] && git cat-file -e "$DEPLOYED^{commit}" 2>/dev/null || DEPLOYED=""
UNFINISHED=0
if [ "$DEPLOYED" != "$CURRENT" ] || [ -e "$DEPLOYING_FILE" ]; then UNFINISHED=1; fi

if [ "$CODE_CHANGED" -eq 0 ] && [ "$REBUILD" -eq 0 ] && [ "$UNFINISHED" -eq 0 ]; then
  # A tag on code that is here already installs nothing, but every release below it stays unseen (same round).
  [ -z "$TAG_PROBLEM" ] || fail "$TAG_PROBLEM"
  exit 0 # nothing to do, stay quiet for cron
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
migrates() { [ -n "$(git diff --name-only "$1" "$2" -- apps/server/drizzle)" ]; }

NEW=$CURRENT
if [ "$CODE_CHANGED" -eq 1 ]; then
  NEW=$TARGET
  log "updating $CURRENT_NAME -> $TARGET_NAME"
  git log --oneline --no-decorate "$CURRENT..$TARGET" | sed 's/^/  /'
  # Only for what is new here: before a migration that was tried already there was a backup.
  if migrates "$CURRENT" "$TARGET"; then
    log "the update contains a database migration: taking a manual backup first"
    docker compose exec -T backup backup.sh once || fail "backup failed; not updating"
  fi
elif [ "$UNFINISHED" -eq 1 ]; then
  log "no new code, but not sure that $CURRENT_NAME runs (the last update failed or was cut off, or was done by hand); deploying it"
else
  log "no new code ($CURRENT_NAME); rebuilding to pick up fresh images"
fi

# Where to go back to when it fails: what was healthy last, or what is checked out now.
PREVIOUS=""
if [ -n "$DEPLOYED" ] && [ "$DEPLOYED" != "$NEW" ] && git merge-base --is-ancestor "$DEPLOYED" "$NEW"; then
  PREVIOUS=$DEPLOYED
elif [ "$CODE_CHANGED" -eq 1 ]; then
  PREVIOUS=$CURRENT
fi
MIGRATION=0
if [ -n "$PREVIOUS" ] && migrates "$PREVIOUS" "$NEW"; then MIGRATION=1; fi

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

# What is wrong with the backups, or nothing. A weekly copy that didn't fit on the disk made the container unhealthy, and then the
# next release was rolled back for it (security audit 2026-12-31, sixteenth round).
backup_problem() {
  if ! docker compose up -d --build backup >&2; then
    echo "the backup container did not start"
  elif ! health=$(docker compose exec -T backup backup.sh health 2>&1); then
    echo "the backups need a look: $(echo "$health" | tail -n 1)"
  fi
}

deploy() {
  # The web app shows this; .git is not in the Docker build context.
  APP_VERSION=$(name_of HEAD)
  export APP_VERSION
  : >"$DEPLOYING_FILE" || return 1
  docker compose up -d --build --remove-orphans --wait --wait-timeout "$WAIT_TIMEOUT" app db cloudflared || return 1
  BACKUP_PROBLEM=$(backup_problem)
  git rev-parse HEAD >"$DEPLOYED_FILE" && rm -f "$DEPLOYING_FILE"
}

if [ "$CODE_CHANGED" -eq 1 ]; then
  checkout "$TARGET" || fail "git checkout of $TARGET_NAME failed"
fi

if deploy; then
  log "up and healthy at $APP_VERSION"
else
  log "the new version did not come up healthy" >&2
  docker compose ps >&2 || true
  docker compose logs --no-color --tail 40 app db >&2 || true
  # --- 5. Roll back ------------------------------------------------------------------------
  NEW_NAME=$APP_VERSION
  if [ -z "$PREVIOUS" ]; then
    fail "rebuild of $NEW_NAME failed (a new PostgreSQL major? see docs/deploy.md)"
  fi
  if [ "$MIGRATION" -eq 1 ]; then
    fail "not rolling back: $NEW_NAME migrated the database. The next run tries it again. Fix forward, or restore the manual backup (docs/deploy.md)"
  fi
  PREVIOUS_NAME=$(name_of "$PREVIOUS")
  log "rolling back to $PREVIOUS_NAME" >&2
  checkout "$PREVIOUS" || fail "rollback checkout failed; the checkout is at $NEW_NAME"
  if deploy; then
    [ -z "$BACKUP_PROBLEM" ] || log "$BACKUP_PROBLEM" >&2
    fail "rolled back to $PREVIOUS_NAME, which is up again; $NEW_NAME needs a look"
  fi
  fail "rollback to $PREVIOUS_NAME did not come up healthy either"
fi

# --- 6. Clean up ---------------------------------------------------------------------------
docker image prune -f >/dev/null || log "image prune failed (ignored)"

if [ -n "$BACKUP_PROBLEM" ]; then
  [ -z "$TAG_PROBLEM" ] || log "$TAG_PROBLEM" >&2
  fail "$APP_VERSION runs, but $BACKUP_PROBLEM (docker compose logs backup)"
fi
# What was here is deployed again, but no release will come through until this is solved.
[ -z "$TAG_PROBLEM" ] || fail "$TAG_PROBLEM"
