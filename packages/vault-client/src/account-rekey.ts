import { ApiError, type ApiClient, type KdfParamsDto, type UserKeysDto } from "@vault/api-client";
import {
  DecryptError,
  VaultError,
  forkedFolderName,
  forkedSave,
  olderFolderName,
  olderSave,
  type ItemPayload,
  createRecoveryMaterial,
  decryptSpaceList,
  generateKey,
  rekeyFolderName,
  rekeyItem,
  rekeySignPrivateKey,
  rekeySpaceList,
  openSignKeys,
  replaceAccountKeys,
  replaceUserKeys,
  rewrapForNewPassword,
  type HeldTeamKey,
  type ReplacedAccountKeys,
  type ReplacedUserKeys,
  type SignKeys,
} from "@vault/core";
import { SIGN_KEYS_UNAVAILABLE } from "./account.js";
import { materialApplied, replyLost } from "./key-change.js";
import { namesTwice } from "./repeated.js";
import { personalCrypto } from "./space.js";
import { FORMER_SIGN_KEY_PREFIX } from "./space-list-sync.js";
import { DEVICE_UNVOUCHED } from "./team-space.js";

/** The part of the api client an account-key rotation needs. */
export type KeyRotationApi = Pick<ApiClient, "prelogin" | "sync" | "startKeyRotation" | "putKeyRotationRows" | "commitKeyRotation">;

/**
 * `VaultError` code: the server's copy of the vault is not the one this device has (rows missing, older or
 * unreadable, or an older space list). Re-encrypting it would make that loss final, so nothing was changed.
 */
export const ROTATION_REFUSED = "rotation_refused";
/**
 * `VaultError` code: the server doesn't list a personal vault the account's space list knows. It would keep the key
 * someone else may have, with nothing recording that it owes a new one (security review 2026-12-22), so nothing was
 * changed. A vault that is really gone is taken off the list first (`VaultAccount.forgetMissingVaults`).
 */
export const PERSONAL_VAULT_MISSING = "personal_vault_missing";
/** `VaultError` code: the last request got no answer, and the server couldn't be asked whether it went through. */
export const ROTATION_UNCERTAIN = "rotation_uncertain";

/**
 * The two hand-over lists of one team this account alone administers (signing-key rotation design §4.4): the first
 * signed with the old signing key, the second with the new one, at the team's next two `seq`s under `keyVersion`.
 */
export type HandoverDto = { teamId: string; keyVersion: number; lists: { seq: number; rosterEnc: string }[] };

/** The account's new keys, for the hand-over lists (`RotateAccountKeyInput.handovers`). */
export type NextAccountKeys = { signKeys: SignKeys; signPublicKey: string; publicKey: string; keySig: string };

/** What this device holds of the personal vault after a sync: the rotation must cover all of it. */
export type HeldVault = {
  /**
   * Live rows as the server last had them; `readable` when the current account key opens them. `content`: the row's
   * ciphertext as held, so a copy served at the same revision must be this very one.
   */
  rows: { id: string; revision: number; readable: boolean; content?: string; /** The held copy's save count. */ count?: number }[];
  /** The newest space list version accepted from the server (0: none yet). */
  spaceListVersion: number;
  /**
   * The team keys this device holds, sealed to the current keypair: used for a team whose key the server withholds
   * (a request from outside its IP allowlist), so a new keypair still carries it.
   */
  teamKeys?: readonly HeldTeamKey[];
  /**
   * The newest key version this device held of each team dropped from it: one the server only hid can be listed again
   * after the change, and its next key then go to the keys replaced now.
   */
  droppedTeams?: readonly { teamId: string; keyVersion: number }[];
  /** This device waits for another one to confirm it (VaultAccount.deviceUnvouched): refused, see `refuseUnconfirmed`. */
  unconfirmed?: boolean;
};

