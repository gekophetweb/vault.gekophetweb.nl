import { ApiError, SpaceListConflictBody, type SpaceListDto, type SpaceListsResponse } from "@vault/api-client";
import {
  VAULT_KEY_PREFIX,
  TEAM_KEY_KNOWN_PREFIX,
  TEAM_INVITED_PREFIX,
  TEAM_LIST_FLOOR_PREFIX,
  recordedVaultKey,
  TEAM_REKEY_PREFIX,
  VAULT_REKEY_PREFIX,
  VaultError,
  decryptSpaceList,
  encryptSpaceList,
  mergeAnchors,
  mergeSpaceLists,
  type SpaceList,
  type SpaceListEntry,
  type TeamKeyAnchor,
  type TeamTrust,
  nextVaultRekey,
  vaultRekeyVersion,
  fromB64url,
  toB64url,
} from "@vault/core";
import type { CachedTeams } from "./storage.js";
import { SELF_ROOT_AT } from "./team-space.js";
import type { SyncError } from "./vault.js";

/** `SyncError` code: the server sent a space list older than one this device already accepted. */
export const SPACE_LIST_ROLLBACK = "space_list_rollback";
/** `SyncError` code: the server left the space list out of its answer. Every server has it, so this is never normal. */
export const SPACE_LIST_MISSING = "space_list_missing";

/** `SyncError` code: the newest space list couldn't be used, and an earlier one the server kept took its place. */
export const SPACE_LIST_RESTORED = "space_list_restored";
/** How long that is said: the next sync would take it away before anyone read it. */
const RESTORED_SHOWN_MS = 7 * 86_400_000;
/** Pages of earlier lists read at most (the server keeps far fewer): one that never ends can't keep a sync busy. */
const MAX_EARLIER_PAGES = 64;

/*
 * Device vouching (fresh-device rollback design, 2026-12-20). A brand-new device has nothing of its own to compare
 * the server's space list with: the server can replay any older list of the account (or none). Such a device is
 * "unvouched" until a list it accepts carries another device's answer to a nonce only it knows: that list was
 * written by a vouched device after this one asked, so it is at least as new as what that device had then.
 *
 * Both travel as opaque entries (every client keeps them as they are, none reads them as trust): the question
 * `device-check:<nonce>` = `{"c":1,"at":…}` and the answer `device-ack:<nonce>` = `{"a":1,"v":3,"at":…}`. The server can't
 * write either (the list is encrypted under the account key), nor have answered a nonce made after its replay.
 *
 * A device that took itself for the account's first one only knows what the server told it, so its answer is worth no more
 * than that: it says since when (`"s"`), and the device that asked goes on as if it did so itself at that moment. What the
 * device that answered already had then is in the list as `device-since:<s>` = `{"at":…,"k":{"<id>":"eta"}}`: per entry
 * whether it, its check and its team key were from before (`partsBefore`). Anything else from before that moment, whenever it
 * turns up, shows that the server hid it (security audit 2026-12-28, fourteenth round: two new devices, each shown
 * something else, confirmed each other).
 */
const CHALLENGE_PREFIX = "device-check:";
const ACK_PREFIX = "device-ack:";
const SINCE_PREFIX = "device-since:";
/**
 * The `v` of an answer that says since when the device that gave it trusts itself. One without it, from an app before that,
 * says nothing: that device may have been told itself that the account has nothing. Apps from before 2 take any answer.
 */
const ACK_VERSION = 3;
const isAnswer = (raw: unknown): raw is { s?: unknown; at?: unknown } =>
  typeof raw === "object" && raw !== null && ((raw as { v?: unknown }).v as number) >= ACK_VERSION;

/**
 * What `list` has from `since` or before, per id: the entry ("e"), its check ("t") and its team key ("a"), each a dash when
 * not (always three characters: the length of a list doesn't tell a team from a vault). The time of a check the account
 * gave itself (SELF_ROOT_AT) is none.
 */
function partsBefore(list: SpaceList, since: string): Map<string, string> {
  const limit = Date.parse(since);
  const old = (at: string | undefined, part: string) => (at !== undefined && at !== SELF_ROOT_AT && Date.parse(at) <= limit ? part : "-");
  const out = new Map<string, string>();
  for (const [id, e] of Object.entries(list.entries)) {
    const parts = old(e.at, "e") + old(e.trust?.at, "t") + old(e.anchor?.at, "a");
    if (parts !== "---") out.set(id, parts);
  }
  return out;
}

