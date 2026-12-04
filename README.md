# vault.gekophetweb.nl

A free, zero-knowledge password manager with built-in TOTP (2FA codes). Most mainstream vaults
charge for TOTP; Vault gives you password storage and TOTP for free, in the same item.

- **Items** hold a name, username, password, URLs, an optional TOTP secret, notes and custom fields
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
| `packages/core` | Shared crypto, item model, TOTP, generator, import / export |
| `packages/vault-client` | Client-side vault logic shared by every client |
| `packages/api-client` | Typed client for the server API |

Everything runs in Docker. In production, the public reaches the service only through a
Cloudflare Tunnel; no host ports are open. See [docs/deploy.md](docs/deploy.md) to deploy, and
[docs/superpowers/specs](docs/superpowers/specs) for the design.

## Branching

This repository uses [git flow](https://nvie.com/posts/a-successful-git-branching-model/):

- `main` — production-ready releases
- `develop` — integration branch for upcoming work
- `feature/*`, `release/*`, `hotfix/*`, `support/*` — short-lived work branches
- Version tags have no prefix
