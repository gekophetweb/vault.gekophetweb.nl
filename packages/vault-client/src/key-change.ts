import { ApiError, type FolderDto, type ItemDto } from "@vault/api-client";
import { VaultError, assertKdfParams, countOf, deriveLoginKeys, latestCount, openAccountKey, openUserKeys, rekeyFolderName, rekeyItem, toB64url, utf8, type KdfParams } from "@vault/core";
import type { AccountApi } from "./account.js";
import { losesSave } from "./saves.js";
import { personalCrypto } from "./space.js";
import { PERSONAL_SPACE, type CachedVault, type DroppedRow, type PendingWrite, type VaultStorage } from "./storage.js";

/**
 * The api of an account opened under key version `version`: every write sealed under the account key (personal
 * items and folders, the space list, the signing key) names it, so the server refuses one made with a key the
 * account no longer has (409 account_key_changed) instead of storing a row nobody can open. The version belongs to
 * the open account, never to the session: a write queued before a rotation can't borrow the new one.
 */
export function withAccountKeyVersion(api: AccountApi, version: number, onKeyChanged?: () => void): AccountApi {
  const v = { accountKeyVersion: version };
  // The refusal is final for this open account: `onKeyChanged` lets the app ask for a new sign-in right away.
  const told = <T>(p: Promise<T>): Promise<T> =>
    p.catch((e: unknown) => {
      if (e instanceof ApiError && e.serverBody && e.code === "account_key_changed") onKeyChanged?.();
      throw e;
    });
  return {
    ...api,
    putSignKey: (b) => told(api.putSignKey({ ...b, ...v })),
    ...(api.replaceSignKey ? { replaceSignKey: (b) => told(api.replaceSignKey!({ ...b, ...v })) } : {}),
    putSpaceList: (b) => told(api.putSpaceList({ ...b, ...v })),
    emptyTrash: (b) => told(api.emptyTrash({ ...b, ...v })),
    putItem: (id, b) => told(api.putItem(id, b.teamId === undefined ? { ...b, ...v } : b)),
    putFolder: (id, b) => told(api.putFolder(id, b.teamId === undefined ? { ...b, ...v } : b)),
  };
}

/**
 * The account key was rotated: moves this device's personal cache to the new key. Writes still waiting (and refused
 * ones) are sealed again under it; what neither key opens is dropped and counted. The cached server rows are under
 * the old key, so they go and the next sync fetches them all; their save counts stay (`CachedVault.dropped`), so an older
 * save among what the server then serves is told: the device that changed the key may have been kept on one (security
 * review 2026-12-23). The items go along sealed under the new key too (`CachedVault.former`), for that sync only: where the
 * server has nothing but junk for one, this device may hold the last good copy (security review 2026-12-26, eleventh
 * round). `unchecked`: there were rows here no key at hand opens, so their counts are gone. Team caches
 * don't depend on the account key and stay.
 * `oldKey` null: it can't be opened any more. Running it again changes nothing, so a crash halfway is harmless.
 * No vault may have the cache open meanwhile. `onLost` runs before anything is saved when something would be dropped,
 * with the number of writes, and of items held here that neither key opens: throw from it to leave the cache as it is.
 */
export async function moveCacheToNewKey(
  storage: VaultStorage,
  userId: string,
  oldKey: Uint8Array | null,
  newKey: Uint8Array,
  onLost?: (lost: number, items: number) => void,
): Promise<{ lost: number; unchecked?: true }> {
  const cache = await storage.load(userId, PERSONAL_SPACE);
  if (!cache) return { lost: 0 };
  let lost = 0;
  const move = async <T>(entry: T, w: PendingWrite): Promise<T[]> => {
    const moved = await moveWrite(w, oldKey, newKey);
    if (!moved) {
      lost++;
      return [];
    }
    return ["write" in (entry as object) ? { ...entry, write: moved } : (moved as T)];
  };
  const pending: CachedVault["pending"] = [];
  for (const w of cache.pending) pending.push(...(await move(w, w)));
  const rejected: CachedVault["rejected"] = [];
  for (const r of cache.rejected) rejected.push(...(await move(r, r.write)));
  const { former, closed } = await formerItems(cache, oldKey, newKey);
  if (lost > 0 || closed > 0) onLost?.(lost, closed);
  const { dropped, unread } = await countsHeld(cache, oldKey, newKey);
  const discarded = (await countsHeld({ ...cache, items: [], folders: [], dropped: cache.discarded ?? [] }, oldKey, newKey)).dropped;
  const { dropped: _, discarded: __, former: ___, ...rest } = cache;
  await storage.save(userId, PERSONAL_SPACE, {
    ...rest,
    revision: 0,
    items: [],
    folders: [],
    pending,
    rejected,
    ...(dropped.length > 0 ? { dropped } : {}),
    ...(discarded.length > 0 ? { discarded } : {}),
    ...(former.length > 0 ? { former } : {}),
  });
  return { lost, ...(unread && !oldKey ? { unchecked: true as const } : {}) };
}

