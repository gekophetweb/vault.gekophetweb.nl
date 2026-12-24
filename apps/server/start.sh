#!/bin/sh
# Starts the production server. The first step has the database's superuser login (DATABASE_URL): it migrates and makes a
# limited database user. The server then takes this process over (exec) knowing only that user's login, so the superuser's
# password isn't in the running server (docs/deploy.md, "Database user").
# This step, the healthcheck and `docker compose exec` run as root and the server as `node`: their environment holds the
# superuser's login too, and a process can read the environment of every other process of its own user.
set -e
DATABASE_URL=$(node dist/prepare.mjs)
export DATABASE_URL DATABASE_PREPARED=1
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node dist/main.mjs
