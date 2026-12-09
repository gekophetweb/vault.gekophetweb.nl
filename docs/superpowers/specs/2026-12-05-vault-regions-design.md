# Vault regions — design

Date: 2026-12-05

## Intent

Data residency. A user chooses where their vault lives (for example the EU or the USA) and their
account and data stay on that region's server only. Today there is one vault, at
`https://vault.gekophetweb.nl`. More vaults will run at addresses like `eu.vault.gekophetweb.nl` and
`usa.vault.gekophetweb.nl`. Each region is a full, separate deployment (its own server, database,
mail settings and secrets). Users are not shared between regions.

## Goals

- A user can see which region they are on and switch region before signing in or signing up, in
  the web app and in the browser extension.
- After sign-in, the user can always see which region holds their data.
- Adding a region is a configuration change on the deployments, with no new release of the web
  app or the extension.
- `https://vault.gekophetweb.nl` stays a working region under its current address, with its
  current accounts. Nothing moves.

## Non-goals

- Moving an account or its data from one region to another.
- One login that works in several regions, or a shared account directory.
- Picking a region automatically (by IP address, browser language and so on).
- The Android app (it has its own design). It can use the same endpoint later.

## Anti-goals

- No region ever copies, forwards or looks up account data or vault data in another region. A
  region never calls another region's server.
- The switcher must not reveal whether an email address has an account in another region. It is
  a list of addresses only.
- An unconfigured or single-region deployment must behave exactly as today (no switcher, no
  error).

## Constraints found in the project

- The web app is served by each server and calls its own API (`baseUrl: ""`). The CSP allows
  `connect-src 'self'` only. So the web app talks to its own region only. Switching region in the
  web app is a page navigation to another address, which the CSP permits.
- The server already knows its own public address (`APP_ORIGIN`). Mail links use it, so they are
  already right for each region.
- The extension stores one server address (`DEFAULT_SERVER = https://vault.gekophetweb.nl`). It
  holds host permission only for that address. Other addresses are asked for at runtime with
  `browser.permissions.request` (allowed for `http(s)://*/*` as an optional permission), which
  needs a user gesture. `isAllowedServer` allows https anywhere and http only for localhost. The
  "Advanced → Server address" field on the sign-in screen sets the server.
- Local data in the extension and the web app belongs to one server. The web app's storage is
  separate per origin anyway. Changing the server in the extension is allowed only while signed
  out (the "Advanced" field lives on the sign-in screen), and that rule stays.

## Approaches

- **A. A fixed list built into the web app and the extension.** Least code, but every new region
  needs a rebuild, a redeploy of every region and a new extension release. Older extensions never
  see the new region.
- **B. Each server publishes the region list from its own config (chosen).** Each deployment has a
  `REGIONS` setting and serves the list at a public endpoint. Clients read the list from the
  server they already talk to. A new region needs a config change and a restart on each
  deployment, and no release. The cost is keeping that setting in step across deployments.
- **C. A central directory at `vault.gekophetweb.nl`.** One source of truth, but every region
  depends on the directory being up, and today's vault at that address would have to move. That
  conflicts with keeping it as a region.

The user chose B, and chose to keep `vault.gekophetweb.nl` as a region.

## Design

### Server

New optional environment settings:

- `REGIONS`: the regions, as a comma-separated list of `id=Name=origin`, for example
  `eu=EU=https://vault.gekophetweb.nl,usa=USA=https://usa.vault.gekophetweb.nl`.
  - `id`: lowercase letters, digits and `-`, unique.
  - `Name`: the label users see, unique, no `=` or `,`.
  - `origin`: an absolute `https://` origin (http allowed only for localhost, as in the
    extension), with no path. Unique.
- `REGION`: the id of this deployment's own region. Required when `REGIONS` is set. Its origin
  must equal `APP_ORIGIN`.

When `REGIONS` is unset, the server runs as a single region: id `default`, the host name of
`APP_ORIGIN` as its name, origin `APP_ORIGIN`. Config validation fails at startup (with the
existing error format, naming the variable) for a malformed list, a duplicate, an unknown `REGION`
or a `REGION` origin that is not `APP_ORIGIN`.

