import type { FolderDto, ItemDto, TeamDto } from "@vault/api-client";
import type { SpaceList, TeamKeyAnchor } from "@vault/core";
import type { KeyNote, NotedList } from "./roster-trust.js";

export type PendingOp =
  | "putItem"
  | "deleteItem"
  | "restoreItem"
  | "putFolder"
  | "deleteFolder"
  | "restoreFolder";

/**
 * The encrypted fields of a queued item PUT (ciphertext only). In a team space `keyVersion` is the
 * team key version the body was encrypted under (absent in the personal vault).
 */
export type PutItemBody = { folderId: string | null; wrappedItemKey: string; payloadEnc: string; keyVersion?: number };
/** The encrypted fields of a queued folder PUT (ciphertext only); `keyVersion` as in PutItemBody. */
export type PutFolderBody = { parentId: string | null; nameEnc: string; keyVersion?: number };

type StateOp = "deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder";

/** A delete or restore (one union member per op, so `switch (w.op)` narrows). */
type StateWrite = {
  [K in StateOp]: { op: K; id: string; baseRevision: number | null; queuedAt: string };
}[StateOp];

/**
 * A local write not yet confirmed by the server. `baseRevision` is the server revision the write
 * was made against (null for a create); deletes and restores carry it for information only.
 * `repair`: this device puts back a copy it held; the user didn't make it. It never goes over a refused save they did make
 * (Vault.ownRefused). Absent in caches written before it.
 */
export type PendingWrite =
  | { op: "putItem"; id: string; body: PutItemBody; baseRevision: number | null; queuedAt: string; repair?: true }
  | { op: "putFolder"; id: string; body: PutFolderBody; baseRevision: number | null; queuedAt: string }
  | StateWrite;

/**
 * A write the server refused for good (validation: quota, limits ...), or a folder rename that lost
 * to a remote delete. It is no longer pushed but still applied locally (the row shows `localOnly`)
 * until the user saves that row again or calls `discardRejected(id)`. `message` is the server's.
 * `trashed`: a save of an item the server never had, which the user put in the trash since. `copyOf`: a conflict copy this
 * device made of that item and stopped sending (Vault.queueCopy); `own`: of a save the user made here.
 */
export type RejectedEntry = { id: string; op: PendingOp; message: string; at: string; write: PendingWrite; trashed?: true; copyOf?: string; own?: true };

/** The space id of the personal vault; a team's space id is its team id. */
export const PERSONAL_SPACE = "personal";

/**
 * One space's offline cache for one user (the personal vault or a team). Ciphertext only: it holds
 * no plaintext and no keys, so it can be written to IndexedDB / disk as is. `folders` and `items`
 * are the server's copies as last seen; local changes live in `pending` (and `rejected`) and are
 * applied on top when the vault opens.
 */
export type CachedVault = {
  userId: string;
  /** The space (`"personal"` or a team id). Absent in caches written before spaces: personal. */
  spaceId?: string;
  /** Server revision of the last pull. */
  revision: number;
  /**
   * Team spaces: the key version the last pull ran under (see Vault.pulledUnder). Absent in the personal vault and
   * in caches written before it.
   */
  keyVersion?: number;
  /** The last pull held back rows it couldn't judge (see Vault.heldBack): the next open asks for everything. */
  heldBack?: true;
  /** The server's sync epoch at the last pull (absent in caches written before epochs existed). */
  epoch?: string;
  folders: FolderDto[];
  items: ItemDto[];
  pending: PendingWrite[];
  rejected: RejectedEntry[];
  /** Rows the server took away, by `i:id` / `f:id` (see Vault.dropped). Absent when there are none, and in older caches. */
  dropped?: [string, DroppedRow][];
  /** Teams: the items whose copy held here the user saved on this device, with the end of its ciphertext (Vault.ownSaves). */
  ownSaves?: [string, string][];
  /** Refused saves the user discarded, likewise (see Vault.discarded). */
  discarded?: [string, DroppedRow][];
  /** My vault: written by an app that keeps `strays` (see Vault.knowsMoved). Absent in older caches. */
  knowsMoved?: true;
  /** Ids of `items` the server says are in a team, while no team has them (see Vault.strays). */
  strays?: string[];
  /**
   * My vault, from a change of the account key until the next sync: the items this device held before it, sealed under the
   * new key. Any of which the server then only has junk goes to `rejected` (see Vault.recoverFormer).
   */
  former?: ItemDto[];
};

