import { decrypt, encrypt, generateKey, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { folderAad } from "./folder.js";
import { itemAad, itemKeyAad, type EncryptedItem } from "./item.js";
import { SIGN_PRIVATE_KEY_AAD } from "./sign-keys.js";
import { spaceListAad } from "./space-list.js";
import { PRIVATE_KEY_AAD } from "./user-keys.js";

/*
 * Account-key rotation: everything the account key encrypts, moved under a new one. Each helper opens the
 * ciphertext with the old key and seals the very same plaintext bytes under the new key, so nothing is parsed
 * (an item field or space-list entry a newer client wrote survives as it is). Throws DecryptError when the old
 * key doesn't open it.
 */

/** A personal item under a fresh item key, wrapped under the new account key: the old item key is retired too. */
export async function rekeyItem(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  itemId: string,
  wrappedItemKey: string,
  payloadEnc: string,
): Promise<EncryptedItem> {
  const oldItemKey = await unwrapKey(oldAccountKey, wrappedItemKey, itemKeyAad(itemId));
  const newItemKey = generateKey();
  try {
    const plaintext = await decrypt(oldItemKey, payloadEnc, itemAad(itemId));
    try {
      return {
        wrappedItemKey: await wrapKey(newAccountKey, newItemKey, itemKeyAad(itemId)),
        payloadEnc: await encrypt(newItemKey, plaintext, itemAad(itemId)),
      };
    } finally {
      plaintext.fill(0);
    }
  } finally {
    oldItemKey.fill(0);
    newItemKey.fill(0);
  }
}

/** A personal folder's encrypted name. */
export async function rekeyFolderName(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  folderId: string,
  nameEnc: string,
): Promise<EncString> {
  return reseal(oldAccountKey, newAccountKey, nameEnc, folderAad(folderId));
}

/** The encrypted space list (padding included, so its length still says nothing new). */
export function rekeySpaceList(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  userId: string,
  enc: string,
): Promise<EncString> {
  return reseal(oldAccountKey, newAccountKey, enc, spaceListAad(userId));
}

/** The X25519 private key: the keypair itself stays, so team keys sealed to it still open. */
export async function rekeyPrivateKey(oldAccountKey: Uint8Array, newAccountKey: Uint8Array, privateKeyEnc: string): Promise<EncString> {
  return rewrap(oldAccountKey, newAccountKey, privateKeyEnc, PRIVATE_KEY_AAD);
}

/** The Ed25519 signing key: it stays, so safety numbers and signed member lists stay valid. */
export async function rekeySignPrivateKey(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  signPrivateKeyEnc: string,
): Promise<EncString> {
  return rewrap(oldAccountKey, newAccountKey, signPrivateKeyEnc, SIGN_PRIVATE_KEY_AAD);
}

async function reseal(oldKey: Uint8Array, newKey: Uint8Array, enc: string, aad: Uint8Array): Promise<EncString> {
  const plaintext = await decrypt(oldKey, enc, aad);
  try {
    return await encrypt(newKey, plaintext, aad);
  } finally {
    plaintext.fill(0);
  }
}

async function rewrap(oldKey: Uint8Array, newKey: Uint8Array, enc: string, aad: Uint8Array): Promise<EncString> {
  const key = await unwrapKey(oldKey, enc, aad);
  try {
    return await wrapKey(newKey, key, aad);
  } finally {
    key.fill(0);
  }
}
