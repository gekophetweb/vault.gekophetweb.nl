# Team IP Restrictions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Team admins set an allowlist of IPs/CIDR ranges; confirmed members (admins included) outside it are refused every team action.

**Architecture:** A pure matcher (`ip-allowlist.ts`, Node `net.BlockList`) plus a `teams.ip_allowlist` column. The single
membership check `teamAccess` gains a required `ip` argument and throws `IpRestricted` for a confirmed member outside a
non-empty list; route `onError` handlers turn that into `403 ip_restricted`. `myTeams` withholds the sealed team key of a
blocked team and flags it. Two admin endpoints read/write the list; the web Team settings page gets an "Allowed networks" block.

**Tech Stack:** Hono, drizzle-orm/Postgres, zod (`@vault/api-client`), vitest, React (apps/web).

**Spec:** `docs/superpowers/specs/2026-12-20-team-ip-restrictions-design.md`

## Global Constraints

- Empty list = no restriction. Max 100 entries. Entries stored normalized as CIDR (`1.2.3.4` → `1.2.3.4/32`, IPv6 → `/128`).
- Client IP only via existing `clientIp(c)` (apps/server/src/audit.ts). Unknown IP + non-empty list = blocked.
- Blocked confirmed member: `403 { code: "ip_restricted", message: "This team can only be used from approved networks" }`.
  Non-members / unconfirmed: unchanged 404.
- Admins are blocked like everyone else. Saving a list that does not contain the caller's current IP: `400 would_lock_out`.
- Audit event name: `team_ip_allowlist_changed`; web label "Allowed networks changed".
- No new npm dependencies.

## Review Focus

- IPv4-mapped IPv6 client address (`::ffff:203.0.113.7`) must match an IPv4 rule `203.0.113.0/24` → Task 1 test.
- Entry with host bits set (`10.1.2.3/8`) — accept and normalize to `10.0.0.0/8` → Task 1 test.
- A member blocked mid-session still sees the team in their list with its existing key held on device (client must not
  flag "untrusted key" when `wrappedTeamKey` is null) → Task 4 keeps `keyVersion`; Task 6 test.
- Request without any IP header in tests/dev with a non-empty list → 403, not crash → Task 3 test.
- Vault writes naming a team (`PUT /api/vault/items/:id` with `teamId`) are blocked too, not only `/api/teams/*` → Task 3 test.

---

### Task 1: IP allowlist matcher

**Files:**
- Create: `apps/server/src/teams/ip-allowlist.ts`
- Test: `apps/server/test/ip-allowlist.test.ts`

**Interfaces:**
- Produces: `normalizeEntry(raw: string): string | null` (null = invalid), `ipAllowed(list: readonly string[], ip: string | undefined): boolean`, `MAX_IP_ENTRIES = 100`.

- [ ] **Step 1: Write failing tests**
  - `normalizeEntry("203.0.113.7") === "203.0.113.7/32"`, `normalizeEntry(" 10.1.2.3/8 ") === "10.0.0.0/8"`,
    `normalizeEntry("2001:db8::1") === "2001:db8::1/128"`, `normalizeEntry("2001:db8::/32") === "2001:db8::/32"`;
    null for `"nope"`, `"10.0.0.0/33"`, `"2001:db8::/129"`, `""`.
  - `ipAllowed([], undefined) === true`; `ipAllowed(["10.0.0.0/8"], "10.9.9.9") === true`; `... "11.0.0.1") === false`;
    `ipAllowed(["203.0.113.0/24"], "::ffff:203.0.113.7") === true`; `ipAllowed(["2001:db8::/32"], "2001:db8:1::5") === true`;
    `ipAllowed(["10.0.0.0/8"], undefined) === false`.
- [ ] **Step 2:** `pnpm --filter @vault/server test ip-allowlist` → FAIL (module missing).
- [ ] **Step 3: Implement** with `net.isIP` + `net.BlockList.addSubnet`; strip `::ffff:` prefix of mapped IPv4 before matching; zero host bits when normalizing (IPv6 via `net.SocketAddress`-free manual bigint masking is fine).
- [ ] **Step 4:** same command → PASS.
- [ ] **Step 5: Commit** `feat(server): IP allowlist matcher`.