export type RotateAccountKeyInput = {
  api: KeyRotationApi;
  userId: string;
  email: string;
  /** The current account key (not wiped here). */
  accountKey: Uint8Array;
  accountKeyVersion: number;
  /** Read again for every attempt. */
  held?: () => HeldVault;
  /** Runs right before each commit: throw to stop, with nothing changed. */
  beforeCommit?: () => void | Promise<void>;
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
  /** Wait between tries to ask the server whether a commit without an answer went through (tests). */
  askAgainMs?: number;
  /** How often to start again when the vault changes meanwhile (409) before giving up. */
  attempts?: number;
  /**
   * Replace the signing key too (AccountOptions.rotateSignKey; signing-key rotation design §4.1). Off: the signing
   * key stays and nothing else below is used.
   */
  rotateSignKey?: boolean;
  /**
   * With `rotateSignKey` (required then): records the signing key being replaced (b64url) in the account's space list and uploads it
   * (VaultAccount.addFormerSignKey), once, before anything starts. The space list the commit re-keys must hold it:
   * the account's other devices take its hand-over lists only through it.
   */
  recordFormerSignKey?: (signPublicKey: string) => Promise<void>;
  /**
   * With `rotateSignKey` (required then): the hand-over lists for every team this account alone administers
   * (VaultAccount.handoverLists), made again for each try. `oldSign` is wiped as soon as they are made: never keep it.
   */
  handovers?: (next: NextAccountKeys, oldSign: SignKeys) => Promise<HandoverDto[]>;
};

export type RotatedAccount = {
  /** The new account key: the caller opens the account with it, and wipes it. */
  accountKey: Uint8Array;
  accountKeyVersion: number;
  /** The new recovery key, to show the user once: the old one no longer works. */
  recoveryKey: string;
  kdf: KdfParamsDto;
  salt: string;
  wrappedAccountKey: string;
  authKey: string;
  userKeys: UserKeysDto;
  /** True when the encryption keypair was replaced: the teams' own keys still need changing (see VaultAccount.afterNewKeypair). */
  newKeypair: boolean;
};

const BATCH_CHARS = 400_000;
const BATCH_ROWS = 1000;
/** Per-row JSON overhead on top of the id and ciphertexts (keys, quotes, commas). */
const ROW_OVERHEAD = 120;

/**
 * Account-key rotation (password-vault design, "Account-key rotation"): moves everything the account key
 * encrypts under a new one. Every personal item (the trash too) gets a fresh item key, folder names and the
 * space list are sealed again. The account also gets a new encryption keypair (account-key new keypair design
 * §3.1), vouched for by its signing key, with each team key it holds sealed again to the new public key: whoever
 * had the old account key had the old private key too. Without a signing key it is refused (SIGN_KEYS_UNAVAILABLE).
 * With `rotateSignKey` the signing key is replaced too (signing-key rotation design §4.1): whoever had the old account
 * key can then no longer sign as the account. The old one signs only the hand-over lists of the teams this account
 * alone administers (`handovers`), and is wiped right after; its public half goes in the space list first.
 * The rows go up in batches; the commit swaps it all in at once, with
 * new password material (same password, new salt) and a new recovery key, and signs out the other devices.
 *
 * Works from a fresh full sync, not from this device's cache. Pending local writes must be pushed first: the
 * server refuses the commit (409) when the vault moved on since the sync, and this starts over, up to
 * `attempts` times. Errors other than that 409 (a wrong password, `totp_required`) are thrown as they come.
 *
 * The server's answer is checked against `held` first: a row or space list it leaves out, or serves from an older
 * state, would be lost for good (ROTATION_REFUSED). A row that this device can't open either goes along as it is:
 * it stays unreadable, and can't block the rotation. When the commit gets no answer, the rotation is ended and the
 * server is asked for the salt it now has: the new one means the commit went through. If it can't be asked: ROTATION_UNCERTAIN.
 */
