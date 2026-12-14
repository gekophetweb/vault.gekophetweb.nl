import { ApiError, SpaceListConflictBody, type SpaceListDto } from "@vault/api-client";
import {
  VaultError,
  decryptSpaceList,
  encryptSpaceList,
  mergeAnchors,
  mergeSpaceLists,
  type SpaceList,
  type SpaceListEntry,
  type TeamKeyAnchor,
  type TeamTrust,
} from "@vault/core";
import type { CachedTeams } from "./storage.js";
import type { SyncError } from "./vault.js";

/** `SyncError` code: the server sent a space list older than one this device already accepted. */
export const SPACE_LIST_ROLLBACK = "space_list_rollback";

/**
 * Encrypts and decrypts this user's space list, and nothing else. Keeps its own copy of the account
 * key: the caller may wipe theirs at once. `wipe()` zeroes it; the crypto is useless afterwards.
 */
type SpaceListCrypto = {
  encrypt(list: SpaceList): Promise<string>;
  decrypt(enc: string): Promise<SpaceList>;
  wipe(): void;
};

/**
 * `padTrust` (signed lists on, release B): personal entries are written with the trust dummy so the list's
 * size doesn't tell teams from personal vaults (design §5.5). Reading drops it either way.
 */
export function spaceListCrypto(accountKey: Uint8Array, userId: string, padTrust = false): SpaceListCrypto {
  const key = accountKey.slice();
  return {
    encrypt: (list) => encryptSpaceList(key, userId, list, { padTrust }),
    decrypt: (enc) => decryptSpaceList(key, userId, enc),
    wipe: () => key.fill(0),
  };
}

/** This device's own trust state, merged into the list on the first run (migration). */
type LocalTrust = { known: Iterable<string>; dropped: Iterable<[string, number]>; personal: ReadonlySet<string> };

/** True when both anchors are the same (or both missing). */
function sameAnchor(a?: TeamKeyAnchor, b?: TeamKeyAnchor): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * `mergeSpaceLists` without its flags (they never belong in the list we keep), with the anchor conflicts and
 * the trust conflicts (only ids that merged to a team entry holding trust: the flags are computed before the
 * merge). A trust record that now rests on a higher `s` needs no list of its own: the team walks the chain to
 * it before using it (TeamSpace), and a walk that doesn't connect is a conflict there.
 */
function mergeLists(a: SpaceList, b: SpaceList): { list: SpaceList; conflicts: string[]; trustConflicts: string[] } {
  const { conflicts, trustConflicts, ...list } = mergeSpaceLists(a, b);
  delete list.needsChainCheck;
  const team = (id: string) => list.entries[id]?.kind === "team" && list.entries[id]?.trust !== undefined;
  return { list, conflicts: conflicts ?? [], trustConflicts: (trustConflicts ?? []).filter(team) };
}