/**
 * The items of `cache` (and those of a key change before this one) that either key opens, sealed under `newKey`; `closed`:
 * how many neither does. Of an item in both, the one from before stays, unless what came since is a later save built on it:
 * the vault can have locked before it was compared, and then the last good copy went for junk (security audit 2026-12-29,
 * fifteenth round).
 */
async function formerItems(cache: CachedVault, oldKey: Uint8Array | null, newKey: Uint8Array): Promise<{ former: ItemDto[]; closed: number }> {
  const move = async (i: ItemDto): Promise<ItemDto | null> => {
    for (const key of [oldKey, newKey]) {
      const enc = key && (await rekeyItem(key, newKey, i.id, i.wrappedItemKey, i.payloadEnc).catch(() => null));
      if (enc) return key === newKey ? i : { ...i, ...enc };
    }
    return null;
  };
  const out = new Map<string, ItemDto>();
  for (const i of cache.former ?? []) {
    const moved = await move(i);
    if (moved) out.set(i.id, moved);
  }
  const crypto = personalCrypto(newKey);
  try {
    const read = (i: ItemDto) => crypto.decryptItem(i.id, i.wrappedItemKey, i.payloadEnc).catch(() => null);
    for (const i of cache.items) {
      const moved = await move(i);
      if (!moved) continue;
      const before = out.get(i.id);
      const [was, now] = before ? [await read(before), await read(moved)] : [null, null];
      if (!was || (now && !losesSave(was, now))) out.set(i.id, moved);
    }
  } finally {
    crypto.wipe();
  }
  const ids = new Set([...(cache.former ?? []), ...cache.items].map((i) => i.id));
  return { former: [...out.values()], closed: ids.size - out.size };
}

/** The save counts of every server row in `cache`, and of those it dropped before; `unread`: some row opened under neither key. */
async function countsHeld(
  cache: CachedVault,
  oldKey: Uint8Array | null,
  newKey: Uint8Array,
): Promise<{ dropped: [string, DroppedRow][]; unread: boolean }> {
  const cryptos = [oldKey, newKey].flatMap((k) => (k ? [personalCrypto(k)] : []));
  const counts = new Map<string, number>();
  let unread = false;
  const note = (k: string, count: number | undefined) => {
    const latest = latestCount(count, counts.get(k));
    if (latest !== undefined) counts.set(k, latest);
  };
  const read = async (k: string, row: ItemDto | FolderDto) => {
    for (const c of cryptos) {
      try {
        const id = k.slice(2);
        const count = "payloadEnc" in row ? (await c.decryptItem(id, row.wrappedItemKey, row.payloadEnc)).editSeq : (await c.decryptFolderName(id, row.nameEnc)).seq;
        return note(k, countOf(count));
      } catch {
        // Not under this key.
      }
    }
    unread = true;
  };
  try {
    for (const i of cache.items) await read("i:" + i.id, i);
    for (const f of cache.folders) await read("f:" + f.id, f);
    for (const [k, d] of cache.dropped ?? []) {
      note(k, d.count);
      for (const row of d.row ? [d.row, ...(d.more ?? [])] : []) await read(k, row);
    }
  } finally {
    for (const c of cryptos) c.wipe();
  }
  return { dropped: [...counts].map(([k, count]) => [k, { count }]), unread };
}

/** The write under the new key; as it is when the new key already opens it; null when neither key does. */
async function moveWrite(w: PendingWrite, oldKey: Uint8Array | null, newKey: Uint8Array): Promise<PendingWrite | null> {
  if (w.op !== "putItem" && w.op !== "putFolder") return w;
  for (const key of [oldKey, newKey]) {
    if (!key) continue;
    try {
      if (w.op === "putItem") {
        const enc = await rekeyItem(key, newKey, w.id, w.body.wrappedItemKey, w.body.payloadEnc);
        return key === newKey ? w : { ...w, body: { ...w.body, ...enc } };
      }
      const nameEnc = await rekeyFolderName(key, newKey, w.id, w.body.nameEnc);
      return key === newKey ? w : { ...w, body: { ...w.body, nameEnc } };
    } catch {
      // Not under this key.
    }
  }
  return null;
}

