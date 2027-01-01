import {
  ApiError,
  ConflictKeyVersion,
  FolderConflictBody,
  ItemConflictBody,
  MAX_PAYLOAD_CHARS,
  type ApiClient,
  type FolderDto,
  type ItemDto,
  plainServerMessage,
} from "@vault/api-client";
import { VaultError, countOf, forkedFolderName, forkedSave, jumpedCount, laterCount, latestCount, newItemPayload, nextCount, olderFolderName, olderSave, withPasswordChange, type ItemPayload } from "@vault/core";
import { v5 as uuidv5, v7 as uuidv7, validate as isUuid } from "uuid";
import { namesTwice } from "./repeated.js";
import { losesSave, missesHeld, missesPassword } from "./saves.js";
import { drawn } from "./shown-name.js";
import type { SpaceCrypto } from "./space.js";
import {
  PERSONAL_SPACE,
  spaceOf,
  type CachedVault,
  type DroppedRow,
  type PendingOp,
  type PendingWrite,
  type PutFolderBody,
  type PutItemBody,
  type RejectedEntry,
  type VaultStorage,
} from "./storage.js";

/** Whether `id` is one forkCopies made: it follows from the row it copies. Every other id is random (v7). */
const copyId = (id: string): boolean => id[14] === "5";

/** The part of the api client the vault needs (lets tests pass an in-memory fake). */
export type VaultApi = Pick<
  ApiClient,
  "sync" | "putItem" | "deleteItem" | "restoreItem" | "putFolder" | "deleteFolder" | "restoreFolder"
>;

export type DecryptedItem = {
  id: string;
  folderId: string | null;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
  payload: ItemPayload;
  /**
   * Opaque identity of this exact version of the row (no plaintext). It changes whenever the
   * item's content changes (every save re-encrypts), locally or remotely, but not when the server merely
   * acknowledges a local write. Compare two snapshots' `version` to see whether a row changed.
   */
  version: string;
  /** Set on a conflict copy: the id of the item whose server version won. From the CONFLICT_FIELD field. */
  conflictOf?: string;
  /** True while a write to this row was refused by the server (see `rejected()`). */
  localOnly?: true;
};

export type DecryptedFolder = {
  id: string;
  parentId: string | null;
  revision: number;
  updatedAt: string;
  deletedAt: string | null;
  name: string;
  /** Opaque identity of this exact version of the row (see DecryptedItem.version). */
  version: string;
  localOnly?: true;
};

/**
 * The snapshot an edit was made from (`saveItem`/`saveFolder` `builtOn`). When the row changed
 * since, on another device included, the save becomes a conflict copy instead of an overwrite.
 */
export type SaveOptions<T> = { builtOn?: T };

/** Ciphertext changes on every encryption, so it identifies a version without revealing content. */
const itemVersion = (dto: ItemDto) => dto.payloadEnc;
/**
 * The ciphertext a decrypted item is of (PlainItem.enc): its item key as well. Without it, a server that served the held
 * content with a broken key had this device take what it had decrypted for that row's (security review 2026-12-26, tenth round).
 */
const itemEnc = (r: { wrappedItemKey: string; payloadEnc: string }) => `${r.wrappedItemKey}~${r.payloadEnc}`;
const folderVersion = (dto: FolderDto) => `${dto.parentId ?? ""}~${dto.nameEnc}`;

/** VaultError code of a sync answer that names a row twice (namesTwice). */
const REPEATED_ID = "repeated_id";
/** The notice for a team row served in a form this device can't open while it holds one it can (see `judge`). */
const UNREADABLE_COPY = "unreadable_copy";
/** The notice for an item that was replaced by a save this app can't read, though its key opens it. */
const NEWER_APP_COPY = "newer_app_copy";
/** The notice for a row whose save count went up by more than apps ever add (jumpedCount). */
const COUNT_JUMPED = "count_jumped";

/** The notice for live rows the server no longer has. */
const PURGED = "purged";

/** The notice for a row that came back as an older save than the copy this device had to drop (see Vault.dropped). */
export const OLDER_COPY_RETURNED = "older_copy_returned";

/** The notice for a save the server replaced by another one that may be the later (see `forkedSave`). */
export const FORKED_SAVE = "forked_save";

/** Marks the counts of discarded saves (Vault.discarded) among those kept of a space dropped here (`heldCounts`). */
export const DISCARDED_PREFIX = "discarded:";

type Verdict = "take" | "newer" | "jump" | "fork" | "older" | "junk" | "unreadable" | "unknown";
/** The held rows, by what to do with the served copy of each. `replaced`: every one whose served copy goes in (`take`, `newer`). */
type Judged<T> = { newer: T[]; older: T[]; junk: ReadonlySet<string>; forked: T[]; jumped: T[]; unknown: T[]; unreadable: number; replaced: T[] };

/** A conflict copy ready to be queued: of `held`, called `name`. By the id of the item it copies. */
type ForkCopy = { held: ItemDto; name: string; write: PutItemWrite };
type ForkCopies = Map<string, ForkCopy>;

export type SyncError = { code: string; message: string; at: string };

export type VaultStatus = {
  pending: number;
  rejected: number;
  syncing: boolean;
  lastSyncAt: string | null;
  /** The last failure. Only a fully successful sync run clears it. */
  lastError: SyncError | null;
  /**
   * What this device found wrong with the copies the server sends (an older or unreadable one, a false move), until it
   * is settled or the vault locks. Also in `lastError` while nothing else is, but said apart: a server that rolls an
   * item back could otherwise hide the warning behind a failing sync (security review 2026-12-23).
   */
  warning: SyncError | null;
  /** Sync runs in a row that failed on a network, server, client or storage error. */
  consecutiveFailures: number;
};
export type RejectedWrite = { id: string; op: PendingOp; message: string; at: string };
/**
 * An item or folder with refused writes, as the apps list them. `name`: null when it can't be told. `trashed`: the
 * list of items doesn't show it. `canSave`: `saveRefused` can send it again.
 */
export type RefusedChange = { id: string; kind: "item" | "folder"; name: string | null; trashed: boolean; canSave: boolean; message: string; at: string };
/** An item this app can't open; `deletedAt`: it is in the trash. `deleteItem` and `restoreItem` work on it. */
export type UnsupportedItem = { id: string; reason: string; deletedAt: string | null };

export type VaultOptions = {
  /** The api of this space (see `spaceApi`). */
  api: VaultApi;
  storage: VaultStorage;
  /** This space's crypto. The vault owns it from now on: `lock()` wipes it. */
  crypto: SpaceCrypto;
  /** `"personal"` or the team id. */
  spaceId: string;
  userId: string;
  /** Clock (tests). */
  now?: () => Date;
  /**
   * Personal vault: of the ids the server says moved into a team, the ones a team of this user really holds now.
   * Only those personal copies go; the rest stay (a server can't make items vanish by calling them moved).
   * Without it, none go. `payload`: the copy this device holds. True: a team holds that same content; false: only an
   * item with this id and other content, which any member could have written; null: no team that could be asked has it, but
   * not every team could be.
   */
  movedTo?: (items: readonly { id: string; payload?: ItemPayload }[]) => Promise<ReadonlyMap<string, boolean | null>>;
  /**
   * Whether writes under key version `v` must wait here (VAULT_KEY_CHANGE_NEEDED): someone else may know that key, so
   * nothing new goes to the server under it. They stay queued, and go out once the vault has its next key.
   */
  holdWrites?: (v: number) => boolean;
  /** Save counts this device held of the space before it was dropped here (CachedTeams.droppedCounts). */
  dropped?: readonly [string, DroppedRow][];
};

/** SyncError and VaultError code: this vault's key may be known to someone else, and has to change before anything new is sent. */
export const VAULT_KEY_CHANGE_NEEDED = "vault_key_change_needed";
export const VAULT_KEY_CHANGE_MESSAGE =
  "This vault still has the key from before you re-encrypted your account. Changes stay on this device until its key has been changed.";

/** The rows of `d` whose counts weren't read yet. */
const rowsOfDropped = (d: DroppedRow | undefined): (ItemDto | FolderDto)[] => (d?.row ? [d.row, ...(d.more ?? [])] : []);

/** Both: the latest count, and every row (by content) not read yet. */
export function mergeDropped(a: DroppedRow | undefined, b: DroppedRow): DroppedRow {
  const enc = (x: ItemDto | FolderDto) => ("payloadEnc" in x ? x.payloadEnc : x.nameEnc);
  const count = latestCount(a?.count, b.count);
  const [row, ...more] = [...new Map([...rowsOfDropped(a), ...rowsOfDropped(b)].map((x) => [enc(x), x])).values()];
  return { ...(count === undefined ? {} : { count }), ...(row ? { row } : {}), ...(more.length > 0 ? { more } : {}), ...(a?.denied || b.denied ? { denied: true as const } : {}) };
}

/** Sets `k` to `d`, or removes it when that says nothing. */
function keepDropped(into: Map<string, DroppedRow>, k: string, d: DroppedRow): void {
  if (d.count !== undefined || d.row) into.set(k, d);
  else into.delete(k);
}

/** Thrown by plaintext accessors and writes after `lock()`, until `unlock()`. */
export class VaultLockedError extends VaultError {
  constructor() {
    super("vault_locked", "The vault is locked");
    this.name = "VaultLockedError";
  }
}

/**
 * A team write was refused because the team's key changed (a rotation): the write waits in the
 * queue until `unlock()` hands over the new key's crypto, which re-encrypts it.
 */
export class StaleKeyError extends VaultError {
  constructor() {
    super("stale_key", "The team key changed; waiting for the new key");
    this.name = "StaleKeyError";
  }
}

/** Why a queued team write is refused when the key it was encrypted under is gone. */
export const STALE_KEY_MESSAGE = "this edit was encrypted with a team key that has since been replaced";
/** A team write the server answers 404 to, also as a create: this user can't write to the team any more. */
/** Said by the extension and the app for a team this admin removed someone from, while its key hasn't changed yet. */
export const unfinishedRemoval = (team: string): string =>
  `Removing someone from ${team} isn't finished: they can't open it any more, but the team's key hasn't changed yet. It is tried again at the next sync; if this stays, finish it in the web app's team settings.`;

/** Ids tried for an item that is put back in My vault before a random one is taken (see strayId). */
const STRAY_IDS = 5;

/** Saves one push may make again under a new id (a move, a conflict copy) before the rest wait, refused. */
export const MAX_MOVES_PER_RUN = 20;
export const KEPT_MOVING_MESSAGE = "the server kept refusing this item, so it wasn't sent again: check it before you send it";

export const NO_TEAM_ACCESS_MESSAGE = "you can't save to this team any more: you may have been removed from it";
/** A row the server lost after a team key change: only sent again when the user says so (see requeueAfterRollback). */
export const OLDER_KEY_RESTORE_MESSAGE =
  "the server lost this, and it was from before the team's key changed: check it before you send it again (someone who was removed may have made it)";

/**
 * The server only has a row for this that its key doesn't open, and the copy held here is from before a key change: only
 * sent again when the user says so, as above (see recoverFormer).
 */
export const OLDER_KEY_COPY_MESSAGE =
  "the server's copy of this is damaged, and this one is from before the key changed: check it, then save it again to put it back";

/** As above, where the server's copy opens, but is an older save than this one, or another one made next to it. */
export const NEWER_KEY_COPY_MESSAGE =
  "the server has an older or different version of this, and this one is from before the key changed: check it, then save it again to put it back";

/** As above, where the server doesn't have the item at all any more. */
export const GONE_COPY_MESSAGE =
  "the server doesn't have this any more: you may have deleted it on another device, or together with items that couldn't be opened. Save it again to put it back, or discard it if you did mean to delete it";

/** The refused changes this device made itself of a copy it held: gone once the server has it, or a later one (settleRefused). */
const isOwnCopy = (message: string): boolean =>
  [REPAIRED_OFTEN_MESSAGE, OLDER_KEY_COPY_MESSAGE, NEWER_KEY_COPY_MESSAGE, GONE_COPY_MESSAGE].includes(message);

/** A repair that keeps being undone (see sendAgain) waits for the user. */
export const REPAIRED_OFTEN_MESSAGE =
  "someone keeps replacing this by something that is older or can't be opened, so this device stopped putting it back by itself: save it again to put it back";

/**
 * How often a device puts one item right by itself in an hour: junk is short and what goes over it isn't, so a team
 * member could use up a colleague's hourly write limit (security audit 2026-12-27, twelfth round). With this, all items of
 * a full team fit in that limit. Fewer in the trash: there the item goes to everyone three times (restored, saved,
 * trashed), so of a team that is more than half full, not every item fits.
 *
 * Over an older save that opens it may be done more often: that is mostly another device putting its own, older copy over
 * the junk, and then everyone would keep seeing that one. Only someone with the key can make a short one.
 */
const REPAIRS_PER_HOUR = 3;
const TRASH_REPAIRS_PER_HOUR = 2;
const OLDER_REPAIRS_PER_HOUR = 10;
const HOUR_MS = 3_600_000;

/**
 * Conflict copies a device sends by itself of one item in an hour. A team member who keeps overwriting an item could otherwise
 * fill the storage of a colleague, whom the copies are charged to (security audit 2026-12-28, thirteenth round). Later ones
 * wait for the user.
 */
const COPIES_PER_HOUR = 3;
/**
 * Of those that wait for one item, besides the user's own saves: the first and the newest ones. Without an end a member who
 * kept saving filled this device with them, and each had to be discarded by hand (security audit 2026-12-31, sixteenth round).
 */
export const COPIES_WAITING = 5;
/** What tells one ciphertext from another: the last signs of it. */
const endOf = (enc: string): string => enc.slice(-24);
export const COPIED_OFTEN_MESSAGE =
  "other versions of the same item keep coming, so this device stopped saving copies of it by itself: save this one if you need it, or discard it";

/** The storage adapter failed to save the cache. */
export class VaultStorageError extends VaultError {
  constructor(cause: unknown) {
    super("storage_error", "Saving the offline cache failed: " + errMessage(cause));
    this.name = "VaultStorageError";
  }
}

/**
 * Reserved item field marking a conflict copy; its value is the id of the original item.
 * The `vault:` prefix keeps it apart from fields users name themselves.
 */
export const CONFLICT_FIELD = "vault:conflictOf";

export const FOLDER_DELETED_MESSAGE = "folder was deleted on another device";

/** Sync runs started back to back by one `sync()` call while edits keep arriving. */
const MAX_RUNS = 3;
/** Queued writes between saves inside Vault.batch. */
const BATCH_CHECKPOINT = 200;
/** Acks between cache saves while a push runs (see Vault.push). */
const PUSH_PERSIST_EVERY = 50;

/**
 * After this many failed runs in a row on anything but a plain network error (a proxy answering
 * garbage, a server bug ...) `lastError.code` becomes "stuck", so the UI can say "sync is stuck,
 * contact support". The queue is still kept.
 */
const STUCK_AFTER = 5;

type PlainItem = { enc: string; payload: ItemPayload } | { enc: string; error: string };
type PlainFolder = { enc: string; name: string; seq?: number } | { enc: string; error: string };
type PutItemWrite = Extract<PendingWrite, { op: "putItem" }>;
type PutFolderWrite = Extract<PendingWrite, { op: "putFolder" }>;
/** What a re-saved item edit lost to (see Vault.moveItem). */
type LostTo = ItemDto | "unknown" | "moved" | null;

/** Why a push stopped. `pull`: the server answered (or we just need the key), so still pull. */
type Stop = { error: SyncError; pull: boolean; failure: boolean };

/** `edit` of item `id` as a new item beside it (CONFLICT_FIELD). */
const conflictCopy = (edit: ItemPayload, id: string, now: Date): ItemPayload =>
  newItemPayload({
    ...edit,
    name: `${edit.name} (conflict ${now.toISOString()})`,
    fields: [...edit.fields.filter((f) => f.name !== CONFLICT_FIELD), { name: CONFLICT_FIELD, value: id, hidden: false }],
  });

/** VaultError code of a save that doesn't fit in what the server takes for one item. */
export const ITEM_TOO_LARGE = "item_too_large";
export const ITEM_TOO_LARGE_MESSAGE =
  "This item is too large to save. Shorten its notes, or make its fields and addresses shorter or fewer, and save it again.";

const tooLarge = (body: { payloadEnc: string }): boolean => body.payloadEnc.length > MAX_PAYLOAD_CHARS;

/**
 * Encrypts `payload`; one that is too large goes without its largest old passwords, if it fits then. No form can remove
 * those, so a team member could fill an item with them and nobody could give it a new password (security review
 * 2026-12-25, eighth round). Without an outcome that fits: all of it, too large.
 */
async function encryptToFit<E extends { payloadEnc: string }>(payload: ItemPayload, encrypt: (p: ItemPayload) => Promise<E>): Promise<{ payload: ItemPayload; enc: E }> {
  const enc = await encrypt(payload);
  if (!tooLarge(enc)) return { payload, enc };
  // Four characters of ciphertext are three bytes; a character of JSON is at least one.
  let over = Math.ceil(((enc.payloadEnc.length - MAX_PAYLOAD_CHARS) * 3) / 4) + 2;
  const drop = new Set<object>();
  for (const h of [...payload.passwordHistory].sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)) {
    if (over <= 0) break;
    drop.add(h);
    over -= JSON.stringify(h).length;
  }
  if (over > 0) return { payload, enc };
  const less = newItemPayload({ ...payload, passwordHistory: payload.passwordHistory.filter((h) => !drop.has(h)) });
  return { payload: less, enc: await encrypt(less) };
}

/** A name as a notice quotes it. */
const shortName = (name: string): string => (name.length > 60 ? `${name.slice(0, 60)}…` : name);

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** A server verdict: an ApiError whose body the server itself produced. */
const verdict = (e: unknown): e is ApiError => e instanceof ApiError && e.serverBody;

/** A write the server refused for good: only its own 400/413 validation answers. */
const isPermanent = (e: ApiError) => e.code === "validation" && (e.status === 400 || e.status === 413);

/**
 * Client-side vault state and sync engine.
 *
 * State is kept as the server's rows (as last seen) plus an overlay of local writes: the `pending`
 * queue, and writes the server refused (`rejected`). What the accessors show is the overlay applied
 * to the server rows, so a pull or a reset never hides a local edit, and discarding a refused write
 * simply reveals the server copy again.
 *
 * `sync()` pushes the queue in order and then pulls. Nothing the user wrote is dropped silently:
 * - an item PUT that loses a race (409) keeps the server's version and re-saves the local edit as
 *   a new "conflict copy" item (a 409 that shows our own write committed is just an ack);
 * - a PUT the server answers 404 (the row was purged) is retried as a create under the same id;
 * - network, server, client and storage errors leave the queue untouched for the next `sync()`;
 * - only the server's own 400/413 `validation` answer refuses a write; it stays applied locally
 *   (`localOnly`) and is listed in `rejected()` until saved again or discarded;
 * - after a server rollback, local rows the server lost are queued again.
 *
 * Folder renames are last-writer-wins: on a folder 409 the write is retried once against the
 * server's current revision. A folder name is cheap to retype and a "conflict copy" of a folder
 * would be clutter. If the folder was deleted remotely, the rename is listed in `rejected()`.
 *
 * The cache in storage is ciphertext only. Decrypted values live in memory until `lock()`. Rows
 * are decrypted eagerly but incrementally: only when their ciphertext changed.
 */
export class Vault {
  private readonly api: VaultApi;
  private readonly storage: VaultStorage;
  private readonly userId: string;
  private readonly spaceId: string;
  private readonly clock: () => Date;
  private readonly movedTo: VaultOptions["movedTo"];
  private readonly holdWrites: ((v: number) => boolean) | undefined;
  /** Pulls that completed (pullsDone): a caller can tell whether its sync really reached the server. */
  private pulls = 0;
  private key: SpaceCrypto | null;
  /** The team key version of this space's crypto (null: the personal vault). Kept while locked. */
  private keyVersion: number | null;
  /** The highest team key version the server refused a write under (see StaleKeyError). */
  private staleKey: number | null = null;
  /**
   * For queued team edits caught by a key rotation: the plaintext (JSON) of the server copy each was
   * built on, so a rotated row that still holds that content can be built on (see unchangedBase).
   * Memory only; lock() clears it.
   */
  private readonly staleBases = new Map<string, string>();
  private batchDepth = 0;
  private batchDirty = false;
  private batchQueued = 0;
  /** Cryptos dropped by lock() or unlock(), wiped once no operation holds them (see usingKey). */
  private retired: SpaceCrypto[] = [];
  /** Cryptos of older key versions of this team, kept to open writes queued under them (see unlock). */
  private previous: SpaceCrypto[] = [];
  /**
   * Team spaces: the key version the last completed pull ran under. From then on a server row must open under the
   * current key: rotation re-encrypts every row, so one that only an older key opens is a pre-rotation copy a server
   * serves to roll an item back, and it is shown as unreadable. Before that pull, cached rows from before a rotation
   * stay readable with the kept older keys.
   */
  private pulledUnder: number | null = null;
  /** Rows (`i:id`, `f:id`) last opened with a kept older key: checked again once a pull ran under the current key. */
  private readonly openedByKept = new Set<string>();
  /** Bumped by lock(): an operation that started before a lock must not show its result. */
  private lockGen = 0;
  /** Writes whose cached ciphertext no kept crypto opened, already given one full pull (resolveKey). */
  private readonly deferredOnce = new Set<string>();
  private keyUsers = 0;
  /** Operations running under usingKey (saves, decrypts, conflict copies): idle() waits for them. */
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Set by close(): nothing is queued or saved any more. */
  private closed = false;

