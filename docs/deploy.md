# Deploying the vault

Everything runs in Docker on your server, and nothing is published on a host port. The only way in is a
Cloudflare Tunnel: `cloudflared` makes an outbound connection to Cloudflare and forwards
`https://vault.gekophetweb.nl` to `http://app:3000` on the internal Docker network.

| Container     | What it does                                                    | Networks          |
| ------------- | --------------------------------------------------------------- | ----------------- |
| `app`         | Hono API plus the built web app, runs migrations at start       | `internal`, `edge` |
| `db`          | `postgres:17`, data in the `pgdata` volume                      | `internal` only   |
| `cloudflared` | Cloudflare Tunnel                                               | `edge` only       |
| `backup`      | Daily `pg_dump`, dumps in the `backups` volume                  | `internal` only   |

`internal` has no route to the outside world. `app` is also on `edge` so it can send mail through your SMTP server.

## 1. Create the tunnel

1. Open the Cloudflare Zero Trust dashboard: **Networks > Tunnels > Create a tunnel**, type **Cloudflared**.
2. Name it (for example `vault`) and copy the **tunnel token** from the install command (the long string after `--token`).
3. On the **Public hostname** step add:
   - Subdomain `vault`, domain `gekophetweb.nl`
   - Service type `HTTP`, URL `app:3000` (that is, `http://app:3000`)
4. Save. The DNS record is created for you. The tunnel shows as *Down* until `cloudflared` runs in step 3.

## 2. Fill in `.env`

On the server, clone the repository and create `.env` from the template:

```sh
git clone <repo-url> vault && cd vault
cp .env.example .env
chmod 600 .env
```

Replace the dev values with the production block at the bottom of `.env.example`. Generate every secret:

```sh
openssl rand -hex 24                                    # POSTGRES_PASSWORD and PRELOGIN_SECRET (run twice)
openssl rand -hex 32                                    # JWT_SECRET
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'    # SERVER_ENC_KEY
```

Set `DATABASE_URL=postgres://vault:<POSTGRES_PASSWORD>@db:5432/vault`, `APP_ORIGIN=https://vault.gekophetweb.nl`,
`TUNNEL_TOKEN` to the token from step 1, and `SMTP_URL`/`MAIL_FROM` to a real mail server (the app mails
verification and recovery links; without working mail nobody can finish registering).

`SERVER_ENC_KEY` encrypts two-factor secrets at rest. Back it up with your other secrets: losing it locks
every user with two-factor out of login.

## 3. Start

```sh
docker compose --env-file .env -f docker/compose.yml up -d --build
```

`--env-file .env` is needed because Compose reads its variables from the directory of the compose file (`docker/`).
The first build takes a few minutes. Check that all four containers are up and `app` is `healthy`:

```sh
docker compose --env-file .env -f docker/compose.yml ps
```

Then open https://vault.gekophetweb.nl.

To try the stack on the machine itself without the tunnel, add the local override. It publishes the app on
`127.0.0.1:3000` only (set `LOCAL_PORT` if that port is taken) and switches `cloudflared` off:

```sh
docker compose --env-file .env -f docker/compose.yml -f docker/compose.local.yml up -d --build
```

`sh docker/smoke-test.sh` runs the whole stack end to end on a throwaway project (register, login, item, backup)
and prints `SMOKE OK`.

## Logs

```sh
docker compose --env-file .env -f docker/compose.yml logs -f app
docker compose --env-file .env -f docker/compose.yml logs --tail 100 cloudflared backup
```

## Updating

```sh
git pull
docker compose --env-file .env -f docker/compose.yml up -d --build
```

Pending database migrations run automatically when `app` starts. Take a manual backup first when a release
contains a migration (see below). Old images can be removed with `docker image prune`.

## Backups

`backup` dumps the database every day at 03:00 container time (UTC) with `pg_dump -Fc` and keeps the newest
14 daily dumps and 8 weekly dumps (Sunday's dump is copied to `weekly/`). A dump is written to a temp file and
renamed only when it is complete. If a dump fails, the container exits non-zero (visible in `docker compose ps`)
and restarts for the next run.

They live in the `backups` volume:

```sh
docker compose --env-file .env -f docker/compose.yml exec backup ls -l /backups/daily /backups/weekly
```

Take a dump right now:

```sh
docker compose --env-file .env -f docker/compose.yml exec backup backup.sh once
```

Copy a dump to the host:

```sh
docker compose --env-file .env -f docker/compose.yml cp backup:/backups/daily/<file>.dump ./
```

### Offsite copy

Dumps on the same machine do not survive a dead disk or a stolen server. Copy them elsewhere regularly, for
example a nightly cron job on the host that runs the `cp` above and pushes the file with `rclone`, `restic` or
`scp` to another machine or to object storage. The dumps contain only what the server stores (ciphertext and
password hashes, never master passwords or plaintext items), but still treat them as sensitive and encrypt them
at rest when you store them offsite.

### Restore

This replaces the current database contents with the dump. Stop the app first so nothing writes during the restore:

```sh
docker compose --env-file .env -f docker/compose.yml stop app cloudflared
docker compose --env-file .env -f docker/compose.yml exec backup \
  pg_restore --clean --if-exists --no-owner -d vault /backups/daily/<file>.dump
docker compose --env-file .env -f docker/compose.yml start app cloudflared
```

Use your `POSTGRES_DB` instead of `vault` if you changed it. Dumps from the host go in through `cp` into the
`backup` container first (`docker compose ... cp ./file.dump backup:/tmp/file.dump`, then restore from `/tmp`).
`pg_restore` may print a few harmless notices about objects that did not exist yet. Afterwards check
`docker compose ... logs app` and log in. Clients that were ahead of the restored data are told to replace their
local cache on the next sync.

Test a restore on a scratch machine before you need it.

## Security checklist

- [ ] Every secret in `.env` is freshly generated (not the dev values), `.env` is `chmod 600` and not in git.
- [ ] `SERVER_ENC_KEY`, `JWT_SECRET` and `POSTGRES_PASSWORD` are stored in a password manager or other backup, separate from the server.
- [ ] No host ports are published: `docker compose ... config | grep -c 'ports:'` prints `0`, and `docker ps` shows no `0.0.0.0:` mappings for this project. Never run production with `compose.local.yml`.
- [ ] Host firewall allows only SSH (ideally key-only, or reachable only over a VPN); inbound 80/443 are not needed because the tunnel is outbound.
- [ ] Docker and the host OS get security updates (`unattended-upgrades` or similar), and you rebuild (`up -d --build`) regularly to pick up new base images.
- [ ] The Cloudflare account has two-factor authentication on; the tunnel token is treated like a password (rotate it in the dashboard if it leaks).
- [ ] Backups are copied offsite and a restore has been tested.
- [ ] `docker compose ... logs app` is checked now and then.
