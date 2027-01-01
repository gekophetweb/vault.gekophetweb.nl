# Deploying the vault

Everything runs in Docker on your server, and nothing is published on a host port. The only way in is a
Cloudflare Tunnel: `cloudflared` makes an outbound connection to Cloudflare and forwards
`https://vault.gekophetweb.nl` to `http://app:3000` on the internal Docker network.

| Container     | What it does                                                    | Networks           |
| ------------- | --------------------------------------------------------------- | ------------------ |
| `app`         | Hono API plus the built web app, runs migrations at start       | `internal`, `edge` |
| `db`          | `postgres:latest`, data in the `pgdata` volume                  | `internal` only    |
| `cloudflared` | Cloudflare Tunnel                                               | `edge` only        |
| `backup`      | Daily `pg_dump`, dumps in the `backups` volume                  | `internal` only    |

`internal` has no route to the outside world. `app` is also on `edge` so it can send mail through your SMTP server.
Each container only receives the variables it needs: `app` the app settings, `db` and `backup` the `POSTGRES_*`
values, `cloudflared` only the token file. The services are defined in `docker/compose.yml`; `compose.yaml` in the
repo root includes it, so every command below runs from the repo root and reads `./.env` automatically.

## 1. Create the tunnel

1. Open the Cloudflare Zero Trust dashboard: **Networks > Tunnels > Create a tunnel**, type **Cloudflared**.
2. Name it (for example `vault`) and copy the **tunnel token** from the install command (the long string after `--token`).
3. On the **Public hostname** step add:
   - Subdomain `vault`, domain `gekophetweb.nl`
   - Service type `HTTP`, URL `app:3000` (that is, `http://app:3000`)
4. Save. The DNS record is created for you. The tunnel shows as *Down* until `cloudflared` runs in step 3.

## 2. Fill in `.env` and the tunnel secret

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
and `SMTP_URL`/`MAIL_FROM` to a real mail server (the app mails verification and recovery links; without working
mail nobody can finish registering). Compose refuses to start when a required variable is missing.

The tunnel token goes in a file that cloudflared reads with `--token-file`, so it is not in the command line, in
`docker inspect` or in the container environment:

```sh
mkdir -p secrets
printf '%s' '<tunnel token>' > secrets/tunnel_token
chmod 755 secrets && chmod 644 secrets/tunnel_token   # cloudflared runs as a non-root user in its container
```

`secrets/` is git-ignored and docker-ignored. The token file has to be readable by cloudflared's user, so keep the
checkout itself private to your own user on the host.

`SERVER_ENC_KEY` encrypts two-factor secrets at rest. Back it up with your other secrets: losing it locks
every user with two-factor out of login.

## 3. Start

```sh
docker compose up -d --build
```

The first build takes a few minutes. Check that all four containers are up and `app` is `healthy`:

```sh
docker compose ps
```

Then open https://vault.gekophetweb.nl.

To try the stack on the machine itself without the tunnel, add the local override. It publishes the app on
`127.0.0.1:3000` only (set `LOCAL_PORT` if that port is taken) and switches `cloudflared` off. Compose still
checks that the secret file exists, so create an empty one (`mkdir -p secrets && touch secrets/tunnel_token`):

```sh
docker compose -f compose.yaml -f docker/compose.local.yml up -d --build
```

`sh docker/smoke-test.sh` runs the whole stack end to end on a throwaway project (register, login, item, backup,
restore into a scratch database, graceful stop) and prints `SMOKE OK`.

## Logs

```sh
docker compose logs -f app
docker compose logs --tail 100 cloudflared backup
```

## Updating

```sh
git pull
docker compose up -d --build
```

Pending database migrations run automatically when `app` starts. Take a manual backup first when a release
contains a migration (see below). Old images can be removed with `docker image prune`. No image is pinned:
`db`, `cloudflared` and the `backup` base run the newest release and are pulled again on every `up`.

### Automatic updates

