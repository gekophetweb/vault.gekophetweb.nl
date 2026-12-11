#!/bin/sh
# End-to-end browser test of the production stack (real CSP, bundled server, built web app).
# Builds the images, starts app + db + mailpit on a throwaway project, runs Playwright (Chromium)
# inside the Docker network, and tears everything down. Nothing is published on host ports.
# It runs release B of signed member lists (web built with VITE_SIGNED_ROSTERS=true, server with
# REQUIRE_SIGNED_ROSTERS=true; docker/compose.e2e.yml), which production turns on only later (docs/deploy.md).
# Works in Git Bash on Windows and on Linux. Run from anywhere:
#
#   sh docker/e2e.sh
#
# The Playwright report and traces land in e2e/out/ (CI uploads it when the run fails).
set -eu

cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 # Git Bash: do not rewrite /paths passed to docker

PROJECT=vault-e2e
E2E_ENV=docker/.e2e-env
E2E_TUNNEL=docker/.e2e-tunnel
# Dummy tunnel token file (cloudflared is disabled, but compose checks that the secret exists);
# the path is relative to docker/compose.yml.
export TUNNEL_TOKEN_FILE=./.e2e-tunnel

dc() {
  docker compose -p "$PROJECT" --env-file "$E2E_ENV" -f compose.yaml -f docker/compose.local.yml -f docker/compose.e2e.yml "$@"
}

fail() {
  echo "E2E FAILED: $*" >&2
  exit 1
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    for s in app db mailpit; do
      echo "--- $s logs ---" >&2
      dc logs --no-color --tail 60 "$s" >&2 2>/dev/null || true
    done
  fi
  dc --profile e2e down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$E2E_ENV" "$E2E_TUNNEL"
  exit "$status"
}
trap cleanup EXIT INT TERM

rand_hex() { openssl rand -hex "$1"; }
rand_b64url() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }

# Generate into variables first: inside a heredoc a failing openssl would not trip `set -e`.
PGPASS=$(rand_hex 16)
JWT_SECRET=$(rand_hex 32)
SERVER_ENC_KEY=$(rand_b64url 32)
PRELOGIN_SECRET=$(rand_hex 24)
for v in PGPASS JWT_SECRET SERVER_ENC_KEY PRELOGIN_SECRET; do
  eval "val=\${$v}"
  [ -n "$val" ] || fail "could not generate $v (is openssl installed?)"
done

# The runner installs pnpm itself; its version must be the one the repo pins.
pinned=$(sed -n 's/.*"packageManager": *"pnpm@\([^"]*\)".*/\1/p' package.json)
runner=$(sed -n 's/.*npm install -g pnpm@\([0-9.]*\).*/\1/p' docker/compose.e2e.yml)
[ -n "$pinned" ] && [ "$pinned" = "$runner" ] || fail "pnpm version mismatch: package.json '$pinned', docker/compose.e2e.yml '$runner'"

cat >"$E2E_ENV" <<ENV
POSTGRES_USER=vault
POSTGRES_PASSWORD=$PGPASS
POSTGRES_DB=vault
DATABASE_URL=postgres://vault:$PGPASS@db:5432/vault
JWT_SECRET=$JWT_SECRET
SERVER_ENC_KEY=$SERVER_ENC_KEY
PRELOGIN_SECRET=$PRELOGIN_SECRET
SMTP_URL=smtp://mailpit:1025
MAIL_FROM=vault@example.test
APP_ORIGIN=http://vault.test:3000
ENV
printf '%s' "e2e-not-used" >"$E2E_TUNNEL"
mkdir -p e2e/out

echo "== the e2e stack publishes no host ports"
if dc --profile e2e config | grep -q 'ports:'; then fail "the e2e stack publishes ports"; fi

echo "== the e2e stack runs release B of signed member lists"
config=$(dc --profile e2e config)
echo "$config" | grep -q 'VITE_SIGNED_ROSTERS: "true"' || fail "the web app is not built with VITE_SIGNED_ROSTERS=true"
echo "$config" | grep -q 'REQUIRE_SIGNED_ROSTERS: "true"' || fail "the server does not run with REQUIRE_SIGNED_ROSTERS=true"

echo "== build and start"
dc up -d --build --wait --wait-timeout 240 app db mailpit || fail "stack did not become healthy"

echo "== run Playwright"
# Only for the runner (grantOperator in the feedback test); the password is never printed.
export E2E_DATABASE_URL="postgres://vault:$PGPASS@db:5432/vault"
set +e
dc --profile e2e run --rm -T e2e
code=$?
set -e
[ "$code" -eq 0 ] || fail "Playwright exited with code $code"
echo "E2E OK"
