import { decrypt, encrypt, generateKey, unwrapKey, wrapKey, type EncString } from "./crypto/aead.js";
import { folderAad } from "./folder.js";
import { itemAad, itemKeyAad, type EncryptedItem } from "./item.js";
import { toB64url } from "./crypto/encoding.js";
import { SIGN_PRIVATE_KEY_AAD, createSignKeys, openSignKeys, signEncryptionKey, type SignKeys } from "./sign-keys.js";
import { markVaultRekeys, spaceListAad } from "./space-list.js";
import { openTeamKey, sealTeamKey } from "./team.js";
import { PRIVATE_KEY_AAD, createUserKeys, openUserKeys } from "./user-keys.js";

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

/**
 * The encrypted space list (padding included, so its length still says nothing new), with each personal vault marked
 * as owing a new key: `keyVersions` holds the vaults' key versions by lowercased id (see `VAULT_REKEY_PREFIX`), and
 * `teamVersions` those of the teams, as this device holds or held them (`TEAM_REKEY_PREFIX`).
 */
export async function rekeySpaceList(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  userId: string,
  enc: string,
  keyVersions?: ReadonlyMap<string, number>,
  now: string = new Date().toISOString(),
  teamVersions?: ReadonlyMap<string, number>,
): Promise<EncString> {
  const aad = spaceListAad(userId);
  const plaintext = await decrypt(oldAccountKey, enc, aad);
  try {
    return await encrypt(newAccountKey, keyVersions ? markVaultRekeys(plaintext, keyVersions, now, teamVersions) : plaintext, aad);
  } finally {
    plaintext.fill(0);
  }
}

/** A team key of the account, sealed to its encryption key: one per team where it is a confirmed member. */
export type HeldTeamKey = { teamId: string; keyVersion: number; wrappedTeamKey: string };

export type ReplacedUserKeys = {
  publicKey: string;
  /** The new private key under the new account key. */
  privateKeyEnc: EncString;
  /** The new public key, vouched for by the account's unchanged signing key. */
  keySig: string;
  /** Every team key of `teams`, sealed again to the new public key (same team key, same version). */
  teamKeys: HeldTeamKey[];
};

/**
 * A new X25519 keypair for an account-key change (account-key new keypair design §3.1): whoever had the old
 * account key also had the old private key, so keeping it would leave them every team key sealed to it. The new
 * public key is signed with the unchanged signing key, so safety numbers and signed lists stay valid, and each
 * team key the account holds now (`teams`) is sealed again to it. Throws DecryptError when the old keys don't open.
 */
export async function replaceUserKeys(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  userId: string,
  current: { publicKey: string; privateKeyEnc: string; signPublicKey: string; signPrivateKeyEnc: string },
  teams: readonly HeldTeamKey[],
): Promise<ReplacedUserKeys> {
  const old = await openUserKeys(oldAccountKey, current);
  const sign = await openSignKeys(oldAccountKey, current).catch((e: unknown) => {
    old.privateKey.fill(0);
    throw e;
  });
  const fresh = await createUserKeys(newAccountKey);
  try {
    const teamKeys: HeldTeamKey[] = [];
    for (const t of teams) {
      const ref = { teamId: t.teamId, keyVersion: t.keyVersion };
      const key = await openTeamKey(old, t.wrappedTeamKey, ref, userId);
      try {
        teamKeys.push({ ...t, wrappedTeamKey: await sealTeamKey(key, fresh.keys.publicKey, ref, userId) });
      } finally {
        key.fill(0);
      }
    }
    return {
      publicKey: toB64url(fresh.keys.publicKey),
      privateKeyEnc: fresh.upload.privateKeyEnc,
      keySig: signEncryptionKey(sign, userId, fresh.keys.publicKey),
      teamKeys,
    };
  } finally {
    old.privateKey.fill(0);
    sign.privateKey.fill(0);
    fresh.keys.privateKey.fill(0);
  }
}

export type ReplacedAccountKeys = ReplacedUserKeys & {
  /** The new Ed25519 public key, b64url. */
  signPublicKey: string;
  /** The new signing private key under the new account key. */
  signPrivateKeyEnc: EncString;
  /** The old signing key, opened: the caller signs hand-overs with it, then wipes it. */
  oldSign: SignKeys;
};

/**
 * Like replaceUserKeys, but the signing key is replaced too: the new public key is vouched for by a new signing
 * key, so whoever had the old account key can no longer sign for the account. The old signing key comes back open
 * (`oldSign`) for the hand-over lists; the caller wipes it. Throws DecryptError when the old keys don't open.
 */
export async function replaceAccountKeys(
  oldAccountKey: Uint8Array,
  newAccountKey: Uint8Array,
  userId: string,
  current: { publicKey: string; privateKeyEnc: string; signPublicKey: string; signPrivateKeyEnc: string },
  teams: readonly HeldTeamKey[],
): Promise<ReplacedAccountKeys> {
  const old = await openUserKeys(oldAccountKey, current);
  const oldSign = await openSignKeys(oldAccountKey, current).catch((e: unknown) => {
    old.privateKey.fill(0);
    throw e;
  });
  let fresh: Awaited<ReturnType<typeof createUserKeys>> | undefined;
  let freshSign: Awaited<ReturnType<typeof createSignKeys>> | undefined;
  let ok = false;
  try {
    fresh = await createUserKeys(newAccountKey);
    freshSign = await createSignKeys(newAccountKey);
    const teamKeys: HeldTeamKey[] = [];
    for (const t of teams) {
      const ref = { teamId: t.teamId, keyVersion: t.keyVersion };
      const key = await openTeamKey(old, t.wrappedTeamKey, ref, userId);
      try {
        teamKeys.push({ ...t, wrappedTeamKey: await sealTeamKey(key, fresh.keys.publicKey, ref, userId) });
      } finally {
        key.fill(0);
      }
    }
    const result: ReplacedAccountKeys = {
      publicKey: toB64url(fresh.keys.publicKey),
      privateKeyEnc: fresh.upload.privateKeyEnc,
      keySig: signEncryptionKey(freshSign.keys, userId, fresh.keys.publicKey),
      teamKeys,
      signPublicKey: freshSign.upload.signPublicKey,
      signPrivateKeyEnc: freshSign.upload.signPrivateKeyEnc,
      oldSign,
    };
    ok = true;
    return result;
  } finally {
    old.privateKey.fill(0);
    fresh?.keys.privateKey.fill(0);
    freshSign?.keys.privateKey.fill(0);
    if (!ok) oldSign.privateKey.fill(0);
  }
}

/** The X25519 private key re-wrapped, the keypair kept: for an account without a signing key (see replaceUserKeys). */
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