  private revision: number;
  /** The server's sync epoch at the last pull; sent with `since` so a restore forces a reset. */
  private epoch: string | undefined;
  /** The server's copies, as last seen. */
  private readonly srvItems = new Map<string, ItemDto>();
  private readonly srvFolders = new Map<string, FolderDto>();
  private pending: PendingWrite[];
  private rejectedEntries: RejectedEntry[];
  /** When this device put an item right by itself in the last hour (REPAIRS_PER_HOUR); junk and older saves apart. */
  private readonly repairs = new Map<string, number[]>();
  /** When this device queued a conflict copy of an item by itself in the last hour (COPIES_PER_HOUR). */
  private readonly copied = new Map<string, number[]>();
  /** Server rows with the overlay applied. */
  private viewItems = new Map<string, ItemDto>();
  private viewFolders = new Map<string, FolderDto>();

  private readonly plainItems = new Map<string, PlainItem>();
  private readonly plainFolders = new Map<string, PlainFolder>();
  private snapItems: readonly DecryptedItem[] | null = null;
  private snapFolders: readonly DecryptedFolder[] | null = null;
  private snapUnsupported: readonly UnsupportedItem[] | null = null;

  private readonly listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  /** The write currently being pushed: never coalesced into. */
  private pushing: PendingWrite | null = null;
  /** While a push runs, ack saves are coalesced (see push). */
  private inPush = false;
  private unsavedAcks = 0;
  /** The next pull must be a full one (a 409 came without the server's copy). */
  private forceFull = false;
  /**
   * A pull held back rows it couldn't judge (locked, or under a key this device doesn't have yet: see `judge`). The
   * next unlock asks for everything again. Saved, so a restart doesn't forget it.
   */
  private heldBack = false;
  /**
   * The save counts of rows (`i:id`, `f:id`) this device held and the server took away (a purge, a restore from a
   * backup, a "not found"). Without them a server could drop a row first and then serve an older save of it, with
   * nothing left to compare it with. A row the count of which isn't known yet (locked, or its plaintext is of a local
   * edit) keeps its ciphertext until the next decrypt reads it (settleDropped). Saved with the cache.
   */
  private readonly dropped = new Map<string, DroppedRow>();
  /**
   * The same of refused saves the user discarded: the server saw them, so the next save counts above them. With the same
   * count, a server could serve the discarded one as the current one later. Nothing is told about these.
   */
  private readonly discarded = new Map<string, DroppedRow>();
  /**
   * Personal vault: rows of `srvItems` the server says moved into a team while no team of this user has them. This device
   * may hold the only copy (whoever has a session can move an item, with junk in its place), so a full sync doesn't drop
   * them, they count as not sent, and the next pull that still finds no team with them saves them under a new id
   * (security review 2026-12-26, tenth round). Not before every team was asked: the user may have moved them. Saved with
   * the cache.
   */
  private readonly strays = new Set<string>();
  /**
   * My vault: this device keeps the items the server calls moved (`strays`). False for a cache of an older app (0.1.44), which
   * only said so once: the first full pull then asks about each live item that is gone (recoverFormer), where it would go
   * without a word (security audit 2026-12-28, thirteenth round). Saved with the cache.
   */
  private knowsMoved: boolean;
  /**
   * Items held before the account key changed, by id, until the next pull has the server's (CachedVault.former). In a team:
   * those a pull replaced after a key change while the vault locked, until they could be checked (recoverFormer).
   */
  private readonly former = new Map<string, ItemDto>();
  private saving: Promise<void> = Promise.resolve();

  private lastSyncAt: string | null = null;
  private lastError: SyncError | null = null;
  /**
   * What a sync found the server doing wrong and undid or held back (a rollback, a false move), by code: shown until
   * lock. One never takes the place of another (security review 2026-12-23).
   */
  private readonly notices = new Map<string, SyncError>();
  /** What the account has to say, told with this vault's own (setAccountNotice). */
  private accountNotice: SyncError | null = null;
  /** What the notices about single rows named so far, by row id: a later one must not take an earlier one's place. */
  private readonly told = { newer: new Map<string, string>(), forkedItems: new Map<string, string>(), forkedFolders: new Map<string, string>(), movedChanged: new Map<string, string>(), jumped: new Map<string, string>() };
  /** Live rows the server no longer has: normal when another device deleted them, so told apart from `notices`. */
  private purged: SyncError | null = null;
  private consecutiveFailures = 0;
  private rejectedThisRun = 0;
  /** Teams: per item the copy held here that the user saved on this device, by `endOf`. */
  private readonly ownSaves = new Map<string, string>();
  /** Whether the team answered this user in this run (stillInTeam); null: not asked yet. */
  private answered: boolean | null = null;
  /** Writes saved again under a new id (moves, conflict copies) in this run: see MAX_MOVES_PER_RUN. */
  private movesThisRun = 0;

  private constructor(o: VaultOptions, cache: CachedVault) {
    this.api = o.api;
    this.storage = o.storage;
    this.userId = o.userId;
    this.spaceId = o.spaceId;
    this.clock = o.now ?? (() => new Date());
    // The crypto holds its own key copy (lock() wipes it), so the caller may wipe theirs at once.
    assertSpace(o.spaceId, o.crypto);
    this.movedTo = o.movedTo;
    this.holdWrites = o.holdWrites;
    this.key = o.crypto;
    this.keyVersion = o.crypto.putExtra?.keyVersion ?? null;
    this.revision = cache.revision;
    this.epoch = cache.epoch;
    this.pulledUnder = cache.keyVersion ?? null;
    this.heldBack = cache.heldBack === true;
    this.knowsMoved = o.spaceId !== PERSONAL_SPACE || cache.knowsMoved === true || cache.items.length === 0;
    this.forceFull = this.heldBack || !this.knowsMoved;
    for (const f of cache.folders) this.srvFolders.set(f.id, f);
    for (const i of cache.items) this.srvItems.set(i.id, i);
    this.pending = cache.pending;
    this.rejectedEntries = cache.rejected ?? [];
    for (const [k, d] of cache.dropped ?? []) this.dropped.set(k, d);
    for (const [k, d] of cache.discarded ?? []) this.discarded.set(k, d);
    for (const id of cache.strays ?? []) this.strays.add(id);
    for (const i of cache.former ?? []) this.former.set(i.id, i);
    for (const [id, end] of cache.ownSaves ?? []) this.ownSaves.set(id, end);
    this.rebuildView();
  }

  /** Loads this space's cache slot (no other slot is ever read or written) and decrypts it. */
  static async open(o: VaultOptions): Promise<Vault> {
    const loaded = await o.storage.load(o.userId, o.spaceId);
    const fresh = !loaded || loaded.userId !== o.userId || spaceOf(loaded) !== o.spaceId;
    const cache: CachedVault = fresh
      ? { userId: o.userId, spaceId: o.spaceId, revision: 0, folders: [], items: [], pending: [], rejected: [] }
      : loaded;
    const v = new Vault(o, cache);
    for (const [k, d] of o.dropped ?? []) {
      const gone = k.startsWith(DISCARDED_PREFIX);
      const into = gone ? v.discarded : v.dropped;
      const row = gone ? k.slice(DISCARDED_PREFIX.length) : k;
      into.set(row, mergeDropped(into.get(row), d));
    }
    if (fresh || o.dropped?.length) await v.persist();
    await v.decryptAll();
    return v;
  }

  /** Queue counts for a user without opening the vault (no key needed), e.g. for a lock screen. */
  static async peekStatus(
    storage: VaultStorage,
    userId: string,
    spaceId: string = PERSONAL_SPACE,
  ): Promise<{ pending: number; rejected: number }> {
    const c = await storage.load(userId, spaceId);
    if (!c || c.userId !== userId || spaceOf(c) !== spaceId) return { pending: 0, rejected: 0 };
    return { pending: c.pending.length + (c.strays?.length ?? 0), rejected: (c.rejected ?? []).length };
  }

  // ---- accessors ----

  /** All decryptable items, trash included (see `filterItems`). Stable until the next change. */
  items(): readonly DecryptedItem[] {
    this.requireKey();
    if (!this.snapItems) {
      const local = this.localOnlyIds();
      const out: DecryptedItem[] = [];
      for (const dto of this.viewItems.values()) {
        const p = this.plainItems.get(dto.id);
        if (!p || p.enc !== itemEnc(dto) || !("payload" in p)) continue;
        // Written by whoever saved the item, so a teammate can put anything there: only an item id counts, as apps make a
        // link of it (security review 2026-12-24, sixth round).
        const marked = p.payload.fields.find((f) => f.name === CONFLICT_FIELD)?.value;
        const conflictOf = marked !== undefined && isUuid(marked) ? marked : undefined;
        out.push(
          Object.freeze({
            id: dto.id,
            folderId: dto.folderId,
            revision: dto.revision,
            updatedAt: dto.updatedAt,
            deletedAt: dto.deletedAt,
            payload: p.payload,
            version: itemVersion(dto),
            ...(conflictOf !== undefined ? { conflictOf } : {}),
            ...(local.has(dto.id) ? { localOnly: true as const } : {}),
          }),
        );
      }
      this.snapItems = Object.freeze(out);
    }
    return this.snapItems;
  }

  /** All decryptable folders, deleted ones included. Stable until the next change. */
  folders(): readonly DecryptedFolder[] {
    this.requireKey();
    if (!this.snapFolders) {
      const local = this.localOnlyIds();
      const out: DecryptedFolder[] = [];
      for (const dto of this.viewFolders.values()) {
        const p = this.plainFolders.get(dto.id);
        if (!p || p.enc !== dto.nameEnc || !("name" in p)) continue;
        out.push(
          Object.freeze({
            id: dto.id,
            parentId: dto.parentId,
            revision: dto.revision,
            updatedAt: dto.updatedAt,
            deletedAt: dto.deletedAt,
            name: p.name,
            version: folderVersion(dto),
            ...(local.has(dto.id) ? { localOnly: true as const } : {}),
          }),
        );
      }
      this.snapFolders = Object.freeze(out);
    }
    return this.snapFolders;
  }

  /**
   * Items this client can't read: `unsupported_payload` (written by a newer app: "update the app")
   * or `decrypt` (corrupt). They stay in the cache as received and are never re-encrypted.
   */
  unsupported(): readonly UnsupportedItem[] {
    this.requireKey();
    if (!this.snapUnsupported) {
      const out: UnsupportedItem[] = [];
      for (const dto of this.viewItems.values()) {
        const p = this.plainItems.get(dto.id);
        if (p && p.enc === itemEnc(dto) && "error" in p) out.push({ id: dto.id, reason: p.error, deletedAt: dto.deletedAt });
      }
      this.snapUnsupported = Object.freeze(out);
    }
    return this.snapUnsupported;
  }

  /**
   * The server's rows this key doesn't open, trash included: damaged, or put there by someone without the key (who had
   * a session). Not those a newer app wrote, nor anything of this device that still has to be sent.
   */
  undecryptable(): { itemIds: string[]; folderIds: string[] } {
    this.requireKey();
    const waiting = new Set([...this.pending.map((w) => w.id), ...this.rejectedEntries.map((r) => r.id)]);
    const closed = (rows: Map<string, { id: string }>, plain: Map<string, object>, enc: (id: string) => string) =>
      [...rows.keys()].filter((id) => {
        const p = plain.get(id) as { enc: string; error?: string } | undefined;
        return !waiting.has(id) && p?.enc === enc(id) && p.error === "decrypt";
      });
    return {
      itemIds: closed(this.srvItems, this.plainItems, (id) => itemEnc(this.srvItems.get(id)!)),
      folderIds: closed(this.srvFolders, this.plainFolders, (id) => this.srvFolders.get(id)!.nameEnc),
    };
  }

  /**
   * Resolves once a running sync, every operation in flight (a save still encrypting included) and
   * every queued cache save have finished (never rejects).
   */
  async idle(): Promise<void> {
    for (;;) {
      await Promise.allSettled([...this.inFlight]);
      await this.running?.catch(() => undefined);
      await this.saving;
      if (this.inFlight.size === 0 && !this.running) return;
    }
  }

  /**
   * Ends this vault for good (sign-out, account wipe, another tab taking over): locks it, and from
   * now on nothing is queued or written to storage. A save still in flight rejects with
   * VaultLockedError and its write is dropped. Await `idle()` afterwards before clearing storage.
   */
  close(): void {
    this.closed = true;
    this.lock();
  }

  /** True after `close()`. */
  isClosed(): boolean {
    return this.closed;
  }

  /** The server's revision as of the last sync: everything shown is at most this new. Works while locked. */
  syncedRevision(): number {
    return this.revision;
  }

  /** My vault: something the user has to know about the account, in `status().warning` until it is taken back. */
  setAccountNotice(notice: SyncError | null): void {
    if (notice?.message === this.accountNotice?.message) return;
    this.accountNotice = notice;
    this.changed();
  }