/**
 * The highest save count held of a dropped row, and its ciphertext while its count still has to be read (`more`: of
 * copies dropped after that one, before any was read).
 */
export type DroppedRow = {
  count?: number;
  row?: ItemDto | FolderDto;
  more?: (ItemDto | FolderDto)[];
  /** The count is of a save the server said it had no place for (Vault.moveItemNow): told when the row comes back older. */
  denied?: true;
};

/**
 * Where a team's walk stopped at an admin's hand-over: who to check with, the `seq` of the list that wasn't taken, the
 * `at` of the check the account had then, and this user's own signing key in the newest list (TeamSpace.handover).
 * `with`: who to check with when that isn't `admin` (TeamSpace.checkPartner). `replaceable`: `admin` signed every list
 * from there on, under the key held here, so a key change that removes them can take the place of those.
 */
export type HandoverMark = { admin: string; seq: number; at: string; own: string | null; with?: string; replaceable?: true };

/**
 * The list trusted here (`seq`) and the ones it came from, newest first (TeamSpace.links), under the check made at `at`:
 * after a restart the lists themselves may be gone from the server. Each by its hash `h` and who signed it (`by`, absent
 * when the list couldn't be read).
 */
export type ListLinks = { at: string; seq: number; lists: { h: string; by?: string }[] };

/**
 * An admin signed another list in the place of one trusted here (TeamSpace.fork): the `seq` it took, the `at` of the check
 * the account had then, and who to check with.
 */
export type ForkMark = { seq: number; at: string; with?: string };

/** A team's name as it was encrypted: under team key `keyVersion`. */
export type NameMark = { nameEnc: string; keyVersion: number };
/** A team that got another name: what it was called before, and when this device saw that. */
export type RenamedMark = NameMark & { at: string };

/** Up to which signed list someone being removed is known to be a member still; null: no signed list then. */
export type RemovalMark = { seq: number; keyVersion: number } | null;

/**
 * What a VaultAccount remembers of its teams between sessions: the team list as last seen (metadata
 * and ciphertext only) and every sealed team key it has received, per key version. Sealed keys open
 * only with the user's private key, so they are safe to store; the older ones open writes queued
 * and rows cached before a rotation.
 */
