# Vault regions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let users see and switch the vault region (a separate deployment per region, for data residency) in the web app and the browser extension.

**Architecture:** Each server reads `REGIONS` and `REGION` from its environment and serves the list at `GET /api/regions`. The web app (same origin as its server) shows a region dropdown on its auth pages that navigates to another region's origin. The extension's background fetches the list from its current server, caches it per server, and the popup's sign-in screen switches server through the existing permission and `setServer` path.

**Tech Stack:** Hono + zod (server), React + react-query + react-router (web), WXT + React (extension), vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-05-vault-regions-design.md`

## Global Constraints

- Work on a `feature/vault-regions` branch from `develop`. No `Co-Authored-By` or other AI attribution lines in commits.
- `REGIONS` format: comma-separated `id=Name=origin`. `id` matches `/^[a-z0-9-]+$/` and is unique. `Name` is non-empty after trimming, contains no `=` or `,`, and is unique. `origin` is an absolute origin with no path (`new URL(o).origin === o`), `https:`, or `http:` only for `localhost`, `127.0.0.1`, `[::1]`. Origins are unique.
- `REGION` is required when `REGIONS` is set, must be one of its ids, and that region's origin must equal `new URL(APP_ORIGIN).origin`. `REGION` without `REGIONS` is an error.
- `REGIONS` unset: one region `{ id: "default", name: new URL(APP_ORIGIN).hostname, origin: new URL(APP_ORIGIN).origin }`, current `"default"`.
- `/api/regions` response: `{ current: string, regions: { id, name, origin }[] }` in config order. Header `Cache-Control: public, max-age=300`. No auth.
- No switcher anywhere when there are fewer than two regions. A failed list fetch hides the switcher and nothing else changes.
- Switching region never carries data: the web app navigates to `<origin><pathname>` with no query string or form contents.
- Copy (exact): sign-up line `Your vault is stored in the {Name} region.`. Settings: `Your data is stored in the {Name} region ({host}). Accounts are separate per region. To use another region, sign out and create an account there.`. Dropdown label `Region`. Unlock line `Region: {Name}`.
- Run tests with the project's existing commands (`pnpm --filter <pkg> test`, server tests need the dev stack's test database as today).

## Review Focus

- A user who has typed an email on the web sign-in page and then picks another region: the email must not appear in the new URL. (Task 4 test: navigation target has no `?`.)
- `REGIONS` with stray spaces or a trailing comma (`"eu=EU=https://a , usa=USA=https://b,"`): entries are trimmed and an empty trailing entry is ignored, not an error. (Task 1 test.)
- `APP_ORIGIN` written with a trailing slash (`https://vault.gekophetweb.nl/`) while `REGIONS` has the bare origin: must be accepted. (Task 1 test.)
- Extension signed in (phase not `anon`): the region dropdown is not on any screen it can reach, and `setServer` still refuses. (Task 7 test: Unlock shows text, no select.)
- Extension pointed at an older server with no `/api/regions` (404) and no cache: popup sign-in works and shows no dropdown. (Task 6 test.)

---

### Task 1: Server config for regions

**Files:**
- Modify: `apps/server/src/config.ts`
- Test: `apps/server/test/config.test.ts`
- Modify: `apps/server/test/helpers/config.ts` (default `regions` / `region` in `testConfig`)

**Interfaces:**
- Produces: `export type Region = { id: string; name: string; origin: string }`; `Config` gains `regions: Region[]` and `region: string`; `export function parseRegions(raw: string): Region[]` (throws `Error` with a message naming the bad entry).

- [ ] **Step 1: Write the failing tests** in `config.test.ts`, under `describe("regions")`, reusing `valid`:
  - `"defaults to one region from APP_ORIGIN"`: `loadConfig(valid)` → `regions` equals `[{ id: "default", name: "localhost", origin: "http://localhost:5173" }]`, `region` is `"default"`.
  - `"parses REGIONS and REGION"`: with `APP_ORIGIN: "https://vault.example.test"`, `REGIONS: " eu=EU=https://vault.example.test , usa=USA=https://usa.vault.example.test,"`, `REGION: "eu"` → two regions in that order, `region` `"eu"`.
  - `"accepts APP_ORIGIN with a trailing slash"`: as above with `APP_ORIGIN: "https://vault.example.test/"` → no throw.
  - `"names REGIONS for a bad entry"`: each of `"eu=EU"`, `"EU=EU=https://a.test"` (bad id), `"eu=EU=http://a.test"` (http not local), `"eu=EU=https://a.test/x"` (path), `"eu=EU=https://a.test,eu=X=https://b.test"` (dup id), `"eu=EU=https://a.test,us=EU=https://b.test"` (dup name), `"eu=EU=https://a.test,us=US=https://a.test"` (dup origin) → `toThrow(/REGIONS/)`.
  - `"names REGION when missing, unknown, not this origin, or set without REGIONS"` → `toThrow(/REGION:/)` for each.
  - `"allows http for localhost"`: `REGIONS: "dev=Dev=http://localhost:5173"`, `REGION: "dev"` with `valid` → ok.

