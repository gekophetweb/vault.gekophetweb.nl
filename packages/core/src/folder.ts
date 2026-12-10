import { decrypt, encrypt, type EncString } from "./crypto/aead.js";
import { fromUtf8, utf8 } from "./crypto/encoding.js";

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

/** A folder whose name starts with this is listed after all other folders (the name is shown as is). */
export const FOLDER_LAST_PREFIX = "~";

/** Folder order on every client: by name, ignoring case, with names starting with `~` last. */
export function compareFolderNames(a: string, b: string): number {
  const lastA = a.startsWith(FOLDER_LAST_PREFIX);
  const lastB = b.startsWith(FOLDER_LAST_PREFIX);
  if (lastA !== lastB) return lastA ? 1 : -1;
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}