/** The ids in `parts` with a part that none of `known` has. */
function notIn(parts: ReadonlyMap<string, string>, ...known: ReadonlyMap<string, string>[]): Set<string> {
  const has = (id: string, part: string) => part === "-" || known.some((k) => k.get(id)?.includes(part));
  return new Set([...parts].flatMap(([id, p]) => ([...p].every((x) => has(id, x)) ? [] : [id])));
}

/** What the device that trusts itself since `since` had then, as `list` says; null when it doesn't. */
function knownAt(list: SpaceList, since: string): Map<string, string> | null {
  const raw = list.opaque?.[SINCE_PREFIX + since] as { k?: unknown } | null | undefined;
  if (typeof raw?.k !== "object" || raw.k === null) return null;
  return new Map(Object.entries(raw.k).filter((x): x is [string, string] => typeof x[1] === "string"));
}

/**
 * A signing key this account no longer uses travels as the opaque entry `former-sign-key:<b64url public key>` =
 * `{"at":…}` (signing key rotation, 2026-12-21). The account's other devices accept a hand-over list the old key
 * signed only because it is listed here; like any opaque entry it survives merges and older clients.
 */
export const FORMER_SIGN_KEY_PREFIX = "former-sign-key:";

/**
 * Where this device stands (cached as `spaceListVouch`): "unknown" until a server with the list answered the first
 * time, "unvouched" while it waits for another device's answer, "vouched" once its view of the account is anchored.
 */
export type VouchState = "unknown" | "unvouched" | "vouched";

/** The cache fields of device vouching, spread into CachedTeams with the space list's (see `cacheFields`). */
export type VouchCache = Pick<
  CachedTeams,
  "spaceListVouch" | "spaceListChallenge" | "spaceListSelfVouchedAt" | "spaceListVouchedAt" | "spaceListVouchNoted"
>;

