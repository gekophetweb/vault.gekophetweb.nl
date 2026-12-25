# vault.gekophetweb.nl

A free, zero-knowledge password manager with built-in TOTP (2FA codes). Most mainstream vaults
charge for TOTP; Vault gives you password storage and TOTP for free, in the same item.

- **Items** hold a name, username, password, URLs, an optional TOTP secret (typed, pasted, or read from a QR code with the camera or a screenshot), notes and custom fields
- **Nested folders**, a **password generator** (random characters and passphrases), and
  **import / export** from and to other password managers and authenticator apps
- **Teams** for sharing a vault within a company
- **Zero-knowledge:** all encryption happens on the client. The server stores only encrypted data
  and never sees a master password, a vault password or a TOTP secret

## Stack

TypeScript everywhere, in a pnpm monorepo:

| Path | What it is |
|---|---|
| `apps/server` | API: Hono + PostgreSQL (Drizzle) |
| `apps/web` | Web app: React |
| `apps/extension` | Browser extension (Chrome, Firefox): WXT, Manifest V3. See [docs/browser-extension-install.md](docs/browser-extension-install.md) to install it by hand |
| `apps/mobile` | Android app: Expo (React Native). Has its own install, outside the pnpm workspace. See [docs/android-app.md](docs/android-app.md) to run and release it, and [docs/android-install-and-registration.md](docs/android-install-and-registration.md) for the store setup and installing it on a phone |
| `packages/core` | Shared crypto, item model, TOTP, generator, import / export |
| `packages/vault-client` | Client-side vault logic shared by every client |
| `packages/api-client` | Typed client for the server API |

Everything runs in Docker. In production, the public reaches the service only through a
Cloudflare Tunnel; no host ports are open. See [docs/deploy.md](docs/deploy.md) to deploy, and
[docs/superpowers/specs](docs/superpowers/specs) for the design.

## Installation

You need only Docker with Compose v2 and git. Node and pnpm run inside containers.

### Production

The full guide, including backups, restores, updates and a security checklist, is
[docs/deploy.md](docs/deploy.md). In short:

1. **Create a Cloudflare Tunnel** (Zero Trust dashboard, **Networks > Tunnels**). Give it a public
   hostname for your domain with service `HTTP` and URL `app:3000`, and copy the tunnel token.
2. **Clone and configure** on the server:

   ```sh
   git clone https://github.com/gekophetweb/vault.gekophetweb.nl.git vault && cd vault
   cp .env.example .env && chmod 600 .env
   ```

   Replace every dev value in `.env` with the production block at the bottom of `.env.example`.
   Generate each secret freshly:

   ```sh
   openssl rand -hex 24                                    # POSTGRES_PASSWORD and PRELOGIN_SECRET (run twice)
   openssl rand -hex 32                                    # JWT_SECRET
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'    # SERVER_ENC_KEY
   ```

   Set `DATABASE_URL`, `APP_ORIGIN`, and `SMTP_URL`/`MAIL_FROM` for a real mail server. Without
   working mail, nobody can finish registering. Back up `SERVER_ENC_KEY`: if you lose it, every
   user with two-factor login is locked out.
3. **Store the tunnel token** as a file, not in `.env`:

   ```sh
   mkdir -p secrets
   printf '%s' '<tunnel token>' > secrets/tunnel_token
   chmod 755 secrets && chmod 644 secrets/tunnel_token
   ```

4. **Start** the stack and check that all four containers are up and `app` is `healthy`:

   ```sh
   docker compose up -d --build
   docker compose ps
   ```

   Database migrations run automatically when `app` starts.
5. **Optional: grant yourself operator** rights to answer feedback in the Admin inbox (after
   you have registered):

   ```sh
   docker compose exec app node dist/operator.mjs grant you@example.com
   ```

To run the production stack locally without a tunnel, published only on `127.0.0.1:3000`:

```sh
mkdir -p secrets && touch secrets/tunnel_token
docker compose -f compose.yaml -f docker/compose.local.yml up -d --build
```

**Updating:** `git checkout <tag>` (or `git pull` on `main`), then `docker compose up -d --build`.
Take a manual backup first when a release contains a migration
(`docker compose exec backup backup.sh once`). `sh docker/update.sh` does all of this and can run from
cron; see [Automatic updates](docs/deploy.md#automatic-updates).

**A team locked out by its allowed networks:** admins are held to a team's IP allowlist too, so if
every admin's address falls outside it (a changed home IP, IPv6 instead of IPv4, a host name that no longer resolves), nobody can
change the list in the app. (The team's last admin can still delete the team from any network, under its settings.) Clear the
list (user and database as in `.env`; the team id is in the settings URL, `/teams/<id>/settings`):

```sh
docker compose exec db psql -U <POSTGRES_USER> -d <POSTGRES_DB> -c "update teams set ip_allowlist = '{}' where id = '<team id>';"
```

### Development

```sh
git clone https://github.com/gekophetweb/vault.gekophetweb.nl.git vault && cd vault
cp .env.example .env                                                   # the dev values work as they are
docker compose -f docker/compose.dev.yml run --rm tools pnpm install   # install dependencies
docker compose -f docker/compose.dev.yml up -d
```

| URL | What it is |
|---|---|
| http://localhost:5173 | Web app (Vite, hot reload; `/api` is proxied to the server) |
| http://localhost:3000 | API server (`tsx watch`) |
| http://localhost:8025 | Mailpit: open the verification and recovery mails here |

If a port is taken, set `WEB_PORT` (and `APP_ORIGIN` with it) or `MAILPIT_UI_PORT` in `.env`.
Grant operator rights in development with
`docker compose -f docker/compose.dev.yml exec server pnpm --filter @vault/server operator:grant <email>`.

Run checks through the `tools` container:

```sh
docker compose -f docker/compose.dev.yml run --rm tools pnpm test        # unit and integration tests
docker compose -f docker/compose.dev.yml run --rm tools pnpm typecheck
docker compose -f docker/compose.dev.yml run --rm tools pnpm lint
sh docker/e2e.sh                                                          # browser tests on the production stack
sh docker/smoke-test.sh                                                   # full stack incl. backup and restore
```

## Branching

This repository uses [git flow](https://nvie.com/posts/a-successful-git-branching-model/):

- `main` — production-ready releases
- `develop` — integration branch for upcoming work
- `feature/*`, `release/*`, `hotfix/*`, `support/*` — short-lived work branches
- Version tags have no prefix