export async function rotateAccountKey(i: RotateAccountKeyInput): Promise<RotatedAccount> {
  const newKey = generateKey();
  try {
    const material = await rewrapForNewPassword(newKey, i.password, i.kdf);
    const recovery = await createRecoveryMaterial(newKey);
    // Never without a signing key: the keypair would only be re-wrapped, and whoever had the old account key would
    // keep opening every team key sealed to this account (security review 2026-12-21). The server can make that
    // happen by failing the signing key's upload at unlock, so this is refused, not done the old way.
    if (!i.userKeys.signPublicKey || !i.userKeys.signPrivateKeyEnc) {
      throw new VaultError(SIGN_KEYS_UNAVAILABLE, "Your signing key couldn't be set up yet. Lock and unlock the vault while online, then try again.");
    }
    const sign = { signPublicKey: i.userKeys.signPublicKey, signPrivateKeyEnc: i.userKeys.signPrivateKeyEnc };
    const rotateSign = i.rotateSignKey === true;
    // Both or nothing, before anything is recorded or uploaded: without the hand-overs, teams this account alone
    // administers would be left with nobody who can sign their lists; without the former key, its other devices
    // would refuse those lists. A caller that forgets one is a bug, not a change to go ahead with.
    if (rotateSign && (!i.handovers || !i.recordFormerSignKey)) {
      throw new VaultError("invalid_input", "rotateSignKey needs both handovers and recordFormerSignKey");
    }
    // Kept, the signing key is only re-wrapped; replaced, each try makes a new one with the new keypair.
    const keptSignEnc = rotateSign ? null : await rekeySignPrivateKey(i.accountKey, newKey, sign.signPrivateKeyEnc);
    // On the server before the space list is synced and re-keyed below, so the re-keyed list holds it.
    refuseUnconfirmed(i.held?.());
    if (rotateSign) await i.recordFormerSignKey!(sign.signPublicKey);
    const attempts = i.attempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      const { rotationId } = await i.api.startKeyRotation();
      const s = await i.api.sync();
      if (namesTwice(s)) throw new VaultError(ROTATION_REFUSED, "The server's copy of your vault has an item twice. Nothing was changed. Sync this device and try again.");
      const held = i.held?.();
      refuseUnconfirmed(held);
      if (held) await checkHeld(i, held, s);
      if (s.spaceList) await checkPersonalVaults(i, s.spaceList.enc, s.teams ?? []);
      if (rotateSign) await checkFormerSignKey(i, sign.signPublicKey, s);
      const readable = new Set(held?.rows.filter((r) => r.readable).map((r) => r.id));
      await uploadRows(i, newKey, rotationId, s.items, s.folders, readable);
      const spaceList = s.spaceList
        ? {
            enc: await rekeySpaceList(
              i.accountKey,
              newKey,
              i.userId,
              s.spaceList.enc,
              keyVersions(s.teams ?? [], held?.teamKeys ?? []),
              undefined,
              // Only as held here: a server naming a higher version would keep the account's devices from noticing a
              // later team key that went to the keys replaced now.
              keyVersions([], [...(held?.teamKeys ?? []), ...(held?.droppedTeams ?? [])]),
            ),
            baseRevision: s.spaceList.revision,
          }
        : null;
      // Made again for each try: the teams, or their key versions, may have changed since the last one.
      const keypair: ReplacedUserKeys | ReplacedAccountKeys = await newKeypair(i, newKey, sign, s.teams ?? [], held?.teamKeys ?? [], rotateSign);
      const privateKeyEnc = keypair.privateKeyEnc;
      const replaced = "oldSign" in keypair ? keypair : null;
      const signPrivateKeyEnc = replaced ? replaced.signPrivateKeyEnc : keptSignEnc!;
      let handovers: HandoverDto[] = [];
      try {
        // The hand-overs too: their seqs follow the team's newest list, which may have moved since the last try.
        if (replaced) handovers = await handoverLists(i, newKey, replaced);
      } finally {
        // The old signing key signs nothing else (design §4.4): wiped as soon as the lists are, whatever came of them.
        replaced?.oldSign.privateKey.fill(0);
      }
      await i.beforeCommit?.();
      try {
        await i.api.commitKeyRotation(rotationId, {
          currentAuthKey: i.currentAuthKey,
          accountKeyVersion: i.accountKeyVersion,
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
          publicKey: keypair.publicKey,
          keySig: keypair.keySig,
          teamKeys: keypair.teamKeys,
          ...(replaced ? { signPublicKey: replaced.signPublicKey } : {}),
          ...(handovers.length > 0 ? { handovers } : {}),
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === "conflict" && attempt < attempts) continue;
        if (!replyLost(e)) throw e;
        // Starting another rotation drops this one, so a commit still on its way can't go through after this: from
        // here on the server's salt is the final answer. Without it, that isn't known.
        const applied = (await settle(i.api, i.askAgainMs))
          ? await materialApplied(i.api, i.email, material.salt, { settled: true, ...(i.askAgainMs === undefined ? {} : { delayMs: i.askAgainMs }) })
          : null;
        if (applied === null) {
          throw new VaultError(ROTATION_UNCERTAIN, "The server didn't answer, so it isn't clear whether your vault was re-encrypted.");
        }
        if (!applied) throw e;
      }
      return {
        accountKey: newKey,
        accountKeyVersion: i.accountKeyVersion + 1,
        recoveryKey: recovery.recoveryKey,
        kdf: material.kdf,
        salt: material.salt,
        wrappedAccountKey: material.wrappedAccountKey,
        authKey: material.authKey,
        userKeys: {
          ...i.userKeys,
          privateKeyEnc,
          signPrivateKeyEnc,
          publicKey: keypair.publicKey,
          keySig: keypair.keySig,
          ...(replaced ? { signPublicKey: replaced.signPublicKey } : {}),
        },
        newKeypair: true,
      };
    }
  } catch (e) {
    newKey.fill(0);
    throw e;
  }
}

