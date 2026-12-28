/**
 * In-memory stand-in for the vault routes of apps/server (src/vault/routes.ts), for one user.
 * It follows the same rules, in the same order:
 * - body validation, then the payload/name size check, then conflict detection;
 * - a per-user revision counter that only committed writes bump;
 * - 409 with `current`, also when current is soft-deleted;
 * - 404 for an unknown id with a non-null base, and for another user's id;
 * - item/folder count limits and a per-user total quota;
 * - `field` on folderId / parentId validation errors;
 * - idempotent deletes and restores, and folder deletes that move children up;
 * - unpurged tombstones in full syncs, and `reset: true` when `since` is below the purge mark,
 *   ahead of the server, or sent under another sync epoch (a restored backup).
 * Server verdicts are thrown as ApiErrors with `serverBody: true`, like the real client does.
 *
 * With `teamId` set it stands in for that team's space instead (the same routes with a team
 * target): `teamSync` answers, every write must name the team (else 404), and a put whose
 * `keyVersion` is not `keyVersion` answers 409, with `current` for an existing id and without it
 * for a new one, checked after the base revision like the server does.
 */
import {
  ApiError,
  MAX_NAME_CHARS,
  MAX_PAYLOAD_CHARS,
  PutFolderRequest,
  PutItemRequest,
  type FolderDto,
  type ItemDto,
  type TeamDto,
  type TeamMemberStatus,
  type TeamChangeSigner,
  type TeamRole,
  type UserKeysDto,
} from "@vault/api-client";
import { verifyTeamChange } from "@vault/core";
import type { AccountApi, KeyRotationApi, VaultApi } from "../src/index.js";
import { SpaceListSync } from "../src/space-list-sync.js";

/*
 * Device vouching in tests (fresh-device rollback design). Most tests open "new devices" freely and aren't about
 * vouching: unless a test file turns it off, a device that hasn't decided yet counts as vouched on its first list, as
 * if another device had answered at once. test/fresh-device-rollback.test.ts turns it off and tests the real thing.
 */
let autoVouch = true;
/** Whether new devices count as vouched at once (default true; per test file, as vitest isolates files). */
export function autoVouchNewDevices(on: boolean): void {
  autoVouch = on;
}
const realReceive = SpaceListSync.prototype.receive;
SpaceListSync.prototype.receive = function (this: SpaceListSync, ...args: Parameters<SpaceListSync["receive"]>) {
  if (autoVouch && this.vouchState() === "unknown" && args[2]?.witnessedAll !== undefined) this.vouchSelf();
  return realReceive.apply(this, args);
};

type PutItemBody = Parameters<VaultApi["putItem"]>[1];
type PutFolderBody = Parameters<VaultApi["putFolder"]>[1];
type SyncResult = Awaited<ReturnType<VaultApi["sync"]>>;
type SpaceBody = { teamId?: string; keyVersion?: number };


const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

type State = {
  revision: number;
  purgedRevision: number;
  items: [string, ItemDto][];
  folders: [string, FolderDto][];
};

export class FakeApi implements VaultApi {
  /** The team this fake is the space of; null for the personal vault. */
  teamId: string | null = null;
  /** The team's current key version (team mode). */
  keyVersion = 1;
  /** The space each write named (`teamId` and, for puts, `keyVersion`), in call order. */
  readonly writeSpaces: { call: string; teamId: string | null; keyVersion: number | null }[] = [];
  /** The `since` of every sync / teamSync call, in order. */
  readonly syncSince: (number | undefined)[] = [];
  revision = 0;
  purgedRevision = 0;
  /** The sync epoch; `restore` changes it, like the UPDATE deploy.md runs after pg_restore. */
  epoch = "epoch-0";
  private epochs = 0;
  readonly itemRows = new Map<string, ItemDto>();
  readonly folderRows = new Map<string, FolderDto>();
  /** Ids that belong to another user: invisible here, and a create over them is a 404. */
  readonly foreignIds = new Set<string>();

  /** When true an id whose row was purged can't be used again (409 without `current`), like servers since the thirteenth round. */
  remembersPurged = false;
  private readonly purgedIds = new Set<string>();

  /** Every call made, in order, as "method id?" strings. */
  readonly calls: string[] = [];
  /** When true a team's 409 doesn't name the key version, like servers from before the fourth review. */
  silentOnKey = false;
  /** When true every call throws a network error. */
  offline = false;
  /** When set, calls succeed until this many more have been made, then the api goes offline. */
  failAfter: number | null = null;
  /** When true every call throws `unauthorized`. */
  unauthorized = false;
  /** When true every call fails like a proxy error page: `validation`, 502, no server body. */
  badGateway = false;
  /** When true every write (not sync) fails with the server's own `internal` 500. */
  writesFail = false;
  /** When > 0, that many writes commit but their response is lost (thrown as `network`). */
  loseResponses = 0;
  /** Cap on the sum of payloadEnc + wrappedItemKey over all items (the server's QUOTA_CHARS). */
  quotaChars = Number.POSITIVE_INFINITY;
  maxItems = 10_000;
  maxFolders = 2_000;
  /** Awaited inside sync() after its answer is computed, before it returns (to interleave writes). */
  syncGate: (() => Promise<void>) | null = null;
  /** Awaited inside every write before it is processed (to interleave writes with a push). */
  writeGate: ((call: string) => Promise<void>) | null = null;

  private tick = 0;
  private now(): string {
    return new Date(Date.UTC(2026, 0, 1) + ++this.tick * 1000).toISOString();
  }

  get syncCalls(): number {
    return this.calls.filter((c) => c === "sync" || c === "teamSync").length;
  }

  private async enter(call: string): Promise<void> {
    this.calls.push(call);
    if (this.failAfter !== null) {
      if (this.failAfter <= 0) this.offline = true;
      else this.failAfter--;
    }
    if (this.offline) throw new ApiError("network", "Network error");
    if (this.badGateway) throw new ApiError("validation", "Bad Gateway", 502);
    if (this.unauthorized) throw this.verdict("unauthorized", "Authentication required", 401);
    if (call !== "sync" && call !== "teamSync") {
      if (this.writeGate) await this.writeGate(call);
      if (this.writesFail) throw this.verdict("internal", "Internal error", 500);
    }
  }

  /** A write's outcome; a lost response still commits, the client just never hears about it. */
  private reply<T>(dto: T): T {
    if (this.loseResponses > 0) {
      this.loseResponses--;
      throw new ApiError("network", "Network error");
    }
    return clone(dto);
  }

  private verdict(code: ApiError["code"], message: string, status: number, extra: object = {}): ApiError {
    return new ApiError(code, message, status, { code, message, ...extra }, true);
  }
  private notFound(): never {
    throw this.verdict("not_found", "Not found", 404);
  }
  private invalid(message: string, field?: "folderId" | "parentId"): never {
    throw this.verdict("validation", message, 400, field ? { field } : {});
  }
  private conflict(current: ItemDto | FolderDto): never {
    throw this.verdict("conflict", "The server has a different version", 409, { current: clone(current), ...this.keySaid() });
  }
  /** A 409 without `current` (the server's answer to a stale keyVersion on a new id). */
  private conflictNoCurrent(): never {
    throw this.verdict("conflict", "The server has a different version", 409, this.keySaid());
  }
  /** A team's 409 names its current key version (servers from before the fourth review don't). */
  private keySaid(): { keyVersion?: number } {
    return this.teamId === null || this.silentOnKey ? {} : { keyVersion: this.keyVersion };
  }
  /** Records the space a write named; a write naming another space sees nothing here (404). */
  private space(call: string, b: SpaceBody | undefined): void {
    this.writeSpaces.push({ call, teamId: b?.teamId ?? null, keyVersion: b?.keyVersion ?? null });
    if ((b?.teamId ?? null) !== this.teamId) this.notFound();
  }
  private staleKey(b: SpaceBody): boolean {
    return this.teamId !== null && b.keyVersion !== this.keyVersion;
  }
  private liveFolder(id: string): boolean {
    const f = this.folderRows.get(id);
    return !!f && f.deletedAt === null;
  }