### Task 2: Column + enforcement in `teamAccess`

**Files:**
- Modify: `apps/server/src/db/schema.ts` (`teams.ipAllowlist: text("ip_allowlist").array().notNull().default(sql\`'{}'::text[]\`)`)
- Create: migration via `pnpm --filter @vault/server exec drizzle-kit generate` (→ `drizzle/0025_*.sql`)
- Modify: `apps/server/src/teams/access.ts`, `apps/server/src/vault/space.ts`, every `teamAccess(`/`openSpace(` caller in
  `teams/routes.ts`, `teams/members.ts`, `teams/rotate.ts`, `vault/routes.ts`; `onError` in `teams/routes.ts` and `vault/routes.ts`
- Test: `apps/server/test/team-ip.test.ts`

**Interfaces:**
- Consumes: `ipAllowed` (Task 1).
- Produces: `teamAccess(tx, userId, teamId, ip: string | undefined): Promise<TeamAccess | null>` — throws `IpRestricted`
  (exported class from `access.ts`) for a confirmed member when `!ipAllowed(team.ipAllowlist, ip)`.
  `openSpace(tx, userId, teamId, ip)`. `ipRestrictedResponse(c)` helper in `http.ts` returning the 403 from Global Constraints.

- [ ] **Step 1: Write failing tests** (set the list directly in the DB via `s.db.orm.update(teams)`; requests carry `{ "cf-connecting-ip": … }`):
  - `blocks a member outside the list on team sync` — list `["10.0.0.0/8"]`, member from `203.0.113.9` → `GET /api/teams/:id/sync` 403 `ip_restricted`; from `10.1.1.1` → 200.
  - `blocks the admin too` — same for the admin on `GET /api/teams/:id/members`.
  - `blocks vault writes to the team` — `PUT /api/vault/items/:id` with `teamId` from outside → 403.
  - `outsiders still get 404` — non-member from outside → 404.
  - `no IP is blocked` — no header, non-empty list → 403.
  - `empty list allows all` — 200 from any IP.
- [ ] **Step 2:** `pnpm --filter @vault/server test team-ip` → FAIL.
- [ ] **Step 3: Implement**: select `teams.ipAllowlist` in `teamAccess`'s query; throw after the membership row is found.
  Add the `ip` param everywhere (`clientIp(c)`); TypeScript finds every caller. Map `IpRestricted` in both `onError`s (and
  any local `try/catch` that wraps transactions, e.g. `inTx`/`Stop` handling) to `ipRestrictedResponse(c)`.
- [ ] **Step 4:** `pnpm --filter @vault/server test` and `pnpm --filter @vault/server typecheck` → all PASS (existing tests send no IP and lists are empty, so unchanged).
- [ ] **Step 5: Commit** `feat(server): enforce team IP allowlist`.

### Task 3: Team list flags blocked teams

**Files:**
- Modify: `packages/api-client/src/schemas.ts` (`TeamDto.ipRestricted: z.boolean().optional()`)
- Modify: `apps/server/src/teams/routes.ts` (`dtoColumns` + `toDto(r, ip)` + `myTeams(q, userId, ip)`), `apps/server/src/vault/routes.ts` (personal sync passes `clientIp(c)`)
- Test: `apps/server/test/team-ip.test.ts`