/** The newest key version of each team (by lowercased id), as the server lists it or as this device holds it, whichever is higher. */
function keyVersions(teams: readonly { id: string; keyVersion: number | null }[], held: readonly { teamId: string; keyVersion: number }[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of [...teams.map((t) => ({ teamId: t.id, keyVersion: t.keyVersion ?? 0 })), ...held]) {
    const id = t.teamId.toLowerCase();
    if (t.keyVersion > (out.get(id) ?? 0)) out.set(id, t.keyVersion);
  }
  return out;
}

/**
 * The new keypair (with `rotateSign` a new signing key too, and the old one opened), and every team key of a
 * confirmed membership in `teams` sealed again to it.
 */
async function newKeypair(
  i: RotateAccountKeyInput,
  newKey: Uint8Array,
  sign: { signPublicKey: string; signPrivateKeyEnc: string },
  teams: readonly { id: string; status: string; keyVersion: number | null; wrappedTeamKey: string | null }[],
  onDevice: readonly HeldTeamKey[],
  rotateSign: boolean,
): Promise<ReplacedUserKeys | ReplacedAccountKeys> {
  const held: HeldTeamKey[] = [];
  for (const t of teams) {
    if (t.status !== "confirmed" || t.keyVersion === null) continue;
    // Withheld outside the team's IP allowlist: the copy this device holds of that same version, if any.
    const wrapped = t.wrappedTeamKey ?? onDevice.find((k) => k.teamId === t.id && k.keyVersion === t.keyVersion)?.wrappedTeamKey;
    if (wrapped === undefined) {
      throw new VaultError(
        ROTATION_REFUSED,
        "One of your teams can only be used from approved networks, and this device doesn't hold its current key. Nothing was changed. Change your key from an approved network.",
      );
    }
    held.push({ teamId: t.id, keyVersion: t.keyVersion, wrappedTeamKey: wrapped });
  }
  try {
    const replace = rotateSign ? replaceAccountKeys : replaceUserKeys;
    return await replace(i.accountKey, newKey, i.userId, { ...i.userKeys, ...sign }, held);
  } catch (e) {
    if (!(e instanceof DecryptError)) throw e;
    // A team key sealed to a key that isn't this account's: it couldn't be carried over, and the server takes all or none.
    throw new VaultError(ROTATION_REFUSED, "One of your teams doesn't open with your key, so nothing was changed. The Teams page in the web app lists it under \"Teams that don't open\", where you can delete or leave it. If it isn't there, a team you use sent you a wrong key: ask its admin to remove you and invite you again. Then try again.");
  }
}

/** The hand-over lists of this try (`handovers`, checked to be there), signed with the new signing key opened just for them. */
async function handoverLists(i: RotateAccountKeyInput, newKey: Uint8Array, r: ReplacedAccountKeys): Promise<HandoverDto[]> {
  const handovers = i.handovers!;
  const signKeys = await openSignKeys(newKey, { signPublicKey: r.signPublicKey, signPrivateKeyEnc: r.signPrivateKeyEnc });
  try {
    return await handovers({ signKeys, signPublicKey: r.signPublicKey, publicKey: r.publicKey, keySig: r.keySig }, r.oldSign);
  } finally {
    signKeys.privateKey.fill(0);
  }
}

