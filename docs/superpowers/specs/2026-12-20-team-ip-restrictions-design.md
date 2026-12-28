# Team IP restrictions — design

## Intent

Team admins can limit where a team can be used: a list of allowed IP addresses and CIDR ranges (IPv4 and IPv6).
Requests from anywhere else are refused for every member, admins included. Goal: keep team data on approved
(office/company) networks.

## Goals / non-goals

- Goal: per-team allowlist; empty list = no restriction.
- Goal: enforced server-side on every team action (sync, writes, members, audit, key changes, key handout).
- Goal: clear error in clients, not a fake "team gone".
- Non-goal: revoking data already on a device. The vault is end-to-end encrypted; a device that synced before keeps
  what it has. Removing someone + key change stays the answer for that.
- Non-goal: restricting the personal vault or sign-in.
- Anti-goal: an admin accidentally locking the whole team out.

## Approaches

1. **Check inside the central membership check** (`teamAccess` / `openSpace`) — chosen. Every team path already
   goes through it, so one change covers all ~28 call sites, including vault writes that name a team in the body.
2. Middleware on `/api/teams/:id/*` — misses vault writes (`/api/vault/items` with `teamId`) and the team key that
   personal sync hands out (`myTeams`).
3. Cloudflare WAF rules — not per team, not admin-managed in the app.

## Design

- **Storage:** `teams.ip_allowlist text[] not null default '{}'` (normalized CIDRs; a single address stored as /32 or
  /128). Max 100 entries. New migration.
- **Matching:** Node `net.BlockList` (`addSubnet`), one per family, IPv4-mapped IPv6 normalized. In a shared one `::/0` also let all of IPv4 in, as Node reads IPv4 as mapped IPv6 there (security review 2026-12-23). Client IP from existing `clientIp()`
  (Cloudflare header). No IP known + non-empty list = blocked.
- **Enforcement:** `teamAccess` / `openSpace` take the client IP; a confirmed member outside the list gets a distinct
  result → `403 { code: "ip_restricted" }`. Non-members still get 404 (existence not revealed — the 403 is only shown
  to confirmed members).
- **Personal sync / team list (`myTeams`):** team still listed, but for a blocked team the `wrappedTeamKey` is
  withheld and a flag `ipRestricted: true` is set. (Builder's call: name, notes and roster are ciphertext under that
  same key, and nulling them or `keyVersion` makes clients treat the entry as a key rollback, so they stay.)
- **API:** `GET /api/teams/:id/ip-allowlist` (admin; returns list + caller's current IP) and
  `PUT /api/teams/:id/ip-allowlist` (admin). PUT validates every entry, rejects a list that does not contain the
  caller's current IP (`400 would_lock_out`), and writes an audit entry (`team_ip_allowlist_changed`).
- **Web UI:** "Allowed networks" block in Team settings (admins): textarea one entry per line, shows "Your current IP",
  save. Team list / team view show "This team can only be used from approved networks" when blocked.
- **Mobile / extension:** show the same message for an `ipRestricted` team instead of erroring.

## Left to the builder

Exact wording, layout of the settings block, error mapping in vault-client.

## Addition 2026-12-22: host names and comments

- An entry may be a full host name, and any entry may end in `# comment` (max 60 characters). Stored in the same column
  as `value # comment`: no migration. An older server skips such an entry, so it lets fewer people in, never more.
- Comments are plaintext on the server, like the addresses; the settings say so. The activity log leaves them out.
- Host names (max 10 per team) are looked up over DNS only when no range matches, and kept for a minute. "No such name"
  counts at once; without an answer the last addresses stay good for an hour. A lookup takes at most 2 seconds and at
  most 6 requests wait at once, 3 for one list, as each holds a database connection. A request waits once for all names
  on the list (security review 2026-12-23: single lookups were counted, so a list of five names was never fully
  checked). Saving a list waits for every new name. When memory is full, names without an answer go first. *Residual:*
  with every place taken, a name not looked up before counts as "no address" for that request.
- A name with more than 64 addresses of one family counts as having none (`MAX_HOST_ADDRESSES`), and a name nobody asked for
  in an hour is forgotten (security audit 2026-12-27: thousands of addresses for each of many names stalled the server).
- A name without a dot is refused: it would find other containers on the Docker network.
- Accepted risk: whoever controls the name's DNS decides which network gets in. They still need an account in the team.