  // ---- test helpers (not part of the api) ----

  /** Inserts a row as the server would have stored it (bumps the revision). */
  seedItem(row: Omit<ItemDto, "revision" | "updatedAt">): ItemDto {
    const dto: ItemDto = { ...row, revision: ++this.revision, updatedAt: this.now() };
    this.itemRows.set(dto.id, dto);
    return clone(dto);
  }

  /** Hard-deletes a row, like the 30-day trash purge, and raises the purge mark. */
  purge(id: string): void {
    const row = this.itemRows.get(id) ?? this.folderRows.get(id);
    if (!row) throw new Error("purge: unknown id " + id);
    if (this.itemRows.delete(id)) this.purgedIds.add(id);
    this.folderRows.delete(id);
    this.purgedRevision = Math.max(this.purgedRevision, row.revision);
  }

  /**
   * A team key rotation (team mode): the key version goes up and every given row is replaced by
   * its re-encrypted copy, all at one new revision (like POST /api/teams/:id/rotate).
   */
  rotate(
    keyVersion: number,
    rows: {
      items?: { id: string; wrappedItemKey: string; payloadEnc: string }[];
      folders?: { id: string; nameEnc: string }[];
    },
  ): void {
    this.keyVersion = keyVersion;
    const rev = ++this.revision;
    const now = this.now();
    for (const r of rows.items ?? []) {
      const cur = this.itemRows.get(r.id);
      if (!cur) throw new Error("rotate: unknown item " + r.id);
      this.itemRows.set(r.id, { ...cur, ...r, revision: rev, updatedAt: now });
    }
    for (const r of rows.folders ?? []) {
      const cur = this.folderRows.get(r.id);
      if (!cur) throw new Error("rotate: unknown folder " + r.id);
      this.folderRows.set(r.id, { ...cur, ...r, revision: rev, updatedAt: now });
    }
  }

  /** The whole server state, for `restore` (a database backup). */
  backup(): State {
    return clone({
      revision: this.revision,
      purgedRevision: this.purgedRevision,
      items: [...this.itemRows],
      folders: [...this.folderRows],
    });
  }

  /** Rolls the server back to a backup (its revision goes back too) and starts a new sync epoch. */
  restore(s: State, o: { newEpoch?: boolean } = {}): void {
    if (o.newEpoch !== false) this.epoch = `epoch-${++this.epochs}`;
    const c = clone(s);
    this.revision = c.revision;
    this.purgedRevision = c.purgedRevision;
    this.itemRows.clear();
    this.folderRows.clear();
    for (const [k, v] of c.items) this.itemRows.set(k, v);
    for (const [k, v] of c.folders) this.folderRows.set(k, v);
  }

  // ---- api ----

  async sync(since?: number, epoch?: string): Promise<SyncResult> {
    await this.enter("sync");
    return this.answerSync(since, epoch);
  }

  async teamSync(teamId: string, since?: number, epoch?: string): Promise<SyncResult> {
    await this.enter("teamSync");
    if (teamId !== this.teamId) this.notFound();
    return this.answerSync(since, epoch);
  }

  private async answerSync(since: number | undefined, epoch: string | undefined): Promise<SyncResult> {
    this.syncSince.push(since);
    const sameEpoch = epoch === undefined || epoch === this.epoch;
    const base =
      since !== undefined && sameEpoch && since >= this.purgedRevision && since <= this.revision ? since : null;
    const pick = <T extends { revision: number }>(rows: Iterable<T>) =>
      [...rows]
        .filter((r) => base === null || r.revision > base)
        .sort((a, b) => a.revision - b.revision)
        .map(clone);
    const out: SyncResult = {
      revision: this.revision,
      epoch: this.epoch,
      reset: since !== undefined && base === null,
      ...this.keySaid(),
      folders: pick(this.folderRows.values()),
      items: pick(this.itemRows.values()),
    };
    if (this.syncGate) await this.syncGate();
    return out;
  }

  async putItem(id: string, body: PutItemBody): Promise<ItemDto> {
    await this.enter("putItem " + id);
    const parsed = PutItemRequest.safeParse(body);
    if (!parsed.success) this.invalid("Invalid request: body");
    const b = parsed.data;
    if (b.payloadEnc.length > MAX_PAYLOAD_CHARS) this.invalid("Invalid request: payloadEnc");
    this.space("putItem " + id, b);
    const cur = this.itemRows.get(id);
    if (cur) {
      if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
      if (this.staleKey(b)) this.conflict(cur);
    } else {
      if (b.baseRevision !== null) this.notFound();
      if (this.foreignIds.has(id)) this.notFound();
      if (this.staleKey(b) || (this.remembersPurged && this.purgedIds.has(id))) this.conflictNoCurrent();
      if (this.itemRows.size >= this.maxItems) this.invalid("Item limit reached");
    }
    let used = 0;
    for (const it of this.itemRows.values()) used += it.payloadEnc.length + it.wrappedItemKey.length;
    const after =
      used -
      (cur ? cur.payloadEnc.length + cur.wrappedItemKey.length : 0) +
      b.payloadEnc.length +
      b.wrappedItemKey.length;
    if (after > this.quotaChars) this.invalid("Invalid request: quota exceeded");
    if (b.folderId !== null && !this.liveFolder(b.folderId))
      this.invalid("Invalid request: folderId", "folderId");
    const row: ItemDto = {
      id,
      folderId: b.folderId,
      wrappedItemKey: b.wrappedItemKey,
      payloadEnc: b.payloadEnc,
      revision: ++this.revision,
      updatedAt: this.now(),
      deletedAt: null,
    };
    this.itemRows.set(id, row);
    return this.reply(row);
  }