/** What a device's account record says about the account key it was written for. */
export type KeyRecord = {
  salt: string;
  wrappedAccountKey: string;
  accountKeyVersion?: number;
  /** Fingerprints of the account keys this device has had, the current one last (`accountKeyId`). */
  keyIds?: string[];
  keys?: { publicKey: string; privateKeyEnc: string } | null;
};

/** A fingerprint of a (random, 256-bit) account key: enough to recognize it, useless to anyone without it. */
export async function accountKeyId(accountKey: Uint8Array): Promise<string> {
  const label = utf8("account-key-id:");
  const input = new Uint8Array(label.length + accountKey.length);
  input.set(label);
  input.set(accountKey, label.length);
  try {
    return toB64url(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", input)));
  } finally {
    input.fill(0);
  }
}

const MAX_KEY_IDS = 50;

/** `ids` with the key now in use last (`AccountRecord.keyIds`). */
export async function withKeyId(ids: readonly string[] | undefined, accountKey: Uint8Array): Promise<string[]> {
  const id = await accountKeyId(accountKey);
  return [...(ids ?? []).filter((x) => x !== id), id].slice(-MAX_KEY_IDS);
}

/**
 * `VaultError` code: the server offers an account key this device already replaced, or another one under the same
 * version. After a backup was put back that is right; otherwise someone who has the old key is trying to get this
 * device's changes under it. Nothing was changed: sign in again with `olderKey` once the user says it's right.
 */
export const KEY_WENT_BACK = "account_key_went_back";
/**
 * `VaultError` code: changes made on this device, or items it holds, are under an account key that the password just typed
 * doesn't open (the password and the key were both changed elsewhere). Nothing was changed: sign in again with the
 * previous password, or with `discardChanges`. The items count too: after a theft the server may have nothing but junk for
 * them, and people then change both (security audit 2026-12-27, twelfth round).
 */
export const OLD_PASSWORD_NEEDED = "old_password_needed";

/** The user's answers to KEY_WENT_BACK and OLD_PASSWORD_NEEDED, given with the next sign-in. */
export type KeyChangeAnswer = { olderKey?: boolean; previousPassword?: string; discardChanges?: boolean };

/**
 * What the key of a sign-in is to this device: the one it has (null), a newer one, or an older (or other) one. The
 * keys themselves are compared, not only the versions: those are the server's word. Throws KEY_WENT_BACK for an older
 * one unless `answer.olderKey`. `keyIds` goes into the new record.
 */
export async function compareAccountKey(i: {
  cached: KeyRecord | null;
  accountKeyVersion: number;
  accountKey: Uint8Array;
  answer?: KeyChangeAnswer | undefined;
  /**
   * This device's records of the same email under other user ids (`otherKeyRecords`). The user id is the server's
   * word too: one it made up would otherwise find no record to compare with.
   */
  others?: readonly KeyRecord[];
}): Promise<{ change: "newer" | "older" | null; keyIds: string[] }> {
  const keyIds = await withKeyId(i.cached?.keyIds, i.accountKey);
  const offered = keyIds[keyIds.length - 1]!;
  // An account key is random: one that another account on this device had is never this account's.
  if ((i.others ?? []).some((r) => r.keyIds?.includes(offered)) && !i.answer?.olderKey) throw wentBack();
  if (!i.cached) return { change: null, keyIds };
  const was = keyVersionOfRecord(i.cached);
  const known = i.cached.keyIds ?? [];
  const id = keyIds[keyIds.length - 1]!;
  let same: boolean;
  if (known.length > 0) same = known[known.length - 1] === id;
  // A record from before fingerprints: its own copy of the private key is sealed under the key it was written for.
  else if (i.cached.keys) same = await opensUserKeys(i.accountKey, i.cached.keys);
  else same = was === i.accountKeyVersion;
  if (same) return { change: null, keyIds };
  if (i.accountKeyVersion > was && !known.includes(id)) return { change: "newer", keyIds };
  if (!i.answer?.olderKey) throw wentBack();
  return { change: "older", keyIds };
}

const wentBack = () =>
  new VaultError(
    KEY_WENT_BACK,
    "The server sent an encryption key from before your last key change. Nothing on this device was changed or sent. Only go on if you restored the server from a backup. If you didn't, someone may have your old key.",
  );

type RecordStorage<R> = { listUsers(): Promise<string[]>; getAccount(userId: string): Promise<R | null> };

/** This device's account records of `email` other than `userId`'s (see `compareAccountKey`). */
export async function otherKeyRecords<R extends KeyRecord & { email: string }>(
  storage: RecordStorage<R>,
  email: string,
  userId: string,
): Promise<R[]> {
  const out: R[] = [];
  for (const id of await storage.listUsers()) {
    if (id.toLowerCase() === userId.toLowerCase()) continue;
    const rec = await storage.getAccount(id);
    if (rec && rec.email.toLowerCase() === email.toLowerCase()) out.push(rec);
  }
  return out;
}

/**
 * After an unlock: a record from before fingerprints learns the one of the key it was written for, so that key is
 * known as replaced once the account moves on (see `compareAccountKey`). Best effort.
 */
export async function rememberKeyId<R extends KeyRecord>(
  storage: { putAccount(r: R): Promise<void> },
  rec: R,
  accountKey: Uint8Array,
): Promise<void> {
  if (rec.keyIds?.length) return;
  await storage.putAccount({ ...rec, keyIds: await withKeyId(undefined, accountKey) }).catch(() => undefined);
}

async function opensUserKeys(accountKey: Uint8Array, keys: { publicKey: string; privateKeyEnc: string }): Promise<boolean> {
  try {
    (await openUserKeys(accountKey, keys)).privateKey.fill(0);
    return true;
  } catch {
    return false;
  }
}

/** The account key version of a login answer or an account record (one from before versions: the first). */
export const keyVersionOfRecord = (r: { accountKeyVersion?: number | undefined }): number => r.accountKeyVersion ?? 1;

/**
 * Before a sign-in, while the password is at hand: the wrap keys for this device's records of `email` that have
 * another salt than the server's (the password or the account key changed since), one per record: the same email can
 * have several (another region, an account made again). `followKeyChange` opens the old account key with them. The
 * caller wipes them.
 */
export async function wrapKeysForRecords(
  storage: RecordStorage<KeyRecord & { email: string; kdf: KdfParams }>,
  email: string,
  password: string,
  salt: string,
  kdfMin: { memoryKiB: number; iterations: number },
): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  const done = new Set<string>();
  try {
    for (const userId of await storage.listUsers()) {
      const rec = await storage.getAccount(userId);
      if (!rec || rec.email.toLowerCase() !== email.toLowerCase() || rec.salt === salt || done.has(rec.salt)) continue;
      try {
        assertKdfParams(rec.kdf, kdfMin);
        out.push((await deriveLoginKeys(password, rec.salt, rec.kdf)).wrapKey);
        done.add(rec.salt);
      } catch {
        // Not this record.
      }
    }
  } catch {
    // Without them the sign-in still works; only writes queued under a replaced account key can't be moved.
  }
  return out;
}