/** What `receive` is told about the first contact. */
export type ReceiveOptions = {
  /**
   * Every confirmed team the server lists was created, or its invite accepted, on this device (none listed: true).
   * With no list on the server as well, this is the account's first device: it vouches for itself.
   */
  witnessedAll?: boolean;
  /** Fetches the earlier lists the server kept, newest first (`ApiClient.spaceLists`). */
  earlier?: (before?: number) => Promise<SpaceListsResponse>;
};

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
  /**
   * This device's list is from before an account-key change made elsewhere (cached; see `outdate`). Only a list under the
   * new account key ends that.
   */
  private outdated = false;
  /** When an earlier list took the place of the newest one here (cached; SPACE_LIST_RESTORED). */
  private restoredAt: string | null = null;
  /** Device vouching (see `VouchState`; cached). */
  private vouch: VouchState = "unknown";
  /**
   * When this device took itself for the account's first one, or the one that confirmed it did; null when neither did
   * (cached; see `endSelfVouch`).
   */
  private selfVouchedAt: string | null = null;
  /** When such a device confirmed this one, by this device's own clock (cached). */
  private vouchedAt: string | null = null;
  /** The nonce this unvouched device asked the others to answer (cached). */
  private challenge: string | null = null;

  constructor(
    crypto: SpaceListCrypto,
    private readonly apply: (prev: SpaceList, next: SpaceList) => Promise<void>,
    private readonly clock: () => Date,
    /**
     * Told at once when this device turns out to have trusted itself wrongly (`endSelfVouch`): since when, by its own clock,
     * and the ids the server hid something older of. What was taken on the server's word since then has to go.
     */
    private readonly vouchEnded: (since: string, hidden: ReadonlySet<string>) => void = () => {},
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
    this.outdated = cached.spaceListOutdated ?? false;
    this.conflicts = new Map((cached.anchorConflicts ?? []).map((c) => [c.teamId, c.at]));
    this.trustConflictIds = new Map((cached.trustConflicts ?? []).map((c) => [c.teamId, c.at]));
    this.restoredAt = cached.spaceListRestoredAt ?? null;
    const v = cached;
    // A cache from before vouching that took a list has a history of its own: it is not a fresh device.
    this.vouch = v.spaceListVouch ?? (this.got ? "vouched" : "unknown");
    this.challenge = this.vouch === "unvouched" ? (v.spaceListChallenge ?? null) : null;
    // An app from before that was noted could have taken itself for the first device without a trace. From here on it counts
    // as if it did so now: only a list with something older that isn't known here makes it ask after all.
    const noted = v.spaceListSelfVouchedAt ?? (v.spaceListVouchNoted ? null : this.now());
    this.selfVouchedAt = this.vouch === "vouched" ? noted : null;
    this.vouchedAt = this.selfVouchedAt !== null ? (v.spaceListVouchedAt ?? null) : null;
  }

  /** The cache fields of the list (see CachedTeams). */
  cacheFields(): Pick<
    CachedTeams,
    | "spaceList"
    | "spaceListVersion"
    | "spaceListRevision"
    | "pendingSpaceList"
    | "spaceListReceived"
    | "spaceListOutdated"
    | "spaceListRestoredAt"
    | "anchorConflicts"
    | "trustConflicts"
  > &
    VouchCache {
    return {
      // "unknown" isn't kept: a device with a history of lists then counts as vouched on the next load.
      ...(this.vouch !== "unknown" ? { spaceListVouch: this.vouch } : {}),
      ...(this.challenge !== null ? { spaceListChallenge: this.challenge } : {}),
      ...(this.selfVouchedAt !== null ? { spaceListSelfVouchedAt: this.selfVouchedAt } : {}),
      ...(this.vouchedAt !== null ? { spaceListVouchedAt: this.vouchedAt } : {}),
      ...(this.vouch === "vouched" && this.selfVouchedAt === null ? { spaceListVouchNoted: true as const } : {}),
      spaceList: this.list,
      spaceListVersion: this.accepted,
      ...(this.revision !== undefined ? { spaceListRevision: this.revision } : {}),
      pendingSpaceList: this.pending,
      spaceListReceived: this.got,
      ...(this.outdated ? { spaceListOutdated: true as const } : {}),
      ...(this.restoredAt !== null ? { spaceListRestoredAt: this.restoredAt } : {}),
      anchorConflicts: this.anchorConflicts().map((teamId) => ({ teamId, at: this.conflicts.get(teamId)! })),
      trustConflicts: this.trustConflicts().map((teamId) => ({ teamId, at: this.trustConflictIds.get(teamId)! })),
    };
  }

  /**
   * True once a server that has the list answered with one this device accepted, or said the user
   * has none yet. Until then no first team key is taken (the anchor is unknown).
   */
  received(): boolean {
    return this.got && !this.outdated;
  }

  /**
   * The account key was changed since this device's list was written: it doesn't say which vault keys someone else may
   * know since (`vaultRekey`), nor which key each team was on (`teamRekey`), and the account's own list on the server
   * does, since the change wrote it. Until that one comes, `received` is false and this one never goes up (security
   * review 2026-12-22, second round: a server that withheld the new list could put a vault back on its old key here;
   * fourth round: or hide that a team's new key went to the replaced account key). Without a personal vault or a team
   * in it nothing depends on that.
   */
  outdate(): void {
    if (Object.values(this.list.entries).some((e) => e.kind === "personal" || e.state === "known")) this.outdated = true;
  }

  /**
   * True while this device's view of the account can't be told from one the server replayed: a fresh device that no
   * other device has answered yet, and the user hasn't vouched for. Nothing new is written to a team meanwhile.
   */
  unvouched(): boolean {
    return this.vouch === "unvouched";
  }

  /** True while this device, or the one that confirmed it, only took itself for the account's first one (`endSelfVouch`). */
  selfVouched(): boolean {
    return this.selfVouchedAt !== null;
  }

  /** The device vouching state (see `VouchState`). */
  vouchState(): VouchState {
    return this.vouch;
  }

  /**
   * Vouches for this device's view: an explicit user action ("I have no other device to confirm this one"). Its
   * question stays in the list, where a vouched device still answers it; nothing more is asked.
   */
  vouchSelf(): void {
    this.vouch = "vouched";
    this.challenge = null;
    this.selfVouchedAt = null;
    this.vouchedAt = null;
  }

  /**
   * A device that took itself for the account's first one, as the server had no list, gets a list with an entry from before
   * that moment which it didn't have then: there was a list, and the server hid it. What it sends now can be as old as it
   * likes, so another device or the user has to vouch after all (security audit 2026-12-27, twelfth round). The same for a
   * check or a team key from before that moment. That this device has a later one of its own by now changes nothing: an
   * invite the server made up puts an entry, a check and a key of the account's own team here first (security audits
   * 2026-12-28, thirteenth and fourteenth round).
   */
  private endSelfVouch(prev: SpaceList, remote: SpaceList): void {
    if (this.selfVouchedAt === null) return;
    const known = [prev, remote].map((l) => knownAt(l, this.selfVouchedAt!) ?? new Map<string, string>());
    const hidden = notIn(partsBefore(remote, this.selfVouchedAt), partsBefore(prev, this.selfVouchedAt), ...known);
    if (hidden.size === 0) return;
    const since = this.vouchedAt ?? this.selfVouchedAt;
    this.vouch = "unvouched";
    this.selfVouchedAt = null;
    this.vouchedAt = null;
    this.vouchEnded(since, hidden);
  }

  /**
   * Puts in a list that goes up what this device had when it took itself for the first one (`device-since:`), and what it
   * made itself since then that seems older (its clock was ahead then). Nothing the server hid gets in: a device that gets
   * such a list doesn't trust itself any more (`endSelfVouch`). No reason to upload one: an account without teams and vaults
   * has no list, so its next device needs no confirming.
   */
  private noteSince(): void {
    if (this.selfVouchedAt === null) return;
    const id = SINCE_PREFIX + this.selfVouchedAt;
    const parts = partsBefore(this.list, this.selfVouchedAt);
    const known = knownAt(this.list, this.selfVouchedAt);
    if (known && notIn(parts, known).size === 0) return;
    const all = new Map(known ?? []);
    for (const [k, p] of parts) all.set(k, [...p].map((x, i) => (x === "-" ? (known?.get(k)?.[i] ?? x) : x)).join(""));
    const before = Date.parse((this.list.opaque?.[id] as { at?: string } | undefined)?.at ?? "");
    const at = known ? new Date(Math.max(this.clock().getTime(), (before || 0) + 1)).toISOString() : this.selfVouchedAt;
    this.addOpaque(id, { at, k: Object.fromEntries(all) });
  }

  /**
   * What an answer in this device's list is worth here: null when nothing (see `ACK_VERSION`), else since when the device
   * that gave it trusts itself, `since` null when another one or the user vouched for that. An answer with a date counts only
   * while the list has nothing from before it that the device that answered didn't know: that one was fooled.
   */
  private worthOf(answer: unknown): { since: string | null } | null {
    if (!isAnswer(answer)) return null;
    if (answer.s === undefined) return { since: null };
    if (typeof answer.s !== "string" || !Number.isFinite(Date.parse(answer.s))) return null;
    const known = knownAt(this.list, answer.s);
    return known && notIn(partsBefore(this.list, answer.s), known).size === 0 ? { since: answer.s } : null;
  }

  entry(id: string): SpaceListEntry | undefined {
    return this.list.entries[id];
  }

  /** The ids of the personal vaults this account knows. */
  personalVaults(): string[] {
    return Object.entries(this.list.entries).flatMap(([id, e]) => (e.kind === "personal" && e.state === "known" ? [id] : []));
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
    if (e) return { ...e };
    if (this.restoredAt === null || !(Date.parse(this.restoredAt) > this.clock().getTime() - RESTORED_SHOWN_MS)) return null;
    return {
      code: SPACE_LIST_RESTORED,
      message:
        "The newest list of your teams and vaults was damaged or replaced, so this device went back to an earlier one. Check that your teams and vaults are all there. If you didn't expect this, someone may have been signed in to your account: change your master password and sign out your other devices.",
      at: this.restoredAt,
    };
  }

  /** The highest list version taken from the server or uploaded (0: none). */
  acceptedVersion(): number {
    return this.accepted;
  }

  /** True while the list waits for an upload that can be made (a server that has the list, unlocked). */
  canUpload(): boolean {
    return this.pending && !this.outdated && this.revision !== undefined && this.crypto !== null;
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
   *
   * A device with no list of its own (or only one from before an account-key change) has nothing to send back up: it
   * goes through the earlier lists the server kept (`fromEarlier`; security review 2026-12-25, eighth round). That gives
   * the server nothing: it could have sent that list as the newest. The device is as unvouched as after any first list.
   */
  async receive(dto: SpaceListDto | null, local: LocalTrust, opts: ReceiveOptions = {}): Promise<void> {
    const crypto = this.crypto;
    if (!crypto) return;
    const firstRun = this.revision === undefined;
    this.revision = dto?.revision ?? 0;
    let remote: SpaceList | null = null;
    const alone = (firstRun && this.accepted === 0) || this.outdated;
    let restored = false;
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
      if (alone && opts.earlier && (refused || firstRun)) {
        const best = await this.fromEarlier(crypto, opts.earlier, dto.revision);
        if (this.crypto !== crypto) {
          // Locked meanwhile: the next sync starts over.
          if (firstRun) this.revision = undefined;
          return;
        }
        if (best === "failed" && refused) {
          // Not known yet whether there is one: this device's own (empty) list must not go up in its place. Tried again.
          if (firstRun) this.revision = undefined;
          this.receiveError = refused;
          return;
        }
        if (best !== null && best !== "failed" && best.version >= this.accepted && (refused || !remote || best.version > remote.version)) {
          // One that opens but is older than what was there before it: an old one put back, or the start of a device
          // that found nothing it could open. What only that one has comes along.
          remote = refused || !remote ? best : mergeLists(best, remote).list;
          refused = null;
          restored = true;
        }
      }
      if (refused) {
        // Ignored: this device's own list goes back up (with its local trust on a first run).
        this.receiveError = refused;
        if (firstRun) this.list = this.withLocal(this.list, local);
        this.pending = true;
        // An older list is still the account's own: a fresh device's question in it is answered, from our newer list.
        if (remote) {
          this.endSelfVouch(this.list, remote);
          this.answer(remote);
        }
        this.vouchStep(null, opts, false);
        return;
      }
    }
    if (remote) this.outdated = false;
    else if (this.outdated) return this.missing(); // "none yet" can't be: the account-key change wrote one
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
    if (restored || (next !== remote && Object.keys(next.entries).length > 0)) this.pending = true;
    if (restored) this.restoredAt = this.now();
    this.list = next;
    this.noteConflicts(conflicts);
    for (const id of trustConflicts) this.noteTrustConflict(id);
    this.got = true;
    this.receiveError = null;
    if (remote) this.endSelfVouch(prev, remote);
    this.vouchStep(remote, opts, dto === null);
    await this.apply(prev, this.list);
  }

  /**
   * The list with the highest version among the earlier ones that open (the newest of those): all of them are looked at,
   * as a stolen session can put any number in between, or an old one back. Null: none opens, or an older server.
   */
  private async fromEarlier(
    crypto: SpaceListCrypto,
    earlier: NonNullable<ReceiveOptions["earlier"]>,
    revision: number,
  ): Promise<SpaceList | null | "failed"> {
    let best: SpaceList | null = null;
    let before = revision;
    try {
      for (let i = 0; i < MAX_EARLIER_PAGES; i++) {
        const { lists, more } = await earlier(before);
        for (const l of lists) {
          const list = await crypto.decrypt(l.enc).catch(() => null);
          if (list && (best === null || list.version > best.version)) best = list;
        }
        const last = lists.at(-1)?.revision;
        if (!more || last === undefined || last >= before) break;
        before = last;
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === "unauthorized") throw err;
      if (!(err instanceof ApiError && err.status === 404)) return "failed";
    }
    return best;
  }

  /**
   * The server answered without the list (not "none yet", which is null). Nothing is taken from that: a device that
   * never received one takes no first team key (`received`), one that did goes on with its own. Reported.
   */
  missing(): void {
    this.receiveError = {
      code: SPACE_LIST_MISSING,
      message: "The server didn't send the list of your teams and vaults, so new ones stay closed on this device",
      at: this.now(),
    };
  }

  /**
   * After a list came in (`remote`; null: none taken): an unknown device starts vouching (with no list on the server
   * and `witnessedAll`, the account's first device vouches for itself); an unvouched one is vouched by an answer to
   * its nonce in the list it took, else asks (again, if its question is missing); a vouched one answers every
   * question its list holds.
   */
  private vouchStep(remote: SpaceList | null, opts: ReceiveOptions, none: boolean): void {
    if (this.vouch === "unknown") {
      // A caller that doesn't say (`witnessedAll` absent) doesn't take part: nothing is asked or answered.
      if (opts.witnessedAll === undefined) return;
      this.vouch = none && opts.witnessedAll ? "vouched" : "unvouched";
      if (this.vouch === "vouched") this.selfVouchedAt = this.now();
    }
    if (this.vouch === "unvouched") {
      const answer = this.challenge !== null ? this.worthOf(remote?.opaque?.[ACK_PREFIX + this.challenge]) : null;
      if (answer) {
        this.vouchSelf();
        this.selfVouchedAt = answer.since;
        if (answer.since !== null) this.vouchedAt = this.now();
      } else if (this.challenge === null || !(CHALLENGE_PREFIX + this.challenge in (this.list.opaque ?? {}))) {
        this.challenge ??= toB64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
        this.addOpaque(CHALLENGE_PREFIX + this.challenge, { c: 1, at: this.now() });
      }
    }
    if (this.vouch === "vouched") this.answer(this.list);
  }

  /** A vouched device answers every question in `from` that its own list doesn't answer yet (`worthOf`). */
  private answer(from: SpaceList): void {
    if (this.vouch !== "vouched") return;
    for (const id of Object.keys(from.opaque ?? {})) {
      if (!id.startsWith(CHALLENGE_PREFIX)) continue;
      const ack = ACK_PREFIX + id.slice(CHALLENGE_PREFIX.length);
      const there = this.list.opaque?.[ack];
      if (this.worthOf(there) || (isAnswer(there) && there.s !== undefined && there.s === this.selfVouchedAt)) continue;
      // Later than an answer that doesn't count, so that this one wins every merge.
      const at = Date.parse(String((there as { at?: unknown } | undefined)?.at));
      const now = this.clock().getTime();
      this.noteSince();
      this.addOpaque(ack, {
        a: 1,
        v: ACK_VERSION,
        at: new Date(at >= now ? at + 1 : now).toISOString(),
        ...(this.selfVouchedAt !== null ? { s: this.selfVouchedAt } : {}),
      });
    }
  }

  /** Records `signPublicKey` (b64url) as a signing key this account replaced at `at`, and marks the list for upload. */
  addFormerSignKey(signPublicKey: string, at: string): void {
    this.addOpaque(FORMER_SIGN_KEY_PREFIX + signPublicKey, { at });
  }

  /** The signing keys (b64url public keys) this account replaced; entries that aren't 32-byte b64url keys are left out. */
  formerSignKeys(): ReadonlySet<string> {
    const keys = new Set<string>();
    for (const id of Object.keys(this.list.opaque ?? {})) {
      if (!id.startsWith(FORMER_SIGN_KEY_PREFIX)) continue;
      const key = id.slice(FORMER_SIGN_KEY_PREFIX.length);
      try {
        if (fromB64url(key).length === 32) keys.add(key);
      } catch {
        // Not a b64url string: ignored.
      }
    }
    return keys;
  }

  /**
   * The keys of the personal vault `id` that count after an account-key change (`VAULT_REKEY_PREFIX`): `v`, the last
   * version someone else may know, and `keys`, the recorded newer ones as `<version>:<teamKeyAnchor>`. Undefined for a
   * vault that owes nothing (no change since it was made), and for a team.
   */
  vaultRekey(id: string): { v: number; keys: ReadonlySet<string> } | undefined {
    const opaque = this.list.opaque ?? {};
    const v = vaultRekeyVersion(opaque[VAULT_REKEY_PREFIX + id]);
    if (v === 0 || this.list.entries[id]?.kind !== "personal") return undefined;
    const prefix = `${VAULT_KEY_PREFIX}${id}:`;
    return { v, keys: new Set(Object.keys(opaque).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))) };
  }

  /** The key version the team `id` was on at the account's last account-key change (`TEAM_REKEY_PREFIX`); 0: none known. */
  teamRekey(id: string): number {
    return vaultRekeyVersion(this.list.opaque?.[TEAM_REKEY_PREFIX + id]);
  }

  /**
   * The newest key version of the team `id` someone else may know: the one it was on at the account's last account-key
   * change, or a later one recorded here (`TEAM_KEY_KNOWN_PREFIX`); 0: none known.
   */
  teamKeyKnown(id: string): number {
    return Math.max(this.teamRekey(id), vaultRekeyVersion(this.list.opaque?.[TEAM_KEY_KNOWN_PREFIX + id]));
  }

  /** Records that the team's keys up to version `v` may be known to someone else. False when that was known already. */
  addTeamKeyKnown(id: string, v: number): boolean {
    if (v <= this.teamKeyKnown(id)) return false;
    const mark = TEAM_KEY_KNOWN_PREFIX + id;
    this.addOpaque(mark, nextVaultRekey(this.list.opaque?.[mark], v, this.now()));
    return true;
  }

  /** The newest member list of the team `id` verified before its trust was replaced (`TEAM_LIST_FLOOR_PREFIX`); 0: none. */
  teamListFloor(id: string): number {
    return vaultRekeyVersion(this.list.opaque?.[TEAM_LIST_FLOOR_PREFIX + id]);
  }

  /** Records that a check of the team may only start at a member list above `seq`. */
  addTeamListFloor(id: string, seq: number): void {
    if (seq <= this.teamListFloor(id)) return;
    const mark = TEAM_LIST_FLOOR_PREFIX + id;
    this.addOpaque(mark, nextVaultRekey(this.list.opaque?.[mark], seq, this.now()));
  }

  /**
   * This device held key `v` of `id` under the account key that was replaced elsewhere, so whoever had that one may know it.
   * The change says so too, but only as far as the device that made it was shown the vault: a server can show a new device
   * an older list, or none (security audit 2026-12-29, fifteenth round). Nothing goes up for it here: the list waits for
   * the account's own (`outdate`), and goes up after the merge if that one says less. Hence the entry's own time, which is
   * older than the change's.
   */
  noteHeldBefore(id: string, v: number): void {
    const entry = this.list.entries[id];
    if (!entry || (entry.kind !== "personal" && entry.state !== "known")) return;
    const mark = (entry.kind === "personal" ? VAULT_REKEY_PREFIX : TEAM_REKEY_PREFIX) + id;
    const there = this.list.opaque?.[mark];
    if (v <= vaultRekeyVersion(there)) return;
    const raw = vaultRekeyVersion(there) > 0 ? { ...(there as object), v } : { v, at: entry.at };
    this.list = { ...this.list, opaque: { ...this.list.opaque, [mark]: raw } };
  }

  /**
   * The same for every key this device's list names, also one it never got: whoever had the old account key could open it,
   * and the server could bring it back once the change was made on a device it had shown nothing (security
   * audit 2026-12-31, sixteenth round).
   */
  noteListedBefore(): void {
    for (const [id, e] of Object.entries(this.list.entries)) {
      const anchored = e.anchor && "v" in e.anchor ? e.anchor.v : 0;
      const v = e.kind === "personal" ? Math.max(1, anchored, recordedVaultKey(this.list.opaque ?? {}, id)) : anchored;
      if (v > 0) this.noteHeldBefore(id, v);
    }
  }

  /** Records that the account comes into the team `id` by an invite (`TEAM_INVITED_PREFIX`). */
  noteInvited(id: string): void {
    if (!this.invited(id)) this.addOpaque(TEAM_INVITED_PREFIX + id, { at: this.now() });
  }

  invited(id: string): boolean {
    return this.list.opaque?.[TEAM_INVITED_PREFIX + id] !== undefined;
  }

  /** Records that the keys of the personal vault `id` up to version `v` may be known to someone else. */
  addVaultRekey(id: string, v: number): void {
    const mark = VAULT_REKEY_PREFIX + id;
    this.addOpaque(mark, nextVaultRekey(this.list.opaque?.[mark], v, this.now()));
  }

  /** Records the key (`h`, its teamKeyAnchor) that is about to replace version `v - 1` of the personal vault `id`. */
  addVaultKey(id: string, v: number, h: string): void {
    const mark = VAULT_REKEY_PREFIX + id;
    this.addOpaque(mark, nextVaultRekey(this.list.opaque?.[mark], v - 1, this.now()));
    this.addOpaque(`${VAULT_KEY_PREFIX}${id}:${v}:${h}`, { at: this.now() });
  }

  /** True while local changes wait for an upload. */
  waiting(): boolean {
    return this.pending;
  }

  /** Adds an opaque entry to this device's list and marks the list for upload. */
  private addOpaque(id: string, raw: { at: string } & Record<string, unknown>): void {
    this.list = { ...this.list, version: Math.max(this.list.version, this.accepted) + 1, opaque: { ...this.list.opaque, [id]: raw } };
    this.pending = true;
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
    this.noteSince();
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
          this.endSelfVouch(prev, remote);
          this.vouchStep(remote, {}, false);
          await this.apply(prev, this.list);
        } else if (remote) {
          this.endSelfVouch(this.list, remote);
          this.answer(remote);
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