/** True when both lists hold the same entries, opaque ones included (versions aside). */
function sameEntries(a: SpaceList, b: SpaceList): boolean {
  const ids = Object.keys(a.entries);
  if (ids.length !== Object.keys(b.entries).length) return false;
  const opaque = (l: SpaceList) => JSON.stringify(Object.entries(l.opaque ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  if (opaque(a) !== opaque(b)) return false;
  return ids.every((id) => {
    const x = a.entries[id]!;
    const y = b.entries[id];
    return (
      !!y &&
      x.state === y.state &&
      x.kind === y.kind &&
      x.at === y.at &&
      x.highestVersion === y.highestVersion &&
      sameAnchor(x.anchor, y.anchor) &&
      sameTrust(x.trust, y.trust)
    );
  });
}

/** True when both trust records are absent, or hold the same values. */
function sameTrust(a: TeamTrust | undefined, b: TeamTrust | undefined): boolean {
  if (!a || !b) return a === b;
  return a.a === b.a && a.k === b.k && a.s === b.s && a.h === b.h && a.at === b.at;
}

/** What an upload attempt came to: done (or nothing to do), retry after a 409, or stopped on an error. */
type UploadOutcome = "done" | "retry" | "stop";

/**
 * This device's copy of the synced space list (see the design, §5.1) and its sync state. It does not
 * touch the account's trust state: `receive` and a 409 during `uploadOnce` hand the list to apply to
 * `apply`, which gets the list as it was before too.
 *
 * - `accepted` is the highest list version taken from the server (or uploaded): a lower one is
 *   ignored (rollback guard) and this device's own list goes back up.
 * - `revision` is the server's counter, for compare-and-swap only; undefined until a server that
 *   has the list answered (an older server: nothing is ever uploaded).
 * - `pending` local changes wait for an upload; kept in the cache across reloads.
 */
export class SpaceListSync {
  private list: SpaceList = { version: 0, entries: {} };
  private accepted = 0;
  private revision: number | undefined;
  private pending = false;
  private crypto: SpaceListCrypto | null;
  /** A list from the server that was refused (undecryptable, rolled back); cleared by an accepted one. */
  private receiveError: SyncError | null = null;
  /** An upload that failed; cleared by the next one that lands. */
  private uploadError: SyncError | null = null;
  /**
   * Ids whose anchors disagreed in a merge on this device, with the anchor `at` they had after it:
   * kept (and cached) until that team's anchor changes (a reset or a new anchor).
   */
  private conflicts = new Map<string, string>();
  /**
   * Ids whose trust showed two histories on this device (design §5.5), with the check `at` they had then:
   * kept (and cached) until that team's check changes (a new check).
   */
  private trustConflictIds = new Map<string, string>();
  /** A server that has the list answered with one this device accepted, or with none yet (cached). */
  private got = false;

  constructor(
    crypto: SpaceListCrypto,
    private readonly apply: (prev: SpaceList, next: SpaceList) => Promise<void>,
    private readonly clock: () => Date,
  ) {
    this.crypto = crypto;
  }

  /** Takes the state cached on this device (see `cacheFields`). */
  load(cached: CachedTeams): void {
    this.accepted = cached.spaceListVersion ?? 0;
    this.list = cached.spaceList ?? { version: this.accepted, entries: {} };
    this.revision = cached.spaceListRevision;
    this.pending = cached.pendingSpaceList ?? false;
    this.got = cached.spaceListReceived ?? cached.spaceListRevision !== undefined;
    this.conflicts = new Map((cached.anchorConflicts ?? []).map((c) => [c.teamId, c.at]));
    this.trustConflictIds = new Map((cached.trustConflicts ?? []).map((c) => [c.teamId, c.at]));
  }

  /** The cache fields of the list (see CachedTeams). */
  cacheFields(): Pick<
    CachedTeams,
    | "spaceList"
    | "spaceListVersion"
    | "spaceListRevision"
    | "pendingSpaceList"
    | "spaceListReceived"
    | "anchorConflicts"
    | "trustConflicts"
  > {
    return {
      spaceList: this.list,
      spaceListVersion: this.accepted,
      ...(this.revision !== undefined ? { spaceListRevision: this.revision } : {}),
      pendingSpaceList: this.pending,
      spaceListReceived: this.got,
      anchorConflicts: this.anchorConflicts().map((teamId) => ({ teamId, at: this.conflicts.get(teamId)! })),
      trustConflicts: this.trustConflicts().map((teamId) => ({ teamId, at: this.trustConflictIds.get(teamId)! })),
    };
  }

  /**
   * True once a server that has the list answered with one this device accepted, or said the user
   * has none yet. Until then no first team key is taken (the anchor is unknown).
   */
  received(): boolean {
    return this.got;
  }

  entry(id: string): SpaceListEntry | undefined {
    return this.list.entries[id];
  }

  /**
   * Team ids whose anchors disagreed (same key version, different hash) in a merge on this device,
   * as long as their anchor is still the one the merge left (a reset or a new anchor clears it).
   */
  anchorConflicts(): string[] {
    for (const [id, at] of this.conflicts) if (this.list.entries[id]?.anchor?.at !== at) this.conflicts.delete(id);
    return [...this.conflicts.keys()];
  }

  /**
   * Forgets the conflict recorded for `id` on this device (check again, or a reset, there): this device no
   * longer holds the key that failed the winning anchor. A later merge that meets the two anchors again
   * records it again.
   */
  clearConflict(id: string): void {
    this.conflicts.delete(id);
  }

  /** Team ids whose trust showed two histories here, as long as their check is still the one it had then. */
  trustConflicts(): string[] {
    for (const [id, at] of this.trustConflictIds) if (this.list.entries[id]?.trust?.at !== at) this.trustConflictIds.delete(id);
    return [...this.trustConflictIds.keys()];
  }

  /** Records a trust conflict for `id`, against the check its entry holds now (nothing without one). */
  noteTrustConflict(id: string): void {
    const e = this.list.entries[id];
    if (e?.kind === "team" && e.trust) this.trustConflictIds.set(id, e.trust.at);
  }

  /** Drops a recorded trust conflict for `id` (a list the account signed reached its `s`; R44). */
  clearTrustConflict(id: string): void {
    this.trustConflictIds.delete(id);
  }

  /** Records the conflicts of a merge, against the anchor the merged list holds. */
  private noteConflicts(ids: string[]): void {
    for (const id of ids) {
      const at = this.list.entries[id]?.anchor?.at;
      if (at !== undefined) this.conflicts.set(id, at);
    }
  }

  lastError(): SyncError | null {
    const e = this.uploadError ?? this.receiveError;
    return e ? { ...e } : null;
  }

  /** The highest list version taken from the server or uploaded (0: none). */
  acceptedVersion(): number {
    return this.accepted;
  }

  /** True while the list waits for an upload that can be made (a server that has the list, unlocked). */
  canUpload(): boolean {
    return this.pending && this.revision !== undefined && this.crypto !== null;
  }

  lock(): void {
    this.crypto?.wipe();
    this.crypto = null;
  }

  unlock(crypto: SpaceListCrypto): void {
    this.crypto?.wipe();
    this.crypto = crypto;
  }

  /**
   * An explicit user action: sets the entry of `id` (at now; it replaces an opaque one) and marks the
   * list for upload. The anchor and (on a team entry) the trust already there are kept unless given.
   */
  set(id: string, entry: Omit<SpaceListEntry, "at">): void {
    const anchor = entry.anchor ?? this.list.entries[id]?.anchor;
    const trust = entry.kind === "team" ? (entry.trust ?? this.list.entries[id]?.trust) : undefined;
    const e: SpaceListEntry = { ...entry, at: this.clock().toISOString(), ...(anchor ? { anchor } : {}) };
    if (trust) e.trust = trust;
    else delete e.trust;
    if (e.highestVersion !== undefined && e.highestVersion < 1) delete e.highestVersion;
    const opaque = { ...this.list.opaque };
    delete opaque[id];
    this.list = {
      version: Math.max(this.list.version, this.accepted) + 1,
      entries: { ...this.list.entries, [id]: e },
      ...(Object.keys(opaque).length > 0 ? { opaque } : {}),
    };
    this.pending = true;
  }

  /**
   * Records the team key anchor of `id` (merged with the one already there). The entry's own `at` and
   * `state` stay as they are. Nothing happens without a readable entry, or when the anchor changes nothing.
   */
  setAnchor(id: string, anchor: TeamKeyAnchor): void {
    const entry = this.list.entries[id];
    if (!entry) return;
    const merged = mergeAnchors(entry.anchor, anchor).anchor;
    if (!merged || sameAnchor(merged, entry.anchor)) return;
    this.list = {
      ...this.list,
      version: Math.max(this.list.version, this.accepted) + 1,
      entries: { ...this.list.entries, [id]: { ...entry, anchor: merged } },
    };
    this.pending = true;
  }

  /**
   * Records a passed safety-number check for team `id` (design §5.5): `trust` replaces the one there. The
   * entry's own `at` and `state` stay as they are. False (nothing changes) without a readable team entry.
   */
  setTrust(id: string, trust: TeamTrust): boolean {
    const entry = this.list.entries[id];
    if (!entry || entry.kind !== "team") return false;
    this.list = {
      ...this.list,
      version: Math.max(this.list.version, this.accepted) + 1,
      entries: { ...this.list.entries, [id]: { ...entry, trust } },
    };
    this.pending = true;
    return true;
  }

  /**
   * The list a personal sync carried (null: the user has none yet). A list that does not decrypt or
   * is older than one accepted before is ignored and reported, and this device's own goes back up.
   * Otherwise it is always merged into this device's list, never taken outright: two devices can
   * write different lists of one version, so a list as new as ours may still hold an entry older
   * than ours (a stale "known" must not undo a later leave here). When the merge differs from the
   * server's list, the merged one goes back up. On the first list this device ever sees, its local
   * trust (`local`) missing from the list is added (at now) and uploaded.
   * Nothing happens while locked.
   */
  async receive(dto: SpaceListDto | null, local: LocalTrust): Promise<void> {
    const crypto = this.crypto;
    if (!crypto) return;
    const firstRun = this.revision === undefined;
    this.revision = dto?.revision ?? 0;
    let remote: SpaceList | null = null;
    if (dto) {
      let refused: SyncError | null = null;
      try {
        remote = await crypto.decrypt(dto.enc);
        if (remote.version < this.accepted) {
          refused = { code: SPACE_LIST_ROLLBACK, message: "The server sent an older space list; it was ignored", at: this.now() };
        }
      } catch (err) {
        refused = this.errorOf(err);
      }
      if (refused) {
        // Ignored: this device's own list goes back up (with its local trust on a first run).
        this.receiveError = refused;
        if (firstRun) this.list = this.withLocal(this.list, local);
        this.pending = true;
        return;
      }
    }
    const prev = this.list;
    let next = prev;
    let conflicts: string[] = [];
    let trustConflicts: string[] = [];
    if (remote) {
      const merged = mergeLists(prev, remote);
      conflicts = merged.conflicts;
      trustConflicts = merged.trustConflicts;
      next = sameEntries(merged.list, remote) ? remote : merged.list;
    }
    if (remote) this.accepted = Math.max(this.accepted, remote.version);
    if (firstRun) next = this.withLocal(next, local);
    // Local changes, or the server has none while this device does: ours goes up.
    if (next !== remote && Object.keys(next.entries).length > 0) this.pending = true;
    this.list = next;
    this.noteConflicts(conflicts);
    for (const id of trustConflicts) this.noteTrustConflict(id);
    this.got = true;
    this.receiveError = null;
    await this.apply(prev, next);
  }

  /** The first run on this device: its local trust missing from `list` added (at now). */
  private withLocal(list: SpaceList, local: LocalTrust): SpaceList {
    const at = this.now();
    const missing: Record<string, SpaceListEntry> = {};
    const kind = (id: string) => (local.personal.has(id) ? "personal" : "team");
    // An id a newer client wrote an entry for (opaque here) is left to that entry.
    const listed = (id: string) => !!list.entries[id] || (list.opaque !== undefined && id in list.opaque);
    for (const id of local.known) if (!listed(id)) missing[id] = { state: "known", kind: kind(id), at };
    for (const [id, v] of local.dropped) {
      if (!listed(id)) missing[id] = { state: "dropped", kind: kind(id), ...(v > 0 ? { highestVersion: v } : {}), at };
    }
    if (Object.keys(missing).length === 0) return list;
    return { ...list, version: Math.max(list.version, this.accepted) + 1, entries: { ...list.entries, ...missing } };
  }

  /**
   * One upload of the list built on the last server revision. A 409 takes the server's current
   * list (merged in when it decrypts and is not older than one accepted) and asks for a retry.
   * Other failures are recorded and stop (the list stays pending); `unauthorized` is rethrown.
   */
  async uploadOnce(putSpaceList: (b: { enc: string; baseRevision: number }) => Promise<{ revision: number }>): Promise<UploadOutcome> {
    const crypto = this.crypto;
    if (!this.canUpload() || !crypto) return "done";
    const list = this.list;
    try {
      const enc = await crypto.encrypt(list);
      const res = await putSpaceList({ enc, baseRevision: this.revision! });
      this.revision = res.revision;
      this.accepted = Math.max(this.accepted, list.version);
      this.pending = false;
      this.uploadError = null;
      return "done";
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "conflict")) {
        if (err instanceof ApiError && err.code === "unauthorized") throw err;
        this.uploadError = this.errorOf(err);
        return "stop";
      }
      const parsed = SpaceListConflictBody.safeParse(err.body);
      const current = parsed.success ? parsed.data.current : null;
      this.revision = current?.revision ?? 0;
      if (current) {
        const remote = await crypto.decrypt(current.enc).catch(() => null);
        if (remote && remote.version >= this.accepted) {
          const prev = this.list;
          const { list, conflicts, trustConflicts } = mergeLists(prev, remote);
          this.list = list;
          this.noteConflicts(conflicts);
          for (const id of trustConflicts) this.noteTrustConflict(id);
          this.accepted = remote.version;
          await this.apply(prev, this.list);
        }
      }
      return "retry";
    }
  }

  /** Gives up on uploading for this call: the list stays pending for the next sync. */
  giveUp(): void {
    this.uploadError = {
      code: "conflict",
      message: "The space list kept changing during the upload; it is retried on the next sync",
      at: this.now(),
    };
  }

  private now(): string {
    return this.clock().toISOString();
  }

  private errorOf(e: unknown): SyncError {
    if (e instanceof ApiError || e instanceof VaultError) return { code: e.code, message: e.message, at: this.now() };
    return { code: "client_error", message: e instanceof Error ? e.message : String(e), at: this.now() };
  }
}