/**
 * The space list this try re-keys must name the signing key being replaced (`recordFormerSignKey`): without it the
 * account's other devices would refuse its hand-over lists, and the teams it alone administers would close there.
 */
async function checkFormerSignKey(i: RotateAccountKeyInput, signPublicKey: string, s: Awaited<ReturnType<KeyRotationApi["sync"]>>): Promise<void> {
  const list = s.spaceList ? await decryptSpaceList(i.accountKey, i.userId, s.spaceList.enc).catch(() => null) : null;
  if (!list || !(`${FORMER_SIGN_KEY_PREFIX}${signPublicKey}` in (list.opaque ?? {}))) {
    throw new VaultError(
      ROTATION_REFUSED,
      "The server's list of your teams doesn't hold your current signing key yet. Nothing was changed. Sync this device and try again.",
    );
  }
}

/**
 * The server can show a device that no other one has confirmed an older list of the account's vaults, and the change records
 * which vault keys the old account key opened by that list (security audit 2026-12-29, fifteenth round). A user without
 * another device confirms this one first (`VaultAccount.vouchThisDevice`).
 */
function refuseUnconfirmed(held: HeldVault | undefined): void {
  if (!held?.unconfirmed) return;
  throw new VaultError(
    DEVICE_UNVOUCHED,
    "This device hasn't been confirmed by another of your devices yet, so nothing was changed. Do this on a device you used before, or confirm this one first on the Teams page.",
  );
}