**Interfaces:**
- Produces: `myTeams(q, userId, ip: string | undefined)`. For a confirmed member blocked by the list: `wrappedTeamKey: null`, `ipRestricted: true`; all other fields as today (keyVersion kept so clients don't treat it as a rollback). Field absent when not blocked.

- [ ] **Step 1: Write failing test** `team list withholds the key outside the list` — `GET /api/teams` from outside: entry has `ipRestricted: true`, `wrappedTeamKey: null`, `keyVersion: 1`; from inside: no `ipRestricted`, key present. Same check on `GET /api/vault/sync` `teams`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run server tests → PASS.
- [ ] **Step 5: Commit** `feat(server): flag IP-restricted teams in the team list`.

### Task 4: Allowlist endpoints

**Files:**
- Modify: `packages/api-client/src/schemas.ts` (`TeamIpAllowlistResponse = { entries: string[], yourIp: string | null }`, `SetTeamIpAllowlistRequest = { entries: string[] (max 100, each ≤ 64 chars) }`), `packages/api-client/src/client.ts` (`teamIpAllowlist(id)`, `setTeamIpAllowlist(id, b)`)
- Modify: `apps/server/src/teams/routes.ts` (`GET`/`PUT /:id/ip-allowlist`), `apps/server/src/audit.ts` (event union)
- Test: `apps/server/test/team-ip.test.ts`

**Interfaces:**
- Consumes: `normalizeEntry`, `ipAllowed`, `MAX_IP_ENTRIES` (Task 1); `teamAccess` with ip (Task 2).
- Produces: client methods above. PUT returns the normalized `TeamIpAllowlistResponse`; dedupes entries.

- [ ] **Step 1: Write failing tests**:
  - member (non-admin) GET/PUT → 404.
  - PUT `["nope"]` → 400 `validation` naming the entry.
  - PUT `["10.0.0.0/8"]` from `203.0.113.9` → 400 `would_lock_out`; with no IP header → 400 `would_lock_out`.
  - PUT `["203.0.113.9", "10.1.2.3/8"]` from `203.0.113.9` → 200 `{ entries: ["203.0.113.9/32","10.0.0.0/8"], yourIp: "203.0.113.9" }`; team audit has `team_ip_allowlist_changed`.
  - PUT `[]` → 200, restriction off.
  - 101 entries → 400.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement (admin check via `teamAccess`, write + `auditIn` in one transaction; rate-limit with the existing `renames` limiter pattern). **Step 4:** run → PASS.
- [ ] **Step 5: Commit** `feat(server): team IP allowlist endpoints`.

### Task 5: Client view + web UI

**Files:**
- Modify: `packages/vault-client/src/account.ts` (`TeamView.ipRestricted: boolean` from `s.dto.ipRestricted ?? false`)
- Modify: `apps/web/src/routes/team-settings.tsx` (new `IpAllowlistBlock` for admins; notice for everyone when `team.ipRestricted`; audit label), `apps/web/src/routes/teams.tsx` (same notice on the team row)
- Test: `apps/web/src/routes/team-settings.test.tsx`

**Interfaces:**
- Consumes: `session.api.teamIpAllowlist` / `setTeamIpAllowlist` (Task 4); `TeamDto.ipRestricted` (Task 3).

UI copy (exact):
- Block title "Allowed networks"; textarea label "IP addresses and ranges, one per line"; hint "Leave empty to allow any network. Your current IP: {yourIp ?? "unknown"}"; button "Save".
- Notice: "This team can only be used from approved networks. You're not on one right now."

- [ ] **Step 1: Write failing tests**: admin sees the block with current entries and "Your current IP: 203.0.113.9"; saving calls `setTeamIpAllowlist` with trimmed non-empty lines; a `would_lock_out` error shows its message; a member doesn't see the block; a team with `ipRestricted` shows the notice.
- [ ] **Step 2:** `pnpm --filter web test team-settings` → FAIL. **Step 3:** implement, following `RenameBlock`. **Step 4:** run web + vault-client tests and `pnpm -r typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(web): allowed networks for teams`.

### Task 6: Mobile / extension check + full verification

- [ ] **Step 1:** Grep mobile and extension for how a team's `lastError`/sync error is shown; confirm the server's `ip_restricted` message reaches the user (plainServerMessage). If a team row shows nothing, add the same notice text using `TeamView.ipRestricted`.
- [ ] **Step 2:** Test `held key stays trusted` in `packages/vault-client` — offering a DTO with same `keyVersion` and `wrappedTeamKey: null` leaves `lastError` null.
- [ ] **Step 3:** `pnpm -r test` and `pnpm -r typecheck` and `pnpm lint` → all PASS.
- [ ] **Step 4: Commit** any fixes `feat(mobile,extension): show IP-restricted teams`.