  async deleteItem(id: string, b?: SpaceBody): Promise<ItemDto> {
    await this.enter("deleteItem " + id);
    this.space("deleteItem " + id, b);
    const cur = this.itemRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt !== null) return this.reply(cur);
    const now = this.now();
    const row = { ...cur, deletedAt: now, updatedAt: now, revision: ++this.revision };
    this.itemRows.set(id, row);
    return this.reply(row);
  }

  async restoreItem(id: string, b?: SpaceBody): Promise<ItemDto> {
    await this.enter("restoreItem " + id);
    this.space("restoreItem " + id, b);
    const cur = this.itemRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt === null) return this.reply(cur);
    const folderId = cur.folderId !== null && this.liveFolder(cur.folderId) ? cur.folderId : null;
    const row = { ...cur, deletedAt: null, folderId, updatedAt: this.now(), revision: ++this.revision };
    this.itemRows.set(id, row);
    return this.reply(row);
  }

  async putFolder(id: string, body: PutFolderBody): Promise<FolderDto> {
    await this.enter("putFolder " + id);
    const parsed = PutFolderRequest.safeParse(body);
    if (!parsed.success) this.invalid("Invalid request: body");
    const b = parsed.data;
    if (b.nameEnc.length > MAX_NAME_CHARS) this.invalid("Invalid request: nameEnc");
    this.space("putFolder " + id, b);
    const cur = this.folderRows.get(id);
    if (cur) {
      if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
      if (this.staleKey(b)) this.conflict(cur);
    } else {
      if (b.baseRevision !== null) this.notFound();
      if (this.foreignIds.has(id)) this.notFound();
      if (this.staleKey(b)) this.conflictNoCurrent();
      if (this.folderRows.size >= this.maxFolders) this.invalid("Folder limit reached");
    }
    if (b.parentId !== null) {
      if (!this.liveFolder(b.parentId)) this.invalid("Invalid request: parentId", "parentId");
      for (let p: string | null = b.parentId; p !== null; p = this.folderRows.get(p)?.parentId ?? null)
        if (p === id) this.invalid("Invalid request: parentId", "parentId");
    }
    const row: FolderDto = {
      id,
      parentId: b.parentId,
      nameEnc: b.nameEnc,
      revision: ++this.revision,
      updatedAt: this.now(),
      deletedAt: null,
    };
    this.folderRows.set(id, row);
    return this.reply(row);
  }

  async deleteFolder(id: string, b?: SpaceBody): Promise<FolderDto> {
    await this.enter("deleteFolder " + id);
    this.space("deleteFolder " + id, b);
    const cur = this.folderRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt !== null) return this.reply(cur);
    const rev = ++this.revision;
    const now = this.now();
    for (const [k, it] of this.itemRows)
      if (it.folderId === id && it.deletedAt === null)
        this.itemRows.set(k, { ...it, folderId: cur.parentId, revision: rev, updatedAt: now });
    for (const [k, f] of this.folderRows)
      if (f.parentId === id && f.deletedAt === null)
        this.folderRows.set(k, { ...f, parentId: cur.parentId, revision: rev, updatedAt: now });
    const row = { ...cur, deletedAt: now, updatedAt: now, revision: rev };
    this.folderRows.set(id, row);
    return this.reply(row);
  }

  async restoreFolder(id: string, b?: SpaceBody): Promise<FolderDto> {
    await this.enter("restoreFolder " + id);
    this.space("restoreFolder " + id, b);
    const cur = this.folderRows.get(id);
    if (!cur) this.notFound();
    if (cur.deletedAt === null) return this.reply(cur);
    const parentId = cur.parentId !== null && this.liveFolder(cur.parentId) ? cur.parentId : null;
    const row = { ...cur, deletedAt: null, parentId, updatedAt: this.now(), revision: ++this.revision };
    this.folderRows.set(id, row);
    return this.reply(row);
  }
}

// ---- the whole server: users, their personal spaces and teams ----

type Member = {
  role: TeamRole;
  status: TeamMemberStatus;
  /** An admin stopped their access (a removal under way). */
  suspended?: boolean;
  wrappedTeamKey: string | null;
};

/** One team on the FakeServer: its metadata, members and space (a FakeApi in team mode). */
export type FakeTeam = {
  id: string;
  nameEnc: string;
  rotationPending: boolean;
  /** Test switch: requests come from outside the team IP allowlist (no sealed key, `ipRestricted`). */
  ipRestricted?: boolean;
  /** Test switch: this team's notes are over their share of the sync limits (`notesLeftOut`). */
  notesLeftOut?: boolean;
  notesEnc: string | null;
  /** The roster ciphertext as the clients last wrote it (null: none). */
  rosterEnc: string | null;
  /** The `seq` of the newest signed roster (null: the team has none). */
  rosterSeq: number | null;
  /** Every signed roster, oldest first (`team_rosters`). */
  rosters: { seq: number; keyVersion: number; rosterEnc: string; by?: string }[];
  /** Accepted member -> the admin who last fetched their public key (who `confirmingAdmin` names). */
  confirmingAdmins: Map<string, string>;
  /** Accepted member -> the `seq` of the list that admin's code is tied to. */
  confirmingLists: Map<string, number>;
  /** The key chain: link per key version (written by rotations). */
  keyLinks: Map<number, string>;
  pendingRemovals: { email: string; userId?: string; at: string }[];
  members: Map<string, Member>;
  space: FakeApi;
};

type FakeUser = {
  email: string;
  keys: UserKeysDto | null;
  /** Devices of one user share this personal space. */
  personal: FakeApi;
  /** Items that moved out of the personal space into a team, at the personal revision of the move. */
  moves: { id: string; revision: number }[];
  /** The encrypted space list (null: none yet). */
  spaceList: { enc: string; revision: number } | null;
  /** The lists it replaced, oldest first (all kept: which ones the server drops is tested there). */
  spaceLists: { enc: string; revision: number; replacedAt: string }[];
  /** One higher with every account-key rotation; a personal write must name the current one. */
  accountKeyVersion: number;
  /** The password salt (prelogin). */
  salt: string;
};

/**
 * In-memory stand-in for the account, sync and team routes of apps/server, for several users.
 * `client(userId)` is what that user's api client would be. Each user's personal space and each
 * team's space are FakeApi instances, so the vault rules are the ones above. Team rules follow
 * apps/server/src/teams: access needs a confirmed membership (else 404), admin routes answer a
 * member 404, a write naming an old key version 409s, removing a confirmed member marks the team
 * rotation pending, and a rotation must be built from the current revision and cover exactly the
 * confirmed members and every row (else 409). Like the server it stores the roster ciphertext
 * (create, confirm with a compare-and-swap on `baseRosterEnc`, rotate) and the key chain links
 * (`teamKeyLinks`), and hides keyVersion, rotationPending and memberCount from accepted members.
 * A confirm, role change or rotation with `rosterSeq` appends a signed list (`rosters`, `teamRosters`) under a
 * `seq` compare-and-swap (instead of the `baseRosterEnc` one); a rotation's `removeUserIds` go in the same
 * request (all or nothing; members of any status; one who isn't a member (left already) is skipped, as on the server; the caller among them is a
 * 400). With `requireSignedRosters` (on by default), an admin's DELETE of a confirmed member of a team with a
 * signed list is a 426, as in apps/server/src/teams/members.ts; other removals stay plain. Fetching a member's public key records the admin `confirmingAdmin` names to them.
 * Each user's encrypted space list is returned on every personal sync; its PUT is a compare-and-swap
 * on the revision (409 with `current`), as in apps/server/src/account/routes.ts.
 * Tests play a hostile server by editing its state directly (or `memberKeyOverride`).
 */