export type CachedTeams = {
  userId: string;
  teams: TeamDto[];
  sealedKeys: { teamId: string; keyVersion: number; wrappedTeamKey: string }[];
  /**
   * The encryption (X25519) public key `sealedKeys` are sealed to. After an account-key change with a new keypair
   * they no longer open, and are dropped on load (account-key new keypair design §3.2). Absent in caches written
   * before it: a trial open decides.
   */
  sealedTo?: string;
  /**
   * Teams this device created, saw an invite for or an accepted membership of, or the user
   * acknowledged. Any other team is shown as unverified. Absent in caches written before it.
   */
  known?: string[];
  /**
   * Teams dropped from this device, with the highest key version held. A team that comes back is not
   * taken on trust until the user acknowledges it. Absent in caches written before it.
   */
  dropped?: { teamId: string; highestVersion: number }[];
  /**
   * The save counts of the rows held in a team or vault dropped from this device (CachedVault.dropped), until it is open
   * here again: a server that hid it once could serve older saves in it otherwise. Ciphertext only for a personal vault
   * dropped while locked, whose counts couldn't be read.
   */
  droppedCounts?: { teamId: string; rows: [string, DroppedRow][] }[];
  /**
   * Members this device removed from a team (user ids) whose removal no key rotation has covered yet:
   * the team is rotated without them, whatever the server says. Absent in caches written before it.
   */
  removedMembers?: {
    teamId: string;
    userIds: string[];
    /** Per user of `userIds`, up to which list they are known to be a member still. Absent in caches written before it. */
    marks?: RemovalMark[];
  }[];
  /**
   * People removed without a key change because the list this device trusted didn't have them (only invited). A later
   * trusted list that has them makes their removal owed (removedMembers): the server can't undo it by having hidden a
   * list that confirmed them.
   */
  removedUnlisted?: { teamId: string; userIds: string[] }[];
  /** Those of removedUnlisted a trusted list later had as members: the admin's warning (TeamView.removedBack). */
  removedBack?: { teamId: string; userIds: string[] }[];
  /**
   * Per team, who put another signing key in whose entry of its signed list, up to the list `last` (roster-trust.ts KeyNotes;
   * absent in caches written before it was kept).
   */
  keyNotes?: { teamId: string; last?: NotedList; members: [string, KeyNote][] }[];
  /** Per team, the lowest key version this device takes after it rejoined (TeamSpace.floor). */
  versionFloors?: { teamId: string; keyVersion: number }[];
  /** Teams the space list marks as personal vaults (TeamView.kind). Absent in caches written before it. */
  personal?: string[];
  /**
   * This device's copy of the synced space list (plaintext: team ids, states, kinds and times, as
   * `known` and `dropped` are). Kept apart from `known`/`dropped`, which also hold this device's
   * automatic changes, so those never reach the synced list. Absent in caches written before it.
   */
  spaceList?: SpaceList;
  /** The highest space list version accepted from the server (rollback guard). */
  spaceListVersion?: number;
  /** The server's space list revision last seen (absent until a server with the list answered). */
  spaceListRevision?: number;
  /** True while local space list changes wait for an upload. */
  pendingSpaceList?: boolean;
  /**
   * True once a server that has the space list answered with one (or said there is none yet): a first
   * team key is only taken after that. Absent in caches written before it: `spaceListRevision` decides.
   */
  spaceListReceived?: boolean;
  /** The list is from before an account-key change made on another device (SpaceListSync.outdate). */
  spaceListOutdated?: true;
  /** When this device went back to an earlier list the server kept (SPACE_LIST_RESTORED). */
  spaceListRestoredAt?: string;
  /**
   * Device vouching (fresh-device rollback design): "unvouched" while this device waits for another of the account's
   * devices to answer its question, "vouched" after. Absent: not decided yet, or a cache from before it (a cache that
   * took a space list then counts as vouched).
   */
  spaceListVouch?: "unvouched" | "vouched" | "unknown";
  /**
   * When this device took itself for the account's first one (ISO), as the server had no list and showed no team it didn't
   * know; or when the one that confirmed this device did. Absent when the user vouched for it, or a device the user did.
   */
  spaceListSelfVouchedAt?: string;
  /** With `spaceListSelfVouchedAt` from another device: when that one confirmed this device, by this device's clock. */
  spaceListVouchedAt?: string;
  /**
   * This vouched device didn't take itself for the first one: another device or the user vouched for it. Absent with
   * neither this nor `spaceListSelfVouchedAt`: a cache from an app before that was noted, which can't tell.
   */
  spaceListVouchNoted?: true;
  /** The nonce this unvouched device asked the account's other devices to answer. */
  spaceListChallenge?: string;
  /**
   * Teams created, or whose invite was accepted, on this device: their state was seen here, not only replayed by the
   * server. Decides whether a device with no space list on the server is the account's first (fresh-device rollback
   * design). Absent in caches written before it.
   */
  witnessed?: string[];
  /**
   * Teams whose anchors disagreed in a merge on this device, with the anchor `at` they had then: shown
   * (TEAM_ANCHOR_CONFLICT) until that team's anchor changes (a reset or a new anchor).
   */
  anchorConflicts?: { teamId: string; at: string }[];
  /**
   * Teams whose member list showed two histories on this device (design §5.5), with the check `at` they had
   * then: closed (TEAM_TRUST_CONFLICT) until a new check.
   */
  trustConflicts?: { teamId: string; at: string }[];
  /** Teams whose key failed the anchor check on this device (TeamSpace.anchorMismatch). */
  anchorMismatch?: string[];
  /**
   * Teams this device has seen with signed member lists (TeamSpace.seenSigned, signed lists on): they stay on
   * the signed rules even when the server stops naming a list (design §5.6.4).
   */
  signedTeams?: string[];
  /** Teams closed at an admin's hand-over (TeamSpace.handover) until a check with them, dropped teams included. */
  handovers?: ({ teamId: string } & HandoverMark)[];
  /** Per team, where the list trusted here came from (TeamSpace.links). */
  listLinks?: ({ teamId: string } & ListLinks)[];
  /** Teams closed as an admin signed another list in the place of one trusted here (TeamSpace.fork), until a check. */
  forks?: ({ teamId: string } & ForkMark)[];
  /** Teams that got another name a short while ago (TeamSpace.renamed), dropped teams included. */
  renamed?: ({ teamId: string } & RenamedMark)[];
  /** Per team, the last name this device could show (TeamSpace.named), dropped teams included. */
  names?: ({ teamId: string } & NameMark)[];
  /** What a team's list said wrong about this user's own keys (TeamSpace.ownEntryError), dropped teams included. */
  ownEntryErrors?: { teamId: string; message: string; at: string; list?: { seq: number; h: string } }[];
  /** Misses per check (R18 escalation): admin side per (team, member), member side per team. */
  checkLevels?: { teamId: string; userId?: string; misses: number }[];
  /**
   * When this device took each team's first key (the root of the keys it holds now), to tell a key
   * taken after a reset anchor from one held before it. Absent: before any reset. `onTrust`: see TeamSpace.takenOnTrust.
   */
  trustedAt?: { teamId: string; at: string; onTrust?: true }[];
  /**
   * The real anchor (`v:h`) each team's held keys were last verified against (TeamSpace.checkedAnchor).
   * Absent in caches written before it: the keys are checked again.
   */
  checkedAnchor?: { teamId: string; anchor: string }[];
  /**
   * Teams reset on this device that wait for a key to take on trust, each with the anchor the reset
   * replaces (VaultAccount.pendingResets): the new anchor is written once the key is taken.
   */
  pendingResets?: { teamId: string; replaces: TeamKeyAnchor }[];
};