`docker/update.sh` does the same from cron. It moves the checkout to the newest release tag, takes a manual
backup first when the release contains a migration, rebuilds, and waits until the app, the database and the tunnel are healthy. When
it does not get there it rolls back to the previous release, unless that release migrated the database: then it
leaves it as it is and exits with an error, so you can fix forward or restore the backup. It never moves
backwards, and stops when the checkout has local changes. After a healthy deploy it notes the commit in
`.git/vault-deployed`. When that isn't the commit that is checked out, because an update failed or was cut off, the next
run deploys it again. When only the backups have a problem (a full disk, mostly) the release stays, and the run ends with an error that
names it. The same happens once after an update by hand, and once on a server that had no such note yet.
Git tags that were removed on GitHub are removed from the checkout too. New code is only installed when its tests passed on GitHub:
it asks GitHub for the results of the CI jobs `check` and `e2e` (this needs `curl` on the server), waits for the next run while they are
still running, and exits with an error when they failed or can't be looked up. `--skip-ci-check` installs it anyway. A release tag must also be signed (see "Signed releases"). It prints nothing when there is nothing new, so cron
only reports real updates and failures.

```sh
sh docker/update.sh                  # newest release tag
sh docker/update.sh --branch main    # follow a branch instead
sh docker/update.sh --skip-ci-check  # by hand: also when the tests did not pass
sh docker/update.sh --skip-signature-check  # by hand: also a tag without a valid signature
sh docker/update.sh --rebuild        # also rebuild without new code, for fresh base images
```

Example crontab (`crontab -e` as the user that owns the checkout and may run docker): update daily after the 03:00
backup, and rebuild once a week for new base images and security fixes.

```cron
15 4 * * *   sh /srv/vault/docker/update.sh >> /srv/vault/update.log 2>&1
45 4 * * 0   sh /srv/vault/docker/update.sh --rebuild >> /srv/vault/update.log 2>&1
```

Check the log, or drop the redirect so cron mails the output. A release that keeps failing is retried (and rolled
back, unless it migrated the database) on every run until a fixed release is tagged. Manual backups from updates are
never rotated; delete old ones from `/backups/manual` now and then. `sh docker/update-test.sh` tests the script itself,
without Docker or a server.

### Signed releases

`update.sh` only installs a release tag that is signed with a key in `/etc/vault/allowed_signers` on the server, so
whoever gets into the GitHub account can't put a release on it. Without that file it installs nothing new and exits with
an error. The server and the PC that signs need Git 2.34 or newer. A branch (`--branch`) has no signature to check, so
don't follow one from cron.

Once, on the PC that makes the releases (give the key a passphrase, and never copy the private key to the server):

```sh
ssh-keygen -t ed25519 -C "vault release" -f ~/.ssh/vault_release
git config gpg.format ssh
git config user.signingkey ~/.ssh/vault_release.pub
```

Once, on every server, with the contents of `vault_release.pub`:

```sh
sudo mkdir -p /etc/vault
echo 'release namespaces="git" <contents of vault_release.pub>' | sudo tee /etc/vault/allowed_signers
sudo chmod 755 /etc/vault && sudo chmod 644 /etc/vault/allowed_signers
```

Each line is one key: add a line for another PC, remove it when that key is lost. Every release, after the checks on `main`
passed:

```sh
git fetch origin
git tag -s 0.1.38 origin/main -m "0.1.38"
git push origin refs/tags/0.1.38
```

A newest tag without a valid signature stops the updates until it is removed on GitHub or a newer, signed one is there.
Every run then exits with an error, also when the tag is on a version that is installed already: it hides the releases
below it. `--rebuild` still rebuilds what is installed, and then exits with that error. If you didn't push the tag
yourself, someone else can push to the repository.

It is an error too when a release that was here before is gone from GitHub and no newer one is there. Push the tag again from the
PC that made it, or remove `.git/vault-release` on the server if you withdrew that release yourself. A release that was removed
before the script ever came by goes unnoticed, so look at the version in the web app the day after each release. The web app
only shows the name of a tag with a valid signature, and otherwise the commit.

### PostgreSQL major versions

