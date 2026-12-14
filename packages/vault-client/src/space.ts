import type { ApiClient } from "@vault/api-client";
import {
  decryptFolderName,
  decryptItem,
  decryptTeamFolderName,
  decryptTeamItem,
  encryptFolderName,
  encryptItem,
  encryptTeamFolderName,
  encryptTeamItem,
  packFolderName,
  reencryptItem,
  reencryptTeamItem,
  unpackFolderName,
  type EncryptedItem,
  type FolderName,
  type ItemPayload,
  type TeamRef,
} from "@vault/core";
import type { VaultApi } from "./vault.js";

/**
 * The encryption of one space: the personal vault (account key) or a team (team key at one key
 * version). A Vault holds one and never sees the key itself. `wipe()` zeroes the key bytes; the
 * crypto is useless afterwards. `putExtra` is the team and key version a put into this space names
 * (null for the personal vault).
 */
export interface SpaceCrypto {
  encryptItem(id: string, payload: ItemPayload): Promise<EncryptedItem>;
  reencryptItem(id: string, wrappedItemKey: string, payload: ItemPayload): Promise<EncryptedItem>;
  decryptItem(id: string, wrappedItemKey: string, payloadEnc: string): Promise<ItemPayload>;
  /** Encrypts a folder name with its save count (packFolderName). */
  encryptFolderName(id: string, name: FolderName): Promise<string>;
  /** The name and save count (unpackFolderName). */
  decryptFolderName(id: string, nameEnc: string): Promise<FolderName>;
  wipe(): void;
  readonly putExtra: { teamId: string; keyVersion: number } | null;
}

/** The personal vault's crypto. Keeps its own copy of the key: the caller may wipe theirs at once. */
export function personalCrypto(accountKey: Uint8Array): SpaceCrypto {
  const key = accountKey.slice();
  return {
    encryptItem: (id, payload) => encryptItem(key, id, payload),
    reencryptItem: (id, wrappedItemKey, payload) => reencryptItem(key, id, wrappedItemKey, payload),
    decryptItem: (id, wrappedItemKey, payloadEnc) => decryptItem(key, id, wrappedItemKey, payloadEnc),
    encryptFolderName: (id, name) => encryptFolderName(key, id, packFolderName(name)),
    decryptFolderName: async (id, nameEnc) => unpackFolderName(await decryptFolderName(key, id, nameEnc)),
    wipe: () => key.fill(0),
    putExtra: null,
  };
}

/** A team's crypto at one key version. Keeps its own copy of the key, like personalCrypto. */
export function teamCrypto(teamKey: Uint8Array, ref: TeamRef): SpaceCrypto {
  const key = teamKey.slice();
  const r: TeamRef = Object.freeze({ teamId: ref.teamId, keyVersion: ref.keyVersion });
  return {
    encryptItem: (id, payload) => encryptTeamItem(key, r, id, payload),
    reencryptItem: (id, wrappedItemKey, payload) => reencryptTeamItem(key, r, id, wrappedItemKey, payload),
    decryptItem: (id, wrappedItemKey, payloadEnc) => decryptTeamItem(key, r, id, wrappedItemKey, payloadEnc),
    encryptFolderName: (id, name) => encryptTeamFolderName(key, r, id, packFolderName(name)),
    decryptFolderName: async (id, nameEnc) => unpackFolderName(await decryptTeamFolderName(key, r, id, nameEnc)),
    wipe: () => key.fill(0),
    putExtra: r,
  };
}

/** What `spaceApi` needs of the api client (lets tests pass an in-memory fake). */
export type SpaceApiSource = VaultApi & Pick<ApiClient, "teamSync">;

/**
 * The api of one space. Personal (`teamId` null): the vault routes as they are. A team: sync is
 * `teamSync`, and every write names the team. A put also carries the `keyVersion` its body was
 * encrypted under: the Vault records it with the queued body (see PutItemBody), since the space's
 * key may change while the write waits.
 */
export function spaceApi(api: SpaceApiSource, teamId: string | null): VaultApi {
  if (teamId === null) {
    return {
      sync: (since, epoch) => api.sync(since, epoch),
      putItem: (id, b) => api.putItem(id, b),
      deleteItem: (id) => api.deleteItem(id),
      restoreItem: (id) => api.restoreItem(id),
      putFolder: (id, b) => api.putFolder(id, b),
      deleteFolder: (id) => api.deleteFolder(id),
      restoreFolder: (id) => api.restoreFolder(id),
    };
  }
  return {
    sync: (since, epoch) => api.teamSync(teamId, since, epoch),
    putItem: (id, b) => api.putItem(id, { ...b, teamId }),
    deleteItem: (id) => api.deleteItem(id, { teamId }),
    restoreItem: (id) => api.restoreItem(id, { teamId }),
    putFolder: (id, b) => api.putFolder(id, { ...b, teamId }),
    deleteFolder: (id) => api.deleteFolder(id, { teamId }),
    restoreFolder: (id) => api.restoreFolder(id, { teamId }),
  };
}
