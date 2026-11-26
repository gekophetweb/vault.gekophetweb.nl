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