New public endpoint `GET /api/regions` (no auth, no rate limit beyond what applies to public
routes, `Cache-Control: public, max-age=300`):

```json
{ "current": "eu", "regions": [ { "id": "eu", "name": "EU", "origin": "https://vault.gekophetweb.nl" },
                                { "id": "usa", "name": "USA", "origin": "https://usa.vault.gekophetweb.nl" } ] }
```

The list is in config order. The response holds nothing but config.

The API client (`packages/api-client`) gets a typed `regions()` call.

### Web app

- On the sign-in, sign-up and recover pages, when the list has two or more regions, show a region
  control in the auth card, for example `Region: EU ▾` above the form. The current region is
  selected. Choosing another region navigates to `<origin><same path>` (for example
  `https://usa.vault.gekophetweb.nl/register`) with a full page load. Nothing is carried along: no
  email, no query string.
- Sign-up says where the data will be stored, next to the region control: "Your vault is stored in
  the EU region." (using the region name).
- On the unlock page, show the region name as text (no switching: the user already has an account
  here, and switching means signing out first).
- Settings gets a "Region" line in an existing block (or a small block of its own): "Your data is
  stored in the EU region (vault.gekophetweb.nl). Accounts are separate per region. To use another
  region, sign out and create an account there."
- With a single region, none of this shows, except the Settings line, which is left out too.
- The region list is fetched once per page load. If the fetch fails, the control is hidden and the
  page works as today.

### Browser extension

- The sign-in screen gets a region dropdown above the form, filled from the regions list of the
  current server. The current server's region is selected.
- Picking a region runs the same steps as "Save server" today: in the change handler, first ask the
  browser for permission for `<origin>/*` (the user gesture), then send `setServer`. If permission
  is refused, the dropdown goes back to the current region and the existing error shows.
- The list is fetched by the background (a new `getRegions` message) and cached in extension
  storage together with the server it came from, so the dropdown still shows when the server
  cannot be reached. After switching to another region, the list is refetched from the new server.
  If there is no list (the server is down and nothing is cached, or the server is older and has no
  endpoint), the dropdown is hidden.
- When the current server is not in its own list (a self-hosted address typed under Advanced),
  the dropdown is hidden, so a self-hosted server shows no switcher unless it publishes one.
- "Advanced → Server address" stays as it is, for self-hosting and development.
- The popup's settings screen shows the region name next to the server address.
- The unlock screen shows the region name as text, like the web app.
- The manifest keeps host permission only for `https://vault.gekophetweb.nl/*`. Other regions are
  asked for at runtime, as above.

### Operations

- `docs/deploy.md` gets a section on running a second region: a separate host or stack, its own
  database and secrets (`JWT_SECRET`, `SERVER_ENC_KEY`, `PRELOGIN_SECRET` must differ per
  region), its own `APP_ORIGIN` and tunnel, and the same `REGIONS` value on every region with a
  different `REGION`.
- The current deployment gets `REGIONS=...` and `REGION=...` set when the second region goes
  live. Until then nothing changes there.

## Builder's calls (not decided with the user)

- The `id=Name=origin` format for `REGIONS` (rather than JSON), because it is easy to write in a
  `.env` file.
- The id `default` and the host name as the name when `REGIONS` is unset.
- Five minutes of caching on `/api/regions`.
- The exact wording and placement of the region control and the Settings line.
- The `getRegions` message name and the storage key for the cached list.

## Tests

- Server: config parsing (valid list, each validation error, unset fallback);
  `GET /api/regions` response and headers.
- Web: the switcher shows with two regions and not with one; choosing a region navigates to the
  other origin with the same path; the Settings line; a failed fetch hides the control.
- Extension: the dropdown fills from the list; picking asks for permission and then sets the
  server; refused permission resets the pick; the cached list is used when the server is down;
  hidden for a self-hosted server that is not in its own list.
- e2e: one test against the dev stack with `REGIONS` set to two entries (the second can point at a
  non-existent origin), checking the control appears and links to the right address.