- [ ] **Step 2: Run** `pnpm --filter @vault/server test -- config` — expect the new tests to FAIL.

- [ ] **Step 3: Implement.** Add optional `REGIONS` and `REGION` (`z.string().min(1).optional()`) to `envSchema`. After the schema parse, build regions with `parseRegions` and check `REGION`; report failures in the same `Invalid environment configuration:\n  NAME: message` format (collect into the same `lines`). Fill `regions` and `region` in the returned `Config`. Update `testConfig` to default to the single-region fallback for its `appOrigin`.

- [ ] **Step 4: Run** the config tests — PASS. Run the whole server suite — PASS.

- [ ] **Step 5: Commit** `feat(server): REGIONS and REGION config`.

### Task 2: `GET /api/regions` and the API client call

**Files:**
- Create: `apps/server/src/regions.ts`
- Modify: `apps/server/src/app.ts` (mount next to `/api/health`)
- Test: `apps/server/test/regions.test.ts`
- Modify: `packages/api-client/src/schemas.ts`, `packages/api-client/src/client.ts`, `packages/api-client/src/index.ts` (if schemas are re-exported by name)
- Test: `packages/api-client/test/client.test.ts`

**Interfaces:**
- Consumes: `Config.regions`, `Config.region` (Task 1).
- Produces: server `regionRoutes(deps: Pick<AppDeps, "config">): Hono` mounted at `/api/regions`. API client: `RegionDto = z.object({ id: z.string(), name: z.string(), origin: z.string() })`, `RegionsResponse = z.object({ current: z.string(), regions: z.array(RegionDto) })`, type `RegionsInfo = z.infer<typeof RegionsResponse>`, and `api.regions(): Promise<RegionsInfo>` (unauthenticated `GET /api/regions`).

- [ ] **Step 1: Write the failing server test** `regions.test.ts` (no DB needed; pass a stub `db` as `health.test.ts` does for the broken case): with `testConfig({ regions: [eu, usa], region: "usa" })`, `app.request("/api/regions")` → 200, body `{ current: "usa", regions: [eu, usa] }`, `cache-control` `public, max-age=300`, and the usual security headers (`content-security-policy` present).
- [ ] **Step 2: Write the failing client test** in `client.test.ts`: `regions()` sends `GET <base>/api/regions` with no `Authorization` header and returns the parsed body.
- [ ] **Step 3: Run** both — FAIL.
- [ ] **Step 4: Implement** `regionRoutes` and mount it; add the schemas and `regions` to the client's returned object next to `prelogin`.
- [ ] **Step 5: Run** both suites — PASS.
- [ ] **Step 6: Commit** `feat: GET /api/regions and api.regions()`.

### Task 3: Web: region list hook and fake server

**Files:**
- Create: `apps/web/src/regions.ts`
- Modify: `apps/web/src/test/fake-server.ts`
- Test: `apps/web/src/regions.test.tsx`

**Interfaces:**
- Consumes: `session.api.regions()` (Task 2).
- Produces:
  - `useRegions(): { current: Region; regions: Region[] } | null` — react-query, `queryKey: ["regions"]`, `staleTime: Infinity`, `retry: false`; returns `null` while loading, on error, or when `current` is not in `regions`. (`Region` = `RegionsInfo["regions"][number]`.)
  - `goToOrigin(url: string): void` — `window.location.assign(url)`; its own export so tests can `vi.mock` it.
  - Fake server option `regions?: RegionsInfo`; default `{ current: "default", regions: [{ id: "default", name: "localhost", origin: "http://localhost" }] }`; `regions: "fail"` answers 500.