/** Ends the rotation whose commit got no answer. False when the server can't be reached. */
async function settle(api: KeyRotationApi, delayMs = 1000, tries = 3): Promise<boolean> {
  for (let n = 1; ; n++) {
    try {
      await api.startKeyRotation();
      return true;
    } catch {
      if (n >= tries) return false;
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

/** A row's ciphertext as one string (see HeldVault.rows' `content`). */
export function rowContent(r: { wrappedItemKey: string; payloadEnc: string } | { nameEnc: string }): string {
  return "nameEnc" in r ? `f:${r.nameEnc}` : `i:${r.wrappedItemKey}:${r.payloadEnc}`;
}

/** What `rowContent` made its string of. */
function contentParts(content: string): { nameEnc: string } | { wrappedItemKey: string; payloadEnc: string } | null {
  const [kind, first, second, ...more] = content.split(":");
  if (more.length > 0 || !first) return null;
  if (kind === "f" && second === undefined) return { nameEnc: first };
  return kind === "i" && second ? { wrappedItemKey: first, payloadEnc: second } : null;
}

async function checkHeld(i: RotateAccountKeyInput, held: HeldVault, s: Awaited<ReturnType<KeyRotationApi["sync"]>>): Promise<void> {
  const refuse = (what: string) =>
    new VaultError(ROTATION_REFUSED, `The server's copy of your vault ${what}. Nothing was changed. Sync this device and try again.`);
  const crypto = personalCrypto(i.accountKey);
  // The save count of a served copy, when it opens (one that doesn't goes as it is, see uploadRows).
  const countOf = new Map<string, () => Promise<number | undefined>>([
    ...s.items.map((r) => [r.id, async () => (await crypto.decryptItem(r.id, r.wrappedItemKey, r.payloadEnc).catch(() => null))?.editSeq] as const),
    ...s.folders.map((r) => [r.id, async () => (await crypto.decryptFolderName(r.id, r.nameEnc).catch(() => null))?.seq] as const),
  ]);
  const served = new Map([
    ...s.items.map((r) => [r.id, { revision: r.revision, content: rowContent(r) }] as const),
    ...s.folders.map((r) => [r.id, { revision: r.revision, content: rowContent(r) }] as const),
  ]);
  for (const r of held.rows) {
    const srv = served.get(r.id);
    if (srv === undefined || srv.revision < r.revision) throw refuse("is older than the one on this device");
    // Same revision, other ciphertext: an older copy relabelled. Re-encrypted it would become the only copy.
    if (srv.revision === r.revision && r.content !== undefined && srv.content !== r.content) {
      throw refuse("doesn't match the one on this device");
    }
    // A newer revision with an older save inside (eighth review): re-encrypted, the rollback would be for good.
    if (srv.content === r.content) continue;
    if (r.count !== undefined) {
      const n = await countOf.get(r.id)!();
      if (olderSave({ editSeq: r.count } as ItemPayload, { editSeq: n } as ItemPayload)) throw refuse("has an older copy of an item than this device");
    }
    // Both read here: this device may have no count for a row (an edit of it was refused), and another save with the
    // same count would replace the held one for good, without a word (security review 2026-12-23).
    const mine = r.content === undefined ? null : contentParts(r.content);
    const theirs = contentParts(srv.content);
    if (mine && theirs && "nameEnc" in mine && "nameEnc" in theirs) {
      const [h, now] = await Promise.all([mine, theirs].map((x) => crypto.decryptFolderName(r.id, x.nameEnc).catch(() => null)));
      if (h && now && (olderFolderName(h, now) || forkedFolderName(h, now))) throw refuse("has another name for a folder than this device");
    } else if (mine && theirs && "payloadEnc" in mine && "payloadEnc" in theirs) {
      const [h, now] = await Promise.all([mine, theirs].map((x) => crypto.decryptItem(r.id, x.wrappedItemKey, x.payloadEnc).catch(() => null)));
      if (h && now && (olderSave(h, now) || forkedSave(h, now))) throw refuse("has another save of an item than this device");
    }
  }
  if (held.spaceListVersion > 0) {
    const list = s.spaceList ? await decryptSpaceList(i.accountKey, i.userId, s.spaceList.enc).catch(() => null) : null;
    if (!list || list.version < held.spaceListVersion) throw refuse("has an older list of your teams than this device");
  }
}

/** Every personal vault in the served space list must be listed with its key version: see PERSONAL_VAULT_MISSING. */
async function checkPersonalVaults(
  i: RotateAccountKeyInput,
  spaceListEnc: string,
  teams: readonly { id: string; status: string; keyVersion: number | null }[],
): Promise<void> {
  const { entries } = await decryptSpaceList(i.accountKey, i.userId, spaceListEnc);
  const listed = new Set(teams.flatMap((t) => (t.status === "confirmed" && t.keyVersion ? [t.id.toLowerCase()] : [])));
  const missing = Object.entries(entries).filter(([id, e]) => e.kind === "personal" && e.state === "known" && !listed.has(id.toLowerCase()));
  if (missing.length === 0) return;
  const what = missing.length === 1 ? "one of your personal vaults" : `${missing.length} of your personal vaults`;
  throw new VaultError(PERSONAL_VAULT_MISSING, `The server doesn't list ${what}, so it can't get a new key. Nothing was changed. Sync this device and try again.`);
}

type Rows = Parameters<KeyRotationApi["putKeyRotationRows"]>[1];

async function uploadRows(
  i: RotateAccountKeyInput,
  newKey: Uint8Array,
  rotationId: string,
  items: { id: string; wrappedItemKey: string; payloadEnc: string }[],
  folders: { id: string; nameEnc: string }[],
  readable: ReadonlySet<string>,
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
  // A row nothing here can open goes along unchanged.
  const asIs = (id: string) => (e: unknown) => {
    if (e instanceof DecryptError && i.held && !readable.has(id)) return null;
    throw e;
  };
  for (const f of folders) {
    const nameEnc = (await rekeyFolderName(i.accountKey, newKey, f.id, f.nameEnc).catch(asIs(f.id))) ?? f.nameEnc;
    await add(f.id.length + nameEnc.length + ROW_OVERHEAD, () => batch.folders.push({ id: f.id, nameEnc }), batch.folders);
  }
  for (const it of items) {
    const r = (await rekeyItem(i.accountKey, newKey, it.id, it.wrappedItemKey, it.payloadEnc).catch(asIs(it.id))) ?? {
      wrappedItemKey: it.wrappedItemKey,
      payloadEnc: it.payloadEnc,
    };
    const chars = it.id.length + r.wrappedItemKey.length + r.payloadEnc.length + ROW_OVERHEAD;
    await add(chars, () => batch.items.push({ id: it.id, ...r }), batch.items);
  }
  await flush();
}