/**
 * At sign-in: when the account key was rotated since this device's record was written, moves the cache over (see
 * `moveCacheToNewKey`). Call it before the record is replaced. `wrapKeys` are the keys derived from the password just
 * typed: under the new salt, and under the record's salt when that differs. `change` is what `compareAccountKey` said.
 * Returns null when nothing changed, else also `keyIds` for the new record: `compareAccountKey`'s, with the old key's
 * fingerprint when the record had none yet. When none of `wrapKeys` opens the old key while changes or items are under it, it
 * throws OLD_PASSWORD_NEEDED with nothing changed, unless `answer.discardChanges`.
 */
export async function followKeyChange(i: {
  storage: VaultStorage;
  userId: string;
  cached: KeyRecord | null;
  change: "newer" | "older" | null;
  answer?: KeyChangeAnswer | undefined;
  wrapKeys: (Uint8Array | undefined)[];
  accountKey: Uint8Array;
  keyIds: string[];
}): Promise<{ lost: number; older: boolean; unchecked?: true; keyIds: string[] } | null> {
  if (!i.cached || !i.change) return null;
  let oldKey: Uint8Array | null = null;
  for (const wrapKey of i.wrapKeys) {
    if (wrapKey && !oldKey) oldKey = await openAccountKey(wrapKey, i.cached.wrappedAccountKey).catch(() => null);
  }
  try {
    const { lost, unchecked } = await moveCacheToNewKey(i.storage, i.userId, oldKey, i.accountKey, (n, items) => {
      if (oldKey || i.answer?.discardChanges) return;
      const what = n === 1 ? "1 change made on this device hasn't" : `${n} changes made on this device haven't`;
      const held = items === 1 ? "1 item" : `${items} items`;
      throw new VaultError(
        OLD_PASSWORD_NEEDED,
        i.answer?.previousPassword
          ? "That isn't the master password you used here before."
          : n > 0
            ? `${what} been synced yet, from before your password and encryption key were changed. Enter the master password you used here before to keep ${n === 1 ? "it" : "them"}.`
            : `This device has ${held} from before your password and encryption key were changed. Enter the master password you used here before, so the app can check that the server still has the right versions.`,
      );
    });
    let keyIds = i.keyIds;
    if (oldKey) {
      // A record from before fingerprints: the key it replaces is known as replaced from now on.
      const old = await accountKeyId(oldKey);
      if (!keyIds.includes(old)) keyIds = [...keyIds.slice(0, -1), old, ...keyIds.slice(-1)].slice(-MAX_KEY_IDS);
    }
    return { lost, older: i.change === "older", ...(unchecked ? { unchecked } : {}), keyIds };
  } finally {
    oldKey?.fill(0);
  }
}