- [ ] **Step 1: Write failing tests**: a tiny component rendering `useRegions()?.current.name ?? "none"` under the existing providers: shows `EU` for a two-region fake, `none` for `regions: "fail"`, `none` when `current` is `"xx"`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** the hook, `goToOrigin` and the fake-server route.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(web): region list hook`.

### Task 4: Web: region picker on sign-in, sign-up and recover

**Files:**
- Create: `apps/web/src/components/RegionPicker.tsx`
- Modify: `apps/web/src/routes/login.tsx`, `register.tsx`, `recover.tsx` (the main form views only, not "Check your email" / "Master password changed")
- Modify: `apps/web/src/styles.css` (`.region-picker`, match `.field` spacing)
- Test: `apps/web/src/components/RegionPicker.test.tsx`

**Interfaces:**
- Consumes: `useRegions`, `goToOrigin` (Task 3).
- Produces: `RegionPicker({ storageNote?: boolean })` — renders nothing with fewer than two regions; otherwise a `<label htmlFor="region">Region</label>` + `<select id="region">` with one option per region (value = id, current selected). On change: `goToOrigin(region.origin + useLocation().pathname)`. With `storageNote`, adds `<p className="hint">Your vault is stored in the {current.name} region.</p>`.

- [ ] **Step 1: Write failing tests** (render via `renderAt` with a two-region fake server, `goToOrigin` mocked):
  - `/login` shows a `Region` select with `EU` selected; choosing `USA` calls `goToOrigin("https://usa.vault.example.test/login")`.
  - After typing an email on `/login` and switching, the URL passed to `goToOrigin` contains no `?` and no part of the email.
  - `/register` shows `Your vault is stored in the EU region.`; `/recover` shows the select.
  - Single-region fake: no `Region` control on `/login`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** `RegionPicker` and place it as the first child of the form-view `AuthShell`s (`storageNote` on register only).
- [ ] **Step 4: Run** the web suite — PASS.
- [ ] **Step 5: Commit** `feat(web): region picker on the sign-in pages`.

### Task 5: Web: region shown on unlock and in Settings

**Files:**
- Modify: `apps/web/src/routes/unlock.tsx`, `apps/web/src/routes/settings.tsx`
- Test: `apps/web/src/routes/settings.test.tsx`, an unlock test next to the existing ones (`app.test.tsx` covers unlock today; add there)

**Interfaces:**
- Consumes: `useRegions` (Task 3).

- [ ] **Step 1: Write failing tests**: two-region fake → unlock page shows `Region: EU` and no `Region` select; Settings has a region `Region` (role region, name "Region") containing the exact Settings copy with host `vault.example.test`. Single-region fake → neither appears.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**: on unlock, a `<p className="hint">Region: {name}</p>` under the lead; in Settings, a `<Block title="Region">` after "Account" with the exact copy, host from `new URL(current.origin).host`. Both render nothing with fewer than two regions.
- [ ] **Step 4: Run** the web suite — PASS.
- [ ] **Step 5: Commit** `feat(web): show the region on unlock and in Settings`.

### Task 6: Extension background: regions with a per-server cache

**Files:**
- Modify: `apps/extension/src/storage/stores.ts`, `apps/extension/src/session.ts`, `apps/extension/src/messages.ts`, `apps/extension/src/handlers.ts`, `apps/extension/src/test/fake-server.ts`
- Test: `apps/extension/src/session.test.ts`, `apps/extension/src/handlers.test.ts`

**Interfaces:**
- Consumes: `api.regions()` and `RegionsInfo` (Task 2).
- Produces:
  - `local.getRegions(): Promise<{ server: string; info: RegionsInfo } | null>` and `local.setRegions(v: { server: string; info: RegionsInfo }): Promise<void>` (storage key `regions`, one entry: the last server's list).
  - `Session.regions(): Promise<RegionsInfo | null>` — fetch from the current server; on success store `{ server, info }` and return `info`; on any failure return the cached `info` when `cached.server === current server`, else `null`. Not wrapped in `run()` (it must not wait behind sign-in work).
  - Request `{ type: "regions" }` (added to `Request` and `REQUEST_TYPES`), answered with `RegionsInfo | null`.
  - Fake server answers `/api/regions` from an option `regions?: RegionsInfo | "404"`, default single-region for its origin.

- [ ] **Step 1: Write failing tests** in `session.test.ts`:
  - returns the server's list and stores it under the current server;
  - server then answers 500 → returns the cached list;
  - after `setServer` to another origin whose server fails → `null` (cache is for the other server);
  - `"404"` with nothing cached → `null`, and `signIn` still works.
  - `handlers.test.ts`: `{ type: "regions" }` reaches `session.regions()`.
- [ ] **Step 2: Run** `pnpm --filter <extension package> test -- session handlers` — FAIL.
- [ ] **Step 3: Implement** as in Interfaces.
- [ ] **Step 4: Run** the extension suite — PASS.
- [ ] **Step 5: Commit** `feat(extension): fetch and cache the region list`.

### Task 7: Extension popup: region dropdown and region name

**Files:**
- Create: `apps/extension/entrypoints/popup/components/RegionSelect.tsx`
- Modify: `apps/extension/entrypoints/popup/screens/SignIn.tsx`, `Unlock.tsx`, `Settings.tsx`
- Create: `apps/extension/entrypoints/popup/useRegions.ts`
- Test: `SignIn.test.tsx`, `Unlock.test.tsx`, `Settings.test.tsx`

**Interfaces:**
- Consumes: request `{ type: "regions" }` (Task 6); existing `setServer` request and `browser.permissions.request`.
- Produces: `useRegions(server: string): RegionsInfo | null` — sends `regions` on mount and whenever `server` changes, ignores a stale answer, `null` on error; `currentRegion(info, server): Region | null` = the region whose `origin === server`.
- `RegionSelect({ state })`: renders nothing unless the list has two or more regions and `currentRegion` is found (so a self-hosted server that is not in its own list shows nothing). `<label htmlFor="si-region">Region</label>` + `<select id="si-region">`. On change: first `await browser.permissions.request({ origins: [`${origin}/*`] })` (first await in the handler: user gesture); refused → reset the select to the current region and show `The browser did not give the extension access to that address.` as a `role="alert"`; granted → `send({ type: "setServer", origin })`; a rejected `send` shows the error the same way and resets.

- [ ] **Step 1: Write failing tests** (mocked `send` answering `regions` with a two-region list whose `eu` origin is `DEFAULT_SERVER`):
  - SignIn shows `Region` with `EU` selected; picking `USA` requests permission for `https://usa.vault.example.test/*` and then sends `setServer` with that origin.
  - Refused permission → no `setServer`, the alert shows, the select shows `EU` again.
  - `regions` answer `null` → no `Region` control; also none when the state's server is `http://localhost:5173` and not in the list.
  - Unlock shows `Region: EU` and no select. Settings shows `Region: EU` next to the server address.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**: `RegionSelect` above the form on SignIn (hidden while `totpRequired`); on Unlock and Settings a `<p className="hint">Region: {name}</p>` when `currentRegion` is found and the list has two or more regions. Keep "Advanced → Server address" unchanged.
