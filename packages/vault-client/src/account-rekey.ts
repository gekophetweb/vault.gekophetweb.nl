import { ApiError, type ApiClient, type KdfParamsDto, type UserKeysDto } from "@vault/api-client";
import {
  createRecoveryMaterial,
  generateKey,
  rekeyFolderName,
  rekeyItem,
  rekeyPrivateKey,
  rekeySignPrivateKey,
  rekeySpaceList,
  rewrapForNewPassword,
} from "@vault/core";

/** The part of the api client an account-key rotation needs. */
export type KeyRotationApi = Pick<ApiClient, "sync" | "startKeyRotation" | "putKeyRotationRows" | "commitKeyRotation">;

export type RotateAccountKeyInput = {
  api: KeyRotationApi;
  userId: string;
  /** The current account key (not wiped here). */
  accountKey: Uint8Array;
  /** The master password: it stays, but is derived again under a new salt to wrap the new key. */
  password: string;
  kdf: KdfParamsDto;
  /** Proof of the password for the server (from the current salt). */
  currentAuthKey: string;
  totpCode?: string;
  /** The account's keypair upload as the server holds it. */
  userKeys: UserKeysDto;
  /** Largest batch of rows in one upload, in characters (the server takes 512 KiB per request). */
  batchChars?: number;
  /** How often to start again when the vault changes meanwhile (409) before giving up. */
  attempts?: number;
};

export type RotatedAccount = {
  /** The new account key: the caller opens the account with it, and wipes it. */
  accountKey: Uint8Array;
  /** The new recovery key, to show the user once: the old one no longer works. */
  recoveryKey: string;
  kdf: KdfParamsDto;
  salt: string;
  wrappedAccountKey: string;
  authKey: string;
  userKeys: UserKeysDto;
};

const BATCH_CHARS = 400_000;
const BATCH_ROWS = 1000;
/** Per-row JSON overhead on top of the id and ciphertexts (keys, quotes, commas). */
const ROW_OVERHEAD = 120;

/**
 * Account-key rotation (password-vault design, "Account-key rotation"): moves everything the account key
 * encrypts under a new one. Every personal item (the trash too) gets a fresh item key, folder names and the
 * space list are sealed again, and both private keys are wrapped under the new key (the keypairs stay, so team
 * keys and safety numbers keep working). The rows go up in batches; the commit swaps it all in at once, with
 * new password material (same password, new salt) and a new recovery key, and signs out the other devices.
 *
 * Works from a fresh full sync, not from this device's cache. Pending local writes must be pushed first: the
 * server refuses the commit (409) when the vault moved on since the sync, and this starts over, up to
 * `attempts` times. Errors other than that 409 (a wrong password, `totp_required`) are thrown as they come.
 */
export async function rotateAccountKey(i: RotateAccountKeyInput): Promise<RotatedAccount> {
  const newKey = generateKey();
  try {
    const material = await rewrapForNewPassword(newKey, i.password, i.kdf);
    const recovery = await createRecoveryMaterial(newKey);
    const privateKeyEnc = await rekeyPrivateKey(i.accountKey, newKey, i.userKeys.privateKeyEnc);
    const signPrivateKeyEnc = i.userKeys.signPrivateKeyEnc
      ? await rekeySignPrivateKey(i.accountKey, newKey, i.userKeys.signPrivateKeyEnc)
      : null;
    const attempts = i.attempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      const { rotationId } = await i.api.startKeyRotation();
      const s = await i.api.sync();
      await uploadRows(i, newKey, rotationId, s.items, s.folders);
      const spaceList = s.spaceList
        ? { enc: await rekeySpaceList(i.accountKey, newKey, i.userId, s.spaceList.enc), baseRevision: s.spaceList.revision }
        : null;
      try {
        await i.api.commitKeyRotation(rotationId, {
          currentAuthKey: i.currentAuthKey,
          ...(i.totpCode ? { totpCode: i.totpCode } : {}),
          revision: s.revision,
          kdf: material.kdf,
          salt: material.salt,
          authKey: material.authKey,
          wrappedAccountKey: material.wrappedAccountKey,
          newRecovery: { recoveryAuth: recovery.recoveryAuth, wrappedAccountKeyRecovery: recovery.wrappedAccountKeyRecovery },
          privateKeyEnc,
          signPrivateKeyEnc,
          spaceList,
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === "conflict" && attempt < attempts) continue;
        throw e;
      }
      return {
        accountKey: newKey,
        recoveryKey: recovery.recoveryKey,
        kdf: material.kdf,
        salt: material.salt,
        wrappedAccountKey: material.wrappedAccountKey,
        authKey: material.authKey,
        userKeys: { ...i.userKeys, privateKeyEnc, ...(signPrivateKeyEnc ? { signPrivateKeyEnc } : {}) },
      };
    }
  } catch (e) {
    newKey.fill(0);
    throw e;
  }
}

type Rows = Parameters<KeyRotationApi["putKeyRotationRows"]>[1];

async function uploadRows(
  i: RotateAccountKeyInput,
  newKey: Uint8Array,
  rotationId: string,
  items: { id: string; wrappedItemKey: string; payloadEnc: string }[],
  folders: { id: string; nameEnc: string }[],
): Promise<void> {
  const limit = i.batchChars ?? BATCH_CHARS;
  let batch: Rows = { items: [], folders: [] };
  let size = 0;
  const flush = async () => {
    if (batch.items.length + batch.folders.length === 0) return;
    await i.api.putKeyRotationRows(rotationId, batch);
    batch = { items: [], folders: [] };
    size = 0;
  };
  const add = async (chars: number, push: () => void, rows: unknown[]) => {
    if (size + chars > limit || rows.length >= BATCH_ROWS) await flush();
    push();
    size += chars;
  };
  for (const f of folders) {
    const nameEnc = await rekeyFolderName(i.accountKey, newKey, f.id, f.nameEnc);
    await add(f.id.length + nameEnc.length + ROW_OVERHEAD, () => batch.folders.push({ id: f.id, nameEnc }), batch.folders);
  }
  for (const it of items) {
    const r = await rekeyItem(i.accountKey, newKey, it.id, it.wrappedItemKey, it.payloadEnc);
    const chars = it.id.length + r.wrappedItemKey.length + r.payloadEnc.length + ROW_OVERHEAD;
    await add(chars, () => batch.items.push({ id: it.id, ...r }), batch.items);
  }
  await flush();
}