`db` follows `postgres:latest`. Minor releases just apply on the next `up`. A new **major** release (say 19
to 20) can't read the older data directly: the `db` container then refuses to start, and logs that the volume
holds PostgreSQL data of another version. It never creates an empty database in its place, and `app` waits for
a healthy `db`, so nothing is lost or overwritten. Upgrade the volume and start again:

```sh
docker compose down                                  # keeps the volumes
docker volume ls                                     # the data volume, e.g. vault_pgdata
docker run --rm -v vault_pgdata:/v:ro -v "$HOME":/out --entrypoint tar postgres:latest -C /v -czf /out/pgdata-before.tgz .   # a backup first
sh docker/pg-upgrade.sh vault_pgdata .env
docker compose up -d --build
```

The backup is a copy of the whole volume, as `db` may not start any more to make a dump. It has everything the server stores in it, so it goes
outside the checkout: remove `~/pgdata-before.tgz` once the upgraded stack works. To put it back, unpack it into an empty volume.

`pg-upgrade.sh` runs the old version next to the new one, copies everything over (`pg_dumpall`, roles and
password hashes included), and checks that every table has the same row count before it reports success. The
old data stays on the volume (in `<old major>/docker`) for rollback. Once the upgraded stack works, the script's
last lines give the command that removes it. On any failure it removes the half-built new cluster and leaves the
old data as it was, so you can fix the cause and run it again. When it is cut off (a reboot, a dropped connection), just run it
again: the new data only gets its real name at the very end, and until then `db` refuses to start on the volume. Only one run at a time
can work on a volume. A second one stops, and names the container that holds the lock (`pgup-lock-<volume>`). The same command upgrades a dev volume
(`POSTGRES_USER=vault sh docker/pg-upgrade.sh docker_pgdata-dev`).

**Going back to the old version.** The old data is as it was at the upgrade: what was saved since is only in the new data, so take a
backup of that first. Put this in `compose.override.yaml` next to `compose.yaml` (here for 18), and run
`docker compose up -d`:

```yaml
services:
  db:
    image: postgres:18
    environment:
      PGDATA: /var/lib/postgresql/18/docker
```

To upgrade again later, run `docker compose down`, remove that file, and run `pg-upgrade.sh`. It sees that the old version was used again,
and stops: the new data on the volume is from the first upgrade. It prints the command that removes it. Run that only when the vault
really ran on the old version since, and then run the script again.

## Signed member lists (release A, then release B)

Team member lists signed by their admins, with a safety-number check between admin and member
(design: `docs/superpowers/specs/2026-12-11-signed-team-rosters-design.md`, §5.7), go out in two releases, the
same way the team key anchors did. Apps older than release A keep a space list entry they can't read (one with
`trust`) as it is and don't use it for trust, and they can't make the signed changes the server asks for once a
team has a signed list. So every app must be able to read the new data before any app writes it.

1. **Release A** (0.1.22, done): every app uploads its signing key and reads, keeps and merges the `trust` in the
   space list and the signed lists, but signs nothing, asks for no check and takes team keys by the old rules.
2. **Wait** until the release-A builds of the extension (Chrome Web Store and Firefox Add-ons) and the Android app
   (Google Play, or the APK you hand out) have reached users (done).
3. **Release B** (0.1.23, now): `signedRosters` defaults to on in `VaultAccount`, and the web app turns it on
   unless built with `VITE_SIGNED_ROSTERS=false`. Ship it to the web app, the extension and the Android app. The
   server's check is on by default, so an app that missed the update can't change a signed team's members without a
   signed list. An `.env` made from an older `.env.example` can still switch it off: remove a
   `REQUIRE_SIGNED_ROSTERS=false` line, then run `docker compose up -d`.

   The server answers `426 upgrade_required` to a confirm, role change or key rotation without a
   signed list for a team that has one (teams without a signed list are unaffected until an admin signs one, and
   making a new team is never refused: an older app makes it without a list, and its admin signs one later).
   Switching it off (`REQUIRE_SIGNED_ROSTERS=false`, `docker compose up -d`) only stops the refusal; signed lists
   and checks made so far stay.

