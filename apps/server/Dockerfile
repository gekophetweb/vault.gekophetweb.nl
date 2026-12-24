# syntax=docker/dockerfile:1
# Production image for the vault server (API + built web app). Build context is the repo root.
# Build on the target architecture (the argon2 native binding is platform-specific); for cross-builds use docker buildx --platform.
#   docker build -f apps/server/Dockerfile .

# ---- build: install, build the web app, bundle the server ----
FROM node:22-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=true
RUN corepack enable
WORKDIR /repo

# Manifests first, so the dependency layer is cached until a package.json or the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY e2e/package.json e2e/
COPY packages/core/package.json packages/core/
COPY packages/api-client/package.json packages/api-client/
COPY packages/vault-client/package.json packages/vault-client/
RUN pnpm install --frozen-lockfile

COPY . .
# The release tag shown in the web app (docker/update.sh passes it; .git is not in the context).
ARG APP_VERSION=
# Signed member lists in the web app (design §5.7): unset, so off, in release A. Only the e2e stack
# (docker/compose.e2e.yml) builds with "true", to run release B. Vite reads VITE_* from the environment.
ARG VITE_SIGNED_ROSTERS=
# A new signing key on every account-key change (docs/deploy.md, "A new signing key on every account-key change"):
# unset, so on. "0" or "false" turns it off, in the same release as the extension and Android app switches.
ARG VITE_ROTATE_SIGN_KEY=
RUN pnpm --filter @vault/web build && pnpm --filter @vault/server build

# ---- smoke: the build stage plus tsx, used only by docker/smoke-test.sh (never deployed) ----
FROM build AS smoke
WORKDIR /repo
ENTRYPOINT ["pnpm", "--filter", "@vault/server", "exec", "tsx", "smoke-client.ts"]

# ---- runtime ----
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    WEB_DIST_DIR=/app/web \
    MIGRATIONS_DIR=/app/drizzle \
    PORT=3000
WORKDIR /app

# Only the native argon2 binding is installed (the matching linux-x64-gnu build from the lockfile);
# everything else is inlined in dist/*.mjs.
COPY --from=build /repo/node_modules/@node-rs ./node_modules/@node-rs
COPY --from=build /repo/apps/server/dist ./dist
COPY --from=build /repo/apps/server/drizzle ./drizzle
COPY apps/server/start.sh ./start.sh
COPY --from=build /repo/apps/web/dist ./web

# No USER: start.sh needs another user than the server's, which it runs as `node`.
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Migrates, makes the limited database user, then becomes `node dist/main.mjs`.
CMD ["sh", "start.sh"]