/** What to tell the user after `followKeyChange`, or null when there is nothing to say. */
export function keyChangeNotice(r: { lost: number; older: boolean; unchecked?: true } | null): string | null {
  if (!r) return null;
  const parts: string[] = [];
  if (r.older) {
    parts.push(
      "Your vault is back on an encryption key from before your last key change. If you changed it because someone may have had your key, change it again under Settings > Security on the website.",
    );
  } else {
    parts.push(
      "Your vault was re-encrypted with a new key since you last used it on this device. If you didn't do that, change your master password and re-encrypt your vault under Settings > Security on the website.",
    );
  }
  if (r.lost > 0) {
    parts.push(
      `${r.lost} ${r.lost === 1 ? "change" : "changes"} made on this device before that ${r.lost === 1 ? "is" : "are"} gone: ${r.lost === 1 ? "it" : "they"} couldn't be opened any more.`,
    );
  }
  if (r.unchecked) {
    parts.push(
      "The items this device had couldn't be opened to compare them, so it can't tell whether the server now sends older versions. Check your most important passwords.",
    );
  }
  return parts.join(" ");
}

/**
 * Whether `e` leaves open if the server did what was asked: no answer arrived, or not one the server itself gave.
 * A well-formed refusal means it did not.
 */
export function replyLost(e: unknown): boolean {
  return !(e instanceof ApiError) || !e.serverBody || e.status >= 500;
}

/**
 * After a lost reply to a request that sets new password material: true when the server has it (it answers with
 * the new salt), false when it still has other material, null when it can't be asked. The request itself may still be
 * on its way, or waiting in the server, so "other material" only counts after asking `tries` times, or at once with
 * `settled`: the caller knows it can't arrive any more.
 */
export async function materialApplied(
  api: { prelogin(req: { email: string }): Promise<{ salt: string }> },
  email: string,
  salt: string,
  opts: { tries?: number; delayMs?: number; settled?: boolean } = {},
): Promise<boolean | null> {
  const tries = opts.tries ?? 5;
  for (let n = 1; ; n++) {
    const pre = await api.prelogin({ email }).catch(() => null);
    if (pre?.salt === salt) return true;
    if (pre && opts.settled) return false;
    if (n >= tries) return pre ? false : null;
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 1000));
  }
}

/** How long a sign-in that stopped for the 2FA code stays usable: its keys are wiped after that. */
export const LOGIN_ATTEMPT_TTL_MS = 5 * 60_000;

/** `VaultError` code: the 2FA step was left open past LOGIN_ATTEMPT_TTL_MS. */
export const LOGIN_EXPIRED = "login_expired";
export const LOGIN_EXPIRED_MESSAGE = "The sign-in took too long. Enter your master password again.";

/** `VaultError` code: the login reply's salt or settings aren't the ones pre-login gave. */
export const LOGIN_MISMATCH = "login_mismatch";

/**
 * The login reply must name the salt and KDF settings the password was just derived with (pre-login's): cached
 * next to an account key opened with other ones, they would make every offline unlock fail as a wrong password.
 */
export function assertLoginMatchesPrelogin(pre: { salt: string; kdf: KdfParams }, res: { salt: string; kdf: KdfParams }): void {
  const k = (p: KdfParams) => `${p.alg}:${p.memoryKiB}:${p.iterations}:${p.parallelism}`;
  if (res.salt !== pre.salt || k(res.kdf) !== k(pre.kdf)) {
    throw new VaultError(LOGIN_MISMATCH, "The server's sign-in answer doesn't match what it said before. Nothing was saved; try again.");
  }
}