The e2e stack (`docker/e2e.sh`) already runs release B: it builds the web app with `VITE_SIGNED_ROSTERS=true` and
starts the server with `REQUIRE_SIGNED_ROSTERS=true` (`docker/compose.e2e.yml`). Production builds leave the web
switch unset, which is on from release B.

## A new signing key on every account-key change

An account-key change also replaces the Ed25519 signing key, so whoever had the old account key can no longer vouch
for keys as the user; teammates take the new keys only after a safety-number check (design:
`docs/superpowers/specs/2026-12-21-signing-key-rotation-design.md`). It is on by default in all three apps; a build
switch turns it off:

| App | Switch | Off when |
| --- | --- | --- |
| Web | `VITE_ROTATE_SIGN_KEY` (set in `.env`, passed as a build arg by `docker/compose.yml`) | `0` or `false` |
| Extension | `WXT_ROTATE_SIGN_KEY` (at build time) | `0` or `false` |
| Android app | `EXPO_PUBLIC_ROTATE_SIGN_KEY` (at build time) | `0` or `false` |

Ship all three **in the same release**, and never switch one of them off alone: teammates' devices with it off keep
taking a new key on the old signing key's word, so the gap stays open for them. Devices still on an older app
version (before it was on by default) behave the same until they update. Only the web app changes account
keys; the extension and the Android app only apply the new rules to teammates and show "Waiting for an admin to
check your new key". The server needs no setting: the commit replaces the signing key when the client sends one.
After changing the switch, a web rebuild is needed (`docker compose build app`, or `docker/update.sh`).

## Granting an operator

Operators read and answer feedback in the Admin inbox. No API route can make someone an operator; you grant it
on the server, for an account that already exists (the email as registered, any case):

```sh
docker compose exec app node dist/operator.mjs grant you@example.com
docker compose exec app node dist/operator.mjs revoke you@example.com
```

The user reloads the page and unlocks (or signs in again) to see the Admin link. In development the same commands are
`pnpm --filter @vault/server operator:grant <email>` and `operator:revoke`.

## Backups