/** The space a cache belongs to (a cache from before spaces is the personal one). */
export const spaceOf = (v: CachedVault): string => v.spaceId ?? PERSONAL_SPACE;

/**
 * Offline caches, one slot per (user, space). A vault only ever reads and writes its own slot.
 * A store written before spaces existed holds one slot per user: it must load as that user's
 * `"personal"` space.
 *
 * Contract: single writer per user per storage. At most one open Vault may write a given slot in a
 * given storage at a time; two writers would overwrite each other's queue. Apps with several
 * windows or tabs over one storage must guard this themselves (the web app holds a Web Lock per
 * user for the open vaults' lifetime). `save` replaces the whole slot; `load` returns what the last
 * `save` stored (or null); `removeSpace` removes one slot; `clear` removes every slot of the user,
 * and the user's CachedTeams. `loadTeams` / `saveTeams` keep the CachedTeams (one per user).
 */
export interface VaultStorage {
  load(userId: string, spaceId: string): Promise<CachedVault | null>;
  save(userId: string, spaceId: string, v: CachedVault): Promise<void>;
  removeSpace(userId: string, spaceId: string): Promise<void>;
  clear(userId: string): Promise<void>;
  listUsers(): Promise<string[]>;
  /** The spaces that have a slot for this user. */
  listSpaces(userId: string): Promise<string[]>;
  loadTeams(userId: string): Promise<CachedTeams | null>;
  saveTeams(userId: string, v: CachedTeams): Promise<void>;
}