- [ ] **Step 4: Run** the extension suite and its type check — PASS.
- [ ] **Step 5: Commit** `feat(extension): region dropdown on sign-in`.

### Task 8: End-to-end test and deploy docs

**Files:**
- Create: `e2e/tests/regions.spec.ts`
- Modify: `docs/deploy.md`, `apps/extension/README.md`

- [ ] **Step 1: Write the e2e test**: `page.route("**/api/regions", …)` answers two regions whose first origin is the test base URL and second `https://usa.vault.example.test`, `current` the first. On `/login` the `Region` select shows the first name. Intercept the navigation to `https://usa.vault.example.test/**` with another `page.route` that fulfils a stub page, pick the second region, and expect the page URL to be `https://usa.vault.example.test/login`. (Call made in this plan: the spec suggested setting `REGIONS` on the dev stack; mocking the endpoint keeps the shared dev stack unchanged, and the server side is covered by Tasks 1–2.)
- [ ] **Step 2: Run** the e2e suite as the project does today — PASS.
- [ ] **Step 3: Docs.** `docs/deploy.md`: a "Running more than one region" section: a separate host or stack per region with its own database, its own `JWT_SECRET`, `SERVER_ENC_KEY` and `PRELOGIN_SECRET` (must differ per region), its own `APP_ORIGIN` and tunnel; the same `REGIONS` on every region and a different `REGION`; an example with `eu=EU=https://vault.gekophetweb.nl,usa=USA=https://usa.vault.gekophetweb.nl`; restart every region after changing `REGIONS`. `apps/extension/README.md`: one paragraph on the region dropdown, next to the "Advanced" server note.
- [ ] **Step 4: Commit** `test(e2e): region switch; docs: running more regions`.
