import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";
import { countOf, laterCount } from "./item.js";

/** Internal (vector generation only): not exported from index. Changing it locks users out. */
export const folderAad = (folderId: string) => utf8("folder:" + folderId);

export function encryptFolderName(
  accountKey: Uint8Array,
  folderId: string,
  name: string,
): Promise<EncString> {
  return encrypt(accountKey, utf8(name), folderAad(folderId));
}

export async function decryptFolderName(
  accountKey: Uint8Array,
  folderId: string,
  enc: string,
): Promise<string> {
  return fromUtf8(await decrypt(accountKey, enc, folderAad(folderId)));
}

/** A folder name and the save count it was written with (none: written by an app from before the count). */
export type FolderName = { name: string; seq?: number };

const SEQ_MARK = "\u0001";

/**
 * The plaintext a folder name is encrypted as: the name alone without a count (as older apps wrote it), else a
 * marked JSON of both, so a server can't serve an older rename as the current one unnoticed (design §5.2).
 */
export function packFolderName(n: FolderName): string {
  return n.seq === undefined ? n.name : SEQ_MARK + JSON.stringify({ n: n.name, s: n.seq });
}

/** The name and count of a folder plaintext (packFolderName); anything else is a name with no count. */
export function unpackFolderName(plain: string): FolderName {
  if (!plain.startsWith(SEQ_MARK)) return { name: plain };
  try {
    const o = JSON.parse(plain.slice(1)) as { n?: unknown; s?: unknown };
    if (typeof o.n === "string" && typeof o.s === "number" && Number.isSafeInteger(o.s) && o.s >= 0) return { name: o.n, seq: o.s };
  } catch {
    // Not ours: shown as it is.
  }
  return { name: plain };
}

/** True when `served` is an older save of a folder name than `held`: `held` counted, `served` uncounted or counted before it. */
export const olderFolderName = (held: FolderName, served: FolderName): boolean => {
  const h = countOf(held.seq);
  const s = countOf(served.seq);
  return h !== undefined && (s === undefined || laterCount(h, s));
};

/** `forkedSave` for a folder name: the same count, another name. */
export const forkedFolderName = (held: FolderName, served: FolderName): boolean => {
  const h = countOf(held.seq);
  return h !== undefined && h === countOf(served.seq) && held.name !== served.name;
};

/** A folder whose name starts with this is listed after all other folders (the name is shown as is). */
export const FOLDER_LAST_PREFIX = "~";

/** Folder order on every client: by name, ignoring case, with names starting with `~` last. */
export function compareFolderNames(a: string, b: string): number {
  const lastA = a.startsWith(FOLDER_LAST_PREFIX);
  const lastB = b.startsWith(FOLDER_LAST_PREFIX);
  if (lastA !== lastB) return lastA ? 1 : -1;
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}