export class FakeServer {
  readonly users = new Map<string, FakeUser>();
  readonly teams = new Map<string, FakeTeam>();
  readonly invites: { id: string; teamId: string; email: string; expiresAt: string }[] = [];
  /** Every call, as "userId method" strings. */
  readonly calls: string[] = [];
  /** Awaited inside rotateTeam before its checks (to land an edit between sync and rotate). */
  rotateGate: ((teamId: string) => Promise<void>) | null = null;
  /** When > 0, that many rotateTeam calls answer 409 whatever their body. */
  failRotations = 0;
  /** A hostile server: the public key the admin members view lists for a user, instead of theirs. */
  readonly memberKeyOverride = new Map<string, string>();
  /** False: a server from before the admin's code named a list. */
  passesListOn = true;
  /** A hostile server: the signing key (and keySig) served for a user, instead of theirs (public-key, confirming-admin and admin members view). */
  readonly signKeyOverride = new Map<string, { signPublicKey: string; keySig?: string }>();
  /** A hostile server: users left out of the admin members view. */
  readonly hideFromMembers = new Set<string>();
  /** A hostile server: the wrappedTeamKey a rotate answer hands back, instead of the stored one. */
  rotateResponseKey: string | null = null;
  /** False: an older server, without the space list (not in the sync answer, its PUT is a 404). */
  spaceLists = true;
  /** REQUIRE_SIGNED_ROSTERS: removing a confirmed member of a signed team must go through a signed rotate. */
  requireSignedRosters = true;
  /** When true, every teamRosters call answers 500 (a hostile or broken server). */
  rostersFail = false;
  /** When > 0, that many putSpaceList calls fail with a network error. */
  failSpaceListPuts = 0;
  /** "none": an older server, without earlier space lists; "offline": they can't be fetched now. */
  earlierLists: "kept" | "none" | "offline" = "kept";
  /** When > 0, that many teamKeyLinks calls fail with a network error. */
  failKeyLinks = 0;
  /** Awaited inside teamKeyLinks before it answers (to land a lock while the links are fetched). */
  keyLinksGate: ((teamId: string) => Promise<void>) | null = null;
  /** Every accepted `putSignKey` body, in order. */
  readonly signKeyBodies: { userId: string; body: { signPublicKey: string; signPrivateKeyEnc: string; keySig: string } }[] = [];
  /** When > 0, that many putSignKey calls fail with a network error. */
  failSignKeyPuts = 0;
  /** Open account-key rotations by id, with the rows uploaded so far. */
  readonly keyRotations = new Map<string, { userId: string; items: Map<string, { wrappedItemKey: string; payloadEnc: string }>; folders: Map<string, string> }>();
  /** The row count of every accepted putKeyRotationRows batch, in order. */
  readonly keyRotationBatches: number[] = [];
  /** Every committed key rotation body. */
  readonly keyRotationCommits: { userId: string; body: Parameters<KeyRotationApi["commitKeyRotation"]>[1] }[] = [];
  /** Awaited inside commitKeyRotation before its checks (to land a write between the upload and the commit). */
  keyRotationGate: (() => Promise<void>) | null = null;
  /** The next commit's answer is lost: after it was applied, or before it arrived. */
  keyRotationReplyLost: "applied" | "dropped" | null = null;
  /** When true, prelogin fails with a network error. */
  preloginFails = false;
  private ids = 0;

  addUser(userId: string, email: string, keys: UserKeysDto | null = null): FakeApi {
    const personal = new FakeApi();
    this.users.set(userId, { email, keys, personal, moves: [], spaceList: null, spaceLists: [], accountKeyVersion: 1, salt: "salt-1" });
    return personal;
  }

  user(userId: string): FakeUser {
    const u = this.users.get(userId);
    if (!u) throw new Error("no user " + userId);
    return u;
  }

  team(teamId: string): FakeTeam {
    const t = this.teams.get(teamId);
    if (!t) throw new Error("no team " + teamId);
    return t;
  }

  /** Removes a member as another admin's device would (a confirmed one marks the team rotation pending). */
  removeMember(teamId: string, userId: string): void {
    const t = this.team(teamId);
    const m = t.members.get(userId);
    if (!m) throw new Error("not a member");
    t.members.delete(userId);
    t.space.revision++;
    if (m.status === "confirmed") {
      t.rotationPending = true;
      t.pendingRemovals.push({ email: this.user(userId).email, userId, at: new Date(Date.UTC(2026, 10, 27)).toISOString() });
    }
  }

  /** A confirmed member's signing key and keySig in the admin members view (`signKeyOverride` applied), when they have them. */
  private viewSignKeys(userId: string, keys: UserKeysDto | null): { signPublicKey?: string; keySig?: string } {
    const real = keys?.signPublicKey && keys.keySig ? { signPublicKey: keys.signPublicKey, keySig: keys.keySig } : {};
    return { ...real, ...this.signKeyOverride.get(userId) };
  }

  private verdict(code: ApiError["code"], message: string, status: number, extra: object = {}): ApiError {
    return new ApiError(code, message, status, { code, message, ...extra }, true);
  }
  /** As POST and DELETE /api/teams/:id/members/:userId/suspend. */
  private suspend(userId: string, teamId: string, target: string, on: boolean): void {
    const t = this.access(userId, teamId, true);
    const m = t.members.get(target);
    if (m?.status !== "confirmed") this.notFound();
    m.suspended = on;
  }
  /** Changes the answer to a rename (a hostile server). */
  renameAnswer: ((dto: TeamDto) => TeamDto) | null = null;
  /** As a server that checks who signs team changes (teams/signed-change.ts); off, an older one, which ignores signatures. */
  teamSignatures = false;
  /** The accounts whose team changes are taken signed only. */
  readonly signers = new Set<string>();
  /** Checks a team change the way the server does. */
  private async signed(userId: string, method: string, path: string, body: unknown, sign: TeamChangeSigner | undefined, always = false): Promise<boolean> {
    if (!this.teamSignatures) return false;
    const r = { method, path, accessToken: `token-${userId}`, body: body === undefined ? "" : JSON.stringify(body) };
    const signature = await sign?.(r);
    if (!signature) {
      if (always || this.signers.has(userId)) throw this.verdict("upgrade_required", "Update the app to change this team", 426);
      return false;
    }
    if (!(await verifyTeamChange(this.user(userId).keys?.signPublicKey ?? "", { userId, ...r }, signature))) throw this.verdict("signature_invalid", "Not signed", 403);
    this.signers.add(userId);
    return true;
  }
  /** Who holds a team's writes for a key change (POST …/hold-writes), until it lands. */
  readonly held = new Map<string, string>();
  /** An older server, without the suspend route. */
  noSuspend = false;
  private notFound(): never {
    throw this.verdict("not_found", "Not found", 404);
  }
  private conflict(current?: ItemDto): never {
    throw this.verdict("conflict", "Conflict", 409, current ? { current: clone(current) } : {});
  }

  private dto(t: FakeTeam, userId: string): TeamDto {
    const m = t.members.get(userId)!;
    const confirmed = m.status === "confirmed";
    return {
      id: t.id,
      nameEnc: confirmed ? t.nameEnc : null,
      role: m.role,
      status: m.status,
      keyVersion: confirmed ? t.space.keyVersion : null,
      wrappedTeamKey: confirmed && !t.ipRestricted ? m.wrappedTeamKey : null,
      rotationPending: confirmed ? t.rotationPending : null,
      memberCount: confirmed ? t.members.size : null,
      notesEnc: confirmed && m.role === "admin" && !t.notesLeftOut ? t.notesEnc : null,
      ...(confirmed && m.role === "admin" && t.notesEnc && t.notesLeftOut ? { notesLeftOut: true } : {}),
      rosterEnc: confirmed ? t.rosterEnc : null,
      ...(confirmed && t.rosterSeq !== null ? { rosterSeq: t.rosterSeq } : {}),
      ...(confirmed && t.ipRestricted ? { ipRestricted: true } : {}),
    };
  }

  private myTeams(userId: string): TeamDto[] {
    return [...this.teams.values()].filter((t) => t.members.has(userId) && !t.members.get(userId)!.suspended).map((t) => this.dto(t, userId));
  }