  /** Works while locked (holds no secrets). */
  status(): VaultStatus {
    const returned = this.returnedOlder();
    const found = [...(returned ? [returned] : []), ...(this.accountNotice ? [this.accountNotice] : []), ...[...this.notices.values()].reverse()];
    // All of them, in one: the apps show one line per vault.
    const warning = found[0] ? { ...found[0], message: found.map((n) => n.message).join(" ") } : null;
    return {
      pending: this.pending.length + this.strays.size,
      rejected: this.toldRefused().length,
      syncing: this.running !== null,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError ? { ...this.lastError } : (warning ?? (this.purged ? { ...this.purged } : null)),
      // Items gone after a purge are normal when another device deleted them: told in `lastError` only.
      warning,
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  /** What the server doesn't have, as the cache holds it. Works while locked. */
  unsent(): Pick<CachedVault, "pending" | "rejected"> {
    return { pending: this.pending.map((w) => ({ ...w })), rejected: this.rejectedEntries.map((r) => ({ ...r })) };
  }

  /** Writes the server refused (quota, limits ...). Their rows show `localOnly`. Works while locked. */
  rejected(): RejectedWrite[] {
    return this.toldRefused().map(({ id, op, message, at }) => ({ id, op, message, at }));
  }

  /** The items and folders among `rejected()`, each once, the newest first. Those in the trash too. Needs the key. */
  refused(): RefusedChange[] {
    const items = new Map(this.items().map((i) => [i.id, i]));
    const folders = new Map(this.folders().map((f) => [f.id, f]));
    const out = new Map<string, RefusedChange>();
    for (const { id, op, message, at } of [...this.toldRefused()].reverse()) {
      const seen = out.get(id);
      const kind = op.endsWith("Folder") ? "folder" : "item";
      const row = kind === "folder" ? folders.get(id) : items.get(id);
      const canSave = !!row && (op === "putItem" || op === "putFolder");
      if (seen) seen.canSave ||= canSave;
      else out.set(id, { id, kind, name: row ? drawn("name" in row ? row.name : row.payload.name) : null, trashed: !!row?.deletedAt, canSave, message, at });
    }
    return [...out.values()];
  }

  /**
   * Saves an item or folder of `refused()` again, as it is shown. The server takes no save of an item in the trash: that
   * one is restored, saved and trashed again.
   */
  async saveRefused(id: string): Promise<void> {
    const change = this.refused().find((r) => r.id === id);
    if (!change?.canSave) throw new VaultError("not_found", "No such change");
    if (change.kind === "folder") {
      const f = this.folders().find((x) => x.id === id)!;
      await this.saveFolder(id, f.name, f.parentId);
      return;
    }
    const item = this.items().find((i) => i.id === id)!;
    const srv = this.srvItems.get(id);
    // A repair: what is held here for the server's row is this very copy, so there is nothing newer it would go over.
    for (const { write } of this.toldRefused()) if (srv && write.id === id && write.op === "putItem" && write.body.payloadEnc === srv.payloadEnc) write.baseRevision = srv.revision;
    await this.batch(async () => {
      if (item.deletedAt !== null) await this.restoreItem(id);
      await this.saveItem(id, item.payload, item.folderId);
      if (item.deletedAt !== null) await this.deleteItem(id);
    });
  }

  /** The queue of writes not yet confirmed by the server, oldest first (ciphertext only). Works while locked. */
  pendingWrites(): PendingWrite[] {
    return JSON.parse(JSON.stringify(this.pending)) as PendingWrite[];
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * Drops the space crypto and the older-version ones it keeps (their key bytes are wiped:
   * `crypto.wipe()`) and every decrypted value. Plaintext accessors and writes then throw.
   */
  lock(): void {
    this.lockGen++;
    this.notices.clear();
    for (const names of Object.values(this.told)) names.clear();
    this.purged = null;
    if (this.key) this.retired.push(this.key);
    this.retired.push(...this.previous);
    this.key = null;
    this.previous = [];
    this.wipeRetired();
    this.plainItems.clear();
    this.plainFolders.clear();
    this.staleBases.clear();
    this.changed();
  }

  /**
   * Takes a space crypto (after `lock()`, or to replace the current one) and decrypts the cache
   * again. The vault owns `crypto` and every `previous` one from now on (lock() wipes them all).
   *
   * Team spaces: `previous` are cryptos of older key versions of the same team. They, and the
   * crypto being replaced when it is of an older version, are kept to open edits queued under those
   * versions, which are then re-encrypted under `crypto` (here, and before each push). An edit no
   * kept crypto can open is refused (`rejected()`, STALE_KEY_MESSAGE), never pushed or dropped
   * silently. A crypto of another space throws. Cryptos refused up front (closed vault, another
   * space) are wiped, so a caller never has to wipe what it passed.
   */
  async unlock(crypto: SpaceCrypto, opts: { previous?: SpaceCrypto[] } = {}): Promise<void> {
    try {
      if (this.closed) throw new VaultLockedError();
      assertSpace(this.spaceId, crypto);
      for (const p of opts.previous ?? []) assertSpace(this.spaceId, p);
    } catch (e) {
      for (const c of [crypto, ...(opts.previous ?? [])]) if (c !== this.key && !this.previous.includes(c)) c.wipe();
      throw e;
    }
    const next = crypto.putExtra?.keyVersion ?? null;
    const keep: SpaceCrypto[] = [];
    const candidates = new Set([...(opts.previous ?? []), ...(this.key ? [this.key] : []), ...this.previous]);
    candidates.delete(crypto);
    for (const c of candidates) {
      const v = c.putExtra?.keyVersion;
      const older = next !== null && v !== undefined && v < next;
      if (older && !keep.some((k) => k.putExtra?.keyVersion === v)) keep.push(c);
      else this.retired.push(c);
    }
    this.key = crypto;
    this.previous = keep;
    if (next !== this.keyVersion) this.notices.delete(UNREADABLE_COPY);
    this.keyVersion = next;
    if (this.heldBack) this.forceFull = true;
    if (next !== null) await this.usingKey(() => this.upgradeStale());
    // Rows the old crypto could not read get another try with this one.
    for (const [id, p] of this.plainItems) if ("error" in p) this.plainItems.delete(id);
    for (const [id, p] of this.plainFolders) if ("error" in p) this.plainFolders.delete(id);
    await this.decryptAll();
    this.changed();
  }

  /**
   * Team PUTs (queued or refused) not under the current key version: encrypted under an older one,
   * or cached server ciphertext re-queued without knowing its version (keyVersion absent).
   */
  private writesToUpgrade(): (PutItemWrite | PutFolderWrite)[] {
    const out: (PutItemWrite | PutFolderWrite)[] = [];
    for (const w of [...this.pending, ...this.rejectedEntries.map((r) => r.write)]) {
      if ((w.op === "putItem" || w.op === "putFolder") && this.needsUpgrade(w)) out.push(w);
    }
    return out;
  }

  private needsUpgrade(w: PutItemWrite | PutFolderWrite): boolean {
    const v = this.keyVersion;
    return v !== null && (w.body.keyVersion === undefined || w.body.keyVersion < v);
  }

  /** The kept crypto of key version `v` (current or previous), if any. */
  private cryptoFor(v: number | undefined): SpaceCrypto | undefined {
    if (v === undefined) return undefined;
    return [this.key, ...this.previous].find((c) => c?.putExtra?.keyVersion === v) ?? undefined;
  }

  /** unlock(): brings every queued and refused team PUT to the current key (see upgradeWrite). */
  private async upgradeStale(): Promise<void> {
    const todo = this.writesToUpgrade();
    if (todo.length === 0) return;
    for (const w of todo) {
      const inQueue = this.pending.includes(w);
      if (!(await this.upgradeWrite(w)) && inQueue && w.body.keyVersion !== undefined) {
        await this.reject(w, STALE_KEY_MESSAGE);
      }
    }
    this.rebuildView();
    await this.persist();
  }

  /**
   * Re-encrypts a team PUT's body under the current crypto, with the kept crypto that opens it: the
   * one of its key version, or (version unknown) the first kept one that can. True when the body is
   * now under the current key; false when no kept crypto opens it. Throws VaultLockedError while
   * locked.
   *
   * An item edit remembers the content of the server copy it was built on (staleBases), and builds
   * on the rotated row's revision only if that row still holds exactly this content, now or when its
   * push gets the 409 (see unchangedBase); otherwise the push forks a conflict copy, as for any lost
   * race. Folder renames are last-writer-wins and keep their base.
   */
  private async upgradeWrite(w: PutItemWrite | PutFolderWrite): Promise<boolean> {
    const cur = this.key;
    const version = this.keyVersion;
    if (!cur || version === null) throw new VaultLockedError();
    const known = w.body.keyVersion;
    const openers = known === undefined ? [cur, ...this.previous] : [this.cryptoFor(known)].filter((c) => !!c);
    for (const old of openers as SpaceCrypto[]) {
      if (w.op === "putItem") {
        const payload = await old.decryptItem(w.id, w.body.wrappedItemKey, w.body.payloadEnc).catch(() => null);
        if (!payload) continue;
        if (old === cur) {
          w.body = { ...w.body, keyVersion: version };
          return true;
        }
        const enc = await cur.encryptItem(w.id, payload);
        w.body = { folderId: w.body.folderId, ...enc, keyVersion: version };
        const srv = this.srvItems.get(w.id);
        let base = this.staleBases.get(w.id);
        if (base === undefined && srv && srv.revision === w.baseRevision) {
          // Not pulled since the rotation: the cached row is still the one the edit was built on.
          const was = await old.decryptItem(srv.id, srv.wrappedItemKey, srv.payloadEnc).catch(() => null);
          if (was) this.staleBases.set(w.id, (base = JSON.stringify(was)));
        }
        if (base !== undefined && srv && w.baseRevision !== null && srv.revision > w.baseRevision) {
          const now = await cur.decryptItem(srv.id, srv.wrappedItemKey, srv.payloadEnc).catch(() => null);
          if (now && JSON.stringify(now) === base) {
            w.baseRevision = srv.revision;
            this.staleBases.delete(w.id);
          }
        }
        return true;
      }
      const name = await old.decryptFolderName(w.id, w.body.nameEnc).catch(() => null);
      if (name === null) continue;
      // The count goes along unchanged: the same save, under the new key.
      const nameEnc = old === cur ? w.body.nameEnc : await cur.encryptFolderName(w.id, name);
      w.body = { parentId: w.body.parentId, nameEnc, keyVersion: version };
      return true;
    }
    return false;
  }

  /**
   * Before a team PUT goes out: brings `target` (a queued write, or the body of a re-put of cached
   * ciphertext) to the current key. False when it was refused instead (`owner` goes to rejected()):
   * a known older version no kept crypto opens. Cached ciphertext of unknown version that nothing
   * opens first waits for one full pull (StaleKeyError), and is refused if it still can't be opened.
   */
  private resolveKey(target: PutItemWrite | PutFolderWrite, owner: PendingWrite): Promise<boolean> {
    if (!this.needsUpgrade(target)) return Promise.resolve(true);
    return this.usingKey(async () => {
      if (await this.upgradeWrite(target)) {
        this.deferredOnce.delete(owner.id);
        return true;
      }
      if (target.body.keyVersion === undefined && !this.deferredOnce.has(owner.id)) {
        this.deferredOnce.add(owner.id);
        this.forceFull = true;
        throw new StaleKeyError();
      }
      this.deferredOnce.delete(owner.id);
      await this.reject(owner, STALE_KEY_MESSAGE);
      return false;
    });
  }

  // ---- writes ----

  /**
   * Creates (`id` null) or replaces an item. Returns its id. Clears a refused write of this item.
   * If the vault is locked while encrypting, the ciphertext is still queued, then VaultLockedError.
   */
  saveItem(
    id: string | null,
    payload: ItemPayload,
    folderId: string | null,
    opts: SaveOptions<DecryptedItem> = {},
  ): Promise<string> {
    return this.usingKey(() => this.saveItemNow(id, payload, folderId, opts));
  }

  private async saveItemNow(
    id: string | null,
    payload: ItemPayload,
    folderId: string | null,
    opts: SaveOptions<DecryptedItem>,
  ): Promise<string> {
    const key = this.requireKey();
    const gen = this.lockGen;
    const now = this.clock();
    const itemId = id ?? uuidv7();
    const existing = this.viewItems.get(itemId);
    const b = opts.builtOn;
    if (b && b.id !== itemId) throw new VaultError("invalid_argument", "builtOn is a different item");
    // What the user is editing: the snapshot the edit started from (`builtOn`, e.g. an editor
    // opened minutes ago), else the row as it is now (captured before any await).
    const seen = b ? (b.revision > 0 ? b.revision : null) : this.seenBase(itemId, existing);
    const seenVersion = b ? b.version : existing ? itemVersion(existing) : undefined;
    // This save takes the place of what was waiting to be put back under it. What it wasn't built on stays, beside it.
    const beside = await this.copiesBeside(this.repairsNotIn(itemId));
    let next = newItemPayload(payload);
    let enc;
    /** A pre-rotation server row this edit is built on: its revision and content (see staleBases). */
    let builtOnOld: { revision: number; json: string } | undefined;
    if (existing) {
      const prev = await this.plainPayload(key, existing);
      next = newItemPayload({ ...withPasswordChange(prev, next, now), editSeq: this.countAboveDropped("i:" + itemId, prev.editSeq) });
      // A cached row from before a rotation has its item key wrapped by an older team key: it gets
      // a fresh item key under the current one instead, and the content of the server row it is
      // built on is remembered, so the rotated row's 409 can be told apart from a remote edit.
      ({ payload: next, enc } = await encryptToFit(next, (p) => key.reencryptItem(itemId, existing.wrappedItemKey, p).catch(async (e: unknown) => {
        if (!(this.previous.length > 0 && e instanceof VaultError && e.code === "decrypt")) throw e;
        const srvOld = this.srvItems.get(itemId);
        if (srvOld) {
          const was = await this.openWithKept(key, (c) =>
            c.decryptItem(srvOld.id, srvOld.wrappedItemKey, srvOld.payloadEnc),
          ).catch(() => null);
          if (was) builtOnOld = { revision: srvOld.revision, json: JSON.stringify(was) };
        }
        return key.encryptItem(itemId, p);
      })));
    } else {
      next = newItemPayload({ ...next, editSeq: this.countAboveDropped("i:" + itemId) });
      ({ payload: next, enc } = await encryptToFit(next, (p) => key.encryptItem(itemId, p)));
    }
    // Queued, the server would refuse it, and the edit would wait on this device only.
    if (tooLarge(enc)) throw new VaultError(ITEM_TOO_LARGE, ITEM_TOO_LARGE_MESSAGE);
    // A crypto swapped by unlock() is not a lock: the body is brought to the new key before its push.
    const locked = this.lockGen !== gen || !this.key;
    if (!locked) this.plainItems.set(itemId, { enc: itemEnc(enc), payload: deepFreeze(next) });
    const srv = this.srvItems.get(itemId);
    const baseRevision = this.builtOnBase(itemId, seen, srv && itemVersion(srv) === seenVersion ? srv : undefined);
    if (builtOnOld && !locked && baseRevision === builtOnOld.revision && !this.staleBases.has(itemId)) {
      this.staleBases.set(itemId, builtOnOld.json);
    }
    if (this.clearRejected(itemId)) this.rebuildView();
    await this.enqueue({
      op: "putItem",
      id: itemId,
      body: { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc, ...keyVersionOf(key) },
      baseRevision,
      queuedAt: now.toISOString(),
    });
    for (const copies of beside) await this.queueOverruled(copies);
    if (beside.length > 0) {
      this.rebuildView();
      this.changed();
      await this.persist();
    }
    if (locked) throw new VaultLockedError();
    return itemId;
  }

  /** Moves an item to the trash. */
  deleteItem(id: string): Promise<void> {
    return this.simpleWrite("deleteItem", id, this.viewItems.has(id), this.srvItems.get(id));
  }

  /** Takes an item out of the trash (into no folder if its folder is gone). */
  restoreItem(id: string): Promise<void> {
    const shown = this.viewItems.has(id);
    for (const r of this.rejectedEntries) if (r.id === id) delete r.trashed;
    return this.simpleWrite("restoreItem", id, shown, this.srvItems.get(id));
  }

  /** Creates (`id` null) or renames/moves a folder. Returns its id. Clears a refused write of it. */
  saveFolder(
    id: string | null,
    name: string,
    parentId: string | null,
    opts: SaveOptions<DecryptedFolder> = {},
  ): Promise<string> {
    return this.usingKey(() => this.saveFolderNow(id, name, parentId, opts));
  }

  private async saveFolderNow(
    id: string | null,
    name: string,
    parentId: string | null,
    opts: SaveOptions<DecryptedFolder>,
  ): Promise<string> {
    const key = this.requireKey();
    const gen = this.lockGen;
    const now = this.clock();
    const folderId = id ?? uuidv7();
    // `above`: the folders come from the server, which could send a loop.
    const above = new Set<string>();
    for (let p = parentId; p !== null && !above.has(p); p = this.viewFolders.get(p)?.parentId ?? null) {
      if (p === folderId) throw new VaultError("invalid_parent", "A folder can't be moved into itself");
      above.add(p);
    }
    const existing = this.viewFolders.get(folderId);
    const b = opts.builtOn;
    if (b && b.id !== folderId) throw new VaultError("invalid_argument", "builtOn is a different folder");
    const seen = b ? (b.revision > 0 ? b.revision : null) : this.seenBase(folderId, existing);
    const seenVersion = b ? b.version : existing ? folderVersion(existing) : undefined;
    // The save count goes up from the highest this device has seen of the folder (served or its own).
    const prev = this.plainFolders.get(folderId);
    const seq = this.countAboveDropped("f:" + folderId, prev && "seq" in prev ? prev.seq : undefined);
    const nameEnc = await key.encryptFolderName(folderId, { name, seq });
    const locked = this.lockGen !== gen || !this.key;
    if (!locked) this.plainFolders.set(folderId, { enc: nameEnc, name, seq });
    const srv = this.srvFolders.get(folderId);
    const unchanged = srv && folderVersion(srv) === seenVersion;
    const baseRevision = this.builtOnBase(folderId, seen, unchanged ? srv : undefined);
    if (this.clearRejected(folderId)) this.rebuildView();
    await this.enqueue({
      op: "putFolder",
      id: folderId,
      body: { parentId, nameEnc, ...keyVersionOf(key) },
      baseRevision,
      queuedAt: now.toISOString(),
    });
    if (locked) throw new VaultLockedError();
    return folderId;
  }

  /** Deletes a folder; its items and subfolders move up to its parent (as the server does). */
  deleteFolder(id: string): Promise<void> {
    return this.simpleWrite("deleteFolder", id, this.viewFolders.has(id), this.srvFolders.get(id));
  }

  restoreFolder(id: string): Promise<void> {
    return this.simpleWrite("restoreFolder", id, this.viewFolders.has(id), this.srvFolders.get(id));
  }

  /**
   * Forgets the refused writes of a row: it goes back to the last server copy, or disappears if
   * it was never synced. Needs no key, so it also works while locked.
   *
   * Where the refused write is a copy this device kept in place of the server's (sendAgain), it goes from here until the next
   * sync brings what the server has. Shown on as if it were saved, a sign-out dropped the last good copy without asking
   * (security audit 2026-12-28, thirteenth round).
   *
   * Only what is shown goes: a copy put back under the user's own save (ownRefused) is listed next.
   */
  async discardRejected(id: string): Promise<void> {
    const told = this.toldRefused().filter((r) => r.id === id);
    if (told.length === 0) return;
    this.rejectedEntries = this.rejectedEntries.filter((r) => !told.includes(r));
    for (const { write: w } of told) {
      if (w.op === "putItem") {
        const srv = this.srvItems.get(id);
        if (srv) this.noteDropped("i:" + id, { ...srv, wrappedItemKey: w.body.wrappedItemKey, payloadEnc: w.body.payloadEnc }, this.discarded);
        if (srv && srv.payloadEnc === w.body.payloadEnc) {
          this.srvItems.delete(id);
          this.forceFull = true;
        }
      } else if (w.op === "putFolder") {
        const srv = this.srvFolders.get(id);
        if (srv) this.noteDropped("f:" + id, { ...srv, nameEnc: w.body.nameEnc }, this.discarded);
      }
    }
    this.rebuildView();
    this.changed();
    await this.persist();
    await this.decryptAll();
  }

  // ---- sync ----

  /**
   * Pushes the pending writes in order, then pulls. Concurrent calls share one run; edits made
   * during a run get a follow-up run (at most 3 in all). Works while locked, except that a 409
   * needing a conflict copy waits (the push stops there) until `unlock()`.
   *
   * Failures are recorded in `status()` and do not reject: a network, client or storage error
   * stops the push and skips the pull; a server error (`internal`, `rate_limited`) stops the push
   * but still pulls. `unauthorized` keeps the queue and is rethrown.
   */
  sync(): Promise<void> {
    if (this.closed && !this.running) return Promise.resolve();
    if (!this.running) {
      this.running = (async () => {
        try {
          for (let i = 0; i < MAX_RUNS; i++) {
            const ok = await this.runOnce();
            if (!ok || this.pending.length === 0) break;
          }
        } finally {
          this.running = null;
          this.changed();
        }
      })();
      this.changed();
    }
    return this.running;
  }

  /** One push + pull. True when it completed without stopping. */
  private async runOnce(): Promise<boolean> {
    this.rejectedThisRun = 0;
    this.movesThisRun = 0;
    this.answered = null;
    let stop: Stop | null;
    try {
      stop = await this.push();
      if (!stop || stop.pull) {
        try {
          await this.pull();
        } catch (e) {
          if (codeOf(e) === "unauthorized") throw e;
          stop = { error: this.errorOf(e), pull: false, failure: true };
        }
      }
    } catch (e) {
      this.lastError = this.errorOf(e);
      this.consecutiveFailures++;
      throw e;
    } finally {
      if (this.key) await this.decryptAll().catch(() => undefined);
    }
    if (stop) {
      if (stop.failure) this.consecutiveFailures++;
      const stuck =
        stop.failure && this.consecutiveFailures >= STUCK_AFTER && stop.error.code !== "network";
      this.lastError = stuck
        ? { code: "stuck", message: `${stop.error.code}: ${stop.error.message}`, at: stop.error.at }
        : stop.error;
      return false;
    }
    this.consecutiveFailures = 0;
    if (this.rejectedThisRun === 0) this.lastError = null;
    return true;
  }

  private errorOf(e: unknown): SyncError {
    const at = this.clock().toISOString();
    // The server's own wording is shown in the apps' status lines: one plain line, no links (plainServerMessage).
    if (e instanceof ApiError) return { code: e.code, message: serverSaid(e), at };
    if (e instanceof VaultError) return { code: e.code, message: e.message, at };
    return { code: "client_error", message: errMessage(e), at };
  }

  /**
   * Pushes until the queue is empty (null) or a write can't go through now (the Stop).
   *
   * Acks update the in-memory state (and the view) at once, but the cache is saved at most once
   * per PUSH_PERSIST_EVERY acks and once at the end of the run, also when it stops or throws.
   * Losing the unsaved acks to a crash is safe: those writes stay queued in the cache and are
   * pushed again; the server then answers a byte-identical 409 (or an idempotent delete/restore),
   * which is taken as the ack, so no conflict copy is made.
   */
  private async push(): Promise<Stop | null> {
    this.inPush = true;
    this.unsavedAcks = 0;
    let result: Stop | null = null;
    try {
      result = await this.pushLoop();
    } finally {
      this.inPush = false;
      if (this.unsavedAcks > 0) {
        this.unsavedAcks = 0;
        try {
          await this.persist();
        } catch (e) {
          result ??= { error: this.errorOf(e), pull: false, failure: true };
        }
      }
    }
    return result;
  }

  /** The cache save after an ack: deferred while a push runs (see push). */
  private ackPersist(): Promise<void> {
    if (!this.inPush) return this.persist();
    if (++this.unsavedAcks < PUSH_PERSIST_EVERY) return Promise.resolve();
    this.unsavedAcks = 0;
    return this.persist();
  }

  private async pushLoop(): Promise<Stop | null> {
    for (;;) {
      const w = this.pending[0];
      if (!w) return null;
      if (this.keyVersion !== null && this.holdWrites?.(this.keyVersion)) {
        const error = { code: VAULT_KEY_CHANGE_NEEDED, message: VAULT_KEY_CHANGE_MESSAGE, at: this.clock().toISOString() };
        return { error, pull: true, failure: false };
      }
      this.pushing = w;
      try {
        await this.pushOne(w);
      } catch (e) {
        if (codeOf(e) === "unauthorized") throw e;
        const error = this.errorOf(e);
        if (e instanceof VaultLockedError) return { error, pull: true, failure: false };
        // Waiting for the team's new key: not a failure, and the pull brings the rotated rows.
        if (e instanceof StaleKeyError) return { error, pull: true, failure: false };
        // A save answered behind what this device holds (rolled_back): the pull still runs, so a server restored from
        // a backup is seen as one and the queued writes move onto it (ninth review); else the device stalled for good.
        const serverAnswered = codeOf(e) === "internal" || codeOf(e) === "rate_limited" || (e instanceof VaultError && e.code === "rolled_back");
        return { error, pull: serverAnswered, failure: true };
      } finally {
        this.pushing = null;
      }
      this.changed();
    }
  }

  private async pushOne(w: PendingWrite): Promise<void> {
    switch (w.op) {
      case "putItem":
        return this.pushPutItem(w);
      case "putFolder":
        return this.pushPutFolder(w);
      case "deleteItem":
      case "restoreItem":
        return this.pushItemState(w);
      case "deleteFolder":
      case "restoreFolder":
        return this.pushFolderState(w);
    }
  }

  private async pushPutItem(w: PutItemWrite): Promise<void> {
    if (!(await this.resolveKey(w, w))) return;
    let body: PutItemBody = { ...w.body };
    let base = w.baseRevision;
    let recreated = false;
    let unfoldered = false;
    let rebased = false;
    let rolledBase = false;
    for (;;) {
      this.checkStale(body.keyVersion);
      try {
        const dto = await this.api.putItem(w.id, { ...body, baseRevision: base });
        const beside = await this.copiesBeside(await this.goesUnder(w, body, base));
        const own = !this.isRepair(w);
        const saved = this.ackItem(w, this.asSent(w.id, dto, body));
        if (own && this.spaceId !== PERSONAL_SPACE) this.ownSaves.set(w.id, endOf(body.payloadEnc));
        for (const copies of beside) await this.queueOverruled(copies);
        if (own) await this.settleOlder(w.id, body);
        return await saved;
      } catch (e) {
        if (!verdict(e)) throw e;
        if (e.code === "not_found") {
          if (base !== null && !recreated) {
            // The server purged it: recreate under the same id.
            recreated = true;
            base = null;
            continue;
          }
          // A team that answers 404 to a create too is one this user can't write to any more (removed, or being
          // removed): a copy under a new id would get the same answer, over and over. It waits, refused.
          // A conflict copy's id is the exception, once: any member can work it out and take it in a vault of their own.
          // And so is one where the team does answer: then the id is in another vault, as after a restore from a backup of
          // before the item was moved here. It goes on under another id, the same on every device that still has it
          // (security audit 2026-12-31, sixteenth round).
          if (this.spaceId !== PERSONAL_SPACE) {
            if (copyId(w.id)) return this.moveItem(w, body, null);
            if (!(await this.stillInTeam())) return this.reject(w, NO_TEAM_ACCESS_MESSAGE);
            return this.moveItem(w, body, null, true, uuidv5(`again:${this.spaceId}:${body.payloadEnc}`, w.id));
          }
          // The id is not ours (any more). In the personal vault, an update of a row we had means it
          // moved into a team: the edit lost to that move, so it becomes a conflict copy. A create
          // over someone else's id just keeps the item under a new id.
          const moved = this.spaceId === PERSONAL_SPACE && w.baseRevision !== null && w.baseRevision > 0;
          return this.moveItem(w, body, moved ? "moved" : null);
        }
        if (e.code === "validation" && e.field === "folderId" && body.folderId !== null && !unfoldered) {
          // Its folder is gone on the server: keep the item, in no folder.
          unfoldered = true;
          body = { ...body, folderId: null };
          continue;
        }
        if (e.code === "conflict") {
          const unchanged = rebased ? null : await this.unchangedBase(w.id, e.body);
          if (unchanged !== null) {
            rebased = true;
            base = unchanged;
            continue;
          }
          // The server's copy is an older save than the one this edit was built on: a rollback, not someone else's
          // edit. The edit is built on it (once) instead of becoming a conflict copy.
          const older = rolledBase ? null : await this.olderCurrent(w.id, body, base, e.body);
          if (older !== null) {
            rolledBase = true;
            base = older.revision;
            if (older.rollback) this.noteRollback(1);
            continue;
          }
          return this.onItemConflict(w, body, base, e.body);
        }
        if (isPermanent(e)) return this.reject(w, tooLarge(body) ? ITEM_TOO_LARGE_MESSAGE : serverSaid(e));
        throw e;
      }
    }
  }

  /** Whether the team still answers this user, asked once a run. */
  private async stillInTeam(): Promise<boolean> {
    if (this.answered === null) {
      try {
        await this.api.sync(this.revision, this.epoch);
        this.answered = true;
      } catch (e) {
        if (codeOf(e) !== "not_found") throw e;
        this.answered = false;
      }
    }
    return this.answered;
  }

  /**
   * The server took the user's save `body` of `id`, after it refused an earlier one: the user had saved again while that one
   * was on its way. Left there, the app went on showing the older password (security audit 2026-12-31, sixteenth round). What the
   * later save wasn't made on stays as a conflict copy.
   */
  private async settleOlder(id: string, body: PutItemBody): Promise<void> {
    const older = this.rejectedEntries.filter((r) => r.id === id && r.write.op === "putItem" && !this.isRepair(r.write));
    for (const r of older) {
      const { body: was, queuedAt } = r.write as PutItemWrite;
      const lost = await this.usingKey(async () => {
        const key = this.key;
        if (!key) return null;
        const open = (b: PutItemBody) => this.openWithKept(key, (c) => c.decryptItem(id, b.wrappedItemKey, b.payloadEnc)).catch(() => null);
        const now = await open(body);
        const mine = now && (await open(was));
        return now && mine ? losesSave(mine, now) : null;
      });
      if (lost === null) continue;
      if (lost) {
        const row = { id, folderId: was.folderId, wrappedItemKey: was.wrappedItemKey, payloadEnc: was.payloadEnc, revision: 0, updatedAt: queuedAt, deletedAt: null };
        const copies = await this.copiesBeside([row]);
        if (copies.length === 0) continue;
        for (const c of copies) await this.queueOverruled(c);
      }
      this.rejectedEntries = this.rejectedEntries.filter((x) => x !== r);
    }
    if (older.length > 0) this.rebuildView();
  }

  /**
   * After a re-key (see upgradeWrite): when the 409's `current` is the rotated copy of exactly the
   * content the edit was built on, nothing remote would be lost by building on it: its revision.
   * Else null (the usual conflict handling follows).
   */
  private async olderCurrent(id: string, body: PutItemBody, base: number | null, errBody: unknown): Promise<{ revision: number; rollback: boolean } | null> {
    const parsed = ItemConflictBody.safeParse(errBody);
    const current = parsed.success && parsed.data.current?.id === id ? parsed.data.current : undefined;
    const held = this.srvItems.get(id);
    // At the held revision too: a server can put older content under it (security review 2026-12-22, fourth round).
    if (!current || !held || current.revision < held.revision) return null;
    const verdict = await this.usingKey(() => this.judgeItem(held, current));
    if (verdict === "older") await this.queueOverruled(await this.overruledCopies([[held, current]], missesPassword));
    // The edit wasn't made on the copy held here, which the server doesn't have any more: without junk the edit would have
    // become the conflict copy, so that one does now (security audit 2026-12-29, fifteenth round). Not when the server
    // refuses the edit for the team's key: then nothing goes over anything yet.
    const said = ConflictKeyVersion.safeParse(errBody);
    const keyMoved = said.success && said.data.keyVersion !== undefined && body.keyVersion !== undefined && said.data.keyVersion !== body.keyVersion;
    if ((verdict === "older" || verdict === "unreadable") && base !== held.revision && !keyMoved && !(await this.sameSave(body, held))) {
      for (const copies of await this.copiesBeside([held])) await this.queueOverruled(copies);
    }
    // Unreadable (a team): nothing of it can be lost by building on it. If the team's key changed instead, the server
    // refuses this too, and the write waits for the key (staleKeyStop).
    return verdict === "older" || verdict === "unreadable" ? { revision: current.revision, rollback: verdict === "older" } : null;
  }

  /**
   * The server's answer to a save of `id`, held to what was sent: an answer for another id, or with other content,
   * isn't taken. This device's own copy is kept at the answered revision, and the next pull fetches everything, which
   * finds an older copy there (olderServed) and sends this one again.
   */
  private asSent(id: string, dto: ItemDto, sent: { wrappedItemKey: string; payloadEnc: string }): ItemDto {
    if (dto.id === id && dto.wrappedItemKey === sent.wrappedItemKey && dto.payloadEnc === sent.payloadEnc) return dto;
    this.forceFull = true;
    return { ...dto, id, wrappedItemKey: sent.wrappedItemKey, payloadEnc: sent.payloadEnc };
  }

  /**
   * `mine` (a folder name this device saves) encrypted again with a save count above both its own and `theirs`'s;
   * null when either can't be opened (locked, another key): the save goes as it is.
   */
  private countedAbove(id: string, mine: string, theirs: string): Promise<string | null> {
    return this.usingKey(async () => {
      const key = this.key;
      if (!key) return null;
      const own = await key.decryptFolderName(id, mine).catch(() => null);
      const other = await key.decryptFolderName(id, theirs).catch(() => null);
      if (!own || !other) return null;
      const seq = nextCount(own.seq, other.seq);
      const nameEnc = await key.encryptFolderName(id, { name: own.name, seq });
      if (this.key !== key) return null;
      const plain = this.plainFolders.get(id);
      if (plain && plain.enc === mine) this.plainFolders.set(id, { enc: nameEnc, name: own.name, seq });
      return nameEnc;
    });
  }

  /** `asSent` for a folder: an answer for another id, or with another name or parent, isn't taken. */
  private folderAsSent(id: string, dto: FolderDto, sent: { nameEnc: string; parentId: string | null }): FolderDto {
    if (dto.id === id && dto.nameEnc === sent.nameEnc && dto.parentId === sent.parentId) return dto;
    this.forceFull = true;
    return { ...dto, id, nameEnc: sent.nameEnc, parentId: sent.parentId };
  }

  /**
   * Refuses an answer to a save of `w` at a revision below the copy this device holds, or not above the one the save
   * was built on (eighth review): the server took nothing, and dropping the save would leave the older copy in place
   * with nothing newer to compare it with. The save stays queued (sent again on the next sync) and the push stops here.
   */
  private notBehind(w: PendingWrite, dto: { revision: number }, held: { revision: number } | undefined): void {
    // A save must land above what it was built on. A trash or restore sends no base (one already done answers the row
    // as is), so only the held copy counts (ninth review): its base can be a revision a restored server no longer has.
    const built = w.op === "putItem" || w.op === "putFolder" ? w.baseRevision : null;
    const floor = Math.max(held?.revision ?? 0, built === null ? 0 : built + 1);
    if (dto.revision >= floor) return;
    throw new VaultError(
      "rolled_back",
      "The server answered a save with an older copy; this device keeps its own and sends it again on the next sync",
    );
  }

  /** Tells the user a rollback was found and undone (`count` items). */
  private noteRollback(count: number): void {
    const message =
      count === 1
        ? "The server sent an older or damaged copy of an item; this device's own copy was sent again"
        : `The server sent older or damaged copies of ${count} items; this device's own copies were sent again`;
    this.note("rolled_back", message);
  }

  /** `slot`: notices in different slots stand next to each other, also with the same code. */
  private note(code: string, message: string, slot = code): void {
    this.notices.delete(slot); // the newest comes first in `status()`
    this.notices.set(slot, { code, message, at: this.clock().toISOString() });
  }

  private async unchangedBase(id: string, errBody: unknown): Promise<number | null> {
    const base = this.staleBases.get(id);
    if (base === undefined) return null;
    const parsed = ItemConflictBody.safeParse(errBody);
    const current = parsed.success ? parsed.data.current : undefined;
    if (!current || current.deletedAt !== null) return null;
    return this.usingKey(async () => {
      const key = this.key;
      if (!key) return null;
      const now = await key.decryptItem(current.id, current.wrappedItemKey, current.payloadEnc).catch(() => null);
      if (!now || JSON.stringify(now) !== base || this.key !== key) return null;
      this.staleBases.delete(id);
      return current.revision;
    });
  }

  /**
   * 409 on an item PUT. Our own committed write (lost response) is an ack; a team write under a key
   * the team no longer uses waits for the new key (see staleKeyStop); else fork a copy.
   */
  private async onItemConflict(w: PutItemWrite, body: PutItemBody, base: number | null, errBody: unknown): Promise<void> {
    const parsed = ItemConflictBody.safeParse(errBody);
    // Only the server's copy of this very item counts: another row in its place would make a conflict copy of every
    // save, under ever new ids.
    const current = parsed.success && parsed.data.current?.id === w.id ? parsed.data.current : undefined;
    const same = current && ((current.payloadEnc === body.payloadEnc && current.wrappedItemKey === body.wrappedItemKey) || (await this.sameSave(body, current)));
    if (current && same) {
      const own = !this.isRepair(w);
      await this.ackItem(w, current);
      return own ? this.settleOlder(w.id, body) : undefined;
    }
    const opens = (c: SpaceCrypto, cur: ItemDto) => c.decryptItem(cur.id, cur.wrappedItemKey, cur.payloadEnc);
    if (await this.keyChanged(body.keyVersion, errBody, current, opens)) return this.staleKeyStop(body.keyVersion);
    // Something this device can't open took the id of a conflict copy, which any member can work out: the copy goes
    // under an id nobody can (security review 2026-12-23, fourth round).
    if (current && copyId(w.id) && (await this.unreadable(current, opens))) return this.moveItem(w, body, null);
    // No row and still a conflict: the server remembers the id of an item whose trash was emptied. The edit goes on under
    // a new one (security audit 2026-12-28, thirteenth round).
    if (parsed.success && !parsed.data.current && base === null) {
      this.forceFull = true;
      return this.moveItem(w, body, null);
    }
    return this.moveItem(w, body, current && (await this.takesOver(current)) ? current : "unknown");
  }

  /** Whether `current` holds the very save `body` does, encrypted another time (another device made the same copy). */
  private sameSave(body: PutItemBody, current: ItemDto): Promise<boolean> {
    return this.usingKey(async () => {
      const key = this.key;
      const opener = key && (this.cryptoFor(body.keyVersion) ?? key);
      if (!key || !opener) return false;
      const mine = await opener.decryptItem(current.id, body.wrappedItemKey, body.payloadEnc).catch(() => null);
      const theirs = await key.decryptItem(current.id, current.wrappedItemKey, current.payloadEnc).catch(() => null);
      return mine !== null && theirs !== null && JSON.stringify(mine) === JSON.stringify(theirs);
    });
  }

  /**
   * Whether the copy a 409 carried may replace the one held here. An older save (or one that can't be judged) may not,
   * also when this push already met one: the held copy stays, and the next pull finds the older one and sends it again
   * (security review 2026-12-22, fourth round).
   */
  private async takesOver(current: ItemDto): Promise<boolean> {
    const held = this.srvItems.get(current.id);
    if (!held || current.revision < held.revision) return true;
    const verdict = await this.usingKey(() => this.judgeItem(held, current));
    if (verdict === "older") this.noteRollback(1);
    return verdict === "take" || verdict === "newer" || verdict === "jump";
  }

  /**
   * The folder a 409 carried, as the server has it now. An older name (or one that can't be judged) isn't taken: this
   * device keeps its own, as a pull does (security review 2026-12-23).
   */
  private async takeFolder(current: FolderDto): Promise<void> {
    const { older, unknown } = await this.judgeFolders([current]);
    const [held] = [...older, ...unknown];
    if (older.length > 0) this.noteRollback(1);
    this.setSrvFolder(held ? { ...current, nameEnc: held.nameEnc } : current);
  }

  /**
   * Whether a team write's 409 means the team's key changed: the server names the team's key version in it. That this
   * device can't open `current` says nothing: any member can write a row nobody can open, and that stopped everything
   * a colleague saved (security review 2026-12-23, fourth round). Only an older server, which names no version, is
   * still judged by that: it answers a stale one without `current` for a new id, and else with one under the new key.
   * Always false in the personal vault.
   */
  private keyChanged<T extends ItemDto | FolderDto>(
    sent: number | undefined,
    errBody: unknown,
    current: T | undefined,
    open: (c: SpaceCrypto, cur: T) => Promise<unknown>,
  ): Promise<boolean> {
    if (this.keyVersion === null) return Promise.resolve(false);
    const said = ConflictKeyVersion.safeParse(errBody);
    if (said.success && said.data.keyVersion !== undefined) return Promise.resolve(said.data.keyVersion !== sent);
    return current ? this.unreadable(current, open) : Promise.resolve(true);
  }

  /** Whether this device's key doesn't open `current`; false while locked (the write then waits for the key anyway). */
  private unreadable<T extends ItemDto | FolderDto>(current: T, open: (c: SpaceCrypto, cur: T) => Promise<unknown>): Promise<boolean> {
    return this.usingKey(async () => {
      const key = this.key;
      if (!key) return false;
      try {
        await open(key, current);
        return false;
      } catch (e) {
        return e instanceof VaultError && e.code === "decrypt";
      }
    });
  }

  /** Throws StaleKeyError for a team write under a key version the server already refused. */
  private checkStale(keyVersion: number | undefined): void {
    if (keyVersion !== undefined && this.staleKey !== null && keyVersion <= this.staleKey) throw new StaleKeyError();
  }

  /**
   * A team write was refused for its key version. Writes under it wait (the push stops here, keeping
   * the queue's order) until unlock() hands over the new key, which re-encrypts them; the next pull
   * is a full one, to fetch the rotated rows. For each such item edit, the plaintext of the server
   * copy it was built on is kept (memory only) so that re-encrypt can rebase it if the rotation left
   * the content as is.
   */
  private async staleKeyStop(keyVersion: number | undefined): Promise<never> {
    const v = keyVersion ?? this.keyVersion ?? 0;
    this.staleKey = Math.max(this.staleKey ?? 0, v);
    this.forceFull = true;
    await this.usingKey(async () => {
      const key = this.key;
      if (!key) return;
      for (const w of this.pending) {
        if (w.op !== "putItem" || w.body.keyVersion === undefined || w.body.keyVersion > v) continue;
        if (this.staleBases.has(w.id)) continue;
        const srv = this.srvItems.get(w.id);
        if (!srv || srv.revision !== w.baseRevision) continue;
        const plain = await key.decryptItem(srv.id, srv.wrappedItemKey, srv.payloadEnc).catch(() => null);
        if (plain && this.key === key) this.staleBases.set(w.id, JSON.stringify(plain));
      }
    });
    throw new StaleKeyError();
  }

  /**
   * Re-saves a queued item edit under a new id. With `lostTo` (the server's copy, "unknown" when
   * the 409 didn't carry it, or "moved" when the item moved into a team) it is a conflict copy;
   * with null it is a plain move (the id was not ours). Needs the key: while locked this throws
   * VaultLockedError and the write waits. `capped` false: made for a pull, once per edit, so it can't go on for good.
   */
  private moveItem(w: PutItemWrite, body: PutItemBody, lostTo: LostTo, capped = true, newId = uuidv7()): Promise<void> {
    // A server that refuses every new id (404) or answers every save with a conflict would keep one push saving the
    // same item under new ids for good: past the cap the write waits, refused, and the user is told.
    if (capped && ++this.movesThisRun > MAX_MOVES_PER_RUN) return this.reject(w, KEPT_MOVING_MESSAGE);
    return this.usingKey(() => this.moveItemNow(w, body, lostTo, newId));
  }

  private async moveItemNow(w: PutItemWrite, body: PutItemBody, lostTo: LostTo, newId: string): Promise<void> {
    const key = this.key;
    if (!key) throw new VaultLockedError();
    const gen = this.lockGen;
    // The body may be under an older kept key (written before an unlock swapped the crypto).
    const opener = this.cryptoFor(body.keyVersion) ?? key;
    const edit = await opener.decryptItem(w.id, body.wrappedItemKey, body.payloadEnc);
    const now = this.clock();
    const { payload, enc } = await encryptToFit(lostTo === null ? edit : conflictCopy(edit, w.id, now), (p) => key.encryptItem(newId, p));
    if (this.lockGen !== gen || !this.key) throw new VaultLockedError();

    this.drop(w);
    // The server saw the save that lost: the next one of this item counts above it, or a server could serve the lost
    // one in its place later (security review 2026-12-23).
    const lost = countOf(edit.editSeq);
    if (lostTo !== null && lostTo !== "moved" && lost !== undefined) {
      keepDropped(this.discarded, "i:" + w.id, mergeDropped(this.discarded.get("i:" + w.id), { count: lost }));
    }
    // The server says it has no such item here, so nothing is served under this id any more: this save included, which it may
    // have kept. From here the user goes on with the new id, so whatever comes back here is older (eleventh round).
    // While the server's copy is still held here it is compared with that one, as always; the count is told once it goes.
    if (lostTo === null || lostTo === "moved") {
      const into = this.srvItems.has(w.id) ? this.discarded : this.dropped;
      keepDropped(into, "i:" + w.id, mergeDropped(into.get("i:" + w.id), { count: nextCount(lost), denied: true }));
    }
    // Without a server copy in the reply, ours stays until the pull: forgotten, there would be nothing left to compare
    // the next copy with, and an older one would pass unseen (security review 2026-12-22, third round). The pull
    // replaces it, or drops it when it was purged (everything is fetched) or moved to a team (listed in `moved`).
    if (lostTo === "unknown") this.forceFull = true;
    else if (lostTo && lostTo !== "moved") {
      // From before a key change it couldn't be compared with the server's: the next pull does (recoverFormer).
      const held = this.srvItems.get(w.id);
      if (held && this.previous.length > 0 && !this.former.has(w.id)) this.former.set(w.id, held);
      this.setSrvItem(lostTo);
    }
    // Inside a batch enqueue only applies the new write: the original must show the server's copy now.
    this.rebuildView();
    const folderId = body.folderId !== null && this.liveFolder(body.folderId) ? body.folderId : null;
    this.plainItems.set(newId, { enc: itemEnc(enc), payload: deepFreeze(payload) });
    await this.enqueue({
      op: "putItem",
      id: newId,
      body: { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc, ...keyVersionOf(key) },
      baseRevision: null,
      queuedAt: now.toISOString(),
    });
  }

  private async pushPutFolder(w: PutFolderWrite): Promise<void> {
    if (!(await this.resolveKey(w, w))) return;
    let body: PutFolderBody = { ...w.body };
    let base = w.baseRevision;
    let retriedConflict = false;
    let recreated = false;
    let unparented = false;
    for (;;) {
      this.checkStale(body.keyVersion);
      try {
        const dto = await this.api.putFolder(w.id, { ...body, baseRevision: base });
        return this.ackFolder(w, this.folderAsSent(w.id, dto, body));
      } catch (e) {
        if (!verdict(e)) throw e;
        if (e.code === "conflict") {
          const parsed = FolderConflictBody.safeParse(e.body);
          const current = parsed.success ? parsed.data.current : undefined;
          if (current && current.nameEnc === body.nameEnc && current.parentId === body.parentId) {
            return this.ackFolder(w, current); // our own write; its response was lost
          }
          if (await this.keyChanged(body.keyVersion, e.body, current, (c, cur) => c.decryptFolderName(cur.id, cur.nameEnc))) {
            return this.staleKeyStop(body.keyVersion);
          }
          if (!current) {
            this.noteDropped("f:" + w.id, this.srvFolders.get(w.id));
            this.srvFolders.delete(w.id);
            this.forceFull = true;
            throw e;
          }
          if (current.deletedAt !== null) {
            await this.takeFolder(current);
            return this.reject(w, FOLDER_DELETED_MESSAGE);
          }
          if (!retriedConflict) {
            // Last writer wins: overwrite the server's version, with a save count above its own (eighth review), or a
            // device holding that count would take this rename for an older one and send its own name back.
            retriedConflict = true;
            base = current.revision;
            const above = await this.countedAbove(w.id, body.nameEnc, current.nameEnc);
            if (above) {
              body = { ...body, nameEnc: above };
              w.body = { ...w.body, nameEnc: above };
            }
            continue;
          }
          await this.takeFolder(current);
          throw e; // still racing another device: try again next sync
        }
        if (e.code === "not_found") {
          if (base !== null && !recreated) {
            recreated = true;
            base = null;
            continue;
          }
          return this.reject(w, serverSaid(e)); // another user's id
        }
        if (e.code === "validation" && e.field === "parentId" && body.parentId !== null && !unparented) {
          unparented = true;
          body = { ...body, parentId: null };
          continue;
        }
        if (isPermanent(e)) return this.reject(w, serverSaid(e));
        throw e;
      }
    }
  }

  private async pushItemState(w: PendingWrite & { op: "deleteItem" | "restoreItem" }): Promise<void> {
    try {
      const held = this.srvItems.get(w.id);
      const dto = w.op === "deleteItem" ? await this.api.deleteItem(w.id) : await this.api.restoreItem(w.id);
      if (held && dto.id === w.id && (dto.wrappedItemKey !== held.wrappedItemKey || dto.payloadEnc !== held.payloadEnc)) {
        this.notBehind(w, dto, held);
        this.srvItems.set(held.id, { ...held, deletedAt: dto.deletedAt });
        return this.ackStateOnly(w);
      }
      return this.ackItem(w, held ? this.asSent(w.id, dto, held) : dto.id === w.id ? dto : this.asSent(w.id, dto, dto));
    } catch (e) {
      if (!verdict(e)) throw e;
      if (e.code === "not_found") {
        if (w.op === "deleteItem") {
          // Already gone on the server, or never there: then the save it refused is all there is of the item, and it stays
          // in the trash (security audit 2026-12-31, sixteenth round).
          this.drop(w);
          for (const r of this.rejectedEntries) if (r.id === w.id && r.op === "putItem") r.trashed = true;
          this.noteDropped("i:" + w.id, this.srvItems.get(w.id));
          this.srvItems.delete(w.id);
          this.rebuildView();
          return this.ackPersist();
        }
        return this.recreateItem(w);
      }
      if (isPermanent(e)) return this.reject(w, serverSaid(e));
      throw e;
    }
  }

  /**
   * A trash or restore answered with other content than held: a newer save this device hasn't seen (it sent no revision
   * to be refused on), or an older one the server put there. Only the trash state is taken. The content stays at the
   * revision it was held at, and so do edits queued on it: the full pull judges the row, and an edit gets its 409.
   * Filed under the answered revision, the old content passed for the newest and edits went over a save nobody here
   * had seen (security review 2026-12-23, third round). Folders the same (fourth round): a rename queued on it gets a
   * count above the one it replaces, instead of being undone as the older of the two.
   */
  private ackStateOnly(w: PendingWrite): Promise<void> {
    this.drop(w);
    this.forceFull = true;
    this.rebuildView();
    return this.ackPersist();
  }

  /** A restore of an item the server purged: create it again from the cached ciphertext. */
  private async recreateItem(w: PendingWrite): Promise<void> {
    const local = this.viewItems.get(w.id);
    if (!local) return this.reject(w, "The item no longer exists on the server");
    if (!this.key) throw new VaultLockedError(); // must check it isn't an unsupported payload
    const plain = this.plainItems.get(w.id);
    if (plain && plain.enc === itemEnc(local) && "error" in plain) {
      return this.reject(w, "The item no longer exists on the server");
    }
    const folderId = local.folderId !== null && this.liveFolder(local.folderId) ? local.folderId : null;
    // Cached ciphertext carries no key version: find the kept crypto that opens it (resolveKey).
    const put: PutItemWrite = {
      op: "putItem",
      id: w.id,
      body: { folderId, wrappedItemKey: local.wrappedItemKey, payloadEnc: local.payloadEnc },
      baseRevision: null,
      queuedAt: w.queuedAt,
    };
    if (!(await this.resolveKey(put, w))) return;
    try {
      const dto = await this.api.putItem(w.id, { ...put.body, baseRevision: null });
      return this.ackItem(w, this.asSent(w.id, dto, put.body));
    } catch (e) {
      if (!verdict(e)) throw e;
      if (e.code === "conflict") {
        const parsed = ItemConflictBody.safeParse(e.body);
        const said = ConflictKeyVersion.safeParse(e.body);
        // As in onItemConflict: the id can't be used any more.
        if (parsed.success && !parsed.data.current && (this.keyVersion === null || (said.success && said.data.keyVersion === put.body.keyVersion))) {
          await this.moveItem(put, put.body, null);
          this.forceFull = true;
          this.drop(w);
          this.rebuildView();
          return this.ackPersist();
        }
      }
      if (e.code === "conflict" || e.code === "not_found" || isPermanent(e)) return this.reject(w, serverSaid(e));
      throw e;
    }
  }

  private async pushFolderState(w: PendingWrite & { op: "deleteFolder" | "restoreFolder" }): Promise<void> {
    try {
      const dto =
        w.op === "deleteFolder" ? await this.api.deleteFolder(w.id) : await this.api.restoreFolder(w.id);
      // The name and place stay what this device holds: a trash or restore changes neither (eighth review).
      const held = this.srvFolders.get(w.id);
      if (held && dto.id === w.id && (dto.nameEnc !== held.nameEnc || dto.parentId !== held.parentId)) {
        this.notBehind(w, dto, held);
        this.srvFolders.set(held.id, { ...held, deletedAt: dto.deletedAt });
        return this.ackStateOnly(w);
      }
      return this.ackFolder(w, held ? this.folderAsSent(w.id, dto, held) : dto.id === w.id ? dto : this.folderAsSent(w.id, dto, dto));
    } catch (e) {
      if (!verdict(e)) throw e;
      if (e.code === "not_found") {
        const local = this.viewFolders.get(w.id);
        if (w.op === "restoreFolder" && local) {
          try {
            const parentId = local.parentId !== null && this.liveFolder(local.parentId) ? local.parentId : null;
            const put: PutFolderWrite = {
              op: "putFolder",
              id: w.id,
              body: { parentId, nameEnc: local.nameEnc },
              baseRevision: null,
              queuedAt: w.queuedAt,
            };
            if (!(await this.resolveKey(put, w))) return;
            const dto = await this.api.putFolder(w.id, { ...put.body, baseRevision: null });
            return this.ackFolder(w, this.folderAsSent(w.id, dto, put.body));
          } catch (e2) {
            if (!verdict(e2)) throw e2;
            if (e2.code === "conflict" || e2.code === "not_found" || isPermanent(e2)) return this.reject(w, serverSaid(e2));
            throw e2;
          }
        }
        this.drop(w);
        this.noteDropped("f:" + w.id, this.srvFolders.get(w.id));
        this.srvFolders.delete(w.id);
        this.rebuildView();
        return this.ackPersist();
      }
      if (isPermanent(e)) return this.reject(w, serverSaid(e));
      throw e;
    }
  }

  private async pull(): Promise<void> {
    // The key version when the request goes out: a new key taken while it runs says nothing about these rows.
    const under = this.keyVersion;
    const full = this.forceFull;
    const res = await this.api.sync(full ? 0 : this.revision, this.epoch);
    if (namesTwice(res)) throw new VaultError(REPEATED_ID, "The server sent an item or folder twice in one answer, so nothing of it was taken");
    // A newer revision with an older save inside (editSeq): the server rolled the item back. This device's copy is
    // sent again, built on the served revision, so the newer content wins back on the server too. Checked before
    // anything here changes, and only for rows both held and served live under the same key.
    // Rows under the very key this device holds (a team's sync says so, My vault has only one): one it can't open is junk.
    const sameKey = under === null || res.keyVersion === under;
    const { newer: newerItems, older: olderServed, junk: junkServed, forked: forkedItems, jumped: jumpedItems, unknown: unknownItems, unreadable: brokenItems, replaced } = await this.judgeItems(res.items, sameKey);
    const { older: olderFolders, forked: forkedFolders, jumped: jumpedFolders, unknown: unknownFolders, unreadable: brokenFolders } = await this.judgeFolders(res.folders, sameKey);
    // Another save with the same count goes in, and this device's stays as a conflict copy: sending it again instead
    // would have two devices replace each other's for good. Made now: once the vault locks, it couldn't be any more.
    const forks = await this.forkCopies(forkedItems);
    // A restored backup lost the copy held here, and an edit that waits and wasn't made on it goes over what is there instead.
    const epochChanged = this.epoch !== undefined && res.epoch !== this.epoch;
    const rolledBack = res.reset && (epochChanged || res.revision < this.revision);
    const beside = res.reset ? await this.copiesBeside(this.lostUnderEdits(res.items, rolledBack)) : [];
    // Where something else was held, that was compared above. What was served is no copy to keep in its place.
    const heldOther = new Set(res.items.filter((i) => {
      const h = this.srvItems.get(i.id);
      return h && h.deletedAt === null && itemEnc(h) !== itemEnc(i);
    }).map((i) => i.id));
    for (const h of forkedItems) if (!forks.has(h.id)) unknownItems.push(h);
    const servedItems = new Map(res.items.map((i) => [i.id, i]));
    const pairs = (held: ItemDto[]) => held.flatMap((h): [ItemDto, ItemDto][] => (servedItems.has(h.id) ? [[h, servedItems.get(h.id)!]] : []));
    const overruled = await this.overruledCopies(pairs(olderServed), missesPassword);
    // The other way round: a later save goes in that wasn't built on the one held here.
    const taken = pairs([...replaced, ...jumpedItems]).map(([h, s]): [ItemDto, ItemDto] => [s, h]);
    for (const [id, copy] of await this.overruledCopies(taken, missesHeld)) overruled.set(id, copy);
    const forkedNames = forkedFolders.map((h) => {
      const p = this.plainFolders.get(h.id);
      return p && "name" in p && p.enc === h.nameEnc ? p.name : "";
    });
    const jumpedNames = [
      ...jumpedItems.map((h) => {
        const p = this.plainItems.get(h.id);
        return ["i:" + h.id, p && "payload" in p ? p.payload.name : ""] as const;
      }),
      ...jumpedFolders.map((h) => {
        const p = this.plainFolders.get(h.id);
        return ["f:" + h.id, p && "name" in p ? p.name : ""] as const;
      }),
    ];
    const newerNames = newerItems.map((h) => {
      const p = this.plainItems.get(h.id);
      return [h.id, p && "payload" in p ? p.payload.name : ""] as const;
    });
    if (under !== this.keyVersion) {
      // The team key changed (or the vault locked) while this was on its way: rows an older key opens could be a
      // server's, served at the last moment. Nothing of it counts; the next pull asks for everything again.
      this.forceFull = true;
      return;
    }
    // Any reset is checked against what this device held. A restore from a backup (another epoch, or a revision behind
    // ours) may have lost rows: requeueAfterRollback re-queues those the server is missing or holds older. A reset
    // for a purge alone (same epoch, revision not behind) may drop rows (one deleted elsewhere and purged must not
    // come back), but never serves a row at an older revision than this device holds: that is a server rolling an
    // item back to an older copy (the ciphertext doesn't bind the revision), so those are sent again too.
    // Tombstones (but for items after a restore) and rows held at an equal or higher revision are left alone.
    // Compare server rows + pending only: refused writes stay refused (and discardable).
    const seen = res.reset ? this.computeView(false) : null;
    const servedIds = rolledBack ? null : new Set([...res.items.map((i) => i.id), ...res.folders.map((f) => f.id)]);
    const before = seen ? { items: [...seen.items.values()], folders: [...seen.folders.values()] } : null;
    // A reset for a purge drops what it no longer serves; live rows among them are told (deleted elsewhere, or not), but
    // not junk an admin had removed (undecryptable): this device never had it as an item.
    const closed = new Set(res.reset && this.key ? this.undecryptable().itemIds : []);
    // One the server has in this vault again is no stray any more.
    for (const i of res.items) this.strays.delete(i.id);
    const strayRows = [...this.strays].flatMap((id) => this.srvItems.get(id) ?? []);
    const vanished =
      res.reset && servedIds ? [...this.srvItems.values()].filter((i) => i.deletedAt === null && !servedIds.has(i.id) && !closed.has(i.id) && !this.strays.has(i.id)) : [];
    if (res.reset && !this.knowsMoved) {
      for (const i of vanished) if (!this.former.has(i.id)) this.former.set(i.id, i);
      this.knowsMoved = true;
    }
    if (res.reset) {
      // Also a trashed row, and one dropped without a word: an older save of it may be served next.
      // And a row served at a lower revision with other content: what is held goes for it without having been compared
      // (judgeAll), and not each of them is sent again (requeueAfterRollback).
      const items = new Map(res.items.map((x) => [x.id, x]));
      const folders = new Map(res.folders.map((x) => [x.id, x]));
      const goes = (held: { revision: number }, served: { revision: number } | undefined, same: boolean) =>
        !served || (served.revision < held.revision && !same);
      for (const i of this.srvItems.values()) {
        if (this.strays.has(i.id)) continue;
        const s = items.get(i.id);
        if (goes(i, s, s?.payloadEnc === i.payloadEnc && s.wrappedItemKey === i.wrappedItemKey)) this.noteDropped("i:" + i.id, i);
      }
      for (const f of this.srvFolders.values()) {
        const s = folders.get(f.id);
        if (goes(f, s, s?.nameEnc === f.nameEnc)) this.noteDropped("f:" + f.id, f);
      }
      this.srvItems.clear();
      this.srvFolders.clear();
      for (const i of strayRows) this.srvItems.set(i.id, i);
    }
    for (const f of res.folders) {
      const cur = this.srvFolders.get(f.id);
      // At the same revision too: a row held back (below) keeps this device's name at the served revision.
      if (!cur || f.revision >= cur.revision) this.srvFolders.set(f.id, f);
    }
    for (const i of res.items) {
      const cur = this.srvItems.get(i.id);
      // At the same revision too: a device could be left with older content under it (ackStateOnly). Rows judged older,
      // or not at all, get this device's content back below.
      if (!cur || i.revision >= cur.revision) this.srvItems.set(i.id, i);
    }
    // Rows that can't be judged now keep what this device holds. An item keeps its whole row, so an edit made on it
    // still meets whatever the server has (a 409); a folder name is last-writer-wins and only keeps the name.
    for (const held of unknownItems) this.srvItems.set(held.id, held);
    for (const held of unknownFolders) {
      const s = this.srvFolders.get(held.id);
      this.srvFolders.set(held.id, s ? { ...s, nameEnc: held.nameEnc } : held);
    }
    this.revision = res.revision;
    this.epoch = res.epoch;
    if (full) this.heldBack = false; // everything was asked for: only what this pull held back counts
    const unknown = unknownItems.length + unknownFolders.length;
    if (unknown > 0) this.heldBack = true;
    // Unlocked again while the pull ran: that unlock couldn't know of these rows. One that did ask for a full pull
    // meanwhile still gets it.
    this.forceFull = (unknown > brokenItems + brokenFolders && this.key !== null) || (!full && this.forceFull);
    const rowsUnder = this.pulledUnder;
    if (under !== null) this.pulledUnder = under;
    if (under !== null && under === this.keyVersion) {
      for (const k of this.openedByKept) (k.startsWith("i:") ? this.plainItems : this.plainFolders).delete(k.slice(2));
      this.openedByKept.clear();
    }
    if (before) {
      // Same-epoch reset: only rows it still serves, at an older revision.
      const keep = <T extends { id: string }>(xs: T[]) => (servedIds ? xs.filter((x) => servedIds.has(x.id)) : xs);
      this.requeueAfterRollback(keep(before.items).filter((i) => !this.strays.has(i.id) && (rolledBack || i.deletedAt === null)), keep(before.folders), rowsUnder);
    }
    if (olderServed.length > 0 && under === this.keyVersion) {
      this.keepNewer(olderServed);
      this.sendAgain(olderServed, under, junkServed);
    }
    if (olderFolders.length > 0 && under === this.keyVersion) this.sendFoldersAgain(olderFolders, under);
    const goneBack = await this.underOlderKey(res.items.filter((i) => !heldOther.has(i.id)));
    if (sameKey) newerNames.push(...(await this.recoverFormer([...replaced, ...goneBack])));
    // An answer that doesn't say it is under this key says nothing about junk: what went for it waits for one that does
    // (security audit 2026-12-28, thirteenth round).
    else for (const i of [...replaced, ...goneBack]) if (!this.former.has(i.id)) this.former.set(i.id, i);
    await this.settleRefused();
    const droppedLive = vanished.filter((i) => !this.rejectedEntries.some((r) => r.id === i.id)).length;
    let forkedNow = false;
    for (const [id, copy] of forks) {
      const s = this.srvItems.get(id);
      // Not replaced (served at the same revision), or the user's own edit already goes over it.
      if (!s || s.payloadEnc === copy.held.payloadEnc) continue;
      if (this.pending.some((p) => p.op === "putItem" && p.id === id)) continue;
      this.queueCopy(id, copy);
      this.told.forkedItems.set(id, copy.name);
      forkedNow = true;
    }
    if (forkedFolders.length > 0) {
      forkedFolders.forEach((h, n) => this.told.forkedFolders.set(h.id, forkedNames[n]!));
      const names = [...this.told.forkedFolders.values()];
      this.note(
        FORKED_SAVE,
        `The server replaced the name of ${names.length === 1 ? `your folder "${shortName(names[0]!)}"` : `${names.length} folders`} by another one saved at the same time`,
        `${FORKED_SAVE}:folders`,
      );
    }
    if (forkedNow) {
      const names = [...this.told.forkedItems.values()];
      this.note(
        FORKED_SAVE,
        names.length === 1
          ? `The server replaced your save of "${shortName(names[0]!)}" by another one made at the same time. Yours is kept as a conflict copy: check which one is right`
          : `The server replaced your saves of ${names.length} items by others made at the same time. Yours are kept as conflict copies: check which ones are right`,
      );
    }
    if (brokenItems + brokenFolders > 0) {
      this.note(UNREADABLE_COPY, "The server sent a copy of an item or folder that this device can't open; this device keeps its own");
    }
    if (newerNames.length > 0) {
      for (const [id, name] of newerNames) this.told.newer.set(id, name);
      const names = [...this.told.newer.values()];
      this.note(
        NEWER_APP_COPY,
        `${names.length === 1 ? `"${shortName(names[0]!)}" was` : `${names.length} items were`} replaced by something from a newer version of the app, which this one can't show. Update the app; if it is up to date, someone may have damaged ${names.length === 1 ? "it" : "them"}`,
      );
    }
    if (jumpedNames.length > 0) {
      for (const [k, name] of jumpedNames) this.told.jumped.set(k, name);
      const names = [...this.told.jumped.values()];
      this.note(
        COUNT_JUMPED,
        `The version number of ${names.length === 1 ? `"${shortName(names[0]!)}"` : `${names.length} items or folders`} jumped far ahead, which this app never does: someone may have changed it with another app. Check that what it holds is right`,
      );
    }
    await this.queueOverruled(overruled);
    for (const copies of beside) await this.queueOverruled(copies);
    if (olderServed.length + olderFolders.length > 0) this.noteRollback(olderServed.length + olderFolders.length);
    if (droppedLive > 0) {
      this.purged = {
        code: PURGED,
        message:
          droppedLive === 1
            ? "The server no longer has an item this device had (it may have been deleted on another device)"
            : `The server no longer has ${droppedLive} items this device had (they may have been deleted on another device)`,
        at: this.clock().toISOString(),
      };
    }
    // The ones it named before are asked for again: their team may have been out of reach then. An id not held here says nothing.
    const named = this.spaceId === PERSONAL_SPACE ? new Set([...(res.moved ?? []), ...this.strays]) : new Set<string>();
    const listed = [...named].filter((id) => this.srvItems.has(id));
    // The server copies this device held, as they are without any local edit. One that can't be read stays.
    const copies = await this.usingKey(() => Promise.all(
      listed.map(async (id) => {
        const srv = this.srvItems.get(id);
        if (!srv) return { id, unread: false };
        const p = this.plainItems.get(id);
        const payload =
          p && "payload" in p && p.enc === itemEnc(srv)
            ? p.payload
            : await this.key?.decryptItem(id, srv.wrappedItemKey, srv.payloadEnc).catch(() => undefined);
        return payload ? { id, payload, unread: false } : { id, unread: true };
      }),
    ));
    const none = new Map(listed.map((id) => [id, null]));
    const found = listed.length > 0 && this.movedTo ? await this.movedTo(copies.map(({ unread: _, ...c }) => c)).catch(() => none) : none;
    const moved = copies.filter((c) => found.get(c.id) === true && !c.unread).map((c) => c.id);
    const changed = copies.filter((c) => found.get(c.id) === false);
    if (changed.length > 0) {
      // A member and the server together can plant a team item under this id: dropping the copy would lose it silently
      // (security review 2026-12-23).
      for (const c of changed) this.told.movedChanged.set(c.id, c.payload?.name ?? "");
      const names = [...this.told.movedChanged.values()];
      const which = names.length === 1 ? `"${names[0]!}"` : `${names.length} items`;
      this.note(
        "moved_changed",
        `The server said ${which} moved to a team, but what the team has is different: your own copy was kept. If you moved it yourself, you can delete that copy`,
      );
    } else if (moved.length < listed.length) {
      const unasked = listed.some((id) => found.get(id) === null);
      this.note(
        "moved_unconfirmed",
        unasked
          ? "The server said some items moved to a team, but not all your teams could be checked: they were kept in My vault"
          : "The server said some items moved to a team, but no team of yours has them: they were kept in My vault",
      );
    }
    if (moved.length > 0) await this.dropMoved(moved);
    await this.keepStrays(copies.filter((c) => !moved.includes(c.id)), new Set(listed.filter((id) => found.get(id) === null)));
    this.rebuildView();
    this.lastSyncAt = this.clock().toISOString();
    this.pulls++;
    this.changed();
    await this.persist();
  }

  /**
   * After a pull whose rows are under the current key: `replaced` (items as held here until now) and `former` (from before the
   * account key changed) that only an older key opened, where the server now has something this key doesn't open, or a save
   * that isn't later. Someone saved junk over them, and the device that changed the key had no good copy, or only an older
   * one (security audit 2026-12-27, twelfth round): this may be the last one. Whoever had the
   * older key could have made it as well, so it isn't sent for everyone on its own: the user decides (a refused write). An
   * edit of the user's own that still waits says enough, when it was made on that copy; else the copy is offered as an item
   * beside it (security audit 2026-12-29, fifteenth round). Not while locked: `former` then waits for the next pull, and
   * `replaced` with it. So does a copy of an item with another change that waits, such as a restore: that says nothing about
   * its content (security audit 2026-12-28, fourteenth round).
   *
   * My vault: likewise for one that is gone from the server and wasn't in the trash here. The user may have deleted it with
   * what couldn't be opened, not knowing that this device had the good copy. Not when a team has it now.
   *
   * Returns the ids and names of those the server now has in a form this app doesn't know: told as without a key change.
   */
  private async recoverFormer(replaced: readonly ItemDto[]): Promise<[string, string][]> {
    const personal = this.keyVersion === null;
    const gone = this.key && personal ? [...this.former.values()].filter((i) => i.deletedAt === null && !this.srvItems.has(i.id)) : [];
    const inTeams = gone.length > 0 ? await this.inTeams(gone) : new Set<string>();
    const newer: [string, string][] = [];
    const wait = () => {
      newer.length = 0;
      if (!personal) for (const i of replaced) if (!this.former.has(i.id)) this.former.set(i.id, i);
    };
    await this.usingKey(async () => {
      const key = this.key;
      if (!key) return wait();
      if (this.former.size === 0 && this.previous.length === 0) return;
      const read = (c: SpaceCrypto, r: ItemDto): Promise<{ opens: boolean; plain?: ItemPayload }> =>
        c.decryptItem(r.id, r.wrappedItemKey, r.payloadEnc).then(
          (plain) => ({ opens: true, plain }),
          (e: unknown) => ({ opens: !(e instanceof VaultError && e.code === "decrypt") }),
        );
      const at = this.clock().toISOString();
      const waiting = () => {
        const all = [...this.pending, ...this.rejectedEntries.map((r) => r.write)];
        const saved = new Map(all.flatMap((w) => (w.op === "putItem" ? [[w.id, w] as const] : [])));
        return { saved, other: new Set(all.flatMap((w) => (saved.has(w.id) ? [] : [w.id]))) };
      };
      const { saved: before, other } = waiting();
      const kept: { held: ItemDto; write: PutItemWrite; message: string }[] = [];
      const later = new Map<string, ItemDto>();
      for (const held of [...replaced, ...this.former.values()]) {
        if (other.has(held.id)) {
          if (!personal || this.former.has(held.id)) later.set(held.id, held);
          continue;
        }
        const srv = this.srvItems.get(held.id);
        const edit = before.get(held.id);
        if (edit) {
          const copy = await this.copyBesideEdit(key, held, edit, srv);
          if (this.key !== key) return wait();
          if (copy && !(await this.hasCopy(copy))) kept.push({ held, write: copy.write, message: OLDER_KEY_COPY_MESSAGE });
        }
        if (!srv && !before.has(held.id) && gone.includes(held) && !inTeams.has(held.id)) {
          const body = { folderId: held.folderId, wrappedItemKey: held.wrappedItemKey, payloadEnc: held.payloadEnc, ...keyVersionOf(key) };
          if ((await read(key, held)).plain) kept.push({ held, write: { op: "putItem", id: held.id, body, baseRevision: null, queuedAt: held.updatedAt }, message: GONE_COPY_MESSAGE });
        }
        if (srv && !before.has(held.id)) {
          const now = await read(key, srv);
          // One of `former` can be under the current key already: in My vault each is.
          let version: { keyVersion?: number } | null = null;
          let mine: ItemPayload | undefined;
          for (const c of [...(this.former.has(held.id) ? [key] : []), ...this.previous]) {
            if (version) break;
            const its = await read(c, held);
            if (its.opens) [version, mine] = [keyVersionOf(c), its.plain];
          }
          if (this.key !== key) return wait();
          if (version && (!now.opens || (mine && now.plain && losesSave(mine, now.plain)))) {
            const body = { folderId: held.folderId, wrappedItemKey: held.wrappedItemKey, payloadEnc: held.payloadEnc, ...version };
            const write: PutItemWrite = { op: "putItem", id: held.id, body, baseRevision: srv.revision, queuedAt: held.updatedAt };
            // Under the current key at once: after a lock the older one may be gone, sealed to an account key that was
            // replaced, and nobody could open this any more (security audit 2026-12-28, thirteenth round).
            if (!personal) await this.upgradeWrite(write);
            kept.push({ held, write, message: now.opens ? NEWER_KEY_COPY_MESSAGE : OLDER_KEY_COPY_MESSAGE });
          } else if (mine && now.opens && !now.plain) newer.push([held.id, mine.name]);
        }
        if (this.key !== key) return wait();
      }
      // An edit the user made while this ran says enough, too.
      const since = waiting();
      for (const { held, write, message } of kept) {
        if (since.saved.has(write.id)) continue;
        if (since.other.has(write.id)) {
          later.set(held.id, held);
          continue;
        }
        this.rejectedEntries.push({ id: write.id, op: write.op, message, at, write });
        this.lastError = { code: "validation", message, at };
        this.rejectedThisRun++;
      }
      this.former.clear();
      for (const [id, held] of later) this.former.set(id, held);
    });
    return newer;
  }

  /**
   * Those of `items` (as served) that only a kept older key of this team opens: what was there before a key change, put back.
   * Compared with a copy from before that change nothing differs, so `judgeAll` doesn't see it (security audit 2026-12-28,
   * thirteenth round).
   */
  private underOlderKey(items: readonly ItemDto[]): Promise<ItemDto[]> {
    return this.usingKey(async () => {
      const out: ItemDto[] = [];
      const key = this.key;
      if (!key || this.previous.length === 0) return out;
      const opens = (c: SpaceCrypto, i: ItemDto) =>
        c.decryptItem(i.id, i.wrappedItemKey, i.payloadEnc).then(() => true, (e: unknown) => !(e instanceof VaultError && e.code === "decrypt"));
      for (const i of items) {
        if (await opens(key, i)) continue;
        for (const c of [...this.previous]) {
          if (!(await opens(c, i))) continue;
          out.push(i);
          break;
        }
        if (this.key !== key) return out;
      }
      return out;
    });
  }

  /**
   * Drops the refused changes this device made of a copy it held (isOwnCopy), once the server has a save that isn't older
   * and was built on it. Left waiting, they hid every later change of the item here, and an account's key change was refused
   * (security audit 2026-12-28, thirteenth round).
   */
  private settleRefused(): Promise<void> {
    return this.usingKey(async () => {
      const key = this.key;
      if (!key) return;
      for (const r of [...this.rejectedEntries]) {
        const { write } = r;
        const srv = this.srvItems.get(r.id);
        // With the very same content, that is this device's own copy, kept in place of the server's (keepNewer).
        if (!srv || write.op !== "putItem" || !isOwnCopy(r.message) || srv.payloadEnc === write.body.payloadEnc) continue;
        const now = await key.decryptItem(srv.id, srv.wrappedItemKey, srv.payloadEnc).catch(() => null);
        const mine = now && (await this.openWithKept(key, (c) => c.decryptItem(r.id, write.body.wrappedItemKey, write.body.payloadEnc)).catch(() => null));
        if (now && mine && !losesSave(mine, now)) this.rejectedEntries = this.rejectedEntries.filter((x) => x !== r);
      }
    });
  }

  /** Which of `items` (gone from My vault) a team of this user has with the same content: moved there on another device. */
  private async inTeams(items: readonly ItemDto[]): Promise<Set<string>> {
    const copies = await this.usingKey(() =>
      Promise.all(items.map(async (i) => ({ id: i.id, payload: await this.key?.decryptItem(i.id, i.wrappedItemKey, i.payloadEnc).catch(() => undefined) }))),
    );
    const found = await this.movedTo?.(copies.flatMap(({ id, payload }) => (payload ? [{ id, payload }] : []))).catch(() => undefined);
    return new Set([...(found ?? [])].flatMap(([id, same]) => (same ? [id] : [])));
  }

  /**
   * The id a stray is saved under: the same one on every device that held this save, so whoever gets there second finds its
   * own copy (see forkCopies). `taken`: the server has that save there, or a later one. Whoever moved the item away can work
   * the id out too and put junk there first, so another one is tried then, and after a few one nobody can guess (security
   * review 2026-12-26, eleventh round). Null when the vault locked.
   */
  private async strayId(held: ItemDto, payload: ItemPayload): Promise<{ id: string; taken: boolean } | null> {
    for (let n = 0; n < STRAY_IDS; n++) {
      const id = uuidv5(`moved:${n === 0 ? "" : `${n}:`}${this.spaceId}:${held.payloadEnc}`, held.id);
      if (this.pending.some((w) => w.id === id)) return { id, taken: true };
      const there = this.srvItems.get(id);
      if (!there) return { id, taken: false };
      const its = await this.usingKey(async () => this.key?.decryptItem(id, there.wrappedItemKey, there.payloadEnc).catch(() => null));
      if (its === undefined || !this.key) return null;
      if (its && !losesSave(payload, its)) return { id, taken: true };
    }
    return { id: uuidv7(), taken: false };
  }

  /**
   * Personal pull: `copies` of items the server calls moved, but no team has as they are (see `strays`). New ones wait for
   * the next pull, and those in `unasked` until every team was asked; the others are saved under a new id, in place of the
   * old one. Not while locked, nor one that is being deleted here. A copy the key can't open can't be saved again: it stays
   * as it is, and isn't counted.
   */
  private async keepStrays(copies: readonly { id: string; payload?: ItemPayload }[], unasked: ReadonlySet<string>): Promise<void> {
    for (const id of [...this.strays]) if (!this.srvItems.has(id)) this.strays.delete(id);
    for (const { id, payload } of copies) {
      const held = this.srvItems.get(id);
      if (!held || !this.key) {
        if (held) this.strays.add(id);
        continue;
      }
      if (!payload || this.pending.some((w) => w.op === "deleteItem" && w.id === id)) {
        this.strays.delete(id);
        continue;
      }
      if (!this.strays.has(id) || unasked.has(id)) {
        this.strays.add(id);
        continue;
      }
      const to = await this.strayId(held, payload);
      if (!to) continue; // locked meanwhile, as below
      const newId = to.id;
      if (!to.taken) {
        const write = await this.usingKey(async (): Promise<PutItemWrite | null> => {
          const key = this.key;
          if (!key) return null;
          const enc = await key.encryptItem(newId, payload);
          if (this.key !== key) return null;
          this.plainItems.set(newId, { enc: itemEnc(enc), payload: deepFreeze(payload) });
          const folderId = held.folderId !== null && this.srvFolders.get(held.folderId)?.deletedAt === null ? held.folderId : null;
          const body = { folderId, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc, ...keyVersionOf(key) };
          return { op: "putItem", id: newId, body, baseRevision: null, queuedAt: this.clock().toISOString() };
        });
        if (!write) continue; // locked meanwhile: the next pull with the key does it
        this.pending.push(write);
      }
      this.strays.delete(id);
      await this.dropMoved([id]);
    }
  }

  /**
   * Personal pull: items another device moved into a team (`moved`). The personal copy goes. A
   * local edit of one still queued or refused is kept as a conflict copy (a new personal item with
   * CONFLICT_FIELD), so it is never lost silently; while locked that edit stays queued instead (its
   * push then keeps it under a new id). Queued deletes and restores of a moved item are dropped.
   */
  private async dropMoved(ids: string[]): Promise<void> {
    const isPut =
      (id: string) =>
      (w: PendingWrite): w is PutItemWrite =>
        w.op === "putItem" && w.id === id;
    for (const id of ids) {
      this.noteDropped("i:" + id, this.srvItems.get(id));
      this.srvItems.delete(id);
      const waiting = [...this.pending].reverse().filter(isPut(id));
      const edit = waiting.find((w) => !this.isRepair(w)) ?? this.ownRefused().get(id) ?? waiting[0] ?? this.rejectedEntries.map((r) => r.write).find(isPut(id));
      if (edit) {
        if (!this.key) continue;
        try {
          // Past the cap it would only be refused, and the lines below would then delete it (security review 2026-12-23).
          await this.moveItem(edit, edit.body, "moved", false);
        } catch (e) {
          if (e instanceof VaultLockedError) continue;
          throw e;
        }
      }
      this.pending = this.pending.filter((w) => w.id !== id);
      this.clearRejected(id);
      this.deferredOnce.delete(id);
    }
  }

  /** The save count of a row's plaintext, when what is decrypted here is of this very ciphertext; null: not known. */
  private countHeld(k: string, row: ItemDto | FolderDto): { count: number | undefined } | null {
    if ("payloadEnc" in row) {
      const p = this.plainItems.get(k.slice(2));
      return p && "payload" in p && p.enc === itemEnc(row) ? { count: countOf(p.payload.editSeq) } : null;
    }
    const p = this.plainFolders.get(k.slice(2));
    return p && "name" in p && p.enc === row.nameEnc ? { count: countOf(p.seq) } : null;
  }

  /** The server's copy `row` is about to be forgotten here: its save count stays (see `dropped`). */
  private noteDropped(k: string, row: ItemDto | FolderDto | undefined, into = this.dropped): void {
    if (!row) return;
    const held = this.countHeld(k, row);
    // One dropped earlier and not read yet stays as well: it may be the newer of the two.
    keepDropped(into, k, mergeDropped(into.get(k), held ? { ...(held.count === undefined ? {} : { count: held.count }) } : { row }));
    // With the row gone, the save the server denied counts too for what may come back (moveItemNow).
    const lost = into === this.dropped ? this.discarded.get(k) : undefined;
    if (lost?.denied) keepDropped(into, k, mergeDropped(into.get(k), lost));
  }

  /**
   * The save counts of every row held here (and of those dropped before), for when this space is dropped from the device.
   * Locked, a row whose count can't be read goes as ciphertext. Those of discarded saves go too, under a mark of their own
   * (DISCARDED_PREFIX): the next save must still count above them, but nothing is told about them.
   */
  heldCounts(): Promise<[string, DroppedRow][]> {
    return this.usingKey(async () => {
      const out = new Map(this.dropped);
      for (const i of this.srvItems.values()) this.noteDropped("i:" + i.id, i, out);
      for (const f of this.srvFolders.values()) this.noteDropped("f:" + f.id, f, out);
      const key = this.key;
      if (key) for (const [k, d] of [...out]) if (d.row) keepDropped(out, k, await this.readDropped(key, k, d));
      for (const [k, d] of this.discarded) keepDropped(out, DISCARDED_PREFIX + k, key && d.row ? await this.readDropped(key, k, d) : d);
      return [...out];
    });
  }

  /** `d` with the counts of its rows read. One no kept key opens says nothing about a count. */
  private async readDropped(key: SpaceCrypto, k: string, d: DroppedRow): Promise<DroppedRow> {
    const id = k.slice(2);
    let out: DroppedRow = { ...(d.count === undefined ? {} : { count: d.count }), ...(d.denied ? { denied: true as const } : {}) };
    for (const row of rowsOfDropped(d)) {
      const read = (c: SpaceCrypto): Promise<number | undefined> =>
        "payloadEnc" in row
          ? c.decryptItem(id, row.wrappedItemKey, row.payloadEnc).then((p) => p.editSeq)
          : c.decryptFolderName(id, row.nameEnc).then((n) => n.seq);
      const count = countOf(await this.openWithKept(key, read).catch(() => undefined));
      if (count !== undefined) out = mergeDropped(out, { count });
    }
    return out;
  }

  private droppedCount(k: string): number | undefined {
    return this.dropped.get(k)?.count;
  }

  /** The count of a save of a row: above `held`, the copy this device had to drop and the saves discarded here, if any. */
  private countAboveDropped(k: string, held?: number): number {
    return nextCount(held, this.droppedCount(k), this.discarded.get(k)?.count);
  }

  /**
   * With the key: reads the counts of dropped rows kept as ciphertext (the ciphertext then goes), and forgets those of
   * rows the server holds again at that count or above. True when anything changed.
   */
  private async settleDropped(key: SpaceCrypto): Promise<boolean> {
    let changed = false;
    for (const from of [this.dropped, this.discarded]) {
      for (const [k, d] of [...from]) {
        const id = k.slice(2);
        if (d.row) {
          const read = await this.readDropped(key, k, d);
          if (this.key !== key) return changed;
          if (from.get(k) !== d) continue;
          keepDropped(from, k, read);
          changed = true;
        }
        const srv = k.startsWith("i:") ? this.srvItems.get(id) : this.srvFolders.get(id);
        const now = srv ? this.countHeld(k, srv)?.count : undefined;
        const was = from.get(k)?.count;
        if (now !== undefined && was !== undefined && !laterCount(was, now)) {
          from.delete(k);
          changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Live rows the server brought back as an older save than the one this device had to drop. Its own newer copy is
   * gone, and a restored backup can do this too, so the row is shown, with this warning until the user saves it again
   * (that save counts above the dropped one) or deletes it. Null while locked.
   */
  private returnedOlder(): SyncError | null {
    if (!this.key) return null;
    let items = 0;
    let folders = 0;
    let name = "";
    for (const [k, d] of this.dropped) {
      if (d.count === undefined) continue;
      const id = k.slice(2);
      const item = k.startsWith("i:");
      const srv = item ? this.srvItems.get(id) : this.srvFolders.get(id);
      const view = item ? this.viewItems.get(id) : this.viewFolders.get(id);
      if (!srv || !view || view.deletedAt !== null) continue;
      // What is shown is the user's own edit (the plaintext is of that one), or it isn't decrypted: nothing to say.
      const held = this.countHeld(k, srv);
      if (!held || (held.count !== undefined && !laterCount(d.count, held.count))) continue;
      if (item) items++;
      else folders++;
      const p = item ? this.plainItems.get(id) : this.plainFolders.get(id);
      name ||= p && "payload" in p ? p.payload.name : p && "name" in p ? p.name : "";
    }
    const n = items + folders;
    if (n === 0) return null;
    name = shortName(name);
    const what = n === 1 ? `"${name}"` : `"${name}" and ${n - 1} more`;
    return {
      code: OLDER_COPY_RETURNED,
      message: `The server removed ${what} and brought back an older version. Check it (an old password may be back), then save it again or delete it.`,
      at: this.lastSyncAt ?? this.clock().toISOString(),
    };
  }

  /** How many pulls completed since this vault opened. */
  pullsDone(): number {
    return this.pulls;
  }

  /** The next pull fetches everything: rows the server purged without this device hearing of it go. */
  pullAllNext(): void {
    this.forceFull = true;
  }

  /**
   * The server's copies of every row of this space, trash and deleted folders included, as they are
   * (ciphertext), and the revision they are as of: what a team key rotation moves to the next key.
   * Local writes are left out (they are pushed on their own). Throws VaultLockedError while locked, and
   * StaleKeyError when the last pull ran under another key version than the current one: rows from
   * before a rotation must not pass for the current ones.
   */
  serverRows(): {
    revision: number;
    items: { id: string; deletedAt: string | null; wrappedItemKey: string; payloadEnc: string }[];
    folders: { id: string; nameEnc: string }[];
  } {
    this.requireKey();
    if (this.keyVersion !== null && this.pulledUnder !== this.keyVersion) throw new StaleKeyError();
    return {
      revision: this.revision,
      items: [...this.srvItems.values()].map(({ id, deletedAt, wrappedItemKey, payloadEnc }) => ({ id, deletedAt, wrappedItemKey, payloadEnc })),
      folders: [...this.srvFolders.values()].map(({ id, nameEnc }) => ({ id, nameEnc })),
    };
  }

  /** The server's live rows as last pulled, and whether this device's key opens each (for an account-key rotation). */
  heldRows(): { id: string; revision: number; readable: boolean; content: string; count?: number }[] {
    const opens = (p: PlainItem | PlainFolder | undefined) => !(p && "error" in p && p.error === "decrypt");
    // The save count of the copy held, when the plaintext held is of this very ciphertext.
    const itemCount = (r: ItemDto) => {
      const p = this.plainItems.get(r.id);
      return p && "payload" in p && p.enc === itemEnc(r) ? p.payload.editSeq : undefined;
    };
    const folderCount = (r: FolderDto) => {
      const p = this.plainFolders.get(r.id);
      return p && "name" in p && p.enc === r.nameEnc ? p.seq : undefined;
    };
    const withCount = (n: number | undefined) => (n === undefined ? {} : { count: n });
    // The key change refuses a row the server has other content for and says to sync: that sync then asks for every row.
    this.forceFull = true;
    // Trashed rows too (eighth review): an older copy served in the trash would otherwise become the only copy.
    return [
      ...[...this.srvItems.values()].map((r) => ({
        id: r.id,
        revision: r.revision,
        readable: opens(this.plainItems.get(r.id)),
        content: `i:${r.wrappedItemKey}:${r.payloadEnc}`,
        ...withCount(itemCount(r)),
      })),
      ...[...this.srvFolders.values()].map((r) => ({
        id: r.id,
        revision: r.revision,
        readable: opens(this.plainFolders.get(r.id)),
        content: `f:${r.nameEnc}`,
        ...withCount(folderCount(r)),
      })),
    ];
  }

  /**
   * Queues every live local row the server is missing, or holds at a lower revision, as a PUT
   * against the server's revision (a create when missing). Rows that changed on the server since
   * then turn into conflict copies on push; nothing is lost silently. Folders go first so items
   * can be put into them.
   *
   * Team spaces: the rows were the server's, pulled under key version `under`, so that is the key they are queued
   * as written with. One that only an older key opens is a copy from before a rotation the server served since: it
   * never gets re-encrypted under the current key as if it were ours. `under` null (an older cache): unknown, the
   * version is found before the push (resolveKey).
   */
  /**
   * What to do with a served copy that replaces `held` with other content:
   * - "older": it is an older save, or it is under the held one's key (`sameKey`) and nothing opens it: the server broke it,
   *   or someone with only a session saved junk there. Taken, there would be nothing left to compare the next copy with
   *   (security review 2026-12-22). This device's copy is sent again.
   * - "junk": the last of those, where nothing opens it (`judgeItem` calls it "older" too).
   * - "unreadable": the same in a team when it can also be under a new team key this device doesn't have yet, or the two
   *   can't be compared. The held copy stays, and is judged again under that key.
   * - "unknown": this vault is locked, or was during the check. As above.
   * - "fork": another save, and the counts don't say which is later (see `forkedSave`).
   * - "jump": it is taken, but its count went up as no app does (see `jumpedCount`): the user is told.
   * - "newer": it is taken, but this app can't read it, as a newer one wrote it: the user is told.
   * - "take": anything else, also when the held copy doesn't open itself.
   */
  private async judge<T>(open: (key: SpaceCrypto, which: "held" | "served") => Promise<T>, older: (held: T, served: T) => boolean, forked: (held: T, served: T) => boolean, count: (row: T) => number | undefined, sameKey = this.keyVersion === null): Promise<Verdict> {
    const key = this.key;
    const gen = this.lockGen;
    if (!key) return "unknown";
    const read = (which: "held" | "served") =>
      open(key, which).then(
        (plain) => ({ plain }),
        (e: unknown) => ({ code: e instanceof VaultError ? e.code : "decrypt" }),
      );
    const [held, served] = await Promise.all([read("held"), read("served")]);
    if (this.lockGen !== gen || this.key !== key) return "unknown";
    if (!("plain" in held)) return "take";
    if ("plain" in served) {
      try {
        if (older(held.plain, served.plain)) return "older";
        if (forked(held.plain, served.plain)) return "fork";
        return jumpedCount(count(held.plain), count(served.plain)) ? "jump" : "take";
      } catch {
        // One row that can't be compared must not stop the pull of all others (security review 2026-12-25, seventh round).
        return this.keyVersion === null ? "older" : "unreadable";
      }
    }
    return served.code === "unsupported_payload" ? "newer" : sameKey ? "junk" : "unreadable";
  }

  private async judgeItem(held: ItemDto, served: ItemDto): Promise<Exclude<Verdict, "junk">> {
    const verdict = await this.judgeServed(held, served);
    return verdict === "junk" ? "older" : verdict;
  }

  private judgeServed(held: ItemDto, served: ItemDto, sameKey?: boolean): Promise<Verdict> {
    const row = { held, served };
    return this.judge((key, which) => key.decryptItem(row[which].id, row[which].wrappedItemKey, row[which].payloadEnc), olderSave, forkedSave, (p) => p.editSeq, sameKey);
  }

  /**
   * The rows held here that `items` replaces with an older save of the same item, or that can't be judged, at the same
   * revision or a later one, trashed or not (trashing and restoring keep the content: a trashed copy with older content
   * is a rollback). `unreadable`: how many of the `unknown` ones this device's key doesn't open.
   */
  private judgeItems(items: readonly ItemDto[], sameKey: boolean): Promise<Judged<ItemDto>> {
    return this.judgeAll(
      items,
      this.srvItems,
      (held, served) => held.payloadEnc !== served.payloadEnc || held.wrappedItemKey !== served.wrappedItemKey,
      (held, served) => this.judgeServed(held, served, sameKey),
    );
  }

  /** `judgeItems` for folder names. */
  private judgeFolders(folders: readonly FolderDto[], sameKey?: boolean): Promise<Judged<FolderDto>> {
    return this.judgeAll(
      folders,
      this.srvFolders,
      (held, served) => held.nameEnc !== served.nameEnc,
      (held, served) => {
        const row = { held, served };
        return this.judge((key, which) => key.decryptFolderName(row[which].id, row[which].nameEnc), olderFolderName, forkedFolderName, (n) => n.seq, sameKey);
      },
    );
  }

  private judgeAll<T extends { id: string; revision: number }>(
    served: readonly T[],
    held: ReadonlyMap<string, T>,
    differs: (held: T, served: T) => boolean,
    judge: (held: T, served: T) => Promise<Verdict>,
  ): Promise<Judged<T>> {
    const pairs = served.flatMap((s) => {
      const h = held.get(s.id);
      return h && s.revision >= h.revision && differs(h, s) ? [[h, s] as const] : [];
    });
    return this.usingKey(async () => {
      const verdicts = await Promise.all(pairs.map(([h, s]) => judge(h, s)));
      const having = (...v: Verdict[]) => pairs.flatMap(([h], n) => (v.includes(verdicts[n]!) ? [h] : []));
      return { newer: having("newer"), older: having("older", "junk"), junk: new Set(having("junk").map((h) => h.id)), forked: having("fork"), jumped: having("jump"), unknown: having("unknown", "unreadable"), unreadable: having("unreadable").length, replaced: having("take", "newer") };
    });
  }

  /**
   * The conflict copy of each row in `forked`, by item id; an item goes without one when this device can't make it now
   * (locked). Also when both copies are in the trash: that is the server's word, and it can take the one it serves out
   * of the trash again (security review 2026-12-23).
   */
  private forkCopies(forked: readonly ItemDto[]): Promise<ForkCopies> {
    return this.usingKey(async () => {
      const out: ForkCopies = new Map();
      const key = this.key;
      for (const held of key ? forked : []) {
        const mine = await key!.decryptItem(held.id, held.wrappedItemKey, held.payloadEnc).catch(() => null);
        if (!mine) continue;
        const copy = await this.forkCopy(key!, held, mine);
        if (this.key !== key) return new Map();
        out.set(held.id, copy);
      }
      return out;
    });
  }

  /**
   * The conflict copy of `held`, which holds `mine`. The same id and content on every device that held this save: one copy, not
   * one each, which others would then fork again (security review 2026-12-23, third round). Whoever gets there second finds
   * its own copy (sameSave).
   */
  private async forkCopy(key: SpaceCrypto, held: ItemDto, mine: ItemPayload): Promise<ForkCopy> {
    const id = uuidv5(`${this.spaceId}:${held.payloadEnc}`, held.id);
    const { enc } = await encryptToFit(conflictCopy(mine, held.id, new Date(held.updatedAt)), (p) => key.encryptItem(id, p));
    const body = { folderId: null, wrappedItemKey: enc.wrappedItemKey, payloadEnc: enc.payloadEnc, ...keyVersionOf(key) };
    return { held, name: mine.name, write: { op: "putItem", id, body, baseRevision: null, queuedAt: this.clock().toISOString() } };
  }

  /**
   * The conflict copies of the rows that go for a later save (`[won, lost]`) that wasn't built on them, as `misses` says:
   * nothing else would be left of that password.
   */
  private async overruledCopies(
    pairs: readonly (readonly [won: ItemDto, lost: ItemDto])[],
    misses: (won: ItemPayload, lost: ItemPayload) => boolean,
  ): Promise<ForkCopies> {
    const rows = await this.usingKey(async () => {
      const key = this.key;
      const read = (r: ItemDto) => key!.decryptItem(r.id, r.wrappedItemKey, r.payloadEnc).catch(() => null);
      const out: ItemDto[] = [];
      for (const [w, l] of key ? pairs : []) {
        const [won, lost] = await Promise.all([read(w), read(l)]);
        if (won && lost && misses(won, lost)) out.push(l);
      }
      return out;
    });
    return this.forkCopies(rows);
  }

  /**
   * The conflict copies of `rows`, which a save of the user goes over without having been made on them; one map each, as an
   * item can have more. Those that can't be made now, as the vault locked, are offered once it isn't (recoverFormer).
   */
  private async copiesBeside(rows: readonly ItemDto[]): Promise<ForkCopies[]> {
    const out: ForkCopies[] = [];
    for (const row of rows) {
      const key = this.key;
      const copies = await this.forkCopies([row]);
      if (copies.size > 0) out.push(copies);
      else if ((!key || this.key !== key) && !this.former.has(row.id)) this.former.set(row.id, row);
    }
    return out;
  }

  /**
   * The copy held here that the server just took `w` over, when that wasn't made on it: only a server put back from a backup
   * takes a save on a revision below the one held (security audit 2026-12-29, fifteenth round).
   */
  private async goesUnder(w: PutItemWrite, body: PutItemBody, base: number | null): Promise<ItemDto[]> {
    const held = this.srvItems.get(w.id);
    if (!held || held.deletedAt !== null || this.isRepair(w) || w.baseRevision === held.revision) return [];
    return (base === null || base < held.revision) && !(await this.sameSave(body, held)) ? [held] : [];
  }

  /** The rows held here that go for an older one, or for none (`rolledBack`), while an edit waits that wasn't made on them. */
  private lostUnderEdits(served: readonly ItemDto[], rolledBack: boolean): ItemDto[] {
    const there = new Map(served.map((i) => [i.id, i]));
    const edits = this.pending.filter((w): w is PutItemWrite => w.op === "putItem");
    return [...this.srvItems.values()].filter((h) => {
      const s = there.get(h.id);
      if (h.deletedAt !== null || (s ? s.revision >= h.revision : !rolledBack)) return false;
      return edits.some((w) => w.id === h.id && !this.isRepair(w) && w.baseRevision !== h.revision);
    });
  }

  /**
   * The conflict copy of `held`, from before a key change, when the user's `edit` of it wasn't made on it and the server has
   * nothing that was either; null when there is nothing to keep.
   */
  private async copyBesideEdit(key: SpaceCrypto, held: ItemDto, edit: PutItemWrite, srv: ItemDto | undefined): Promise<ForkCopy | null> {
    const open = (r: { wrappedItemKey: string; payloadEnc: string }) =>
      this.openWithKept(key, (c) => c.decryptItem(held.id, r.wrappedItemKey, r.payloadEnc)).catch(() => null);
    const mine = await open(held);
    const made = mine && (await open(edit.body));
    if (!mine || !made || !losesSave(mine, made)) return null;
    const now = srv ? await key.decryptItem(srv.id, srv.wrappedItemKey, srv.payloadEnc).catch(() => null) : null;
    if (now && !losesSave(mine, now)) return null;
    return this.forkCopy(key, held, mine);
  }

  /**
   * Whether `copy` is kept already: under its own id or, when something else is there, under another one (onItemConflict).
   * That something is there says nothing: anyone who can read the ciphertext can work the id out and put junk there first,
   * and then the newest password went without a word (security audit 2026-12-28, thirteenth round).
   */
  private hasCopy(copy: ForkCopy): Promise<boolean> {
    if ([...this.pending, ...this.rejectedEntries].some((w) => w.id === copy.write.id)) return Promise.resolve(true);
    return this.usingKey(async () => {
      const key = this.key;
      if (!key) return false;
      const { wrappedItemKey, payloadEnc } = copy.write.body;
      const mine = await key.decryptItem(copy.write.id, wrappedItemKey, payloadEnc).catch(() => null);
      if (!mine) return false;
      const is = (its: ItemPayload) => !missesPassword(its, mine);
      const there = this.srvItems.get(copy.write.id);
      const its = there && (await key.decryptItem(there.id, there.wrappedItemKey, there.payloadEnc).catch(() => null));
      if (its && is(its)) return true;
      const marks = (p: ItemPayload) => p.fields.some((f) => f.name === CONFLICT_FIELD && f.value === copy.held.id);
      return [...this.plainItems].some(([id, p]) => this.viewItems.has(id) && "payload" in p && marks(p.payload) && is(p.payload));
    });
  }

  /** Queues `copies` (overruledCopies), once each: the same row is served again until the held one is back. */
  private async queueOverruled(copies: ForkCopies): Promise<void> {
    const names: string[] = [];
    for (const [id, copy] of copies) {
      if (await this.hasCopy(copy)) continue;
      this.queueCopy(id, copy);
      names.push(copy.name);
    }
    if (names.length === 0) return;
    const what = names.length === 1 ? `"${shortName(names[0]!)}" was` : `${names.length} items were`;
    const kept = names.length === 1 ? "The other version is kept as a conflict copy: check which one is right" : "The other versions are kept as conflict copies: check which ones are right";
    this.note(FORKED_SAVE, `${what} changed on a device that had an older version. ${kept}`, `${FORKED_SAVE}:overruled`);
  }

  /** Queues a conflict copy, in the folder its item is in. After COPIES_PER_HOUR of one item it waits for the user. */
  private queueCopy(id: string, copy: ForkCopy): void {
    const folder = this.srvItems.get(id)?.folderId ?? null;
    const folderId = folder !== null && this.srvFolders.get(folder)?.deletedAt === null ? folder : null;
    const write: PutItemWrite = { ...copy.write, body: { ...copy.write.body, folderId } };
    const now = this.clock().getTime();
    for (const [k, times] of this.copied) if (times.every((t) => t <= now - HOUR_MS)) this.copied.delete(k);
    const lately = (this.copied.get(id) ?? []).filter((t) => t > now - HOUR_MS);
    if (lately.length >= COPIES_PER_HOUR) {
      const at = this.clock().toISOString();
      const waiting = this.rejectedEntries.filter((r) => r.copyOf === id && !r.own);
      if (waiting.length >= COPIES_WAITING) this.rejectedEntries = this.rejectedEntries.filter((r) => r !== waiting[1]);
      const own = this.ownSaves.get(id) === endOf(copy.held.payloadEnc);
      this.rejectedEntries.push({ id: write.id, op: write.op, message: COPIED_OFTEN_MESSAGE, at, write, copyOf: id, ...(own ? { own: true as const } : {}) });
      this.lastError = { code: "validation", message: COPIED_OFTEN_MESSAGE, at };
      this.rejectedThisRun++;
      return;
    }
    this.copied.set(id, [...lately, now]);
    this.pending.push(write);
  }

  /** As keepNewer and sendAgain, for folder names. */
  private sendFoldersAgain(folders: FolderDto[], under: number | null): void {
    const at = this.clock().toISOString();
    for (const h of folders) {
      const s = this.srvFolders.get(h.id);
      if (!s) continue;
      this.srvFolders.set(h.id, { ...s, nameEnc: h.nameEnc });
      const queued = this.pending.filter((p): p is PutFolderWrite => p.op === "putFolder" && p.id === h.id);
      if (queued.length > 0) {
        for (const p of queued) p.baseRevision = s.revision;
        continue;
      }
      if (s.deletedAt !== null) continue;
      const body = { parentId: s.parentId, nameEnc: h.nameEnc, ...(under === null ? {} : { keyVersion: under }) };
      this.pending.push({ op: "putFolder", id: h.id, body, baseRevision: s.revision, queuedAt: at });
    }
  }

  /** The rows served older than held keep the held content (the served state and revision stay). */
  private keepNewer(items: ItemDto[]): void {
    for (const h of items) {
      const s = this.srvItems.get(h.id);
      if (!s) continue;
      this.srvItems.set(h.id, { ...s, wrappedItemKey: h.wrappedItemKey, payloadEnc: h.payloadEnc });
      this.rebaseRefused(h.id, h.revision, s.revision);
    }
  }

  /**
   * Re-queues `items` as they were held here, each built on the revision the server serves now; an edit already
   * queued for one is rebuilt on that revision instead. The server takes no save of a trashed one, so that is restored,
   * saved and trashed again: left there, only this device had the good copy, while nothing said so (security review
   * 2026-12-26, eleventh round). A trash or restore the user queued says where it ends up.
   *
   * Not one whose very copy the server refused already: in a full vault, restoring and trashing it again gave it a new
   * revision each time, so it never stopped. Nor more often than REPAIRS_PER_HOUR allows, counted apart for those the
   * server has `junk` for and an older save. Both wait for the user, as refused writes; the second kind only until the
   * server has a readable, older save again (security audit 2026-12-27, twelfth round).
   */
  private sendAgain(items: ItemDto[], under: number | null, junk: ReadonlySet<string>): void {
    const at = this.clock().toISOString();
    const waiting = new Set(this.pending.map((p) => p.id));
    const refusal = (i: ItemDto) => this.rejectedEntries.filter(({ write: w }) => w.op === "putItem" && w.id === i.id && w.body.payloadEnc === i.payloadEnc);
    const since = this.clock().getTime() - HOUR_MS;
    for (const [id, times] of this.repairs) if (times.every((t) => t <= since)) this.repairs.delete(id);
    for (const i of items) {
      const base = this.srvItems.get(i.id)?.revision ?? null;
      const mine = waiting.has(i.id) ? this.pending.filter((p) => p.id === i.id) : [];
      const queued = mine.filter((p): p is PutItemWrite => p.op === "putItem");
      if (queued.length > 0) {
        // One that wasn't made on what is held here gets its 409, which keeps that as a conflict copy (olderCurrent).
        for (const p of queued) if (this.isRepair(p) || p.baseRevision === i.revision) p.baseRevision = base;
        continue;
      }
      const refused = refusal(i);
      if (refused.some((r) => junk.has(i.id) || r.message !== REPAIRED_OFTEN_MESSAGE)) continue;
      const trashed = this.srvItems.get(i.id)?.deletedAt !== null;
      const asked = mine.at(-1)?.op;
      const row = { id: i.id, baseRevision: base, queuedAt: at };
      const body = { folderId: i.folderId, wrappedItemKey: i.wrappedItemKey, payloadEnc: i.payloadEnc, ...(under === null ? {} : { keyVersion: under }) };
      const which = (junk.has(i.id) ? "junk:" : "older:") + i.id;
      const lately = (this.repairs.get(which) ?? []).filter((t) => t > since);
      if (lately.length >= (!junk.has(i.id) ? OLDER_REPAIRS_PER_HOUR : trashed ? TRASH_REPAIRS_PER_HOUR : REPAIRS_PER_HOUR)) {
        if (refused.length > 0) continue;
        this.rejectedEntries.push({ id: i.id, op: "putItem", message: REPAIRED_OFTEN_MESSAGE, at, write: { op: "putItem", body, ...row, repair: true } });
        this.lastError = { code: "validation", message: REPAIRED_OFTEN_MESSAGE, at };
        this.rejectedThisRun++;
        continue;
      }
      this.repairs.set(which, [...lately, this.clock().getTime()]);
      this.rejectedEntries = this.rejectedEntries.filter((r) => !refused.includes(r));
      if (mine.length > 0) this.pending = this.pending.filter((p) => p.id !== i.id);
      if (trashed) this.pending.push({ op: "restoreItem", ...row });
      this.pending.push({ op: "putItem", body, ...row, repair: true });
      if (asked === undefined ? trashed : asked === "deleteItem") this.pending.push({ op: "deleteItem", ...row });
    }
  }

  private requeueAfterRollback(items: ItemDto[], folders: FolderDto[], under: number | null): void {
    const version = under === null ? {} : { keyVersion: under };
    const at = this.clock().toISOString();
    // Pulled under a key the team has replaced since: they could be anyone's who held that key, a removed member's
    // too. Re-sent they would be re-encrypted under the new key for everyone, so the user decides (refused writes).
    const older = under !== null && this.keyVersion !== null && under < this.keyVersion;
    const queue = (w: PendingWrite) => {
      if (!older) return void this.pending.push(w);
      this.rejectedEntries.push({ id: w.id, op: w.op, message: OLDER_KEY_RESTORE_MESSAGE, at, write: w });
      this.lastError = { code: "validation", message: OLDER_KEY_RESTORE_MESSAGE, at };
      this.rejectedThisRun++;
    };
    for (const f of folders) {
      if (f.deletedAt !== null) continue;
      const srv = this.srvFolders.get(f.id);
      if (srv && srv.revision >= f.revision) continue;
      const base = srv?.revision ?? null;
      const queued = this.pending.filter((p): p is PutFolderWrite => p.op === "putFolder" && p.id === f.id);
      if (queued.length) {
        for (const p of queued) p.baseRevision = base;
      } else {
        const body = { parentId: f.parentId, nameEnc: f.nameEnc, ...version };
        queue({ op: "putFolder", id: f.id, body, baseRevision: base, queuedAt: at });
      }
    }
    for (const i of items) {
      const srv = this.srvItems.get(i.id);
      if (srv && srv.revision >= i.revision) continue;
      const base = srv?.revision ?? null;
      const queued = this.pending.filter((p): p is PutItemWrite => p.op === "putItem" && p.id === i.id);
      if (queued.length) {
        for (const p of queued) p.baseRevision = base;
        continue;
      }
      const body = { folderId: i.folderId, wrappedItemKey: i.wrappedItemKey, payloadEnc: i.payloadEnc, ...version };
      const put: PutItemWrite = { op: "putItem", id: i.id, body, baseRevision: base, queuedAt: at, repair: true };
      if (i.deletedAt === null) queue(put);
      else {
        // In the trash here, maybe by someone else's hand: its content is sent as well. The server says whether it is in the
        // trash now, and one it doesn't have goes back there (security audit 2026-12-31, sixteenth round).
        if (srv && itemEnc(srv) === itemEnc(i)) continue;
        const plain = this.plainItems.get(i.id);
        if (plain?.enc === itemEnc(i) && "error" in plain && plain.error === "decrypt") continue; // junk: not worth a good copy
        if (older) queue(put);
        else {
          const asked = this.pending.filter((p) => p.id === i.id).at(-1)?.op;
          this.pending = this.pending.filter((p) => p.id !== i.id);
          const row = { id: i.id, baseRevision: base, queuedAt: at };
          if (srv && srv.deletedAt !== null) this.pending.push({ op: "restoreItem", ...row });
          this.pending.push(put);
          if (asked === undefined ? !srv || srv.deletedAt !== null : asked === "deleteItem") this.pending.push({ op: "deleteItem", ...row });
        }
      }
      this.rebaseRefused(i.id, i.revision, base);
    }
  }

  // ---- local state ----

  private async simpleWrite(
    op: "deleteItem" | "restoreItem" | "deleteFolder" | "restoreFolder",
    id: string,
    exists: boolean,
    srv: { revision: number } | undefined,
  ): Promise<void> {
    this.requireKey();
    if (!exists) throw new VaultError("not_found", "No such " + (op.endsWith("Item") ? "item" : "folder"));
    const overlay = this.overlayBase(id);
    const baseRevision = overlay !== undefined ? overlay : (srv?.revision ?? null);
    await this.enqueue({ op, id, baseRevision, queuedAt: this.clock().toISOString() });
  }

  /**
   * The base of a queued or refused write of `id` (the first one: what the visible row was built
   * on), or undefined when the row shows the server copy as is.
   */
  private overlayBase(id: string): number | null | undefined {
    const p = this.pending.find((w) => w.id === id);
    if (p) return p.baseRevision;
    return this.refusedBase(id);
  }

  /** The revision the visible row was built on, captured before an edit's await. */
  private seenBase(id: string, row: { revision: number } | undefined): number | null {
    const overlay = this.overlayBase(id);
    if (overlay !== undefined) return overlay;
    return row && row.revision > 0 ? row.revision : null;
  }

  /**
   * The base for an edit made on top of what the user saw (`seen`), decided after the encrypt
   * await. A server revision the user never saw (hidden under the overlay, or pulled during the
   * await) must never become the base, or that remote edit would be overwritten without a copy:
   * - a write of this id is still queued or refused: build on its base (an ack rebases us);
   * - else the server row still holds exactly what the user saw (`sameSrv`): its revision;
   * - else the revision the user saw, so the push 409s and forks a conflict copy.
   */
  private builtOnBase(id: string, seen: number | null, sameSrv: { revision: number } | undefined): number | null {
    const overlay = this.overlayBase(id);
    if (overlay !== undefined) return overlay;
    if (sameSrv) return sameSrv.revision;
    return seen;
  }

  /**
   * Appends a write (applied locally at once) and saves. A PUT directly following a PUT of the same
   * id replaces it, keeping the earlier base revision, unless that one is being pushed right now.
   */
  private async enqueue(w: PendingWrite): Promise<void> {
    if (this.closed) return;
    if (w.op === "putItem" || w.op === "putFolder") {
      let last = -1;
      for (let i = this.pending.length - 1; i >= 0; i--) {
        if (this.pending[i]!.id === w.id) {
          last = i;
          break;
        }
      }
      const prev = this.pending[last];
      if (prev && prev.op === w.op && prev !== this.pushing) {
        this.pending.splice(last, 1);
        this.deferredOnce.delete(w.id);
        w.baseRevision = prev.baseRevision;
      }
    }
    this.pending.push(w);
    if (this.batchDepth > 0) {
      // The view stays current (the write is applied to it now, as a full rebuild would); only the
      // notification and the cache save wait for the checkpoint or the end of the batch.
      this.applyLocal(w, this.viewItems, this.viewFolders);
      this.snapItems = null;
      this.snapFolders = null;
      this.snapUnsupported = null;
      this.batchDirty = true;
      if (++this.batchQueued % BATCH_CHECKPOINT === 0) await this.flushBatch();
      return;
    }
    this.rebuildView();
    this.changed();
    await this.persist();
  }

  /**
   * Runs `fn` with the change notification and cache save deferred: they run once when it ends
   * (also when it throws) and once every 200 queued writes, so a crash loses at most one chunk of
   * optimistic state. The view itself is always current. Queued writes are never dropped.
   *
   * The nesting counter is shared by the whole vault: two independent batches running at once
   * defer together, and the last one to end flushes for both.
   * If the final save fails while `fn` already threw, `fn`'s error wins and the storage error is
   * recorded in `status().lastError`.
   */
  async batch<T>(fn: () => Promise<T>): Promise<T> {
    this.batchDepth++;
    let result: T | undefined;
    let failure: { error: unknown } | null = null;
    try {
      result = await fn();
    } catch (error) {
      failure = { error };
    }
    this.batchDepth--;
    let flushFailure: { error: unknown } | null = null;
    if (this.batchDepth === 0) {
      this.batchQueued = 0;
      try {
        await this.flushBatch();
      } catch (error) {
        flushFailure = { error };
      }
    }
    if (failure) {
      if (flushFailure) {
        this.lastError = { code: "storage_error", message: errMessage(flushFailure.error), at: this.clock().toISOString() };
      }
      throw failure.error;
    }
    if (flushFailure) throw flushFailure.error;
    return result as T;
  }

  private async flushBatch(): Promise<void> {
    if (!this.batchDirty) return;
    this.batchDirty = false;
    // The incremental view is only an approximation of the overlay: settle it with a full rebuild.
    this.rebuildView();
    this.changed();
    await this.persist();
  }

  /** view = server rows + refused writes + pending writes, in that order. */
  private rebuildView(): void {
    const v = this.computeView(true);
    this.viewItems = v.items;
    this.viewFolders = v.folders;
    this.snapItems = null;
    this.snapFolders = null;
    this.snapUnsupported = null;
  }

  /** Server rows with the overlay applied; `withRejected` false leaves refused writes out. */
  private computeView(withRejected: boolean): { items: Map<string, ItemDto>; folders: Map<string, FolderDto> } {
    const items = new Map(this.srvItems);
    const folders = new Map(this.srvFolders);
    if (withRejected) {
      for (const r of this.toldRefused()) {
        this.applyLocal(r.write, items, folders);
        if (r.trashed) this.applyLocal({ op: "deleteItem", id: r.id, baseRevision: null, queuedAt: r.at }, items, folders);
      }
    }
    const own = withRejected ? this.ownRefused() : new Map<string, PutItemWrite>();
    for (const w of this.pending) if (!this.isUnder(own, w)) this.applyLocal(w, items, folders);
    return { items, folders };
  }

  /** Applies a write to the view rows, mirroring what the server will do. */
  private applyLocal(w: PendingWrite, items: Map<string, ItemDto>, folders: Map<string, FolderDto>): void {
    const live = (id: string) => {
      const f = folders.get(id);
      return !!f && f.deletedAt === null;
    };
    switch (w.op) {
      case "putItem": {
        const cur = items.get(w.id);
        items.set(w.id, {
          id: w.id,
          folderId: w.body.folderId,
          wrappedItemKey: w.body.wrappedItemKey,
          payloadEnc: w.body.payloadEnc,
          revision: cur?.revision ?? 0,
          updatedAt: w.queuedAt,
          deletedAt: cur?.deletedAt ?? null,
        });
        return;
      }
      case "deleteItem":
      case "restoreItem": {
        const cur = items.get(w.id);
        if (!cur) return;
        if (w.op === "deleteItem") {
          if (cur.deletedAt === null) items.set(w.id, { ...cur, deletedAt: w.queuedAt, updatedAt: w.queuedAt });
        } else if (cur.deletedAt !== null) {
          const folderId = cur.folderId !== null && live(cur.folderId) ? cur.folderId : null;
          items.set(w.id, { ...cur, deletedAt: null, folderId, updatedAt: w.queuedAt });
        }
        return;
      }
      case "putFolder": {
        const cur = folders.get(w.id);
        folders.set(w.id, {
          id: w.id,
          parentId: w.body.parentId,
          nameEnc: w.body.nameEnc,
          revision: cur?.revision ?? 0,
          updatedAt: w.queuedAt,
          deletedAt: cur?.deletedAt ?? null,
        });
        return;
      }
      case "deleteFolder": {
        const cur = folders.get(w.id);
        if (!cur || cur.deletedAt !== null) return;
        for (const it of items.values()) {
          if (it.folderId === w.id && it.deletedAt === null) items.set(it.id, { ...it, folderId: cur.parentId });
        }
        for (const f of folders.values()) {
          if (f.parentId === w.id && f.deletedAt === null) folders.set(f.id, { ...f, parentId: cur.parentId });
        }
        folders.set(w.id, { ...cur, deletedAt: w.queuedAt, updatedAt: w.queuedAt });
        return;
      }
      case "restoreFolder": {
        const cur = folders.get(w.id);
        if (!cur || cur.deletedAt === null) return;
        const parentId = cur.parentId !== null && live(cur.parentId) ? cur.parentId : null;
        folders.set(w.id, { ...cur, deletedAt: null, parentId, updatedAt: w.queuedAt });
        return;
      }
    }
  }

  private setSrvItem(dto: ItemDto): void {
    const cur = this.srvItems.get(dto.id);
    if (!cur || dto.revision >= cur.revision) this.srvItems.set(dto.id, dto);
  }

  private setSrvFolder(dto: FolderDto): void {
    const cur = this.srvFolders.get(dto.id);
    if (!cur || dto.revision >= cur.revision) this.srvFolders.set(dto.id, dto);
  }

  /** The server confirmed `w` with `dto`: store it, rebase later writes of that id, save. */
  private ackItem(w: PendingWrite, dto: ItemDto): Promise<void> {
    const held = this.srvItems.get(w.id);
    this.notBehind(w, dto, held);
    this.drop(w);
    this.setSrvItem(dto);
    this.rebase(w.id, dto.revision);
    if (held && itemEnc(held) === itemEnc(dto)) this.rebaseRefused(w.id, held.revision, dto.revision);
    this.rebuildView();
    return this.ackPersist();
  }

  private ackFolder(w: PendingWrite, dto: FolderDto): Promise<void> {
    this.notBehind(w, dto, this.srvFolders.get(w.id));
    this.drop(w);
    this.setSrvFolder(dto);
    this.rebase(w.id, dto.revision);
    this.rebuildView();
    return this.ackPersist();
  }

  /** Later queued writes of an id the server just accepted build on the new revision. */
  private rebase(id: string, revision: number): void {
    for (const w of this.pending) if (w.id === id) w.baseRevision = revision;
  }

  private drop(w: PendingWrite): void {
    const i = this.pending.indexOf(w);
    if (i >= 0) this.pending.splice(i, 1);
    this.deferredOnce.delete(w.id);
  }

  /** A permanent refusal: stop pushing the write but keep it applied locally; tell the UI. */
  private reject(w: PendingWrite, message: string): Promise<void> {
    const at = this.clock().toISOString();
    this.drop(w);
    this.rejectedEntries.push({ id: w.id, op: w.op, message, at, write: w });
    this.lastError = { code: "validation", message, at };
    this.rejectedThisRun++;
    this.rebuildView();
    return this.ackPersist();
  }

  /**
   * The base revision of the refused write of `id` that is shown (the first one, when there are more), or undefined when
   * there is none.
   */
  private refusedBase(id: string): number | null | undefined {
    const mine = this.rejectedEntries.filter((r) => r.id === id).map((r) => r.write);
    return (mine.find((w) => w.op !== "putItem" || !this.isRepair(w)) ?? mine[0])?.baseRevision;
  }

  /** Whether `w` puts back the copy held here (PendingWrite.repair). One that an older app queued is known by its content. */
  private isRepair(w: PutItemWrite): boolean {
    return w.repair === true || w.body.payloadEnc === this.srvItems.get(w.id)?.payloadEnc;
  }

  /**
   * The refused saves of items that aren't a repair, by item id. A repair never goes over one, in what is shown or in what a
   * save or a discard takes away: after one junk save in a full vault the app showed the old password as the change that
   * was refused, and "Save again" and "Discard" both dropped the new one (security audit 2026-12-29, fifteenth round).
   */
  private ownRefused(): Map<string, PutItemWrite> {
    const out = new Map<string, PutItemWrite>();
    for (const { write } of this.rejectedEntries) if (write.op === "putItem" && !this.isRepair(write)) out.set(write.id, write);
    return out;
  }

  private isUnder(own: ReadonlyMap<string, PutItemWrite>, w: PendingWrite): boolean {
    return w.op === "putItem" && own.has(w.id) && this.isRepair(w);
  }

  /** The refused writes the user is shown: a repair under a refused save of their own only once that one is gone. */
  private toldRefused(): readonly RejectedEntry[] {
    if (this.rejectedEntries.length < 2) return this.rejectedEntries;
    const own = this.ownRefused();
    return this.rejectedEntries.filter((r) => !this.isUnder(own, r.write));
  }

  /** The repairs of `id`, waiting or refused, that the user's refused save of it wasn't made on: as rows. */
  private repairsNotIn(id: string): ItemDto[] {
    const own = this.ownRefused().get(id);
    if (!own) return [];
    const under = [...this.pending, ...this.rejectedEntries.map((r) => r.write)].filter((w): w is PutItemWrite => w.op === "putItem" && w.id === id && this.isRepair(w));
    return under
      .filter((w) => w.baseRevision !== own.baseRevision)
      .map(({ body, queuedAt }) => ({ id, folderId: body.folderId, wrappedItemKey: body.wrappedItemKey, payloadEnc: body.payloadEnc, revision: 0, updatedAt: queuedAt, deletedAt: null }));
  }

  /** The copy held of `id` goes from revision `from` to `to` with its content: so does a refused save made on it. */
  private rebaseRefused(id: string, from: number, to: number | null): void {
    for (const { write } of this.rejectedEntries) {
      if (write.op === "putItem" && write.id === id && !this.isRepair(write) && write.baseRevision === from) write.baseRevision = to;
    }
  }

  /** Removes the refused writes of `id`; true when there were any. */
  private clearRejected(id: string): boolean {
    const n = this.rejectedEntries.length;
    this.rejectedEntries = this.rejectedEntries.filter((r) => r.id !== id);
    return this.rejectedEntries.length !== n;
  }

  private localOnlyIds(): Set<string> {
    return new Set(this.rejectedEntries.map((r) => r.id));
  }

  private liveFolder(id: string): boolean {
    const f = this.viewFolders.get(id);
    return !!f && f.deletedAt === null;
  }

  /** The decrypted payload of a cached item; throws for items this client can't edit. */
  private async plainPayload(key: SpaceCrypto, dto: ItemDto): Promise<ItemPayload> {
    const p = this.plainItems.get(dto.id);
    if (p && p.enc === itemEnc(dto)) {
      if ("payload" in p) return p.payload;
      throw new VaultError(p.error, "This item can't be edited by this version of the app");
    }
    return this.openWithKept(key, (c) => c.decryptItem(dto.id, dto.wrappedItemKey, dto.payloadEnc));
  }

  /**
   * Decrypts with `key`, then (team spaces) with the kept older-version cryptos, so cached rows from
   * before a rotation stay readable until the rotated rows arrive. Throws `key`'s error if none
   * opens it. The personal vault keeps no older cryptos: one attempt, as before.
   */
  private async openWithKept<T>(key: SpaceCrypto, open: (c: SpaceCrypto) => Promise<T>, onKept?: () => void): Promise<T> {
    try {
      return await open(key);
    } catch (e) {
      if (!(e instanceof VaultError && e.code === "decrypt")) throw e;
      for (const c of [...this.previous]) {
        try {
          const out = await open(c);
          onKept?.();
          return out;
        } catch {
          // not this one either
        }
      }
      throw e;
    }
  }

  /** Decrypts every visible row whose ciphertext changed since it was last decrypted. */
  private decryptAll(): Promise<void> {
    return this.usingKey(() => this.decryptAllNow());
  }

  private async decryptAllNow(): Promise<void> {
    const key = this.key;
    if (!key) return;
    let changed = false;
    // After a pull under the current key, a server row opens under that key only (see pulledUnder). Local edits
    // (queued or refused) are not the server's word and keep the kept keys.
    const strict = this.keyVersion !== null && this.pulledUnder === this.keyVersion;
    const open = <T>(fromServer: boolean, tag: string, run: (c: SpaceCrypto) => Promise<T>): Promise<T> => {
      this.openedByKept.delete(tag);
      if (strict && fromServer) return run(key);
      return this.openWithKept(key, run, () => this.openedByKept.add(tag));
    };
    for (const dto of [...this.viewItems.values()]) {
      if (this.plainItems.get(dto.id)?.enc === itemEnc(dto)) continue;
      let entry: PlainItem;
      try {
        entry = {
          enc: itemEnc(dto),
          payload: deepFreeze(
            await open(this.srvItems.get(dto.id)?.payloadEnc === dto.payloadEnc, `i:${dto.id}`, (c) =>
              c.decryptItem(dto.id, dto.wrappedItemKey, dto.payloadEnc),
            ),
          ),
        };
      } catch (e) {
        entry = { enc: itemEnc(dto), error: e instanceof VaultError ? e.code : "decrypt" };
      }
      if (this.key !== key) return;
      const shown = this.viewItems.get(dto.id);
      if (!shown || itemEnc(shown) !== itemEnc(dto)) continue;
      this.plainItems.set(dto.id, entry);
      changed = true;
    }
    for (const dto of [...this.viewFolders.values()]) {
      if (this.plainFolders.get(dto.id)?.enc === dto.nameEnc) continue;
      let entry: PlainFolder;
      try {
        const n = await open(this.srvFolders.get(dto.id)?.nameEnc === dto.nameEnc, `f:${dto.id}`, (c) => c.decryptFolderName(dto.id, dto.nameEnc));
        entry = { enc: dto.nameEnc, name: n.name, ...(n.seq === undefined ? {} : { seq: n.seq }) };
      } catch (e) {
        entry = { enc: dto.nameEnc, error: e instanceof VaultError ? e.code : "decrypt" };
      }
      if (this.key !== key) return;
      if (this.viewFolders.get(dto.id)?.nameEnc !== dto.nameEnc) continue;
      this.plainFolders.set(dto.id, entry);
      changed = true;
    }
    // Forget plaintext only for rows nothing refers to any more: not in the view, the server rows,
    // the queue or the refused writes.
    const kept = new Set<string>([...this.pending.map((w) => w.id), ...this.rejectedEntries.map((r) => r.id)]);
    for (const id of this.plainItems.keys()) {
      if (!this.viewItems.has(id) && !this.srvItems.has(id) && !kept.has(id)) this.plainItems.delete(id);
    }
    for (const id of this.plainFolders.keys()) {
      if (!this.viewFolders.has(id) && !this.srvFolders.has(id) && !kept.has(id)) this.plainFolders.delete(id);
    }
    if (this.dropped.size + this.discarded.size > 0 && (await this.settleDropped(key))) {
      changed = true;
      // A failed save must not fail an unlock; the next one saves this too.
      await this.persist().catch(() => undefined);
    }
    if (changed) this.changed();
  }

  /**
   * Saves this user's cache slot (ciphertext only). Saves run one after another, in call order.
   * A failing storage adapter surfaces as VaultStorageError (`storage_error`).
   */
  private persist(): Promise<void> {
    if (this.closed) return Promise.resolve();
    for (const [id, end] of this.ownSaves) if (endOf(this.srvItems.get(id)?.payloadEnc ?? "") !== end) this.ownSaves.delete(id);
    const snapshot: CachedVault = {
      userId: this.userId,
      spaceId: this.spaceId,
      revision: this.revision,
      ...(this.epoch !== undefined ? { epoch: this.epoch } : {}),
      ...(this.pulledUnder !== null ? { keyVersion: this.pulledUnder } : {}),
      ...(this.heldBack ? { heldBack: true as const } : {}),
      folders: [...this.srvFolders.values()],
      items: [...this.srvItems.values()],
      pending: this.pending.map((w) => ({ ...w })),
      rejected: this.rejectedEntries.map((r) => ({ ...r })),
      ...(this.dropped.size > 0 ? { dropped: [...this.dropped] } : {}),
      ...(this.discarded.size > 0 ? { discarded: [...this.discarded] } : {}),
      ...(this.spaceId === PERSONAL_SPACE && this.knowsMoved ? { knowsMoved: true as const } : {}),
      ...(this.strays.size > 0 ? { strays: [...this.strays] } : {}),
      ...(this.former.size > 0 ? { former: [...this.former.values()] } : {}),
      ...(this.ownSaves.size > 0 ? { ownSaves: [...this.ownSaves] } : {}),
    };
    const run = this.saving.then(async () => {
      try {
        await this.storage.save(this.userId, this.spaceId, snapshot);
      } catch (e) {
        throw new VaultStorageError(e);
      }
    });
    this.saving = run.catch(() => undefined);
    return run;
  }

  private changed(): void {
    this.snapItems = null;
    this.snapFolders = null;
    this.snapUnsupported = null;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // A listener's failure must not break the vault.
      }
    }
  }

  /**
   * Runs an operation that may hold the key across awaits. A key retired by lock() is wiped only
   * once no such operation is running, so an in-flight encrypt never sees zeroed key bytes.
   */
  private usingKey<T>(fn: () => Promise<T>): Promise<T> {
    this.keyUsers++;
    const op = (async () => {
      try {
        return await fn();
      } finally {
        this.keyUsers--;
        this.wipeRetired();
      }
    })();
    this.inFlight.add(op);
    const done = () => {
      this.inFlight.delete(op);
    };
    void op.then(done, done);
    return op;
  }

  private wipeRetired(): void {
    if (this.keyUsers > 0) return;
    for (const k of this.retired) if (k !== this.key && !this.previous.includes(k)) k.wipe();
    this.retired = [];
  }

  private requireKey(): SpaceCrypto {
    if (!this.key) throw new VaultLockedError();
    return this.key;
  }
}

/** Throws unless `c` is this space's crypto: personal for "personal", else that team's. */
function assertSpace(spaceId: string, c: SpaceCrypto): void {
  const ok = spaceId === PERSONAL_SPACE ? c.putExtra === null : c.putExtra?.teamId === spaceId;
  if (!ok) throw new VaultError("invalid_argument", "This crypto belongs to another space");
}

/** The key version a body encrypted by `c` names (none in the personal vault). */
const keyVersionOf = (c: SpaceCrypto): { keyVersion?: number } =>
  c.putExtra ? { keyVersion: c.putExtra.keyVersion } : {};

const codeOf = (e: unknown): string | null => (e instanceof ApiError ? e.code : null);

/** A refusal as it may be shown: the server's own words as one plain line, no links (plainServerMessage). */
const serverSaid = (e: ApiError): string => (e.serverBody ? plainServerMessage(e.message) : e.message);

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---- search ----

/** The lower-cased host of a URL-ish string, parsed by hand (no WHATWG URL in this package). */
export function urlHost(url: string): string {
  // Read like a browser does: tabs and line breaks are dropped, and a backslash counts as a slash (otherwise
  // "https://evil.example\@bank.example" would show bank.example and open evil.example).
  let s = url.replace(/[\t\n\r]/g, "").trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:[/\\]{2}/, "");
  // Not by `split`, which is slow for an address with tens of thousands of these (security audit 2026-12-28, fourteenth round).
  const path = s.search(/[/\\?#]/);
  if (path >= 0) s = s.slice(0, path);
  const at = s.lastIndexOf("@");
  if (at >= 0) s = s.slice(at + 1);
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    return s.slice(1, end >= 0 ? end : undefined);
  }
  return s.replace(/:\d*$/, "");
}

/**
 * What a search looks through of an item, worked out once: someone in a team can give one a name of tens of thousands of
 * signs, or thousands of addresses.
 */
const searched = new WeakMap<ItemPayload, string>();
function searchText(p: ItemPayload): string {
  let text = searched.get(p);
  if (text === undefined) {
    const hosts = p.urls.slice(0, 500).map((u) => urlHost(u.url.slice(0, 2_000)).slice(0, 253));
    text = [p.name, p.username ?? "", ...new Set(hosts)].join("\n").toLowerCase();
    searched.set(p, text);
  }
  return text;
}

/**
 * Items whose name, username or URL host contains `query` (case-insensitive), the host of the first 500 addresses
 * (security audit 2026-12-31, sixteenth round). Deleted items are left out unless `includeDeleted`. An empty
 * query matches every (live) item.
 */
export function filterItems(
  items: readonly DecryptedItem[],
  query: string,
  opts: { includeDeleted?: boolean } = {},
): DecryptedItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((i) => {
    if (i.deletedAt !== null && !opts.includeDeleted) return false;
    if (q === "") return true;
    return searchText(i.payload).includes(q);
  });
}