/**
 * The storage as one open account and its vaults use it. Closed, it writes nothing more: an account that waited for an
 * answer when it was closed (a sign-out, a lock) went on once that came, and put its teams back after everything was
 * removed, or its older record, with an older rollback guard, over that of the account opened after it (security review
 * 2026-12-25, seventh round).
 */
export class AccountStorage implements VaultStorage {
  private closed = false;
  private readonly writing = new Set<Promise<void>>();

  constructor(private readonly to: VaultStorage) {}

  close(): void {
    this.closed = true;
  }

  /** Resolves once no write is under way (never rejects). */
  async written(): Promise<void> {
    while (this.writing.size > 0) await Promise.allSettled([...this.writing]);
  }

  private write(fn: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const run = fn();
    this.writing.add(run);
    const done = () => void this.writing.delete(run);
    run.then(done, done);
    return run;
  }

  load = (userId: string, spaceId: string) => this.to.load(userId, spaceId);
  listUsers = () => this.to.listUsers();
  listSpaces = (userId: string) => this.to.listSpaces(userId);
  loadTeams = (userId: string) => this.to.loadTeams(userId);
  save = (userId: string, spaceId: string, v: CachedVault) => this.write(() => this.to.save(userId, spaceId, v));
  removeSpace = (userId: string, spaceId: string) => this.write(() => this.to.removeSpace(userId, spaceId));
  clear = (userId: string) => this.write(() => this.to.clear(userId));
  saveTeams = (userId: string, v: CachedTeams) => this.write(() => this.to.saveTeams(userId, v));
}

const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * Keeps the caches in memory (tests). Stores deep copies, like a real serializing store would.
 * `initial` caches go to the space they name (one without `spaceId` is personal).
 */
export class MemoryStorage implements VaultStorage {
  private readonly slots = new Map<string, Map<string, CachedVault>>();
  private readonly teamCaches = new Map<string, CachedTeams>();

  constructor(initial: CachedVault[] = []) {
    for (const v of initial) this.put(v.userId, spaceOf(v), v);
  }

  private put(userId: string, spaceId: string, v: CachedVault): void {
    let user = this.slots.get(userId);
    if (!user) this.slots.set(userId, (user = new Map()));
    user.set(spaceId, copy(v));
  }

  async load(userId: string, spaceId: string = PERSONAL_SPACE): Promise<CachedVault | null> {
    return this.snapshot(userId, spaceId);
  }

  async save(userId: string, spaceId: string, v: CachedVault): Promise<void> {
    this.put(userId, spaceId, v);
  }

  async removeSpace(userId: string, spaceId: string): Promise<void> {
    const user = this.slots.get(userId);
    user?.delete(spaceId);
    if (user?.size === 0) this.slots.delete(userId);
  }

  async clear(userId: string): Promise<void> {
    this.slots.delete(userId);
    this.teamCaches.delete(userId);
  }

  async loadTeams(userId: string): Promise<CachedTeams | null> {
    return this.teamsSnapshot(userId);
  }

  async saveTeams(userId: string, v: CachedTeams): Promise<void> {
    this.teamCaches.set(userId, copy(v));
  }

  /** A copy of the CachedTeams stored for `userId`. */
  teamsSnapshot(userId: string): CachedTeams | null {
    const v = this.teamCaches.get(userId);
    return v ? copy(v) : null;
  }

  async listUsers(): Promise<string[]> {
    return [...this.slots.keys()];
  }

  async listSpaces(userId: string): Promise<string[]> {
    return [...(this.slots.get(userId)?.keys() ?? [])];
  }

  /** A copy of what is stored for `userId` in `spaceId` (default: personal). */
  snapshot(userId: string, spaceId: string = PERSONAL_SPACE): CachedVault | null {
    const v = this.slots.get(userId)?.get(spaceId);
    return v ? copy(v) : null;
  }

  /** A copy of every slot. */
  all(): CachedVault[] {
    return [...this.slots.values()].flatMap((user) => [...user.values()].map(copy));
  }
}