  /** The team, if `userId` is a confirmed member (an admin, with `admin`); else 404. */
  private access(userId: string, teamId: string, admin = false): FakeTeam {
    const t = this.teams.get(teamId);
    const m = t?.members.get(userId);
    if (!t || !m || m.status !== "confirmed" || m.suspended || (admin && m.role !== "admin")) this.notFound();
    return t;
  }

  /** The space a vault write names: a team (confirmed members only) or the personal one. */
  private spaceOf(userId: string, teamId: string | undefined): FakeApi {
    return teamId === undefined ? this.user(userId).personal : this.access(userId, teamId).space;
  }

  private findInvite(userId: string, inviteId: string): number {
    const email = this.user(userId).email.toLowerCase();
    const i = this.invites.findIndex((x) => x.id === inviteId && x.email.toLowerCase() === email);
    if (i < 0) this.notFound();
    return i;
  }

  client(userId: string): AccountApi & KeyRotationApi {
    const log = (call: string) => this.calls.push(`${userId} ${call}`);
    const u = () => this.user(userId);
    const underKey = (b: { accountKeyVersion?: number | undefined }) => {
      if ((b.accountKeyVersion ?? 1) !== u().accountKeyVersion) throw this.verdict("account_key_changed", "The account key changed", 409);
    };
    return {
      prelogin: async () => {
        log("prelogin");
        if (this.preloginFails) throw new ApiError("network", "offline");
        return { salt: u().salt, kdf: { alg: "argon2id" as const, memoryKiB: 1024, iterations: 1, parallelism: 1 } };
      },
      putUserKeys: async (b) => {
        log("putUserKeys");
        if (u().keys) throw this.verdict("conflict", "Keys exist", 409);
        u().keys = { publicKey: b.publicKey, privateKeyEnc: b.privateKeyEnc };
        return {};
      },
      putSignKey: async (b) => {
        log("putSignKey");
        if (this.failSignKeyPuts > 0) {
          this.failSignKeyPuts--;
          throw new ApiError("network", "offline");
        }
        underKey(b);
        const keys = u().keys;
        if (!keys) this.notFound();
        if (keys.signPublicKey) throw this.verdict("conflict", "Sign key exists", 409);
        this.signKeyBodies.push({ userId, body: clone(b) });
        u().keys = { ...keys, signPublicKey: b.signPublicKey, signPrivateKeyEnc: b.signPrivateKeyEnc, keySig: b.keySig };
        return {};
      },
      sync: async (since, epoch) => {
        log("sync");
        const r = await u().personal.sync(since, epoch);
        const moved = since === undefined || r.reset ? [] : u().moves.filter((m) => m.revision > since).map((m) => m.id);
        const unsigned = this.teamSignatures && u().keys?.signPublicKey && !this.signers.has(userId);
        return { ...r, teams: this.myTeams(userId), moved, ...(this.spaceLists ? { spaceList: clone(u().spaceList) } : {}), ...(unsigned ? { signsTeamChanges: false } : {}) };
      },
      startKeyRotation: async () => {
        log("startKeyRotation");
        for (const [id, r] of this.keyRotations) if (r.userId === userId) this.keyRotations.delete(id);
        const rotationId = `00000000-0000-7000-8000-${String(++this.ids).padStart(12, "0")}`;
        this.keyRotations.set(rotationId, { userId, items: new Map(), folders: new Map() });
        return { rotationId };
      },
      putKeyRotationRows: async (rotationId, b) => {
        log("putKeyRotationRows");
        const r = this.keyRotations.get(rotationId);
        if (!r || r.userId !== userId) this.notFound();
        const p = u().personal;
        if (b.items.some((x) => !p.itemRows.has(x.id)) || b.folders.some((x) => !p.folderRows.has(x.id))) this.notFound();
        for (const x of b.items) r.items.set(x.id, { wrappedItemKey: x.wrappedItemKey, payloadEnc: x.payloadEnc });
        for (const x of b.folders) r.folders.set(x.id, x.nameEnc);
        this.keyRotationBatches.push(b.items.length + b.folders.length);
        return {};
      },
      commitKeyRotation: async (rotationId, b) => {
        log("commitKeyRotation");
        const r = this.keyRotations.get(rotationId);
        if (!r || r.userId !== userId) this.notFound();
        if (this.keyRotationGate) await this.keyRotationGate();
        const lost = this.keyRotationReplyLost;
        this.keyRotationReplyLost = null;
        if (lost === "dropped") throw new ApiError("network", "offline");
        const p = u().personal;
        const keys = u().keys;
        const list = u().spaceList;
        const stale =
          b.accountKeyVersion !== u().accountKeyVersion ||
          b.revision !== p.revision ||
          (list === null) !== (b.spaceList === null) ||
          (b.spaceList !== null && b.spaceList.baseRevision !== list?.revision) ||
          !keys ||
          !keys.signPrivateKeyEnc !== (b.signPrivateKeyEnc === null) ||
          [...p.itemRows.keys()].some((id) => !r.items.has(id)) ||
          [...p.folderRows.keys()].some((id) => !r.folders.has(id));
        if (stale) throw this.verdict("conflict", "The vault changed meanwhile; start again", 409);
        // A new keypair (account-key new keypair design §3.1): every confirmed membership's key, at its current version.
        const mine = [...this.teams.values()].filter((t) => {
          const m = t.members.get(userId);
          return m?.status === "confirmed" && !m.suspended;
        });
        if (b.teamKeys) {
          const given = new Map(b.teamKeys.map((t) => [t.teamId, t]));
          if (given.size !== mine.length || mine.some((t) => given.get(t.id)?.keyVersion !== t.space.keyVersion)) {
            throw this.verdict("conflict", "The vault changed meanwhile; start again", 409);
          }
        }
        // As apps/server/src/account/key-rotation.ts: each hand-over goes on the team's next two seqs, at its current
        // key version, by a confirmed admin; any one that doesn't fit is a 409 and nothing changes.
        for (const h of b.handovers ?? []) {
          const t = this.teams.get(h.teamId);
          const m = t?.members.get(userId);
          const next = (t?.rosterSeq ?? 0) + 1;
          if (!t || m?.status !== "confirmed" || m.role !== "admin" || m.suspended || h.keyVersion !== t.space.keyVersion || h.lists[0]!.seq !== next || h.lists[1]!.seq !== next + 1) {
            throw this.verdict("conflict", "The vault changed meanwhile; start again", 409);
          }
        }
        const rev = ++p.revision;
        for (const [id, row] of p.itemRows) p.itemRows.set(id, { ...row, ...r.items.get(id)!, revision: rev });
        for (const [id, row] of p.folderRows) p.folderRows.set(id, { ...row, nameEnc: r.folders.get(id)!, revision: rev });
        u().spaceLists = [];
        if (b.spaceList) u().spaceList = { enc: b.spaceList.enc, revision: list!.revision + 1 };
        u().keys = {
          ...keys!,
          privateKeyEnc: b.privateKeyEnc,
          ...(b.signPrivateKeyEnc ? { signPrivateKeyEnc: b.signPrivateKeyEnc } : {}),
          ...(b.publicKey && b.keySig ? { publicKey: b.publicKey, keySig: b.keySig } : {}),
          ...(b.signPublicKey ? { signPublicKey: b.signPublicKey } : {}),
        };
        for (const h of b.handovers ?? []) {
          const t = this.teams.get(h.teamId)!;
          for (const l of h.lists) t.rosters.push({ seq: l.seq, keyVersion: h.keyVersion, rosterEnc: l.rosterEnc, by: userId });
          t.rosterSeq = h.lists[1]!.seq;
          t.rosterEnc = h.lists[1]!.rosterEnc;
        }
        for (const t of b.teamKeys ? mine : []) {
          t.members.get(userId)!.wrappedTeamKey = b.teamKeys!.find((k) => k.teamId === t.id)!.wrappedTeamKey;
          t.rotationPending = true;
          t.space.revision++;
        }
        this.keyRotationCommits.push({ userId, body: clone(b) });
        this.keyRotations.delete(rotationId);
        u().accountKeyVersion++;
        u().salt = b.salt;
        if (lost === "applied") throw new ApiError("network", "offline");
        return {};
      },
      putSpaceList: async (b) => {
        log("putSpaceList");
        if (!this.spaceLists) this.notFound();
        if (this.failSpaceListPuts > 0) {
          this.failSpaceListPuts--;
          throw new ApiError("network", "offline");
        }
        underKey(b);
        const current = u().spaceList;
        if (b.baseRevision !== (current?.revision ?? 0)) {
          throw this.verdict("conflict", "The server has a different version", 409, { current: clone(current) });
        }
        if (current) u().spaceLists.push({ ...current, replacedAt: new Date().toISOString() });
        u().spaceList = { enc: b.enc, revision: (current?.revision ?? 0) + 1 };
        return { revision: u().spaceList!.revision };
      },
      spaceLists: async (before) => {
        if (this.earlierLists !== "kept") throw this.earlierLists === "none" ? this.verdict("not_found", "Not found", 404) : new ApiError("network", "offline");
        // One at a time, so paging is always used.
        const l = u().spaceLists.filter((x) => before === undefined || x.revision < before).reverse();
        return { lists: clone(l.slice(0, 1)), more: l.length > 1 };
      },
      teamSync: async (teamId, since, epoch) => {
        log("teamSync " + teamId);
        return this.access(userId, teamId).space.teamSync(teamId, since, epoch);
      },
      putItem: async (id, b) => {
        log("putItem " + id);
        if (b.teamId === undefined) underKey(b);
        if (b.teamId !== undefined && this.held.has(b.teamId) && this.held.get(b.teamId) !== userId) throw this.verdict("rate_limited", "Held", 429);
        return this.spaceOf(userId, b.teamId).putItem(id, b);
      },
      deleteItem: async (id, b) => {
        log("deleteItem " + id);
        return this.spaceOf(userId, b?.teamId).deleteItem(id, b);
      },
      restoreItem: async (id, b) => {
        log("restoreItem " + id);
        return this.spaceOf(userId, b?.teamId).restoreItem(id, b);
      },
      putFolder: async (id, b) => {
        log("putFolder " + id);
        if (b.teamId === undefined) underKey(b);
        return this.spaceOf(userId, b.teamId).putFolder(id, b);
      },
      deleteFolder: async (id, b) => {
        log("deleteFolder " + id);
        return this.spaceOf(userId, b?.teamId).deleteFolder(id, b);
      },
      restoreFolder: async (id, b) => {
        log("restoreFolder " + id);
        return this.spaceOf(userId, b?.teamId).restoreFolder(id, b);
      },
      moveItemToTeam: async (id, b) => {
        log("moveItemToTeam " + id);
        const me = u();
        const t = this.access(userId, b.teamId);
        const cur = me.personal.itemRows.get(id);
        if (!cur) return me.moves.some((m) => m.id === id) ? this.conflict() : this.notFound();
        if (cur.deletedAt !== null || b.baseRevision !== cur.revision) this.conflict(cur);
        if (b.keyVersion !== t.space.keyVersion) this.conflict();
        me.personal.itemRows.delete(id);
        me.personal.foreignIds.add(id);
        me.moves.push({ id, revision: ++me.personal.revision });
        const row: ItemDto = {
          id,
          folderId: b.folderId,
          wrappedItemKey: b.wrappedItemKey,
          payloadEnc: b.payloadEnc,
          revision: ++t.space.revision,
          updatedAt: cur.updatedAt,
          deletedAt: null,
        };
        t.space.itemRows.set(id, row);
        return clone(row);
      },
      createTeam: async (b) => {
        log("createTeam");
        const space = new FakeApi();
        space.teamId = b.id;
        const t: FakeTeam = {
          id: b.id,
          nameEnc: b.nameEnc,
          rotationPending: false,
          notesEnc: null,
          rosterEnc: b.rosterEnc,
          rosterSeq: b.rosterSeq ?? null,
          rosters: b.rosterSeq !== undefined ? [{ seq: b.rosterSeq, keyVersion: 1, rosterEnc: b.rosterEnc }] : [],
          confirmingAdmins: new Map(),
          confirmingLists: new Map(),
          keyLinks: new Map(),
          pendingRemovals: [],
          members: new Map([[userId, { role: "admin", status: "confirmed", wrappedTeamKey: b.wrappedTeamKey }]]),
          space,
        };
        this.teams.set(b.id, t);
        return this.dto(t, userId);
      },
      listTeams: async () => {
        log("listTeams");
        const email = u().email.toLowerCase();
        return {
          teams: this.myTeams(userId),
          invites: this.invites
            .filter((i) => i.email.toLowerCase() === email)
            .map((i) => ({ id: i.id, teamId: i.teamId, inviterEmail: null, expiresAt: i.expiresAt })),
        };
      },
      renameTeam: async (teamId, b) => {
        log("renameTeam " + teamId);
        const t = this.access(userId, teamId, true);
        if (b.keyVersion !== t.space.keyVersion) this.conflict();
        t.nameEnc = b.nameEnc;
        t.space.revision++;
        return this.renameAnswer ? this.renameAnswer(this.dto(t, userId)) : this.dto(t, userId);
      },
      deleteTeam: async (teamId) => {
        log("deleteTeam " + teamId);
        this.access(userId, teamId, true);
        this.teams.delete(teamId);
        return {};
      },
      signsTeamChanges: async (sign) => {
        log("signsTeamChanges");
        await this.signed(userId, "POST", "/api/account/signs-team-changes", {}, sign, true);
        return {};
      },
      holdTeamWrites: async (teamId, sign) => {
        log("holdTeamWrites " + teamId);
        if (!this.teamSignatures) this.notFound();
        await this.signed(userId, "POST", `/api/teams/${teamId}/hold-writes`, {}, sign, true);
        this.access(userId, teamId, true);
        this.held.set(teamId, userId);
        return { until: new Date(0).toISOString() };
      },
      rotateTeam: async (teamId, b, sign) => {
        log("rotateTeam " + teamId);
        const signed = await this.signed(userId, "POST", `/api/teams/${teamId}/rotate`, b, sign);
        const t = this.access(userId, teamId, true);
        if (this.rotateGate) await this.rotateGate(teamId);
        if (this.failRotations > 0) {
          this.failRotations--;
          this.conflict();
        }
        // A signed removal (removeUserIds): those members go in this same request, all or nothing.
        const removing = new Set((b.removeUserIds ?? []).map((x) => x.toLowerCase()));
        if (removing.has(userId.toLowerCase())) throw this.verdict("validation", "Invalid request", 400);
        const confirmed = [...t.members].filter(([id, m]) => m.status === "confirmed" && !removing.has(id)).map(([id]) => id);
        const same = (got: string[], want: string[]) =>
          got.length === want.length && new Set(got).size === got.length && want.every((x) => got.includes(x));
        const covers =
          same(
            b.members.map((m) => m.userId),
            confirmed,
          ) &&
          same(
            b.items.map((i) => i.id),
            [...t.space.itemRows.keys()],
          ) &&
          same(
            b.folders.map((f) => f.id),
            [...t.space.folderRows.keys()],
          );
        if ([...t.members].some(([id, m]) => m.suspended && !removing.has(id))) this.conflict();
        if (b.baseRevision !== t.space.revision || b.keyVersion !== t.space.keyVersion + 1 || !covers) this.conflict();
        if (b.rosterSeq !== undefined && b.rosterSeq !== (t.rosterSeq ?? 0) + 1) {
          // As the server (appendRoster): lists by the members this rotation removes, or by someone who is no member, may be
          // replaced, and in a signed request
          // the caller's own when asked.
          const by = new Set([...removing, ...(signed && b.replaceOwnRosters ? [userId] : [])]);
          const tail = t.rosters.filter((r) => r.seq >= b.rosterSeq!);
          if (b.rosterSeq < 1 || tail.length === 0 || !tail.every((r) => r.by !== undefined && (by.has(r.by.toLowerCase()) || !t.members.has(r.by.toLowerCase())))) this.conflict();
          t.rosters = t.rosters.filter((r) => r.seq < b.rosterSeq!);
        }
        for (const id of removing) t.members.delete(id);
        if (b.rosterSeq !== undefined) {
          t.rosters.push({ seq: b.rosterSeq, keyVersion: b.keyVersion, rosterEnc: b.rosterEnc, by: userId });
          t.rosterSeq = b.rosterSeq;
        }
        t.space.rotate(b.keyVersion, { items: b.items, folders: b.folders });
        if (this.held.get(teamId) === userId) this.held.delete(teamId);
        for (const m of b.members) t.members.get(m.userId)!.wrappedTeamKey = m.wrappedTeamKey;
        t.nameEnc = b.nameEnc;
        t.notesEnc = b.notesEnc;
        t.rosterEnc = b.rosterEnc;
        t.keyLinks.set(b.keyVersion, b.keyLink);
        t.rotationPending = false;
        t.pendingRemovals = [];
        const answer = this.dto(t, userId);
        return this.rotateResponseKey ? { ...answer, wrappedTeamKey: this.rotateResponseKey } : answer;
      },
      putTeamNotes: async (teamId, b) => {
        log("putTeamNotes " + teamId);
        const t = this.access(userId, teamId, true);
        if (b.keyVersion !== t.space.keyVersion) this.conflict();
        t.notesEnc = b.notesEnc;
        return {};
      },
      inviteMember: async (teamId, b) => {
        log("inviteMember " + teamId);
        this.access(userId, teamId, true);
        this.invites.push({
          id: `0190a0a0-0000-7000-8000-${String(++this.ids).padStart(12, "0")}`,
          teamId,
          email: b.email,
          expiresAt: new Date(Date.UTC(2026, 11, 4)).toISOString(),
        });
        return {};
      },
      listMembers: async (teamId) => {
        log("listMembers " + teamId);
        const t = this.access(userId, teamId);
        const admin = t.members.get(userId)!.role === "admin";
        const rows = [...t.members].filter(([id]) => !this.hideFromMembers.has(id)).map(([id, m]) => ({ id, m, user: this.user(id) }));
        if (!admin) {
          return {
            members: rows.filter((r) => r.m.status === "confirmed" && !r.m.suspended).map((r) => ({ email: r.user.email, role: r.m.role })),
          };
        }
        return {
          members: rows.map((r) => ({
            userId: r.id,
            email: r.user.email,
            role: r.m.role,
            status: r.m.status,
            ...(r.m.suspended ? { suspended: true } : {}),
            publicKey: r.m.status === "confirmed" ? (this.memberKeyOverride.get(r.id) ?? r.user.keys?.publicKey ?? null) : null,
            // As apps/server/src/teams/members.ts: a confirmed member's signing key and keySig, when they have them.
            ...(r.m.status === "confirmed" ? this.viewSignKeys(r.id, r.user.keys) : {}),
          })),
          invites: this.invites
            .filter((i) => i.teamId === teamId)
            .map(({ id, email, expiresAt }) => ({ id, email, expiresAt })),
          pendingRemovals: clone(t.pendingRemovals),
        };
      },
      teamKeyLinks: async (teamId, since) => {
        log("teamKeyLinks " + teamId);
        const t = this.access(userId, teamId);
        if (this.keyLinksGate) await this.keyLinksGate(teamId);
        if (this.failKeyLinks > 0) {
          this.failKeyLinks--;
          throw new ApiError("network", "offline");
        }
        const links = [...t.keyLinks]
          .filter(([v]) => v > since)
          .sort(([a], [b]) => a - b)
          .map(([keyVersion, linkEnc]) => ({ keyVersion, linkEnc }));
        return { links };
      },
      revokeInvite: async (teamId, inviteId) => {
        log("revokeInvite " + teamId);
        this.access(userId, teamId, true);
        const i = this.invites.findIndex((x) => x.id === inviteId && x.teamId === teamId);
        if (i < 0) this.notFound();
        this.invites.splice(i, 1);
        return {};
      },
      acceptInvite: async (inviteId) => {
        log("acceptInvite " + inviteId);
        const [inv] = this.invites.splice(this.findInvite(userId, inviteId), 1);
        this.team(inv!.teamId).members.set(userId, { role: "member", status: "accepted", wrappedTeamKey: null });
        return {};
      },
      declineInvite: async (inviteId) => {
        log("declineInvite " + inviteId);
        this.invites.splice(this.findInvite(userId, inviteId), 1);
        return {};
      },
      memberPublicKey: async (teamId, target, listSeq) => {
        log("memberPublicKey " + teamId);
        const t = this.access(userId, teamId, true);
        const m = t.members.get(target);
        const keys = this.users.get(target)?.keys;
        if (!m || m.status !== "accepted" || !keys) this.notFound();
        t.confirmingAdmins.set(target, userId);
        const named = this.passesListOn ? listSeq : undefined;
        if (named === undefined) t.confirmingLists.delete(target);
        else t.confirmingLists.set(target, named);
        const real = keys.signPublicKey && keys.keySig ? { signPublicKey: keys.signPublicKey, keySig: keys.keySig } : {};
        return { publicKey: keys.publicKey, ...real, ...this.signKeyOverride.get(target), ...(named === undefined ? {} : { listSeq: named }) };
      },
      confirmingAdmin: async (teamId) => {
        log("confirmingAdmin " + teamId);
        const t = this.teams.get(teamId);
        const adminId = t?.confirmingAdmins.get(userId);
        const admin = adminId ? this.users.get(adminId) : undefined;
        if (t?.members.get(userId)?.status !== "accepted" || !adminId || !admin?.keys) this.notFound();
        // As apps/server/src/teams/members.ts: an admin without a signing key is a 409, not the 404.
        if (!admin.keys.signPublicKey) throw this.verdict("no_keys", "The confirming admin has no signing key yet", 409);
        const signPublicKey = this.signKeyOverride.get(adminId)?.signPublicKey ?? admin.keys.signPublicKey;
        const listSeq = t.confirmingLists.get(userId);
        return { userId: adminId, email: admin.email, signPublicKey, ...(listSeq === undefined ? {} : { listSeq }) };
      },
      teamAdmins: async (teamId) => {
        log("teamAdmins " + teamId);
        const t = this.access(userId, teamId);
        // As apps/server/src/teams/members.ts: the confirmed admins, for confirmed members only.
        const admins = [...t.members].filter(([, m]) => m.role === "admin" && m.status === "confirmed");
        return { admins: admins.map(([id]) => ({ userId: id, email: this.user(id).email })) };
      },
      teamRosters: async (teamId, since) => {
        log("teamRosters " + teamId);
        const t = this.access(userId, teamId);
        if (this.rostersFail) throw this.verdict("internal", "Internal error", 500);
        const rosters = clone(t.rosters.filter((r) => r.seq > since));
        return { rosters: this.teamSignatures ? rosters.map((r) => ({ ...r, ...(r.by === userId ? { mine: true } : {}) })) : rosters };
      },
      confirmMember: async (teamId, target, b) => {
        log("confirmMember " + teamId);
        const t = this.access(userId, teamId, true);
        const m = t.members.get(target);
        if (!m || m.status !== "accepted") this.notFound();
        // As the server: a key the member no longer has (they changed it after the admin fetched it).
        if (b.publicKey !== undefined && b.publicKey !== this.user(target).keys?.publicKey) {
          throw this.verdict("member_key_changed", "Their keys changed after you opened the confirmation", 409);
        }
        if (b.keyVersion !== t.space.keyVersion) this.conflict();
        if (b.rosterSeq !== undefined) {
          // A signed list: the seq compare-and-swap replaces the baseRosterEnc one (as the server does).
          if (b.rosterSeq !== (t.rosterSeq ?? 0) + 1) this.conflict();
          t.rosters.push({ seq: b.rosterSeq, keyVersion: b.keyVersion, rosterEnc: b.rosterEnc, by: userId });
          t.rosterSeq = b.rosterSeq;
        } else if (b.baseRosterEnc !== t.rosterEnc) this.conflict();
        t.rosterEnc = b.rosterEnc;
        m.status = "confirmed";
        m.wrappedTeamKey = b.wrappedTeamKey;
        return {};
      },
      reconfirmMember: async (teamId, target, b) => {
        log("reconfirmMember " + teamId);
        // As apps/server/src/teams/members.ts: an admin, about a confirmed member who isn't suspended (not themselves),
        // appends the next list at the team's key version; the member's sealed key and role stay.
        const t = this.access(userId, teamId, true);
        if (target === userId) throw this.verdict("validation", "Invalid request: you cannot re-confirm yourself", 400);
        const m = t.members.get(target);
        if (!m || m.status !== "confirmed" || m.suspended) this.notFound();
        if (b.keyVersion !== t.space.keyVersion || b.rosterSeq !== (t.rosterSeq ?? 0) + 1) this.conflict();
        t.rosters.push({ seq: b.rosterSeq, keyVersion: b.keyVersion, rosterEnc: b.rosterEnc, by: userId });
        t.rosterSeq = b.rosterSeq;
        t.rosterEnc = b.rosterEnc;
        return {};
      },
      setMemberRole: async (teamId, target, b, sign) => {
        log("setMemberRole " + teamId);
        await this.signed(userId, "PATCH", `/api/teams/${teamId}/members/${target}`, b, sign);
        const t = this.access(userId, teamId, true);
        const m = t.members.get(target);
        // As the server: nobody who is being removed, and never the last admin with access.
        if (!m || m.status !== "confirmed" || m.suspended) this.notFound();
        if (m.role === "admin" && b.role === "member" && ![...t.members].some(([id, x]) => id !== target && x.role === "admin" && x.status === "confirmed" && !x.suspended)) {
          throw this.verdict("last_admin", "A team needs at least one admin", 409);
        }
        if (b.rosterSeq !== undefined && b.rosterEnc !== undefined && b.keyVersion !== undefined) {
          // A signed role change: applied only together with the next list (the seq compare-and-swap), at the
          // key version it names, which must still be the team's (R27).
          if (b.rosterSeq !== (t.rosterSeq ?? 0) + 1 || b.keyVersion !== t.space.keyVersion) this.conflict();
          t.rosters.push({ seq: b.rosterSeq, keyVersion: b.keyVersion, rosterEnc: b.rosterEnc, by: userId });
          t.rosterSeq = b.rosterSeq;
          t.rosterEnc = b.rosterEnc;
        }
        m.role = b.role;
        return {};
      },
      suspendMember: async (teamId, target, sign) => {
        log("suspendMember " + teamId);
        if (this.noSuspend) this.notFound();
        await this.signed(userId, "POST", `/api/teams/${teamId}/members/${target}/suspend`, {}, sign);
        this.suspend(userId, teamId, target, true);
        return {};
      },
      unsuspendMember: async (teamId, target, sign) => {
        log("unsuspendMember " + teamId);
        await this.signed(userId, "DELETE", `/api/teams/${teamId}/members/${target}/suspend`, undefined, sign);
        this.suspend(userId, teamId, target, false);
        return {};
      },
      emptyTrash: async (b) => {
        log("emptyTrash");
        if (b.itemIds || b.folderIds) underKey(b);
        const space = u().personal;
        let removed = 0;
        let kept = 0;
        for (const [rows, ids] of [[space.itemRows, b.itemIds], [space.folderRows, b.folderIds]] as [Map<string, { deletedAt: string | null; revision: number }>, string[] | undefined][]) {
          for (const [id, r] of [...rows]) {
            if (r.deletedAt === null && !ids?.includes(id)) continue;
            if (b.revision !== undefined && r.revision > b.revision) kept++;
            else if (rows.delete(id)) removed++;
          }
        }
        if (removed > 0) space.purgedRevision = ++space.revision;
        return { removed, kept };
      },
      emptyTeamTrash: async (teamId, b = {}, sign) => {
        log("emptyTeamTrash " + teamId);
        await this.signed(userId, "POST", `/api/teams/${teamId}/empty-trash`, b, sign);
        const { space } = this.access(userId, teamId, true);
        const named = (b.itemIds?.length ?? 0) + (b.folderIds?.length ?? 0) > 0;
        if (named && b.authKey === undefined) throw this.verdict("password_required", "Enter your master password", 403);
        if (named && b.keyVersion !== space.keyVersion) throw this.verdict("conflict", "The team key has changed", 409);
        let removed = 0;
        for (const [rows, ids] of [[space.itemRows, b.itemIds], [space.folderRows, b.folderIds]] as [Map<string, { deletedAt: string | null; revision: number }>, string[] | undefined][]) {
          for (const [id, r] of [...rows]) {
            if ((r.deletedAt !== null || ids?.includes(id)) && r.revision <= (b.revision ?? Infinity) && rows.delete(id)) removed++;
          }
        }
        if (removed > 0) space.purgedRevision = ++space.revision;
        return { removed };
      },
      removeMember: async (teamId, target, sign) => {
        log("removeMember " + teamId);
        await this.signed(userId, "DELETE", `/api/teams/${teamId}/members/${target}`, undefined, sign);
        const t = this.teams.get(teamId);
        if (!t?.members.has(userId)) this.notFound();
        if (target !== userId) this.access(userId, teamId, true);
        if (!t.members.has(target)) this.notFound();
        if (target !== userId && this.requireSignedRosters && t.rosterSeq !== null && t.members.get(target)!.status === "confirmed") {
          throw this.verdict("upgrade_required", "This team needs an updated app", 426);
        }
        this.removeMember(teamId, target);
        return {};
      },
    };
  }
}
