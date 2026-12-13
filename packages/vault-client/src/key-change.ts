import { ApiError } from "@vault/api-client";
import { assertKdfParams, deriveLoginKeys, openAccountKey, rekeyFolderName, rekeyItem, type KdfParams } from "@vault/core";
import type { AccountApi } from "./account.js";
import { PERSONAL_SPACE, type CachedVault, type PendingWrite, type VaultStorage } from "./storage.js";

/**
 * The api of an account opened under key version `version`: every write sealed under the account key (personal
 * items and folders, the space list, the signing key) names it, so the server refuses one made with a key the
 * account no longer has (409 account_key_changed) instead of storing a row nobody can open. The version belongs to
 * the open account, never to the session: a write queued before a rotation can't borrow the new one.
 */
export function withAccountKeyVersion(api: AccountApi, version: number): AccountApi {
  const v = { accountKeyVersion: version };
  return {
    ...api,
    putSignKey: (b) => api.putSignKey({ ...b, ...v }),
    putSpaceList: (b) => api.putSpaceList({ ...b, ...v }),
    putItem: (id, b) => api.putItem(id, b.teamId === undefined ? { ...b, ...v } : b),
    putFolder: (id, b) => api.putFolder(id, b.teamId === undefined ? { ...b, ...v } : b),
  };
}

/**
 * The account key was rotated: moves this device's personal cache to the new key. Writes still waiting (and refused
 * ones) are sealed again under it; what neither key opens is dropped and counted. The cached server rows are under
 * the old key, so they go and the next sync fetches them all. Team caches don't depend on the account key and stay.
 * `oldKey` null: it can't be opened any more. Running it again changes nothing, so a crash halfway is harmless.
 * No vault may have the cache open meanwhile.
 */
export async function moveCacheToNewKey(
  storage: VaultStorage,
  userId: string,
  oldKey: Uint8Array | null,
  newKey: Uint8Array,
): Promise<{ lost: number }> {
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
  await storage.save(userId, PERSONAL_SPACE, { ...cache, revision: 0, items: [], folders: [], pending, rejected });
  return { lost };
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
export type KeyRecord = { salt: string; wrappedAccountKey: string; accountKeyVersion?: number };

/** The account key version of a login answer or an account record (one from before versions: the first). */
export const keyVersionOfRecord = (r: { accountKeyVersion?: number | undefined }): number => r.accountKeyVersion ?? 1;

/**
 * Before a sign-in, while the password is at hand: the wrap key for this device's own record of `email`, when that
 * has another salt than the server's (the password or the account key changed since). `followKeyChange` opens the old
 * account key with it. Undefined when there is no such record; the caller wipes it.
 */
export async function wrapKeyForRecord(
  storage: { listUsers(): Promise<string[]>; getAccount(userId: string): Promise<(KeyRecord & { email: string; kdf: KdfParams }) | null> },
  email: string,
  password: string,
  salt: string,
  kdfMin: { memoryKiB: number; iterations: number },
): Promise<Uint8Array | undefined> {
  try {
    for (const userId of await storage.listUsers()) {
      const rec = await storage.getAccount(userId);
      if (!rec || rec.email.toLowerCase() !== email.toLowerCase() || rec.salt === salt) continue;
      assertKdfParams(rec.kdf, kdfMin);
      return (await deriveLoginKeys(password, rec.salt, rec.kdf)).wrapKey;
    }
  } catch {
    // Without it the sign-in still works; only writes queued under a replaced account key can't be moved.
  }
  return undefined;
}

/**
 * At sign-in: when the account key was rotated since this device's record was written, moves the cache over (see
 * `moveCacheToNewKey`). Call it before the record is replaced. `wrapKeys` are the keys derived from the password just
 * typed: under the new salt, and under the record's salt when that differs. Returns null when nothing changed.
 * `older`: the server went back to a key version from before the one this device knew.
 */
export async function followKeyChange(i: {
  storage: VaultStorage;
  userId: string;
  cached: KeyRecord | null;
  login: { accountKeyVersion?: number | undefined };
  wrapKeys: (Uint8Array | undefined)[];
  accountKey: Uint8Array;
}): Promise<{ lost: number; older: boolean } | null> {
  if (!i.cached) return null;
  const was = keyVersionOfRecord(i.cached);
  const is = keyVersionOfRecord(i.login);
  if (was === is) return null;
  let oldKey: Uint8Array | null = null;
  for (const wrapKey of i.wrapKeys) {
    if (wrapKey && !oldKey) oldKey = await openAccountKey(wrapKey, i.cached.wrappedAccountKey).catch(() => null);
  }
  try {
    const { lost } = await moveCacheToNewKey(i.storage, i.userId, oldKey, i.accountKey);
    return { lost, older: is < was };
  } finally {
    oldKey?.fill(0);
  }
}

/** What to tell the user after `followKeyChange`, or null when there is nothing to say. */
export function keyChangeNotice(r: { lost: number; older: boolean } | null): string | null {
  if (!r) return null;
  const parts: string[] = [];
  if (r.older) {
    parts.push(
      "The server went back to an encryption key from before your last key change. If you changed it because someone may have had your key, and you didn't restore the server from a backup, change it again under Settings > Security on the website.",
    );
  }
  if (r.lost > 0) {
    parts.push(
      `${r.lost} ${r.lost === 1 ? "change" : "changes"} made on this device before your vault was re-encrypted couldn't be opened any more and ${r.lost === 1 ? "is" : "are"} gone.`,
    );
  }
  return parts.length > 0 ? parts.join(" ") : null;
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
 * the new salt), false when it still has other material, null when it can't be asked.
 */
export async function materialApplied(
  api: { prelogin(req: { email: string }): Promise<{ salt: string }> },
  email: string,
  salt: string,
  opts: { tries?: number; delayMs?: number } = {},
): Promise<boolean | null> {
  const tries = opts.tries ?? 3;
  for (let n = 1; ; n++) {
    const pre = await api.prelogin({ email }).catch(() => null);
    if (pre) return pre.salt === salt;
    if (n >= tries) return null;
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 1000));
  }
}