`backup` dumps the database every day at 03:00 container time (UTC) with `pg_dump -Fc` and keeps the newest
14 daily dumps and 8 weekly dumps (Sunday's dump is copied to `weekly/`). A dump is written to a temp file and
renamed only when it is complete. A failed dump is retried up to 5 times, 5 minutes apart; after that it logs
`GIVING UP ... NO BACKUP` and tries again the next day. The container's healthcheck turns **unhealthy** when the
newest daily dump is older than 26 hours or the last weekly copy failed (a full disk, mostly; the next day's dump is then
tried, also when the container was made anew meanwhile), so check `docker compose ps` now and then (or watch it with your monitoring). `sh docker/backup-test.sh` tests this
and the restore below on a throwaway database.

They live in the `backups` volume:

```sh
docker compose exec backup ls -l /backups/daily /backups/weekly /backups/manual
```

Take a manual dump right now (goes to `manual/`, never rotated or deleted automatically):

```sh
docker compose exec backup backup.sh once
```

Copy a dump to the host:

```sh
docker compose cp backup:/backups/daily/<file>.dump ./
```

### Offsite copy

Dumps on the same machine do not survive a dead disk or a stolen server. Copy them elsewhere regularly, for
example a nightly cron job on the host that runs the `cp` above and pushes the file with `rclone`, `restic` or
`scp` to another machine or to object storage. The dumps contain only what the server stores (ciphertext and
password hashes, never master passwords or plaintext items), but still treat them as sensitive and encrypt them
at rest when you store them offsite.

### Restore

A restore goes into a **fresh** database, so it also works when a bad migration or corrupt data broke the current one.
Stop the app first so nothing is connected, then drop and recreate the database inside the `db` container and
restore the dump from the mounted backups (`/backups` is mounted read-only in `db`). The last step starts a new
sync epoch, so every client that synced before the restore replaces its cache and re-sends what the backup lost (what was in the
trash goes back into the trash), and signs out every device (a session signed out after the dump would work again; changes waiting on a device stay there
and are sent after the next sign-in).

Fill in the dump in the second block, in both places. It first reads the whole dump, so one that was cut short stops it before
the database is dropped. The app only starts again when every step worked; when one fails, leave it stopped, fix the cause and
run the second block again:

```sh
docker compose stop app cloudflared
docker compose exec db sh -c 'ls -l /backups/daily /backups/weekly /backups/manual'    # pick a dump
```

```sh
docker compose exec db sh -c '
  pg_restore -f /dev/null /backups/daily/<file>.dump &&
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres \
    -c "drop database if exists \"$POSTGRES_DB\" with (force)" \
    -c "create database \"$POSTGRES_DB\"" &&
  pg_restore --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB" /backups/daily/<file>.dump &&
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    -c "UPDATE users SET sync_epoch = gen_random_uuid()::text;" \
    -c "UPDATE teams SET sync_epoch = gen_random_uuid()::text;" \
    -c "UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL;"' &&
docker compose start app cloudflared
```

A dump from the host goes in by first copying it into the backup container
(`docker compose cp ./file.dump backup:/backups/manual/`). Afterwards check `docker compose logs app` and log in.
Pending migrations run again on the next app start (a dump from before the `sync_epoch` column existed gets it
then, with a fresh value per user and team). Because of the new epoch every client is told to replace its local cache on its
next sync, even one whose revision the restored data has already caught up with, and it re-sends the rows the
backup is missing. Do not skip any `UPDATE`: without the first two a client that was behind on revision could miss its lost
rows silently, and members of a team could be left with different versions of the same password.

A restore also brings back team members, roles, invites and allowed networks as they were at the dump. Someone removed
from a team after it has access to that team again: tell the team admins to check their members after a restore.

Accounts go back to the dump too. Tell every user, and check the operators yourself:

- **Master passwords and recovery keys** are the ones from the dump again. Users sign in with the password they had
  then. Whoever changed one because it leaked must change it again right away: the leaked one works until they do.
- **Two-step verification** is as it was: off again for whoever turned it on after the dump.
- **Re-encrypted vaults** (a new account key) are back on the old key: re-encrypt again if the old key leaked.
- **Deleted accounts** exist again, and operator rights granted or taken away since are undone.

Test a restore on a scratch machine before you need it (the smoke test restores a dump into a scratch database on
every run).

## More regions

Every region is a full deployment of its own: its own host (or compose project), database, `.env`, secrets and
tunnel. Accounts and vault data never leave their region, and regions never talk to each other. That is the point:
a user picks where their data lives.

For each region:

1. Create a tunnel with its own public hostname (for example `usa.vault.gekophetweb.nl`) and deploy as in
   steps 1-3 above.
2. Generate **new** secrets. `JWT_SECRET`, `SERVER_ENC_KEY`, `PRELOGIN_SECRET` and `POSTGRES_PASSWORD` must differ
   per region.
3. Set `APP_ORIGIN` to the region's own address.
4. Set the same `REGIONS` on every region, and `REGION` to the region's own id:

   ```sh
   REGIONS=eu=EU=https://vault.gekophetweb.nl,usa=USA=https://usa.vault.gekophetweb.nl
   REGION=eu        # on vault.gekophetweb.nl; REGION=usa on usa.vault.gekophetweb.nl
   ```

   Each entry is `id=Name=origin`: an id of `a-z`, `0-9` and `-`, the name users see, and the https address with
   no path. `REGION`'s address must equal `APP_ORIGIN`. The app refuses to start when the list is wrong.

The web app and the browser extension read the list from `/api/regions` and show a "Region" choice on the sign-in
pages. After adding a region, update `REGIONS` on **every** region and restart each `app`
(`docker compose up -d app`). Without `REGIONS` the vault runs as a single region and shows no choice.

## Security checklist

- [ ] Every secret in `.env` is freshly generated (not the dev values), `.env` is `chmod 600` and not in git.
- [ ] `SERVER_ENC_KEY`, `JWT_SECRET`, `POSTGRES_PASSWORD` and the tunnel token are stored in a password manager or other backup, separate from the server.
- [ ] No host ports are published: `docker compose config | grep -c 'ports:'` prints `0`, and `docker ps` shows no `0.0.0.0:` mappings for this project. Never run production with `docker/compose.local.yml`.
- [ ] Host firewall allows only SSH (ideally key-only, or reachable only over a VPN); inbound 80/443 are not needed because the tunnel is outbound.
- [ ] Docker and the host OS get security updates (`unattended-upgrades` or similar), and you rebuild (`up -d --build`) regularly to pick up new base images.
- [ ] `cloudflared` runs `cloudflare/cloudflared:latest` and is pulled again on every `up` (`pull_policy: always`), so each deploy picks up the newest tunnel release.
- [ ] The Cloudflare account has two-factor authentication on; the tunnel token is treated like a password (rotate it in the dashboard if it leaks, then replace `secrets/tunnel_token`).
- [ ] The tunnel is the only way in. The server takes the client address from the `CF-Connecting-IP` header
  (rate limits, sign-in lockout, known networks, team IP allowlists, audit), and only from the peers in
  `TRUSTED_PROXIES` (see "Client addresses" below). `docker compose logs app` shows no `TRUSTED_PROXIES is not set` warning.
- [ ] The server uses the limited database user: `docker compose logs app` shows no `DATABASE_URL isn't a superuser` line (see "Database user").
- [ ] Backups are copied offsite, the backup container is healthy, and a restore has been tested.
- [ ] `docker compose logs app` is checked now and then.

### Database user

`POSTGRES_USER` in `.env` is the superuser of the database, also in `DATABASE_URL`. The server doesn't run with it. On
every start the `app` container first migrates with that login and makes the user `<database>_app` (`vault_app`), or puts
its rights right again. The server then runs with that user only: it can read and change the rows of the app's tables, but
can't make or drop tables, read files or run programs in the `db` container, or see the migration history. Its password is
new on every start and is stored nowhere, and settings or groups the user got in the meantime are cleared. There is nothing to set in `.env`, also after an update or a restore.

- The server runs as `node` in its container. The start step, the healthcheck and `docker compose exec app` run as root:
  their environment holds the superuser's login, and the server's user can't read it there.
- The `backup` container and `operator.mjs` still use the superuser.
- With a `DATABASE_URL` that isn't a superuser the server uses that login itself and logs a line about it.
- Two `app` containers on one database don't work: the second start changes the password of the first.

### Client addresses

`TRUSTED_PROXIES` lists the peers whose `CF-Connecting-IP` header the app believes: IP addresses, CIDRs
(`172.18.0.0/16`) or host names, comma-separated. `docker/compose.yml` sets it to `cloudflared` unless `.env` says
otherwise: the app looks the container up on the `edge` network (again when cloudflared restarts with a new address),
so nothing has to be pinned. A request from any other peer (something else on the Docker network, a port published
by mistake) is counted at its own socket address, so it can't send its own header to dodge the limits or get past
a team's IP allowlist. Cloudflare's tunnel can't add a secret header to the requests it forwards, which is why the
check is on the peer address.

A team's allowed networks may hold host names. The app container looks them up itself (A and AAAA records, straight from
DNS, so names in a hosts file don't count), at most once a minute per name. A name without an answer lets nobody in; during a DNS outage its last
addresses stay good for up to an hour. A name with more than 64 addresses lets nobody in. Only the exact addresses count: a name behind a proxy such as Cloudflare points to
the proxy, and a visitor's own IPv6 address usually differs from the one in DNS (add the IPv6 range as well).

Left empty (an empty `TRUSTED_PROXIES=` in `.env`), nobody's header is believed in production, and no visitor's
address is known. The app warns at start: all visitors then share one rate limit, and teams with allowed networks can't be opened. If you run cloudflared under
another service name or outside this stack, set `TRUSTED_PROXIES` to its name or address.
