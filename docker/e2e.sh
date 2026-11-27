#!/bin/sh
# End-to-end browser test of the production stack (real CSP, bundled server, built web app).
# Builds the images, starts app + db + mailpit on a throwaway project, runs Playwright (Chromium)
# inside the Docker network, and tears everything down. Nothing is published on host ports.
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
    echo "--- app logs ---" >&2
    dc logs --no-color --tail 60 app >&2 2>/dev/null || true
  fi
  dc --profile e2e down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f "$E2E_ENV" "$E2E_TUNNEL"
  exit "$status"
}
trap cleanup EXIT INT TERM

rand_hex() { openssl rand -hex "$1"; }
rand_b64url() { openssl rand -base64 "$1" | tr '+/' '-_' | tr -d '=\n'; }

PGPASS=$(rand_hex 16)
cat >"$E2E_ENV" <<ENV
POSTGRES_USER=vault
POSTGRES_PASSWORD=$PGPASS
POSTGRES_DB=vault
DATABASE_URL=postgres://vault:$PGPASS@db:5432/vault
JWT_SECRET=$(rand_hex 32)
SERVER_ENC_KEY=$(rand_b64url 32)
PRELOGIN_SECRET=$(rand_hex 24)
SMTP_URL=smtp://mailpit:1025
MAIL_FROM=vault@example.test
APP_ORIGIN=http://vault.test:3000
ENV
printf '%s' "e2e-not-used" >"$E2E_TUNNEL"
mkdir -p e2e/out

echo "== the e2e stack publishes no host ports"
if dc --profile e2e config | grep -q 'ports:'; then fail "the e2e stack publishes ports"; fi

echo "== build and start"
dc up -d --build --wait --wait-timeout 240 app db mailpit || fail "stack did not become healthy"

echo "== run Playwright"
set +e
dc --profile e2e run --rm -T e2e
code=$?
set -e
[ "$code" -eq 0 ] || fail "Playwright exited with code $code"
echo "E2E OK"
