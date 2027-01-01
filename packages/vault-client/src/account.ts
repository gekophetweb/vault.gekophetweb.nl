import {
  ApiError,
  MAX_PAYLOAD_CHARS,
  type ApiClient,
  type TeamChangeSigner,
  type InviteForMeDto,
  type PersonalSyncResponse,
  type TeamDto,
  type TeamRole,
  type UserKeysDto,
  plainServerMessage,
} from "@vault/api-client";
import {
  DecryptError,
  VaultError,
  openTeamKey,
  olderSave,
  type ItemPayload,
  createTeamKey,
  createSignKeys,
  createUserKeys,
  decryptTeamName,
  decryptTeamNotes,
  decryptTeamRoster,
  encryptSignedRoster,
  encryptTeamItem,
  encryptTeamName,
  encryptTeamNotes,
  encryptTeamRoster,
  fingerprint,
  fromB64url,
  openSignKeys,
  openUserKeys,
  rosterHash,
  sealTeamKey,
  signEncryptionKey,
  signKeyHash,
  signRoster,
  signTeamChange,
  teamKeyAnchor,
  toB64url,
  verifyEncryptionKey,
  verifyStartingList,
  type TeamNotes,
  type TeamRoster,
  type RosterMember,
  type SignKeys,
  type SignedRoster,
  type SpaceList,
  rosterIdCanonical,
  type TeamKeyAnchor,
  type TeamRef,
  type TeamTrust,
  type UserKeys,
} from "@vault/core";
import { v7 as uuidv7 } from "uuid";
import { FIRST_LIST_BLOCKED, draftFirstList, type FirstListDraft } from "./first-list.js";
import { looksLike, shownName } from "./shown-name.js";
import { RosterTrust, listedEntry, nextRoster, noteKeys, type KeyNotes, type RosterListDto } from "./roster-trust.js";
import type { HandoverDto, HeldVault, NextAccountKeys } from "./account-rekey.js";
import { withAccountKeyVersion } from "./key-change.js";
import { withTeamSignatures } from "./team-signature.js";
import { signKeyFromConfirm } from "./key-change-trust.js";
import { DEPARTURE_UNCONFIRMED, KeysInDoubtError, MemberCheckNeededError, REMOVED_BACK_MESSAGE, REMOVED_MEMBER_BACK, ReconfirmNeededError, TRUSTED_MEMBER_MISSING, notesUnavailable, rotateOnce, type RotateOutcome } from "./rotation.js";
import { personalCrypto, spaceApi } from "./space.js";
import { assertSealable } from "./sealable.js";
import { SpaceListSync, spaceListCrypto } from "./space-list-sync.js";
import {
  ADMIN_CANT_CHECK,
  SERVER_OUTDATED,
  CHECK_OVERTAKEN,
  CHECK_REQUIRED,
  CONFIRM_NOT_STARTED,
  CheckLevels,
  MEMBER_KEY_UNSIGNED,
  ROSTER_INVALID,
  SIGNED_ROSTERS_OFF,
  TEAM_NOT_SIGNED,
  noCheck,
  rosterAdding,
  startCheck,
  type CheckSession,
} from "./team-check.js";
import { AccountStorage, PERSONAL_SPACE, type CachedTeams, type CachedVault, type DroppedRow, type ForkMark, type HandoverMark, type ListLinks, type NameMark, type RemovalMark, type RenamedMark, type VaultStorage } from "./storage.js";
import { TEAM_KEY_ANCHOR_MISMATCH, TEAM_KEY_UNTRUSTED, TEAM_TRUST_CONFLICT, TeamSpace, type ActivateContext, type OwnEntryError, type TrustState } from "./team-space.js";
import { DISCARDED_PREFIX, ITEM_TOO_LARGE, ITEM_TOO_LARGE_MESSAGE, StaleKeyError, VAULT_KEY_CHANGE_MESSAGE, VAULT_KEY_CHANGE_NEEDED, Vault, VaultLockedError, mergeDropped, type SyncError, type VaultApi } from "./vault.js";

/** The part of the api client a VaultAccount needs (lets tests pass an in-memory fake). */
export type AccountApi = Pick<
  ApiClient,
  | "sync"
  | "teamSync"
  | "putItem"
  | "deleteItem"
  | "restoreItem"
  | "putFolder"
  | "deleteFolder"
  | "restoreFolder"
  | "moveItemToTeam"
  | "putUserKeys"
  | "putSignKey"
  | "createTeam"
  | "listTeams"
  | "renameTeam"
  | "deleteTeam"
  | "rotateTeam"
  | "putTeamNotes"
  | "inviteMember"
  | "listMembers"
  | "revokeInvite"
  | "acceptInvite"
  | "declineInvite"
  | "memberPublicKey"
  | "confirmingAdmin"
  | "teamAdmins"
  | "teamRosters"
  | "confirmMember"
  | "reconfirmMember"
  | "setMemberRole"
  | "removeMember"
  | "suspendMember"
  | "unsuspendMember"
  | "emptyTeamTrash"
  | "emptyTrash"
  | "teamKeyLinks"
  | "putSpaceList"
  | "spaceLists"
> &
  Partial<Pick<ApiClient, "signsTeamChanges" | "holdTeamWrites" | "replaceSignKey">>;

export type AccountOptions = {
  api: AccountApi;
  storage: VaultStorage;
  userId: string;
  /**
   * The personal vault and the space list keep their own copies: the caller may wipe this one at
   * once.
   */
  accountKey: Uint8Array;
  /** The version of `accountKey` (login's `accountKeyVersion`; default 1): writes under it name it. */
  accountKeyVersion?: number;
  /** The server refused a write because the account key was changed elsewhere: end the session and sign in again. */
  onKeyChanged?: () => void;
  /** The keypair upload from the login response; null when the account has none yet (it is created). */
  userKeys: UserKeysDto | null;
  /**
   * When the keypair upload answers 409 (another device uploaded one first): fetches the keys the
   * server now holds (e.g. from a fresh login response). Without it, or when it gives none, open
   * throws USER_KEYS_CHANGED.
   */
  reloadUserKeys?: () => Promise<UserKeysDto | null>;
  now?: () => Date;
  /**
   * Write team key anchors into the space list (after a first key is taken, and as a backfill on
   * unlock and after each sync). On by default (release B); pass `false` only to test the off state.
   * Reading, merging and checking anchors are always on.
   */
  writeTeamAnchors?: boolean;
  /**
   * Trust team member lists signed by their admins (release B, design §5.7): confirming a member needs the
   * safety-number check and signs the next list, `checkWithAdmin` keeps the checked admin, a signed team takes
   * keys only through the list it trusts, and personal entries in the space list carry the trust dummy (§5.5).
   * On by default (release B). Pass `false` only to test the release-A state: the signing key is still
   * uploaded, and `trust` written by a release-B device is read, kept and merged, but nothing is signed, checked
   * or gated, and no `trust` (nor dummy) is written; keys are taken by the old rules.
   */
  signedRosters?: boolean;
  /**
   * Every account-key change also replaces the signing key (signing-key rotation design). Off by default. On, an
   * admin's hand-over in a team's list waits for the user's check with them, and this account's own hand-over is
   * taken through the signing keys it replaced (the space list's former keys).
   */
  rotateSignKey?: boolean;
};

/** `VaultError` code: the account's keypair was created on another device meanwhile; sign in again. */
export const USER_KEYS_CHANGED = "user_keys_changed";
/** `VaultError` code: the signing key the server holds is not this account's (or doesn't vouch for this device's key). */
export const SIGN_KEY_MISMATCH = "sign_key_mismatch";
/** What the extension and the phone say while `signKeyNotOurs()`: the key can only be replaced in the web app. */
export const SIGN_KEY_NOT_OURS_WARNING =
  "The signing key on your account isn't yours. Someone may have had access to one of your devices. Don't save anything in a team until you replace it in the web app, under Settings > Security.";
/** `VaultError` code: `signKeys()` while the signing key couldn't be uploaded at unlock (offline); the next unlock retries. */
export const SIGN_KEYS_UNAVAILABLE = "sign_keys_unavailable";

/**
 * `VaultError` code: an account-key change with a new signing key can't hand a team over (signing-key rotation design
 * §4.4): this user administers it, and this device holds no trusted list or no current key for it. Nothing was changed.
 */
export const HANDOVER_REFUSED = "handover_refused";

/** HANDOVER_REFUSED, naming the team (`name`: empty when this device can't read it). */
export class HandoverRefusedError extends VaultError {
  constructor(
    readonly teamId: string,
    name: string,
  ) {
    super(
      HANDOVER_REFUSED,
      `You administer ${name ? `the team "${name}"` : "a team"} that isn't open on this device, so your new key can't be handed over there. Nothing was changed. Open the team on this device first, then try again.`,
    );
  }
}

/**
 * Throws SIGN_KEY_MISMATCH when `previous` (what this device last had from the server) held a signing key and
 * `fresh` holds none. The server never removes one: a login answer without it would have this device make a new
 * one, or open without one, and an account-key change then keep the old keypair (security review 2026-12-21).
 */
export function assertSignKeyKept(previous: UserKeysDto | null | undefined, fresh: UserKeysDto | null | undefined): void {
  if (previous?.signPublicKey && fresh && !fresh.signPublicKey) {
    throw new VaultError(SIGN_KEY_MISMATCH, "The server's answer left out your signing key. Don't trust this account's team lists.");
  }
}
/**
 * Throws SIGN_KEY_MISMATCH when `fresh` holds another signing key than `previous` did and `accountKey` doesn't open it: only
 * an account without one takes a key by session alone, so the server swapped it. A device that never had one, or knows
 * this one already, opens the vault without trusting it (`signKeyNotOurs`). A sign-in only refused a missing key (security
 * review 2026-12-26, tenth round).
 */
export async function assertSignKeyOurs(accountKey: Uint8Array, previous: UserKeysDto | null | undefined, fresh: UserKeysDto | null | undefined): Promise<void> {
  if (!previous?.signPublicKey || !fresh?.signPublicKey || previous.signPublicKey === fresh.signPublicKey) return;
  try {
    if (!fresh.signPrivateKeyEnc) throw new Error("no private key");
    const { privateKey } = await openSignKeys(accountKey, { signPublicKey: fresh.signPublicKey, signPrivateKeyEnc: fresh.signPrivateKeyEnc });
    privateKey.fill(0);
  } catch {
    throw new VaultError(SIGN_KEY_MISMATCH, "The server sent a signing key for your account that isn't yours. Don't trust this account's team lists.");
  }
}
/** `VaultError` code: the team was added without an invite accepted on this device (see TeamView.unverified). */
export const TEAM_UNVERIFIED = "team_unverified";
/** `VaultError` code: an invite names one of the user's own personal vaults, which only a hostile server makes up. */
export const INVITE_REFUSED = "invite_refused";
/**
 * `SyncError` code (`spaceListError`): the user's devices wrote different anchors for the same key
 * version of a team, so one of them took a key the other did not.
 */
export const TEAM_ANCHOR_CONFLICT = "team_anchor_conflict";

/**
 * A confirmed team whose key doesn't match the account's anchor (`mismatchedTeams`): what can be shown
 * of it. `name` is the one the key held here still opens (null when this device holds none); `role`
 * and `memberCount` are the server's own (not encrypted), to tell nameless rows apart.
 * `heldKeyMismatch`: this device holds a key for the team (`currentKey`) and the list's anchor is real
 * (not a reset): another of the user's devices trusts a different key. Unless `canCheckAgain`,
 * `resetTeamAnchor` then keeps the key held here and makes it the account's anchor (it takes nothing
 * the server offers); with no key held, the reset takes the next key the server offers on trust. With
 * `canCheckAgain` the reset is refused: check again is the only way out here.
 * `canCheckAgain`: `heldKeyMismatch`, and this device took its key after the anchor was written
 * (`trustedAt` known and at or after the anchor's `at`), so this device is the late one and its key the
 * suspect: `checkTeamAgain` applies. A key held from before the anchor (or of unknown age) is not
 * dropped for it: the anchor itself may be the wrong one, so only the reset is offered.
 */
export type MismatchedTeam = {
  id: string;
  name: string | null;
  role: TeamRole;
  memberCount: number | null;
  canCheckAgain: boolean;
  heldKeyMismatch: boolean;
};

/**
 * A confirmed team whose sealed key doesn't open with this user's key (`teamsThatDontOpen`): the server's own words, as
 * nothing of it can be read. `way`: what the user can do; null when the team's admins couldn't be fetched.
 */
export type TeamThatDoesntOpen = {
  id: string;
  role: TeamRole;
  memberCount: number | null;
  createdAt: string | null;
  way: "delete" | "leave" | null;
};

/** A vault only this user is in, closed because the account's list doesn't know it any more (`ownVaultsToAccept`). */
export type OwnVaultToAccept = { id: string; name: string; createdAt: string | null };

/** A team the user is a confirmed member of, with its space. */
export type TeamView = {
  id: string;
  name: string;
  role: TeamRole;
  rotationPending: boolean;
  keyVersion: number;
  memberCount: number;
  /**
   * Since when the user has this team or vault: an admin can choose the name, not this (`shownName`). For every team as soon
   * as there are two, as no comparison finds each name that only looks the same (security audits 2026-12-28, thirteenth and
   * fourteenth round); for a personal vault, which only the user names, next to one of the same name.
   */
  since?: string;
  /** A member's key in the list was put there by someone who has left since (`membersInDoubt`): shown to admins (`teamWarnings`). */
  keysLeftBehind?: true;
  /** What the team was called before an admin gave it another name, for a week after this device saw that. */
  renamedFrom?: string;
  /**
   * True while the server says this device is outside the team IP allowlist: team requests answer 403 ip_restricted
   * and no new team key is handed out. What this device already holds stays readable.
   */
  ipRestricted: boolean;
  vault: Vault;
  /** Why the last key rotation of this team (or opening or verifying its key) failed; null after a success. */
  lastError: SyncError | null;
  /**
   * True when this device never saw the team as an invite or an accepted (unconfirmed) membership,
   * and did not create it: it showed up already confirmed, which the server alone could arrange.
   * Not a move target until the user says they know it (`acknowledgeTeam`).
   */
  unverified: boolean;
  /**
   * People this admin device removed while only invited that a list it trusts later had as members (eighth review:
   * kept on the device, not only in `lastError`, so a later error or a lock can't hide it). Cleared when this admin
   * confirms or removes them, or `dismissRemovedBack`.
   */
  removedBack: readonly string[];
  /**
   * "personal": a personal vault (created with `createVault`, marked so in the synced space list)
   * that has at most one member; any other team, a "personal" one with more members included, is
   * "team".
   */
  kind: "team" | "personal";
  /**
   * How this device trusts the team's member list (design §5.4): "trusted" (a signed list it verified),
   * "waiting_check" (a key held here stays usable, but nothing new is taken until the user's check with an
   * admin), or "legacy" (no signed list yet, or signed lists are off: the old rules). A team in conflict is
   * closed: see `teamsAwaitingCheck`.
   */
  trustState: TrustState;
  /**
   * "waiting_check": the admin to check with (`checkWithAdmin`), when known: for a member of a team switched
   * over to signed lists (design §5.6.3), the admin who signed its first list. Shown only; the check verifies it.
   */
  checkAdmin?: string;
  /** `checkAdmin`'s email, once the team's admins were fetched (`GET …/admins`, on `sync`). Shown only. */
  checkAdminEmail?: string;
};

/**
 * A confirmed team closed until the user checks with an admin (`teamsAwaitingCheck`), or that can't be verified on
 * this device at all ("unverifiable": there is nobody to check with; nothing to do here).
 */
export type TeamAwaitingCheck = {
  id: string;
  trustState: "waiting_check" | "conflict" | "unverifiable";
  /** The admin to check with (user id), when known. */
  admin?: string;
  /** `admin`'s email, once the team's admins were fetched (on `sync`). Shown only. */
  adminEmail?: string;
  /**
   * Closed at a list in which `handoverAdmin` gave themselves another signing key, and this user is an admin too: instead
   * of the check, `remove` takes them out of the team, which opens it again.
   */
  canRemove?: true;
  /**
   * Whom `canRemove` is about. Not always `admin`: such a list can also say they are no admin any more, and the check is
   * then with somebody else (security review 2026-12-25, eighth round).
   */
  handoverAdmin?: string;
  /** `handoverAdmin`'s email, like `adminEmail`. */
  handoverAdminEmail?: string;
};

type MembersList = Awaited<ReturnType<AccountApi["listMembers"]>>;
type TeamsList = Awaited<ReturnType<AccountApi["listTeams"]>>;

/** Rotation attempts per `rotate()` call: the first one and two retries after a 409. */
const MAX_ROTATE_ATTEMPTS = 5;
/** After this many conflicts in one rotation, the team's writes are held for it: the first is often just a save. */
const HOLD_AFTER_ATTEMPTS = 2;
/** Space list uploads per call: the first one and two retries after a 409. */
const MAX_LIST_ATTEMPTS = 3;

/**
 * Opens the account's signing key from `dto`, or creates and uploads one when it has none. The key is
 * always checked against `encPublicKey`, the X25519 key this device opened (never one the server
 * serves): a mismatch is SIGN_KEY_MISMATCH. When the upload loses to another device (409), the keys
 * are reloaded and the stored one is opened and checked the same way. Other upload failures give `sign: null`.
 *
 * So does a stored key this account's key doesn't open (`notOurs`), unless this device had one of its own before (`had`):
 * someone with a stolen session can store theirs while the account has none, and refusing the whole vault for it locked
 * the owner out for good (security review 2026-12-25, ninth round). Nothing may be trusted because of it: the account signs
 * nothing until `replaceSignKey`, and the stored key never counts as its own (`ownSignPublicKey`).
 */
async function ensureSignKeys(
  api: AccountApi,
  accountKey: Uint8Array,
  userId: string,
  dto: UserKeysDto,
  encPublicKey: Uint8Array,
  reload: (() => Promise<UserKeysDto | null>) | undefined,
  had: boolean,
): Promise<{ dto: UserKeysDto; sign: SignKeys | null; notOurs?: true }> {
  const mismatch = () => new VaultError(SIGN_KEY_MISMATCH, "The signing key on the server isn't yours. Don't trust this account's team lists.");
  const openStored = async (stored: UserKeysDto): Promise<{ dto: UserKeysDto; sign: SignKeys | null; notOurs?: true }> => {
    if (!stored.signPublicKey || !stored.signPrivateKeyEnc || !stored.keySig) throw mismatch();
    let sign: SignKeys;
    try {
      sign = await openSignKeys(accountKey, { signPublicKey: stored.signPublicKey, signPrivateKeyEnc: stored.signPrivateKeyEnc });
    } catch {
      if (had) throw mismatch();
      return { dto: stored, sign: null, notOurs: true };
    }
    if (!verifyEncryptionKey(sign.publicKey, userId, encPublicKey, stored.keySig)) {
      sign.privateKey.fill(0);
      throw mismatch();
    }
    return { dto: stored, sign };
  };
  if (dto.signPublicKey) return openStored(dto);
  const created = await createSignKeys(accountKey);
  const upload = { ...created.upload, keySig: signEncryptionKey(created.keys, userId, encPublicKey) };
  try {
    await api.putSignKey(upload);
    return { dto: { ...dto, ...upload }, sign: created.keys };
  } catch (err) {
    created.keys.privateKey.fill(0);
    // Any other failure (offline, 5xx) must not block unlock: no signing key until a later unlock uploads one.
    if (!(err instanceof ApiError && err.code === "conflict")) return { dto, sign: null };
    // Another device uploaded a signing key first: use that one.
    const theirs = reload ? await reload() : null;
    if (!theirs?.signPublicKey) {
      throw new VaultError(USER_KEYS_CHANGED, "Your account keys changed on another device. Sign in again.");
    }
    return openStored(theirs);
  }
}

/**
 * The admin of a member's check isn't who this account trusted for the team: "not_admin_before" when the last list
 * verified here doesn't hold them as an admin (removed, demoted or never one), "other_admin" when the account checked
 * with someone else before.
 */
/**
 * `admin_unconfirmed`: the admin this account checked with before, but nothing on this device connects the check to the
 * list the account verified last (another list, two histories, or an admin only named by the server): they may have
 * been removed since (security review 2026-12-21, finding 10; login and teams review 4).
 */
/**
 * `never_opened`: this account passed a check with this admin before and no member list followed from it. A server can
 * have kept that confirmation back to use it after a later invite, on the team as it was then; no list tells the two
 * apart (security review 2026-12-23, third round), so the user is asked to compare what they see with the admin.
 */
export type AdminCheckWarning = "not_admin_before" | "other_admin" | "admin_unconfirmed" | "never_opened";

const departureUnconfirmed = () =>
  new VaultError(
    DEPARTURE_UNCONFIRMED,
    "This person was in the team before and is still in its member list. Confirm their removal under Members first (or remove them there), then invite them again.",
  );

/** A member's check with an admin (`checkWithAdmin`). */
export type AdminCheck = CheckSession & { admin: { userId: string; email: string }; warning: AdminCheckWarning | null };

/**
 * The user's account of spaces: the personal vault plus one Vault per confirmed team, the user's
 * keypair, and the team keys (sealed to it). It owns the team lifecycle on this device:
 *
 * - every personal sync carries the team list; teams no longer listed (removed, left, deleted) are
 *   wiped (vault, keys, cached space and sealed keys) before anything else happens, and before any
 *   listener of the account or of a vault hears about that sync;
 * - a new key version is handed to that team's Vault (unlock) once it is verified against the key
 *   chain (TeamSpace: no rollback, no replaced sealed key, the first key on trust), with the older
 *   versions as `previous`, so edits queued and rows cached before a rotation stay readable; the
 *   sealed keys are kept in storage for that (CachedTeams), across reloads; with `signedRosters` on, a
 *   team with signed member lists takes a key only when the list it trusts (rooted on the user's check
 *   with an admin, walked forward one signed list at a time) commits to it, and every change to members or
 *   roles made here is the next signed list (TeamSpace, RosterTrust);
 * - a team that shows up confirmed without this device having seen an invite for it (or created
 *   it) is `unverified` until the user acknowledges it, and is no move target until then;
 * - an unlocked admin rotates a team marked rotation pending (see `rotate`), sealing only to the
 *   keys in the team's roster;
 * - the user's explicit trust decisions (create a team or vault, accept an invite, acknowledge,
 *   leave, delete) go into the space list, encrypted under the account key and synced, so the
 *   user's other devices trust (or drop) the same teams. Automatic changes (an invite seen, an
 *   accepted status, a team missing from one sync) stay on this device.
 *
 * The server only ever receives ciphertext and sealed keys. The account key is held only by the
 * personal Vault and the space list crypto (each its own copy), the private key in memory, both
 * until `lock()`.
 */
export class VaultAccount {
  readonly personal: Vault;
  private readonly api: AccountApi;
  private readonly storage: AccountStorage;
  private readonly userId: string;
  private readonly clock: () => Date;
  private keysDto: UserKeysDto;
  private userKeys: UserKeys | null;
  /** Null while locked, or unlocked without a signing key (its upload failed: SIGN_KEYS_UNAVAILABLE). */
  private sign: SignKeys | null;
  /** The stored signing key isn't this account's (see ensureSignKeys). */
  private foreignSignKey: boolean;
  private readonly reloadUserKeys: (() => Promise<UserKeysDto | null>) | undefined;
  readonly signedRosters: boolean;
  /** AccountOptions.rotateSignKey. */
  readonly rotateSignKey: boolean;
  private readonly spaces = new Map<string, TeamSpace>();
  private view: readonly TeamView[] | null = null;
  private readonly listeners = new Set<() => void>();
  /** Team list changes run one at a time (sync answers, listTeams, create, rotate, leave ...). */
  private serial: Promise<void> = Promise.resolve();
  private closed = false;
  /** Bumped by lock(): work that started before a lock must not hand out keys after it. */
  private lockGen = 0;
  /**
   * Members this device removed, per team, until a rotation without them succeeds (persisted in
   * CachedTeams.removedMembers). They make the team owe a rotation even when the server says none is
   * pending, and are never sealed the new key.
   */
  private readonly removedMembers = new Map<string, Map<string, RemovalMark>>();
  /** While a team list the server just sent is applied (ActivateContext.serverAnswered). */
  private serverAnswered = false;
  /** See CachedTeams.removedUnlisted. */
  private readonly removedUnlisted = new Map<string, Set<string>>();
  /** See CachedTeams.removedBack. */
  private readonly removedBack = new Map<string, Set<string>>();
  /** See TeamSpace.floor (persisted in CachedTeams.versionFloors). */
  private readonly floors = new Map<string, number>();
  /** The rotation running per team: a second trigger joins it instead of rotating twice. */
  private readonly rotating = new Map<string, Promise<void>>();
  /**
   * Teams this user created or accepted an invite to (here, or on another device through the synced
   * space list), or acknowledged (persisted in CachedTeams.known). Any other team is `unverified`.
   */
  private readonly known = new Set<string>();
  /**
   * Teams created, or whose invite was accepted, on this device (persisted in CachedTeams.witnessed): never from the
   * synced list or an acknowledgement. Decides whether this is the account's first device (`onPersonalSync`).
   */
  private readonly witnessed = new Set<string>();
  /**
   * Teams dropped from this device (removed, left, deleted, or just missing from a list), with the
   * highest key version held: persisted as CachedTeams.dropped, they survive the drop. A team that
   * comes back is never taken on trust, not even through an invite: it waits (`rejoinedTeams`) until
   * the user acknowledges it.
   */
  private readonly tombstones = new Map<string, number>();
  /** Names of the personal vaults dropped since the last unlock (`missingVaultName`). Never saved; cleared by `lock()`. */
  private readonly droppedNames = new Map<string, string>();
  /** Teams the space list marks as personal vaults (persisted in CachedTeams.personal). */
  private readonly personalIds = new Set<string>();
  /**
   * Teams this device saw with signed member lists and has since dropped (with the ones it holds: CachedTeams
   * .signedTeams). One that comes back stays on the signed rules, so a server can't get a team back to the old ones by
   * leaving it out of the list once.
   */
  private readonly droppedSigned = new Set<string>();
  /** What was held of dropped teams and vaults (persisted: CachedTeams.droppedCounts), until they are open here again. */
  private readonly droppedCounts = new Map<string, [string, DroppedRow][]>();
  /** Likewise the teams dropped while closed at an admin's hand-over (with the ones held: CachedTeams.handovers). */
  private readonly droppedHandovers = new Map<string, HandoverMark>();
  /**
   * Likewise the teams dropped while closed because another list took the place of a trusted one, and what tells such a
   * list (TeamSpace.fork, .links; with the ones held: CachedTeams.forks, .listLinks). A server that left one out of a
   * single list got it open again on the key of an admin who was removed (security review 2026-12-25, ninth round).
   */
  private readonly droppedForks = new Map<string, ForkMark>();
  private readonly droppedLinks = new Map<string, ListLinks>();
  /** Likewise the last names of dropped teams (with those held: CachedTeams.names), and the notices about them (.renamed). */
  private readonly droppedNamed = new Map<string, NameMark>();
  private readonly droppedRenamed = new Map<string, RenamedMark>();
  /** Spaces that aren't open here with changes the server doesn't have, and how many (unsentOf). */
  private readonly leftBehind = new Map<string, number>();
  /** The warnings about this user's own entry of teams dropped here (TeamSpace.ownEntryError; persisted): one that comes back keeps it. */
  private readonly droppedOwnErrors = new Map<string, OwnEntryError>();
  /** The synced space list; its changes are applied to `known`, `tombstones` and `personalIds`. */
  private readonly lists: SpaceListSync;
  /** The team of each invite `invites()` returned, for `acceptInvite`. */
  private readonly inviteTeams = new Map<string, string>();
  private readonly writeTeamAnchors: boolean;
  /** The anchor conflict error last shown, kept while the conflicting ids stay the same (stable `at`). */
  private conflictError: { ids: string; error: SyncError } | null = null;
  /**
   * Teams reset here with no key kept (`resetTeamAnchor`), each with the anchor the reset replaces: the next
   * key offered is taken on trust, and only then is the new anchor written and uploaded (`finishResets`). A
   * bare reset never goes up. Persisted (CachedTeams.pendingResets).
   */
  private readonly pendingResets = new Map<string, TeamKeyAnchor>();
  /**
   * Missed safety-number checks (admin: per team and member; member: per team): a restarted check asks as many
   * groups. Stored on the device after each miss or pass (CachedTeams.checkLevels, R39); a failed save keeps
   * the level in memory.
   */
  private readonly checkLevels = new CheckLevels(() => this.saveCache().catch(() => undefined));
  /**
   * Admin-side checks passed in this app run (`checkMember`, or `confirm`'s check): `teamId\nuserId` -> the signing
   * key checked. Making someone an admin of a signed team needs one for the key the trusted list holds (R35).
   */
  private readonly checkedMembers = new Map<string, string>();
  /**
   * Members whose new encryption key stopped a key change until an admin checks them (MEMBER_CHECK_NEEDED) or
   * re-confirms them (RECONFIRM_NEEDED), per team, on this device in this app run: offered for a check
   * (`membersAwaitingMyCheck`) with signing-key rotation off; with it on they wait for `reconfirm` (`membersToReconfirm`).
   */
  private readonly keyCheckNeeded = new Map<string, Set<string>>();
  /** Those of keyCheckNeeded whose listed keys someone being removed put there (KeysInDoubtError): checked with `reconfirm`. */
  private readonly keysInDoubt = new Map<string, Set<string>>();
  /** See CachedTeams.keyNotes. */
  private readonly keyNotes = new Map<string, KeyNotes>();
  /** Emails of teams' admins (`GET …/admins`), per team: user id -> email. Memory only, shown only (R38). */
  private readonly adminEmails = new Map<string, ReadonlyMap<string, string>>();

  private constructor(o: AccountOptions & { storage: AccountStorage }, keysDto: UserKeysDto, userKeys: UserKeys, sign: SignKeys | null, foreignSignKey: boolean, personal: Vault) {
    this.api = o.api;
    this.reloadUserKeys = o.reloadUserKeys;
    this.signedRosters = o.signedRosters ?? true;
    this.rotateSignKey = o.rotateSignKey ?? false;
    this.sign = sign;
    this.foreignSignKey = foreignSignKey;
    this.writeTeamAnchors = o.writeTeamAnchors ?? true;
    this.storage = o.storage;
    this.userId = o.userId;
    this.clock = o.now ?? (() => new Date());
    this.keysDto = keysDto;
    this.userKeys = userKeys;
    this.personal = personal;
    this.lists = new SpaceListSync(
      spaceListCrypto(o.accountKey, o.userId, this.signedRosters),
      (prev, next) => this.applySpaceList(prev, next),
      this.clock,
      (since, hidden) => this.forgetTakenOnTrust(since, hidden),
    );
  }

  /**
   * This device took itself for the account's first one at `since`, and the server had hidden something older of `hidden`
   * (SpaceListSync.endSelfVouch). The team keys it took since then rest on what the server chose to show, such as a team from
   * before someone was removed: they go, and those teams wait until this device is confirmed. Teams made here stay, and so do
   * those joined here, unless the account had them before (security audit 2026-12-28, fourteenth round). The time says it for
   * keys taken by an app from before that was noted with the key (fifteenth round: the clock can be put back meanwhile).
   */
  private forgetTakenOnTrust(since: string, hidden: ReadonlySet<string>): void {
    for (const s of this.spaces.values()) {
      if (hidden.has(s.id)) this.witnessed.delete(s.id);
      if (!this.witnessed.has(s.id) && (s.takenOnTrust || (s.trustedAt !== null && s.trustedAt >= since))) s.forgetKeys();
    }
  }

  /**
   * Opens the keypair (creating and uploading one when `userKeys` is null), the personal vault and
   * every team cached on this device. Nothing is synced yet: call `sync()`.
   */
  static async open(opts: AccountOptions): Promise<VaultAccount> {
    const self: { account?: VaultAccount } = {};
    const signer: TeamChangeSigner = (r) => self.account?.signTeamChange(r) ?? Promise.resolve(null);
    const o = {
      ...opts,
      storage: new AccountStorage(opts.storage),
      api: withTeamSignatures(withAccountKeyVersion(opts.api, opts.accountKeyVersion ?? 1, opts.onKeyChanged), signer),
    };
    let dto = o.userKeys;
    let keys: UserKeys;
    if (dto) {
      keys = await openUserKeys(o.accountKey, dto);
    } else {
      const created = await createUserKeys(o.accountKey);
      try {
        await o.api.putUserKeys(created.upload);
        dto = created.upload;
        keys = created.keys;
      } catch (err) {
        created.keys.privateKey.fill(0);
        if (!(err instanceof ApiError && err.code === "conflict")) throw err;
        // Another device uploaded a keypair first: use that one.
        const theirs = o.reloadUserKeys ? await o.reloadUserKeys() : null;
        if (!theirs) {
          throw new VaultError(USER_KEYS_CHANGED, "Your account keys changed on another device. Sign in again.");
        }
        dto = theirs;
        keys = await openUserKeys(o.accountKey, theirs);
      }
    }
    let sign: SignKeys | null;
    let notOurs: true | undefined;
    try {
      ({ dto, sign, notOurs } = await ensureSignKeys(o.api, o.accountKey, o.userId, dto, keys.publicKey, o.reloadUserKeys, false));
    } catch (err) {
      keys.privateKey.fill(0);
      throw err;
    }
    const api: VaultApi = {
      ...spaceApi(o.api, null),
      // The team list rides on the personal sync: applied before the personal Vault sees the answer.
      sync: async (since, epoch) => {
        const res = await o.api.sync(since, epoch);
        if (self.account) await self.account.onPersonalSync(res);
        // The server still takes unsigned team changes from this account. Told right away, not with the next real change: a
        // stolen session could be used until then. When it fails, the next sync says so again.
        if (res.signsTeamChanges === false && self.account?.sign) await o.api.signsTeamChanges?.(signer).catch(() => undefined);
        return res;
      },
    };
    const personal = await Vault.open({
      api,
      storage: o.storage,
      crypto: personalCrypto(o.accountKey),
      spaceId: PERSONAL_SPACE,
      userId: o.userId,
      movedTo: (ids) => (self.account ? self.account.heldInTeams(ids) : Promise.resolve(new Map(ids.map((i) => [i.id, null])))),
      ...(o.now ? { now: o.now } : {}),
    });
    const account = new VaultAccount(o, dto, keys, sign, notOurs === true, personal);
    self.account = account;
    await account.loadCache();
    return account;
  }

  // ---- views ----

  /** Confirmed teams with an open space, oldest first. Stable until the next change. */
  teams(): readonly TeamView[] {
    if (!this.view) {
      const out: TeamView[] = [];
      for (const s of this.spaces.values()) {
        if (!s.vault || !s.confirmed || s.anchorMismatch) continue;
        out.push(
          Object.freeze({
            id: s.id,
            name: s.name,
            role: this.roleOf(s),
            // The server's flag, or a removal this device started that no key change finished yet.
            rotationPending: (s.dto.rotationPending ?? false) || (this.removedMembers.get(s.id)?.size ?? 0) > 0,
            keyVersion: s.version,
            memberCount: s.dto.memberCount ?? 0,
            ipRestricted: s.ipRestricted,
            vault: s.vault,
            // About this user's own keys first: a later error must not hide it.
            lastError: s.ownEntryError ? { code: s.ownEntryError.code, message: s.ownEntryError.message, at: s.ownEntryError.at } : s.lastError ? { ...s.lastError } : this.backError(s.id),
            removedBack: Object.freeze([...(this.removedBack.get(s.id) ?? [])]),
            ...(this.keysLeftBehind(s).length > 0 ? { keysLeftBehind: true as const } : {}),
            ...(s.formerName !== null && (s.dto.memberCount ?? 0) > 1 ? { renamedFrom: s.formerName } : {}),
            unverified: !this.known.has(s.id),
            kind: this.personalIds.has(s.id) && (s.dto.memberCount ?? 0) <= 1 ? "personal" : "team",
            trustState: s.trustState,
            ...(s.trustState === "waiting_check" && s.checkAdmin !== undefined ? { checkAdmin: s.checkAdmin, ...this.emailOf(s.id, s.checkAdmin, "checkAdminEmail") } : {}),
          }),
        );
      }
      this.view = Object.freeze(this.toldApart(out));
    }
    return this.view;
  }

  /** `views` with `since` where it is needed (TeamView.since); two since the same day also get the end of their id. */
  private toldApart(views: readonly TeamView[]): TeamView[] {
    const looks = views.map((t) => (t.kind === "team" ? "team" : `personal ${looksLike(t.name)}`));
    const day = views.map((t) => this.lists.entry(t.id)?.at.slice(0, 10) ?? "");
    const same = (i: number, by: readonly string[]) => views.some((_, j) => j !== i && looks[j] === looks[i] && by[j] === by[i]);
    return views.map((t, i) => {
      if (!same(i, looks)) return t;
      const parts = [day[i]!, ...(day[i] === "" || same(i, day) ? [t.id.slice(-4)] : [])];
      return Object.freeze({ ...t, since: parts.filter((p) => p !== "").join(", ") });
    });
  }

  team(teamId: string): TeamView | undefined {
    return this.teams().find((t) => t.id === teamId);
  }

  /** The personal vaults among `teams()`. */
  personalVaults(): readonly TeamView[] {
    return this.teams().filter((t) => t.kind === "personal");
  }

  /** The real teams among `teams()` (not personal vaults). */
  realTeams(): readonly TeamView[] {
    return this.teams().filter((t) => t.kind === "team");
  }

  /**
   * Why the space list last failed to sync: a list from the server that was refused (it did not
   * decrypt, or is older than one this device accepted; cleared by the next accepted one), or an
   * upload that failed (cleared when one lands). Without either, TEAM_ANCHOR_CONFLICT while a merge on
   * this device found anchors that disagree (kept, across reloads, until that team's anchor changes: a
   * reset or a new anchor). Null when none of these.
   */
  spaceListError(): SyncError | null {
    const err = this.lists.lastError();
    if (err) return err;
    const conflicts = this.lists.anchorConflicts();
    if (conflicts.length === 0) return null;
    const ids = [...conflicts].sort().join(",");
    if (this.conflictError?.ids !== ids) {
      this.conflictError = {
        ids,
        error: {
          code: TEAM_ANCHOR_CONFLICT,
          message: "Your devices trust different keys for a team; check its key before you use it",
          at: this.clock().toISOString(),
        },
      };
    }
    return { ...this.conflictError.error };
  }

  /**
   * Ids of confirmed teams whose key doesn't match the anchor in the space list
   * (TEAM_KEY_ANCHOR_MISMATCH): a first key that was refused, or a key held here that the account no
   * longer trusts (another anchor for it, a reset made after it was taken, or anchors that disagree).
   * They stay closed (no vault, not in `teams()`) until the anchor matches again, or the user resets
   * the team's anchor (`resetTeamAnchor`).
   */
  mismatchedTeams(): string[] {
    return this.mismatched().map((s) => s.id);
  }

  /** `mismatchedTeams` with what can be shown of each (see MismatchedTeam). */
  mismatchedTeamDetails(): MismatchedTeam[] {
    return this.mismatched().map((s) => ({
      id: s.id,
      name: s.currentKey() ? shownName({ name: s.name }) || null : null,
      role: s.dto.role,
      memberCount: s.dto.memberCount ?? null,
      canCheckAgain: this.canCheckAgain(s),
      heldKeyMismatch: this.heldKeyMismatch(s),
    }));
  }

  private mismatched(): TeamSpace[] {
    return [...this.spaces.values()].filter((s) => s.anchorMismatch && s.confirmed);
  }

  /**
   * Ids of teams that were dropped from this device and are listed as confirmed again. Their key is
   * not taken (no vault, no space) until the user acknowledges the team (`acknowledgeTeam`), as a
   * genuine re-invite after a removal looks the same as a server re-adding them.
   */
  rejoinedTeams(): string[] {
    return [...this.spaces.values()].filter((s) => s.rejoin && s.confirmed).map((s) => s.id);
  }

  /**
   * Confirmed teams that are closed until the user checks with an admin (signed lists on, design §5.4–§5.5):
   * "waiting_check" (no key taken yet: no check, or no list that starts from it) and "conflict" (the
   * account's devices saw two histories), with the admin to check with when known. `checkWithAdmin` starts
   * the check. Also closed "unverifiable" teams (R37): the account's own check, or the lists it signed itself,
   * can't be connected to anything this device can open, and there is nobody to check with (never a check with
   * oneself); nothing to start.
   */
  teamsAwaitingCheck(): TeamAwaitingCheck[] {
    const out: TeamAwaitingCheck[] = [];
    for (const s of this.spaces.values()) {
      if (!s.confirmed || s.rejoin) continue;
      const state = s.trustState;
      if (state === "conflict" || ((state === "waiting_check" || state === "unverifiable") && !s.vault)) {
        const removable = s.handover?.replaceable && s.handover.admin !== this.userId && this.adminBeforeHandover(s) ? s.handover.admin : undefined;
        out.push({
          id: s.id,
          trustState: state,
          ...(s.checkAdmin !== undefined ? { admin: s.checkAdmin, ...this.emailOf(s.id, s.checkAdmin, "adminEmail") } : {}),
          ...(removable !== undefined ? { canRemove: true as const, handoverAdmin: removable, ...this.emailOf(s.id, removable, "handoverAdminEmail") } : {}),
        });
      }
    }
    return out;
  }

  /**
   * Teams of this user that are closed on this device (so not in `teams()`) while their list says something wrong about
   * the user's own keys: a new device takes no key then, and showed nothing of the team at all (security review
   * 2026-12-26, eleventh round). Their names aren't known here.
   */
  closedWarnings(): { id: string; message: string }[] {
    return [...this.spaces.values()].flatMap((s) => (s.confirmed && !s.vault && s.ownEntryError ? [{ id: s.id, message: s.ownEntryError.message }] : []));
  }

  /**
   * Members whose listed keys someone being removed put there, which stopped the removal here (KeysInDoubtError), or someone
   * who is gone already (`keysLeftBehind`): among `membersToReconfirm`. The member shows their code with
   * `showCodeForReconfirm`, though nothing waits on their side.
   */
  membersInDoubt(teamId: string): string[] {
    const s = this.spaces.get(teamId);
    return [...new Set([...(this.keysInDoubt.get(teamId) ?? []), ...(s ? this.keysLeftBehind(s) : [])])].sort();
  }

  /**
   * Members of the list trusted here whose key in it was put there by someone who isn't in the team any more, as this admin's
   * device noted, and whom this admin didn't check since: whoever removed that person may not have been told, and then every
   * team key still goes to those keys (security audit 2026-12-28, thirteenth round).
   */
  private keysLeftBehind(s: TeamSpace): string[] {
    const list = s.roster?.current();
    const notes = this.keyNotes.get(s.id);
    if (!list || !notes || !this.rotateSignKey || !this.signedTeam(s) || this.roleOf(s) !== "admin") return [];
    const here = new Set(list.body.members.map((m) => m.userId.toLowerCase()));
    return list.body.members.flatMap((m) => {
      const note = notes.members.get(m.userId.toLowerCase());
      const sign = canonicalKey(m.signPublicKey);
      const checked = m.userId === this.userId || this.checkedMembers.get(`${s.id}\n${m.userId}`) === sign;
      return !checked && note?.sign === sign && note.by.some((u) => !here.has(u)) ? [m.userId] : [];
    });
  }

  /** Whether this user is an admin in the list trusted here, for a team closed at an admin's hand-over after it. */
  private adminBeforeHandover(s: TeamSpace): boolean {
    return s.roster?.current()?.body.members.find((m) => m.userId === this.userId)?.role === "admin";
  }

  /**
   * The role this device acts on: for a signed team (signed lists on), the trusted list's, and "member" while
   * it has none; else the server's.
   */
  private roleOf(s: TeamSpace): TeamRole {
    if (!this.signedTeam(s)) return s.dto.role;
    const list = s.trustState === "trusted" ? s.roster?.current() : null;
    return list?.body.members.find((m) => m.userId === this.userId)?.role ?? "member";
  }

  /** `{ [field]: email }` of admin `userId` of the team, when fetched; else nothing. */
  private emailOf<K extends string>(teamId: string, userId: string, field: K): { [P in K]?: string } {
    const email = this.adminEmails.get(teamId)?.get(userId);
    return (email !== undefined ? { [field]: email } : {}) as { [P in K]?: string };
  }

  /**
   * Fetches the admins of teams waiting for a check (or in conflict) whose check admin's email isn't known yet,
   * so the apps can name them (R38). Failures are ignored (tried again on the next sync).
   */
  private async fetchAdminEmails(): Promise<void> {
    if (!this.signedRosters) return;
    let changed = false;
    for (const s of [...this.spaces.values()]) {
      if (!s.confirmed || s.checkAdmin === undefined || this.adminEmails.get(s.id)?.has(s.checkAdmin)) continue;
      if (s.trustState !== "waiting_check" && s.trustState !== "conflict") continue;
      try {
        const { admins } = await this.api.teamAdmins(s.id);
        this.adminEmails.set(s.id, new Map(admins.map((a) => [a.userId, a.email] as const)));
        changed = true;
      } catch (err) {
        if (err instanceof ApiError && err.code === "unauthorized") throw err;
      }
    }
    if (changed) this.emit();
  }

  /**
   * Members of a signed team's trusted list (not this user) whose check admin is this user (R38): the one who
   * signed the first list holding them, as their own device works it out (`seq 1` for the members of a team
   * switched over, else the admin who confirmed them). The admin offers "Check with" only to them. When that one is no
   * admin any more, it is whoever signed the newest list (the rule of `TeamSpace.checkPartner`). Empty for a
   * team without a trusted list here, or when this user isn't an admin in it; shown only (the check itself is
   * `checkMember`). Also those whose new encryption key stopped this device's key change until it checks them
   * (MEMBER_CHECK_NEEDED), whoever their check admin is; not with signing-key rotation on, where a stopped key change
   * waits for `reconfirm` instead (`membersToReconfirm` lists them). Sorted by user id.
   */
  async membersAwaitingMyCheck(teamId: string): Promise<string[]> {
    const s = this.spaces.get(teamId);
    const ctx = this.activateContext();
    if (!s || !ctx || !this.signedTeam(s) || s.trustState !== "trusted") return [];
    const list = s.roster?.current();
    if (!list || list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") return [];
    const rosters = (await this.api.teamRosters(teamId, 0)).rosters;
    const firsts = await s.firstSigners(ctx, rosters);
    // With signing-key rotation on, `checkMember` can't end a stopped key change: those members go to `reconfirm`.
    const needed = this.rotateSignKey ? undefined : this.keyCheckNeeded.get(teamId);
    const again = await this.recheckAfterHandover(s, ctx, list, rosters);
    const admins = new Set(list.body.members.filter((m) => m.role === "admin").map((m) => m.userId));
    const noOther = (first: string | undefined) => list.body.signer === this.userId && first !== undefined && !admins.has(first);
    return list.body.members
      .map((m) => m.userId)
      .filter((u) => u !== this.userId && (firsts.get(u) === this.userId || noOther(firsts.get(u)) || !!needed?.has(u) || again.has(u)))
      .sort();
  }

  /**
   * With signing-key rotation on, the members of a signed team who have to check with this admin again after the
   * admin's hand-over (design §4.4, §4.5 "Members need to check with you again"): everyone in the trusted list who was
   * in the list just before this user's newest own hand-over, whoever let them in (`membersAwaitingMyCheck` offers them
   * the check). Whether a member checked on their own device can't be known here (their check is kept only in their
   * own space list): a member leaves this list once this admin's side of the check with them passed on this device in
   * this app run (`checkMember`), and is listed again after a restart; checking again is harmless. Empty unless this
   * user is an admin in the trusted list, and while signing-key rotation is off. Sorted by user id.
   */
  async membersToRecheckAfterHandover(teamId: string): Promise<string[]> {
    const s = this.spaces.get(teamId);
    const ctx = this.activateContext();
    if (!this.rotateSignKey || !s || !ctx || !this.signedTeam(s) || s.trustState !== "trusted") return [];
    const list = s.roster?.current();
    if (!list || list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") return [];
    return [...(await this.recheckAfterHandover(s, ctx, list, (await this.api.teamRosters(teamId, 0)).rosters))].sort();
  }

  /** `membersToRecheckAfterHandover` for the trusted `list` and the team's `rosters` (empty with the flag off). */
  private async recheckAfterHandover(s: TeamSpace, ctx: ActivateContext, list: SignedRoster, rosters: readonly RosterListDto[]): Promise<Set<string>> {
    if (!this.rotateSignKey) return new Set();
    const before = await s.beforeOwnHandover(ctx, rosters, this.userId);
    const out = new Set<string>();
    for (const m of list.body.members) {
      if (m.userId === this.userId || !before.has(m.userId)) continue;
      // This admin's side of the check with them passed here on the key the list holds.
      if (this.checkedMembers.get(`${s.id}\n${m.userId}`) === m.signPublicKey) continue;
      out.add(m.userId);
    }
    return out;
  }

  /**
   * The roles in the member list this device trusts for a signed team (signed lists on): user id -> role. Null for
   * a team without one here (legacy, or not trusted yet), where the server's roles are all there is. The server's
   * roles may differ: after the switch-over its admins are members in the list until checked (design §5.6.2).
   */
  listedRoles(teamId: string): ReadonlyMap<string, TeamRole> | null {
    const s = this.spaces.get(teamId);
    if (!s || !this.signedTeam(s)) return null;
    const list = s.trustState === "trusted" ? s.roster?.current() : null;
    return list ? new Map(list.body.members.map((m) => [m.userId, m.role] as const)) : null;
  }

  /** Signed lists on and a team with signed lists (`TeamSpace.isSigned`): every change to it is signed. */
  private signedTeam(s: TeamSpace): boolean {
    return this.signedRosters && s.isSigned(this.teamTrust(s.id));
  }

  /** Ids of teams this user accepted an invite to that no admin confirmed yet (their names are unknown). */
  waitingTeams(): string[] {
    return [...this.spaces.values()].filter((s) => !s.confirmed).map((s) => s.id);
  }

  /**
   * The keypair upload in use (public key and the account-key-encrypted private key, no secret):
   * the one passed in, or the one created on open. Cache it to open the account offline later.
   */
  userKeysDto(): UserKeysDto {
    return { ...this.keysDto };
  }

  /** What this device holds of the personal vault, for `rotateAccountKey` to check the server's copy against. */
  heldForRotation(): HeldVault {
    return {
      rows: this.personal.heldRows(),
      spaceListVersion: this.lists.acceptedVersion(),
      teamKeys: [...this.spaces.values()].flatMap((s) => s.cachedKeys()),
      droppedTeams: [...this.tombstones].map(([teamId, keyVersion]) => ({ teamId, keyVersion })),
      unconfirmed: this.lists.unvouched(),
    };
  }

  /** Called when the team list or a team's state changes (not for changes inside a vault). */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** The fingerprint of this user's public key, to compare with what an admin sees (works locked). */
  myFingerprint(): Promise<string> {
    return fingerprint(fromB64url(this.keysDto.publicKey));
  }

  // ---- sync ----

  /**
   * Syncs the personal vault (which applies the team list: removals first, then new keys), then every
   * team vault, then rotates each team this user administers that is rotation pending (unlocked
   * only). Failures are recorded in the vaults' and teams' status; `unauthorized` is rethrown.
   */
  async sync(): Promise<void> {
    await this.personal.sync();
    await Promise.all([...this.spaces.values()].map((s) => s.vault?.sync()));
    // A key taken in this sync is anchored before the list goes up (a reset made here waits for it).
    if (this.writeTeamAnchors || this.pendingResets.size > 0) {
      await this.exclusive(async () => {
        if (await this.writeAnchors()) await this.saveCache();
      });
    }
    // A space list that could not go up before (or was refused from the server) goes up now.
    await this.uploadSpaceList();
    await this.fetchAdminEmails();
    if (this.userKeys) {
      for (const s of [...this.spaces.values()]) {
        if (this.owesRotation(s)) await this.rotate(s.id);
      }
    }
    await this.backfillAnchors();
  }

  /**
   * Anchors every team the space list holds as `known` without a real anchor, whose current key this
   * device has open and trusts: `anchor(current key, current version)`, at now (over a reset: at
   * `max(now, reset.at + 1ms)`, strictly after it, since a reset wins a merge at or after a real anchor's
   * `at`, even when this device's clock is behind). Over a reset only with
   * a key this device took after it (`trustedAt`): a key held from before is no longer trusted (the
   * team is mismatched here). Never for a mismatched team. The entry's own `at` and `state` stay as
   * they are (`setAnchor`). First, whatever the option, the anchors of resets made here that have their
   * key now (`finishResets`). Returns whether anything changed. Runs inside `exclusive`; apart from the
   * resets, a no-op unless `writeTeamAnchors`.
   */
  private async writeAnchors(): Promise<boolean> {
    let changed = await this.finishResets();
    if (!this.writeTeamAnchors || !this.userKeys) return changed;
    for (const s of this.spaces.values()) {
      if (this.pendingResets.has(s.id)) continue;
      const entry = this.lists.entry(s.id);
      const anchor = entry?.anchor;
      if (entry?.state !== "known" || (anchor && !("reset" in anchor))) continue;
      if (anchor && !(s.trustedAt !== null && s.trustedAt >= anchor.at)) continue;
      if (!s.confirmed || s.rejoin || s.anchorMismatch) continue;
      const current = s.currentKey();
      if (!current) continue;
      const h = await teamKeyAnchor(current.key, current.ref);
      const before = this.lists.entry(s.id)?.anchor;
      // Over a reset the anchor must be written strictly after it (a reset wins a merge at or after a real
      // anchor's `at`), even when this device's clock is behind the reset's.
      const at = before && "reset" in before ? this.nowAfter(before.at) : this.clock().toISOString();
      this.lists.setAnchor(s.id, { v: current.ref.keyVersion, h, at });
      if (this.lists.entry(s.id)?.anchor !== before) changed = true;
    }
    return changed;
  }

  /** `writeAnchors`, then one upload when it changed anything. */
  private async backfillAnchors(): Promise<void> {
    if (!this.writeTeamAnchors && this.pendingResets.size === 0) return;
    const changed = await this.exclusive(async () => {
      const c = await this.writeAnchors();
      if (c) await this.saveCache();
      return c;
    });
    if (changed) await this.uploadSpaceList();
  }

  /**
   * The space list first (so the team list is judged by the trust it carries), then the team list.
   * An answer with neither (absent fields) changes nothing; team lists without the space list are reported.
   */
  private onPersonalSync(res: PersonalSyncResponse): Promise<void> {
    const { teams, spaceList } = res;
    return this.exclusive(async () => {
      if (spaceList !== undefined) {
        // Every confirmed team listed was seen made or joined here: with no list on the server, the account's first
        // device (fresh-device rollback design). Only `witnessed` counts, never `known` (an invite only seen is in it).
        const witnessedAll = !!teams && teams.every((t) => t.status !== "confirmed" || this.witnessed.has(t.id));
        await this.lists.receive(
          spaceList,
          { known: this.known, dropped: this.tombstones, personal: this.personalIds },
          { witnessedAll, earlier: (before) => this.api.spaceLists(before) },
        );
      } else if (teams) {
        // Every server has the space list. One that leaves it out could be hiding what it says about these teams, so
        // no first key is taken on that (security review 2026-12-21, finding 2).
        this.lists.missing();
      }
      if (teams) await this.applyTeams(teams);
      else if (spaceList !== undefined) this.emit();
    });
  }

  /**
   * A space list taken from the server (or merged with it): `known` entries are trusted, `dropped`
   * ones are dropped from this device (tombstoned). A team this device dropped stays dropped until
   * the user acknowledges it: here, or on another device, which shows as its entry going from
   * dropped to known with a later `at`. Runs inside `exclusive`; does not tell listeners.
   */
  private async applySpaceList(prev: SpaceList, next: SpaceList): Promise<void> {
    for (const [id, e] of Object.entries(next.entries)) {
      if (e.state === "known") {
        if (this.tombstones.has(id)) {
          // Only a later acknowledgement (after the drop) brings it back, never a stale entry.
          const was = prev.entries[id];
          if (was?.state !== "dropped" || !(e.at > was.at)) continue;
          this.keepFloor(id);
          this.tombstones.delete(id);
          const s = this.spaces.get(id);
          if (s?.rejoin) {
            s.rejoin = false;
            s.offer(s.dto, this.clock().toISOString());
            await this.activate(s);
          }
        }
        this.known.add(id);
        if (e.kind === "personal") this.personalIds.add(id);
        else this.personalIds.delete(id);
      } else {
        this.known.delete(id);
        this.personalIds.delete(id);
        const s = this.spaces.get(id);
        if (s && !s.rejoin) await this.dropTeam(id);
        this.tombstones.set(id, Math.max(this.tombstones.get(id) ?? 0, e.highestVersion ?? 0));
      }
    }
    // The keys held (and first keys waiting for the list) are checked against the anchors it holds now.
    for (const s of this.spaces.values()) await this.activate(s);
    await this.saveCache();
    // Listeners hear of it from the caller, once the team list is applied too (removals first).
    this.view = null;
  }

  /**
   * Uploads the space list when it has changes the server lacks: a 409 merges the server's list in
   * and retries, 3 attempts in all; failures are recorded (`spaceListError`) and the list stays
   * pending for the next `sync()`. `unauthorized` is rethrown.
   */
  private async uploadSpaceList(): Promise<void> {
    if (!this.lists.canUpload()) return;
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.exclusive(async () => {
        const o = await this.lists.uploadOnce((b) => this.api.putSpaceList(b));
        await this.saveCache();
        return o;
      });
      if (outcome !== "retry") break;
      if (attempt >= MAX_LIST_ATTEMPTS) {
        this.lists.giveUp();
        break;
      }
    }
    this.emit();
  }

  /** Runs team list changes one at a time. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.serial.then(fn);
    this.serial = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * The server's current team list: wipes teams no longer listed (or no longer confirmed) first,
   * offers each entry to its team (a new key is only taken once verified, see TeamSpace), hands
   * each team vault its current key, then tells listeners.
   */
  private async applyTeams(list: TeamDto[]): Promise<void> {
    const listed = new Map(list.map((d) => [d.id, d]));
    for (const [id, s] of [...this.spaces]) {
      const d = listed.get(id);
      if (!d || (d.status !== "confirmed" && (s.vault || s.sealed.size > 0))) await this.dropTeam(id);
    }
    this.serverAnswered = true;
    try {
      await this.applyListed(list);
    } finally {
      this.serverAnswered = false;
    }
  }

  private async applyListed(list: TeamDto[]): Promise<void> {
    const at = this.clock().toISOString();
    for (const d of list) {
      let s = this.spaces.get(d.id);
      if (!s) {
        this.spaces.set(d.id, (s = new TeamSpace(d, new Map(), this.floors.get(d.id) ?? 0)));
        s.rejoin = this.tombstones.has(d.id);
        s.seenSigned = this.droppedSigned.has(d.id);
        s.handover = this.droppedHandovers.get(d.id) ?? null;
        this.droppedHandovers.delete(d.id);
        s.fork = this.droppedForks.get(d.id) ?? null;
        this.droppedForks.delete(d.id);
        s.links = this.droppedLinks.get(d.id) ?? null;
        this.droppedLinks.delete(d.id);
        s.named = this.droppedNamed.get(d.id) ?? null;
        this.droppedNamed.delete(d.id);
        s.renamed = this.droppedRenamed.get(d.id) ?? null;
        this.droppedRenamed.delete(d.id);
        s.ownEntryError = this.droppedOwnErrors.get(d.id) ?? null;
        this.droppedOwnErrors.delete(d.id);
      }
      // A status the server lists ("accepted", or an invite) never makes a team known: the server
      // could list a team it made itself. Only this user's own actions do (accepting here, the synced
      // space list, creating, acknowledging).
      s.offer(d, at);
    }
    await this.saveCache();
    for (const s of this.spaces.values()) await this.activate(s);
    // Activation may have taken a verified new key.
    await this.saveCache();
    this.emit();
  }

  /** Drops a team from the list (saved, sealed keys included), then wipes it from the device. */
  private async dropTeam(teamId: string, byUser = false): Promise<void> {
    const s = this.spaces.get(teamId);
    if (s) await this.keepCounts(s);
    if (s?.seenSigned) this.droppedSigned.add(teamId);
    if (s?.handover) this.droppedHandovers.set(teamId, s.handover);
    if (s?.fork) this.droppedForks.set(teamId, s.fork);
    if (s?.links) this.droppedLinks.set(teamId, s.links);
    if (s?.named) this.droppedNamed.set(teamId, s.named);
    if (s?.renamed) this.droppedRenamed.set(teamId, s.renamed);
    if (s?.ownEntryError) this.droppedOwnErrors.set(teamId, s.ownEntryError);
    if (s?.name && this.userKeys && this.personalIds.has(teamId)) this.droppedNames.set(teamId, s.name);
    this.spaces.delete(teamId);
    this.known.delete(teamId);
    this.pendingResets.delete(teamId);
    // removedMembers stays: a team the server leaves out of one list and lists again still owes the key change.
    this.tombstones.set(teamId, Math.max(this.tombstones.get(teamId) ?? 0, s?.highestVersion() ?? 0));
    this.view = null;
    await this.saveCache();
    const kept = byUser ? null : await this.unsentOf(teamId, s?.vault);
    if (s) await s.wipe(this.storage, this.userId, kept);
    else if (!kept) await this.storage.removeSpace(this.userId, teamId);
    if (kept) this.leftBehind.set(teamId, kept.pending.length + kept.rejected.length);
    else this.leftBehind.delete(teamId);
    this.tellLeftBehind();
  }

  /**
   * What a space holds here that the server doesn't have, as a slot with nothing else; null when there is none. A server can
   * leave a team out of one list, and an admin can take a suspension back: those changes went without a word (security audit
   * 2026-12-28, thirteenth round). Its vault takes them up again when the team is back.
   */
  private async unsentOf(spaceId: string, open?: Vault | null): Promise<CachedVault | null> {
    // An open vault may still be saving its newest one.
    const slot = open ? open.unsent() : await this.storage.load(this.userId, spaceId).catch(() => null);
    if (!slot || (!open && (slot as CachedVault).userId !== this.userId)) return null;
    const { pending, rejected = [] } = slot;
    return pending.length + rejected.length === 0 ? null : { userId: this.userId, spaceId, revision: 0, folders: [], items: [], pending, rejected };
  }

  private tellLeftBehind(): void {
    const n = [...this.leftBehind.values()].reduce((sum, x) => sum + x, 0);
    const what = n === 1 ? "1 change was" : `${n} changes were`;
    const [stay, go] = n === 1 ? ["It stays", "it"] : ["They stay", "them"];
    this.personal.setAccountNotice(
      n === 0 ? null : {
        code: "left_behind",
        message: `${what} never saved in a team or vault you can't open now. ${stay} on this device until you can. Signing out deletes ${go}.`,
        at: this.clock().toISOString(),
      },
    );
  }

  /**
   * Before a team or vault goes from this device: the save counts of its rows stay. A server can leave it out of one list
   * and serve older saves in it once the user took it back, with nothing left here to compare them with (security review
   * 2026-12-23). Rows whose count can't be read now (locked) stay as ciphertext only of the user's own vaults.
   */
  private async keepCounts(s: TeamSpace): Promise<void> {
    const own = this.personalIds.has(s.id) || this.lists.entry(s.id)?.kind === "personal";
    const rows = new Map(this.droppedCounts.get(s.id) ?? []);
    const add = (k: string, d: DroppedRow) => rows.set(k, mergeDropped(rows.get(k), d));
    if (s.vault) for (const [k, d] of await s.vault.heldCounts()) add(k, d);
    else {
      const slot = await this.storage.load(this.userId, s.id).catch(() => null);
      for (const [k, d] of slot?.dropped ?? []) add(k, d);
      for (const [k, d] of slot?.discarded ?? []) add(DISCARDED_PREFIX + k, d);
      for (const i of slot?.items ?? []) add("i:" + i.id, { row: i });
      for (const f of slot?.folders ?? []) add("f:" + f.id, { row: f });
    }
    const kept = [...rows].flatMap(([k, d]): [string, DroppedRow][] => (own ? [[k, d]] : d.count !== undefined ? [[k, { count: d.count }]] : []));
    if (kept.length > 0) this.droppedCounts.set(s.id, kept);
  }

  private async activate(s: TeamSpace): Promise<void> {
    const ctx = this.activateContext();
    const own = s.ownEntryError;
    if (ctx) await s.activate(ctx);
    if (s.vault && this.leftBehind.delete(s.id)) this.tellLeftBehind();
    this.view = null;
    // Saved at once: a restart right after must not lose it.
    if (s.ownEntryError !== own) await this.saveCache();
  }

  private activateContext(): ActivateContext | null {
    const me = this.userKeys;
    if (!me) return null;
    const gen = this.lockGen;
    return {
      me,
      userId: this.userId,
      api: this.api,
      storage: this.storage,
      clock: this.clock,
      keyLinks: async (teamId, since) => (await this.api.teamKeyLinks(teamId, since)).links,
      serverAnswered: this.serverAnswered,
      stillUnlocked: () => this.lockGen === gen && this.userKeys === me,
      // A team reset here waits for its next key to take on trust: the anchor it replaced doesn't apply
      // until that key is anchored (a different real anchor that arrived since does).
      anchor: (id) => (this.pendingResetApplies(id) ? undefined : this.lists.entry(id)?.anchor),
      listKnown: () => this.lists.received(),
      // A fresh device takes no first team key until another device (or the user) vouched for its view.
      unvouched: () => this.lists.unvouched(),
      selfVouched: () => this.lists.selfVouched(),
      vaultRekey: (id) => this.lists.vaultRekey(id),
      removing: (id, u) => this.removedMembers.get(id)?.has(u.toLowerCase()) ?? false,
      droppedCounts: (id) => this.droppedCounts.get(id),
      countsTaken: (id) => void this.droppedCounts.delete(id),
      anchorConflict: (id) => this.lists.anchorConflicts().includes(id),
      ...(this.signedRosters
        ? {
            signed: {
              me: { userId: this.userId, publicKey: this.keysDto.publicKey, signPublicKey: this.ownSignPublicKey() },
              rosters: async (id: string, since: number) => (await this.api.teamRosters(id, since)).rosters,
              trust: (id: string) => this.teamTrust(id),
              listFloor: (id: string) => this.lists.teamListFloor(id),
              invited: (id: string) => this.lists.invited(id),
              conflict: (id: string) => this.lists.trustConflicts().includes(id),
              noteConflict: (id: string) => this.lists.noteTrustConflict(id),
              clearConflict: (id: string) => this.lists.clearTrustConflict(id),
              walked: (id: string, since: (seq: number) => Promise<SignedRoster[]>) => this.noteTaken(id, since),
              verified: (id: string, roster: SignedRoster) => this.recordVerified(id, roster),
              // Rooted on a list this account signed itself, with no check stored (R37): the trust it gives.
              selfRooted: (id: string, trust: TeamTrust) => !this.lists.entry(id)?.trust && this.lists.setTrust(id, trust),
              ...(this.ownFormer ? { ownFormer: this.ownFormer } : {}),
              replacedSignKeys: () => this.lists.formerSignKeys(),
              versionAtKeyChange: (id: string) => this.lists.teamRekey(id),
              keyKnown: (id: string) => this.lists.teamKeyKnown(id),
              noteKeyKnown: (id: string, version: number) => void this.lists.addTeamKeyKnown(id, version),
            },
          }
        : {}),
    };
  }

  /** The signing keys this account replaced (the space list's former keys); null while signing-key rotation is off. */
  private get ownFormer(): (() => ReadonlySet<string>) | null {
    return this.rotateSignKey ? () => this.lists.formerSignKeys() : null;
  }

  /** The account's check for a team (the space list's `trust`, team entries only). */
  private teamTrust(id: string): TeamTrust | undefined {
    const e = this.lists.entry(id);
    return e?.kind === "team" ? e.trust : undefined;
  }

  private keyNotesOf(teamId: string): KeyNotes {
    const notes = this.keyNotes.get(teamId) ?? { members: new Map() };
    this.keyNotes.set(teamId, notes);
    return notes;
  }

  /**
   * Notes whose keys were replaced in the lists this device took since the one its notes go up to (`noteKeys`), and saves
   * that at once: also while the team waits for a check, as the app may be closed before it. `since` gives the lists from
   * that number to the current one, for when those just taken don't follow from it (the app was closed meanwhile).
   */
  private async noteTaken(id: string, since?: (seq: number) => Promise<SignedRoster[]>): Promise<void> {
    const roster = this.spaces.get(id)?.roster;
    const cur = roster?.current();
    if (!roster || !cur) return;
    const notes = this.keyNotesOf(id);
    const last = notes.last;
    let steps = roster.lastTaken().length > 0 ? roster.lastTaken() : [cur];
    if (last && since && steps[0]!.body.prevHash !== last.h) {
      const known = await Promise.all(steps.map((l) => rosterHash(l)));
      if (!known.includes(last.h)) steps = await since(last.seq);
    }
    if (await noteKeys(notes, steps)) await this.saveCache();
  }

  /**
   * Members of the team's trusted `list` whose signing key there was put in the place of another one by someone of
   * `removed`, or someone who isn't in the team any more (themselves, or under a name whose keys they had put there), and
   * which this admin didn't check since. From what
   * this device saw happen, else from the lists before this one as the server still has them. A server that leaves those out
   * to a device that wasn't there can keep it hidden.
   */
  private async keysPutBy(s: TeamSpace, list: SignedRoster, removed: ReadonlySet<string>): Promise<ReadonlySet<string>> {
    const seen = this.keyNotesOf(s.id);
    const members = list.body.members
      .map((m) => ({ id: m.userId.toLowerCase(), userId: m.userId, sign: canonicalKey(m.signPublicKey) }))
      .filter((m) => m.id !== this.userId.toLowerCase() && !removed.has(m.id) && this.checkedMembers.get(`${s.id}\n${m.userId}`) !== m.sign);
    const before: KeyNotes = { members: new Map() };
    const ctx = this.activateContext();
    if (ctx && members.some((m) => seen.members.get(m.id)?.sign !== m.sign)) {
      const lists = await this.api.teamRosters(s.id, 0).then(
        (r) => r.rosters,
        (e: unknown) => {
          if (e instanceof ApiError && e.code === "unauthorized") throw e;
          return [];
        },
      );
      await noteKeys(before, await s.listsBefore(ctx, lists));
    }
    const here = new Set(list.body.members.map((m) => m.userId.toLowerCase()));
    const gone = (u: string) => removed.has(u) || !here.has(u);
    const noteOf = (m: { id: string; sign: string | null }) => [seen, before].map((n) => n.members.get(m.id)).find((n) => n?.sign === m.sign);
    return new Set(members.filter((m) => noteOf(m)?.by.some(gone)).map((m) => m.id));
  }

  /**
   * A list this device now trusts for the team, recorded in the space list as `trust.s`/`h` (design §5.5),
   * when it is newer than the one recorded and rests on the same check (its `at` stays: the check's time).
   */
  private async recordVerified(id: string, roster: SignedRoster): Promise<void> {
    await this.noteTaken(id);
    await this.removalsDone(id, roster);
    await this.owedIfListed(id, roster);
    const t = this.teamTrust(id);
    if (!t || !this.spaces.get(id)?.roster?.rootedOn(t)) return;
    if (t.s !== undefined && roster.body.seq <= t.s) return;
    this.lists.setTrust(id, { ...t, s: roster.body.seq, h: await rosterHash(roster) });
  }

  // ---- rotation ----

  /**
   * Re-keys a team this user administers that is rotation pending (see rotateOnce): syncs it,
   * re-encrypts the server's rows (trash included) under a fresh key sealed to every confirmed
   * member, adds the pending removals to the notes with every live item id, and posts it built on
   * the synced revision. A `409` (the team changed meanwhile) resyncs and retries, 5 attempts in
   * all; then it records a SyncError (`lastError`) and leaves the team pending for the next sync.
   * Other failures are recorded the same way; `unauthorized` is rethrown. Needs the account unlocked.
   */
  rotate(teamId: string): Promise<void> {
    this.requireUnlocked();
    const running = this.rotating.get(teamId);
    if (running) return running;
    return this.track(teamId, this.rotateNow(teamId)).then(() => undefined);
  }

  /** Keeps `run` as the team's running rotation until it settles (a second trigger joins it, failures included). */
  private track<T>(teamId: string, run: Promise<T>): Promise<T> {
    const joined = run.then(() => undefined);
    this.rotating.set(teamId, joined);
    void joined
      .catch(() => undefined)
      .finally(() => {
        if (this.rotating.get(teamId) === joined) this.rotating.delete(teamId);
      });
    return run;
  }

  /**
   * One rotation, up to MAX_ROTATE_ATTEMPTS: the error it ended on (also in `lastError`), or null once done (or
   * nothing owed). With `removing` (signed lists on) it rotates whatever is owed and removes those members in
   * the same request.
   */
  private async rotateNow(teamId: string, removing?: ReadonlySet<string>, labels?: ReadonlyMap<string, string>): Promise<SyncError | null> {
    for (let attempt = 1; ; attempt++) {
      const s = this.spaces.get(teamId);
      if (removing) {
        if (s && this.roleOf(s) !== "admin") {
          return { code: ROSTER_INVALID, message: "You're not an admin in this team's member list", at: this.clock().toISOString() };
        }
        if (!this.canRotate(s)) return { code: "not_found", message: "No such team", at: this.clock().toISOString() };
      } else if (!this.owesRotation(s)) return null;
      // Removals this device still remembers go along with a new one: a server that quietly gave one of them access
      // back doesn't get them the new key because someone else is being removed now.
      const removed = new Set([...(removing ?? []), ...(this.removedMembers.get(teamId)?.keys() ?? [])]);
      let outcome: RotateOutcome;
      const ready = this.unlockedSince();
      const { forgets } = s;
      try {
        const teamKey = s.currentKey();
        const personal = this.isPersonal(teamId);
        const list = teamKey && !personal ? this.signedList(s, teamKey.ref) : null;
        // A signed removal this device started and no key change finished yet: removed with this one, whatever the
        // server says is pending (it could have given them access back quietly).
        const signedRemoving = removing || (list && removed.size > 0) ? removed : undefined;
        // At every key change, not only a removal by this device: whoever put them there may be gone already.
        const inDoubt = list && (signedRemoving || this.rotateSignKey) ? await this.keysPutBy(s, list, removed) : undefined;
        outcome = await rotateOnce({
          api: this.api,
          userId: this.userId,
          selfPublicKey: this.keysDto.publicKey,
          teamId,
          vault: s.vault,
          dto: s.dto,
          teamKey: teamKey?.key,
          removed: removing ? new Set() : removed,
          ...(list
            ? {
                signed: {
                  roster: list,
                  signer: { userId: this.userId, keys: this.signKeys() },
                  removeUserIds: [...(signedRemoving ?? [])],
                  ...(s.ownListBroken ? { replaceOwn: true as const } : {}),
                  now: this.clock,
                  ...(labels ? { labels } : {}),
                  signKeyChecked: (entry: RosterMember) => this.signKeyChecked(teamId, list, teamKey!.key, entry),
                  rotateSignKey: this.rotateSignKey,
                  ...(inDoubt ? { inDoubt } : {}),
                },
              }
            : {}),
          ...(personal ? { personal: { record: (key: Uint8Array, ref: TeamRef) => this.recordVaultKey(teamId, key, ref) } } : {}),
          ready,
          apply: (r) => this.exclusive(() => this.applyRotation(s, r, removed, forgets)),
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === "unauthorized") throw err;
        if (err instanceof KeysInDoubtError) this.keysInDoubt.set(teamId, new Set(err.userIds));
        else this.keysInDoubt.delete(teamId);
        if (err instanceof MemberCheckNeededError || err instanceof ReconfirmNeededError || err instanceof KeysInDoubtError) {
          const set = this.keyCheckNeeded.get(teamId) ?? new Set<string>();
          for (const u of err instanceof KeysInDoubtError ? err.userIds : [err.userId]) set.add(u);
          this.keyCheckNeeded.set(teamId, set);
        }
        const e = this.errorOf(err);
        this.setError(s, e);
        return e;
      }
      if (outcome === "done") {
        this.keysInDoubt.delete(teamId);
        // Closed meanwhile (`forgetKeys`): it says itself what it waits for.
        const vault = this.spaces.get(teamId)?.vault;
        if (!vault) return null;
        this.setError(s, null);
        await vault.sync();
        return null;
      }
      if (attempt >= MAX_ROTATE_ATTEMPTS) {
        const e: SyncError = {
          code: "conflict",
          message: "The team kept changing during the key rotation; it is retried on the next sync",
          at: this.clock().toISOString(),
        };
        this.setError(s, e);
        return e;
      }
      if (attempt === HOLD_AFTER_ATTEMPTS) await this.holdWrites(teamId);
      // The rows may differ because the server purged some from the trash, which this device only hears in a full pull.
      s.vault.pullAllNext();
      // Resync the team list (another admin may have rotated it) before the next attempt.
      await this.refreshTeams();
    }
  }

  /**
   * Asks the server to let only this admin change the team for a moment: a member who saves every second would keep any
   * key change from landing, and so keep people from being removed (security review 2026-12-25, eighth round). Without it
   * (an older server, another hold just now) the rotation goes on as before.
   */
  private async holdWrites(teamId: string): Promise<void> {
    await this.api.holdTeamWrites?.(teamId, this.signTeamChange).catch((e: unknown) => {
      if (e instanceof ApiError && e.code === "unauthorized") throw e;
    });
  }

  /**
   * A rotation the server accepted: keep the new key (and its sealed copy) and hand it over. Not when the team's keys were
   * dropped here since it started (`forgets`): the server could hold back its answer until then, and the team would open
   * again (security audit 2026-12-29, fifteenth round). The new key then comes the way any key does, once it may.
   */
  private async applyRotation(
    s: TeamSpace,
    r: { dto: TeamDto; teamKey: Uint8Array; sealed: string },
    covered: ReadonlySet<string>,
    forgets: number,
  ): Promise<void> {
    if (this.spaces.get(r.dto.id) !== s || s.forgets !== forgets) {
      r.teamKey.fill(0);
      return;
    }
    // The removals this rotation left out are done; one made meanwhile still owes its own.
    const left = this.removedMembers.get(s.id);
    if (left) {
      for (const u of covered) left.delete(u);
      if (left.size === 0) this.removedMembers.delete(s.id);
    }
    const v = r.dto.keyVersion ?? 0;
    // Locked meanwhile: the key is wiped, but its sealed copy is kept for the next unlock.
    if (this.userKeys) s.addKey(v, r.teamKey);
    else r.teamKey.fill(0);
    // Only the sealed copy this client built: never the server's answer.
    s.sealed.set(v, r.sealed);
    s.dto = { ...r.dto, wrappedTeamKey: r.sealed };
    s.pending = null;
    await this.saveCache();
    await this.activate(s);
    this.emit();
  }

  private setError(s: TeamSpace, err: SyncError | null): void {
    s.lastError = err;
    this.emit();
  }

  /** The warning a team with `removedBack` shows when nothing else is wrong. */
  private backError(teamId: string): SyncError | null {
    if (!this.removedBack.get(teamId)?.size) return null;
    return { code: REMOVED_MEMBER_BACK, message: REMOVED_BACK_MESSAGE, at: this.clock().toISOString() };
  }

  /** Forgets the `removedBack` warning of a team (the admin checked that someone invited them again). */
  async dismissRemovedBack(teamId: string): Promise<void> {
    // Only the people warned about (ninth review): the other removals stay watched for a list held back from before.
    await this.forgetBack(teamId);
  }

  /** Drops the team's removedBack (those people only), and saves. */
  private forgetBack(teamId: string): Promise<void> {
    return this.exclusive(async () => {
      const back = this.removedBack.get(teamId);
      if (!back) return;
      const unlisted = this.removedUnlisted.get(teamId);
      for (const u of back) unlisted?.delete(u);
      if (unlisted?.size === 0) this.removedUnlisted.delete(teamId);
      this.removedBack.delete(teamId);
      this.view = null;
      await this.saveCache();
      this.emit();
    });
  }

  /** Drops `userId` (null: everyone) from the team's removedUnlisted and removedBack, and saves. */
  private forgetRemoval(teamId: string, userId: string | null): Promise<void> {
    return this.exclusive(async () => {
      let changed = false;
      for (const map of [this.removedUnlisted, this.removedBack]) {
        const set = map.get(teamId);
        if (!set) continue;
        if (userId === null) set.clear();
        else changed = set.delete(userId.toLowerCase()) || changed;
        if (userId === null) changed = true;
        if (set.size === 0) map.delete(teamId);
      }
      if (!changed) return;
      this.view = null;
      await this.saveCache();
      this.emit();
    });
  }

  // ---- teams and members ----

  /** Creates a team with this user as its admin; returns its id. */
  createTeam(name: string): Promise<string> {
    return this.createSpace(name, "team");
  }

  /** Creates a personal vault: a team with this user as its only member, marked personal; returns its id. */
  createVault(name: string): Promise<string> {
    return this.createSpace(name, "personal");
  }

  /**
   * With signed lists on, a team (not a personal vault: its space list entry can't hold trust) starts with a
   * signed `seq 1`, this user as its admin, and the account trusts it at once (`trust` with this user as the
   * checked admin), so its other devices open the team without a check.
   */
  private async createSpace(name: string, kind: "team" | "personal"): Promise<string> {
    const me = this.requireUnlocked();
    const ready = this.unlockedSince();
    const id = uuidv7();
    const ref: TeamRef = { teamId: id, keyVersion: 1 };
    const sign = this.signedRosters && kind === "team" ? this.signKeys() : null;
    const teamKey = createTeamKey();
    let dto: TeamDto;
    let sealed: string;
    let first: { list: SignedRoster; trust: TeamTrust } | null = null;
    try {
      const nameEnc = await encryptTeamName(teamKey, ref, name);
      sealed = await sealTeamKey(teamKey, me.publicKey, ref, this.userId);
      let rosterEnc: string;
      if (sign) {
        const list = await signRoster(
          {
            teamId: id,
            seq: 1,
            keyVersion: 1,
            prevHash: null,
            members: [{ ...this.selfInRoster(), signPublicKey: toB64url(sign.publicKey), keySig: this.keysDto.keySig ?? "", role: "admin" }],
            signer: this.userId,
          },
          teamKey,
          sign,
        );
        rosterEnc = await encryptSignedRoster(teamKey, ref, list);
        const trust = { a: this.userId, k: await signKeyHash(sign.publicKey), s: 1, h: await rosterHash(list), at: this.clock().toISOString() };
        first = { list, trust };
      } else {
        rosterEnc = await encryptTeamRoster(teamKey, ref, { members: [this.selfInRoster()] });
      }
      // Nothing signed or sealed after a lock goes out: the keys may have been wiped meanwhile.
      ready();
      dto = await this.api.createTeam({ id, nameEnc, wrappedTeamKey: sealed, rosterEnc, ...(first ? { rosterSeq: 1 } : {}) });
    } catch (err) {
      teamKey.fill(0);
      throw err;
    }
    await this.exclusive(async () => {
      const s = new TeamSpace(dto, new Map([[1, sealed]]));
      s.trustedAt = this.clock().toISOString();
      if (this.userKeys) s.addKey(1, teamKey);
      else teamKey.fill(0);
      this.spaces.set(id, s);
      this.known.add(id);
      this.witnessed.add(id);
      if (kind === "personal") this.personalIds.add(id);
      this.lists.set(id, { state: "known", kind });
      if (first) {
        this.lists.setTrust(id, first.trust);
        s.roster = new RosterTrust(id, { userId: this.userId, publicKey: this.keysDto.publicKey, signPublicKey: toB64url(sign!.publicKey) }, this.ownFormer);
        s.roster.rootAt(first.list, first.trust);
      }
      await this.saveCache();
      await this.activate(s);
      // Goes up with the entry, in the same upload.
      if (await this.writeAnchors()) await this.saveCache();
      this.emit();
    });
    await this.uploadSpaceList();
    return id;
  }

  /** Invites an email address (admin). The server answers the same whether or not it has an account. */
  async invite(teamId: string, email: string): Promise<void> {
    await this.api.inviteMember(teamId, { email });
  }

  async revokeInvite(teamId: string, inviteId: string): Promise<void> {
    await this.api.revokeInvite(teamId, inviteId);
  }

  /** The team's members (admins also get ids, statuses, public keys, invites and pending removals). */
  members(teamId: string): Promise<MembersList> {
    return this.api.listMembers(teamId);
  }

  /**
   * Confirming an accepted member (admin): fetches their public key (and `fingerprint`, to compare with
   * what the member sees in `myFingerprint`). `commit()` seals the current team key to exactly that key and
   * adds it to the team's member list, in the same request. When the list or the key changed meanwhile
   * (409), it reloads the team list and tries once more.
   *
   * With `signedRosters` on (design §5.4) the team must have a signed list (TEAM_NOT_SIGNED otherwise) and
   * the member's `keySig` must verify with their signing key (MEMBER_KEY_UNSIGNED otherwise), both before
   * anything is shown. The result is the safety-number check of this admin and that signing key, asking more
   * groups after each miss for this member (`ASK_SIZES`, kept across sessions until a pass). `commit()`
   * throws CHECK_REQUIRED until a submit returned true in this unlock (a lock ends the session:
   * VaultLockedError), then reads the newest list again and sends the signed `seq+1` list with the member
   * added. DEPARTURE_UNCONFIRMED for someone still in the list: they left and came back before an admin confirmed that
   * they left (`confirmDepartures`). With it off the check is inert (`noCheck`) and `commit()` sends the unsigned list, as before.
   */
  async confirm(teamId: string, userId: string): Promise<CheckSession & { fingerprint: string; commit(): Promise<void> }> {
    if (!this.signedRosters) {
      const { publicKey } = await this.api.memberPublicKey(teamId, userId);
      const pub = fromB64url(publicKey);
      return Object.assign(noCheck(), {
        fingerprint: await fingerprint(pub),
        commit: () => this.confirmUnsigned(teamId, userId, pub),
      });
    }
    // The member list holds an id in one spelling only, so this one could never be in it.
    if (!rosterIdCanonical(userId)) {
      throw new VaultError(ROSTER_INVALID, "The server gave this member's id in a form the member list can't hold. They were not confirmed.");
    }
    // A team without a signed list can't take the member: say so before the check, not after it.
    const held = this.currentKey(teamId);
    const { members: listed, seq: listSeq } = this.requireList(teamId, held.ref).body;
    // Someone who left and was invited again before an admin confirmed that they left: added now, no list would show that
    // they came back, and their device couldn't tell this list from one of before (security review 2026-12-23).
    if (listed.some((m) => m.userId.toLowerCase() === userId.toLowerCase())) {
      throw departureUnconfirmed();
    }
    const member = await this.api.memberPublicKey(teamId, userId, listSeq);
    // Never the code without the list instead: the server could then pick that itself, and hide how new the list is.
    if (member.listSeq !== listSeq) {
      throw new VaultError(SERVER_OUTDATED, "The server is too old for this check. Update the server, then try again.");
    }
    const pub = fromB64url(member.publicKey);
    const fp = await fingerprint(pub);
    const { signPublicKey, keySig } = member;
    const theirs = signPublicKey ? safeB64url(signPublicKey) : null;
    if (!theirs || !keySig || !verifyEncryptionKey(theirs, userId, pub, keySig)) {
      throw new VaultError(MEMBER_KEY_UNSIGNED, "This member's keys aren't signed yet. Ask them to update their app and unlock it.");
    }
    assertSealable(pub, "this member");
    const gen = this.lockGen;
    let passed = false;
    const check = await startCheck(
      // This admin's code also says which list is the newest here: the member starts from one above it (see `checkWithAdmin`).
      { userId: this.userId, key: new Uint8Array(this.signKeys().publicKey), list: { teamId, seq: listSeq } },
      { userId, key: theirs },
      async () => {
        if (this.lockGen !== gen) throw new VaultLockedError();
        passed = true;
        this.checkedMembers.set(`${teamId}\n${userId}`, toB64url(theirs));
      },
      // Per team as well as per member (eighth and ninth review): the server picks which user id a member has, so a
      // new one each time must not start the check at its lowest level again, nor may confirming another member.
      this.checkLevels.forAdmin(teamId, userId),
    );
    const entry = { userId, publicKey: toB64url(pub), signPublicKey: toB64url(theirs), keySig };
    return Object.assign(check, {
      fingerprint: fp,
      commit: async () => {
        if (this.lockGen !== gen) throw new VaultLockedError();
        if (!passed) throw new VaultError(CHECK_REQUIRED, "Check the safety number with them before you confirm them.");
        await this.sendConfirm(teamId, userId, async (key, ref) => {
          const current = this.requireList(teamId, ref);
          // Again, on the list as it is now (third round): another admin may have added them since. Confirmed there, it is
          // done (also when the answer to this very request was lost); if not, they left after it, as above.
          const there = current.body.members.find((m) => m.userId.toLowerCase() === userId.toLowerCase());
          if (there) {
            const now = (await this.api.listMembers(teamId)).members.find((m) => m.userId?.toLowerCase() === userId.toLowerCase());
            if (now?.status === "confirmed" && there.publicKey === entry.publicKey && there.signPublicKey === entry.signPublicKey) return null;
            throw departureUnconfirmed();
          }
          const next = await rosterAdding(current, entry, { userId: this.userId, keys: this.signKeys() }, key, ref);
          return {
            wrappedTeamKey: await sealTeamKey(key, pub, ref, userId),
            keyVersion: ref.keyVersion,
            rosterEnc: await encryptSignedRoster(key, ref, next),
            baseRosterEnc: this.spaces.get(teamId)?.dto.rosterEnc ?? null,
            rosterSeq: next.body.seq,
            publicKey: entry.publicKey,
          };
        });
        // This admin let them in again: no warning for them. Only once it is done: a cancelled confirm keeps it.
        await this.forgetRemoval(teamId, userId);
      },
    });
  }

  /** Today's confirm (signed lists off): the old roster with this member's key added, no `rosterSeq`. */
  private confirmUnsigned(teamId: string, userId: string, pub: Uint8Array): Promise<void> {
    const entry = { userId, publicKey: toB64url(pub) };
    return this.sendConfirm(teamId, userId, async (key, ref) => {
      const baseRosterEnc = this.spaces.get(teamId)?.dto.rosterEnc ?? null;
      // A team without a roster (made before rosters) starts one with this admin, whose key is known here.
      const roster: TeamRoster = baseRosterEnc ? await decryptTeamRoster(key, ref, baseRosterEnc) : { members: [this.selfInRoster()] };
      roster.members = [...roster.members.filter((m) => m.userId !== userId), entry];
      return {
        wrappedTeamKey: await sealTeamKey(key, pub, ref, userId),
        keyVersion: ref.keyVersion,
        rosterEnc: await encryptTeamRoster(key, ref, roster),
        baseRosterEnc,
        publicKey: entry.publicKey,
      };
    });
  }

  /**
   * Sends a confirm built on the current key; on a 409, or when the member isn't waiting any more, reloads the team list
   * and builds it once more. `build` gives null when there is nothing left to send.
   */
  private async sendConfirm(
    teamId: string,
    userId: string,
    build: (key: Uint8Array, ref: TeamRef) => Promise<Parameters<AccountApi["confirmMember"]>[2] | null>,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.withKey(teamId, async (key, ref, ready) => {
          const body = await build(key, ref);
          ready();
          if (!body) return;
          await this.api.confirmMember(teamId, userId, body);
        });
        break;
      } catch (err) {
        if (!(err instanceof ApiError && (err.code === "conflict" || err.code === "not_found")) || attempt >= 2) throw err;
        await this.refreshTeams();
      }
    }
    // The new list is the team's now: pick it up.
    await this.refreshTeams();
  }

  /**
   * With signed lists on, the list this device trusts for a signed team at key version `ref` (the one every
   * signed change builds on); null for a team that has none yet (legacy) or with signed lists off.
   * ROSTER_INVALID while the team's list isn't trusted here (waiting for a check, a conflict, or not fetched
   * yet), belongs to another key version, or is older than the one the account verified (`trust.s`).
   */
  private signedList(s: TeamSpace, ref: TeamRef): SignedRoster | null {
    if (!this.signedTeam(s)) return null;
    const list = s.trustState === "trusted" ? s.roster?.current() : null;
    if (!list || list.body.keyVersion !== ref.keyVersion) {
      throw new VaultError(ROSTER_INVALID, "This team's member list can't be checked on this device yet; sync and try again");
    }
    // Another device of the account verified a newer list: nothing is signed from an older one (R44).
    if ((this.teamTrust(s.id)?.s ?? 0) > list.body.seq) {
      throw new VaultError(ROSTER_INVALID, "This device is behind on this team's member list; sync and try again");
    }
    return list;
  }

  /** `signedList`, TEAM_NOT_SIGNED for a team without one. */
  private requireList(teamId: string, ref: TeamRef): SignedRoster {
    const s = this.spaces.get(teamId);
    const list = s ? this.signedList(s, ref) : null;
    if (!list) throw new VaultError(TEAM_NOT_SIGNED, "This team's member list isn't signed yet");
    return list;
  }

  /**
   * The member's side of the check (design §5.4), for a team this user accepted an invite to: the safety
   * number of this user and the admin who is confirming them (`confirmingAdmin`, named in `admin`), asking
   * more groups after each miss for this team, whichever admin the server names (`ASK_SIZES`, kept across
   * sessions until a pass). A passed
   * submit keeps that admin in the space list, `trust: { a, k, at }`, only if this device stayed unlocked
   * since the check started (VaultLockedError otherwise: nothing is kept, start a new one). Once kept here,
   * the submit answers true whatever the upload does: a failed upload is recorded (`spaceListError`) and
   * retried by the next `sync()`, which also rethrows `unauthorized`. SIGNED_ROSTERS_OFF while signed lists
   * are off; `unknown_team` for a team the space list doesn't hold as a known team.
   *
   * A confirmed team closed for a check (`teamsAwaitingCheck`: a conflict, or a list that never started) is
   * checked again on the newest list this device can open (design §5.4, "If the chain breaks"; the server's
   * `confirmingAdmin` is only for accepted members), with the admin `teamsAwaitingCheck` names (`TeamSpace.checkPartner`).
   * That list must be signed by an admin in it and hold this user's own keys (`verifyStartingList`, without "adds this
   * member") and the admin to check with as an admin, checked before anything is shown. A pass roots the team there: the new check, with that list as `s`/`h`, replaces the stored one
   * (it wins every merge, and ends the conflict).
   *
   * A confirmed member of a signed team who never checked (a team switched over to signed lists, design
   * §5.6.3: they were confirmed without one) checks the same way with the admin who signed the first list that
   * holds them (`seq 1` for the team's members at the switch-over); that list is their starting list. Until
   * then they keep the key they hold (and take nothing new); the admin's side is `checkMember`.
   *
   * On these two paths the admin's `email` is known only to a member who sees the admin members view (else "").
   *
   * A pass makes that admin the one this account trusts for the team, so `warning` says when it isn't who it was
   * before (`AdminCheckWarning`): the right digits only prove who the person is, not that they are still an admin.
   */
  async checkWithAdmin(teamId: string): Promise<AdminCheck> {
    if (!this.signedRosters) throw new VaultError(SIGNED_ROSTERS_OFF, "Checking with an admin isn't on yet");
    const mine = new Uint8Array(this.signKeys().publicKey);
    const gen = this.lockGen;
    const unknown = () => new VaultError("unknown_team", "Accept the invite to this team first");
    const e = this.lists.entry(teamId);
    const s = this.spaces.get(teamId);
    // Left (or removed) before and invited again: the entry says "dropped" until this check passes. An admin of a signed
    // team can't confirm anyone without it, so asking for an acknowledgement first would leave both sides stuck.
    const back = e?.state === "dropped" && s?.dto.status === "accepted";
    const checkOf = (t: TeamTrust | undefined) => JSON.stringify(t ? [t.a, t.k, t.s, t.h, t.at] : null);
    const trustAtStart = checkOf(e?.trust);
    const floorAtStart = this.lists.teamListFloor(teamId);
    if (!e || e.kind !== "team" || (e.state !== "known" && !back)) throw unknown();
    if (s?.confirmed && this.signedTeam(s) && !e.trust) return this.checkAgain(teamId, mine, gen, "first_with_me");
    if (this.teamsAwaitingCheck().some((t) => t.id === teamId)) return this.checkAgain(teamId, mine, gen, "newest");
    // The server names the admin only once one opened this member's confirmation (404 before), and answers 409
    // `no_keys` when that admin has no signing key yet.
    const admin = await this.api.confirmingAdmin(teamId).catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 404) {
        throw new VaultError(CONFIRM_NOT_STARTED, "Your admin hasn't opened your confirmation yet — ask them to start it, then try again.");
      }
      if (err instanceof ApiError && err.code === "no_keys") {
        throw new VaultError(ADMIN_CANT_CHECK, "Your admin's app can't run the check yet — ask them to update and unlock it, then try again.");
      }
      throw err;
    });
    const adminKey = fromB64url(admin.signPublicKey);
    // The server can't name this user as their own admin (eighth review): the check would compare this device's
    // own half with itself.
    if (admin.userId.toLowerCase() === this.userId.toLowerCase() || toB64url(adminKey) === toB64url(mine)) {
      throw new VaultError(ROSTER_INVALID, "The server named you as the admin to check with. Ask an admin to start your confirmation again.");
    }
    // Every admin's app that ties its code to the list says which one. Without it the digits would say nothing about how
    // new the lists are, so a server that leaves it out could show this device the team from before a removal (security
    // review 2026-12-24, fifth round).
    const listSeq = admin.listSeq;
    if (listSeq === undefined) {
      throw new VaultError(ADMIN_CANT_CHECK, "Your admin's app is too old for this check. Ask them to update it and start your confirmation again.");
    }
    const k = await signKeyHash(adminKey);
    const check = await startCheck(
      { userId: this.userId, key: mine },
      // The number of the list is the server's word until the digits match: they are made from the one the admin's device holds.
      { userId: admin.userId, key: adminKey, list: { teamId, seq: listSeq } },
      async () => {
        await this.exclusive(async () => {
          if (this.lockGen !== gen || !this.userKeys) throw new VaultLockedError();
          const before = this.lists.entry(teamId)?.trust;
          // What the account holds about this team came in while the check ran: another device finished a check, or this
          // one only now hears of an earlier membership. Which one it was can't be told from here, and guessing wrong
          // puts a re-invited member back on the old team key, so nothing is kept (security review 2026-12-23, fourth
          // round).
          if (checkOf(before) !== trustAtStart || this.lists.teamListFloor(teamId) !== floorAtStart) {
            throw new VaultError(CHECK_OVERTAKEN, "Something changed for this team on another of your devices during the check. Close this check. If the team still asks for one, start again.");
          }
          // A new check replaces the stored one: written strictly after it, even when this clock is behind.
          const at = before ? this.nowAfter(before.at) : this.clock().toISOString();
          const returning = back && this.lists.entry(teamId)?.state === "dropped";
          if (returning && !this.spaces.has(teamId)) throw unknown();
          if (returning) this.lists.set(teamId, { state: "known", kind: "team" });
          // The new trust names no list yet: the confirmation adds one above the newest one verified before.
          if (before?.s !== undefined) this.lists.addTeamListFloor(teamId, before.s);
          // Nor one up to the list the admin held, which this user isn't in (`confirm`): so a list from an earlier
          // membership never counts, also when this device hasn't heard of that yet (L6).
          this.lists.addTeamListFloor(teamId, listSeq);
          if (!this.lists.setTrust(teamId, { a: admin.userId, k, at })) throw unknown();
          if (returning) await this.takeBack(teamId);
          await this.saveCache();
          this.emit();
        });
        // The check stands once kept here: other failures are recorded by the upload, and the list stays
        // pending; `unauthorized` resurfaces on the next sync.
        await this.uploadSpaceList().catch(() => undefined);
      },
      this.checkLevels.forTeam(teamId),
    );
    return Object.assign(check, { admin: { userId: admin.userId, email: admin.email }, warning: this.adminCheckWarning(teamId, admin.userId) });
  }

  /**
   * `checkWithAdmin` for a confirmed team (see there), on the list `pick` names: the newest one (a re-check, with
   * `TeamSpace.checkPartner`) or the first one that holds this user (never checked, with its signer). The admin's code is tied to the newest list their
   * device holds (`checkMember`: its number and hash), so it only matches when the lists served here end in that one too, and the team is
   * rooted on that newest list: a server can't have an honest check open the team as it was before a removal (security
   * review 2026-12-24, fifth round). When the newest list doesn't follow from the first one here (an admin's hand-over
   * in between), the check is on the newest one.
   */
  private async checkAgain(
    teamId: string,
    mine: Uint8Array,
    gen: number,
    pick: "newest" | "first_with_me",
  ): Promise<AdminCheck> {
    const s = this.spaces.get(teamId)!;
    const ctx = this.activateContext();
    if (!ctx) throw new VaultLockedError();
    const { rosters } = await this.api.teamRosters(teamId, 0);
    const found = await s.openListOf(ctx, rosters, pick);
    const invalid = () => new VaultError(ROSTER_INVALID, "This team's newest member list can't be checked here");
    if (!found) throw invalid();
    const { list } = found;
    // Never a list older than the one this account verified (trust.s): the server could withhold the newer ones
    // and have an honest check root the account on a list from before a removal, lowering its mark on every
    // device. A list signed by this user would compare this device's half with itself.
    // After a check that named no list yet, by a user who was on the team before, the lists must also show they were
    // added again: the ones from before they left are signed by an honest admin too.
    const floor = this.lists.entry(teamId)?.trust?.s === undefined ? this.lists.teamListFloor(teamId) : 0;
    if (
      this.belowVerified(teamId, list.body.seq) ||
      list.body.signer === this.userId ||
      (floor > 0 && !(await s.addedAbove(ctx, rosters, floor)))
    ) {
      found.key.fill(0);
      throw new VaultError(ROSTER_INVALID, "This team's newest member list isn't available here yet. Sync, then try again.");
    }
    const waitsFor = s.handover?.admin ?? this.lists.entry(teamId)?.trust?.a ?? s.checkAdmin;
    const admin = pick === "newest" ? await s.checkPartner(ctx, list, waitsFor) : list.body.signer;
    const entry = (u: string) => list.body.members.find((m) => m.userId === u);
    const signer = entry(list.body.signer);
    let adminKey: Uint8Array;
    try {
      adminKey = fromB64url(entry(admin)?.signPublicKey ?? "");
      const ok =
        !!signer &&
        (
          await verifyStartingList(list, null, found.key, {
            checkedAdmin: { userId: list.body.signer, signPublicKey: fromB64url(signer.signPublicKey) },
            me: { userId: this.userId, publicKey: this.keysDto.publicKey, signPublicKey: toB64url(mine) },
            mustAddMe: false,
          })
        ).ok;
      if (!ok) throw invalid();
    } catch (err) {
      throw err instanceof VaultError ? err : invalid();
    } finally {
      found.key.fill(0);
    }
    const k = await signKeyHash(adminKey);
    const me = { userId: this.userId, publicKey: this.keysDto.publicKey, signPublicKey: toB64url(mine) };
    /** The list the code is tied to and the team is rooted on. */
    const newest = pick === "newest" ? list : await s.newestFrom(ctx, rosters, list, new RosterTrust(teamId, me, this.ownFormer));
    if (!newest) return this.checkAgain(teamId, mine, gen, "newest");
    // One rule for who checks (TeamSpace.checkPartner): once the admin of the first list is gone, it is whoever signed the
    // newest, whose app offers this member the check (security review 2026-12-25, eighth round).
    if (pick === "first_with_me" && (await s.checkPartner(ctx, newest, admin)) !== admin) return this.checkAgain(teamId, mine, gen, "newest");
    const { seq } = newest.body;
    const h = await rosterHash(newest);
    // The team's admins by email (R38); "" when they can't be fetched now.
    const admins = await this.api.teamAdmins(teamId).catch(() => null);
    if (admins) this.adminEmails.set(teamId, new Map(admins.admins.map((x) => [x.userId, x.email] as const)));
    const email = admins?.admins.find((m) => m.userId === admin)?.email ?? "";
    const check = await startCheck(
      { userId: this.userId, key: mine },
      { userId: admin, key: adminKey, list: { teamId, seq, hash: h } },
      async () => {
        await this.exclusive(async () => {
          const space = this.spaces.get(teamId);
          if (this.lockGen !== gen || !this.userKeys) throw new VaultLockedError();
          if (!space) throw new VaultError("not_found", "No such team");
          // Again here: another device may have verified a newer list while the check ran.
          if (this.belowVerified(teamId, seq)) {
            throw new VaultError(ROSTER_INVALID, "This team's newest member list isn't available here yet. Sync, then try again.");
          }
          const before = this.lists.entry(teamId)?.trust;
          const trust: TeamTrust = { a: admin, k, s: seq, h, at: before ? this.nowAfter(before.at) : this.clock().toISOString() };
          if (!this.lists.setTrust(teamId, trust)) throw new VaultError("unknown_team", "Accept the invite to this team first");
          space.roster ??= new RosterTrust(teamId, me, this.ownFormer);
          space.roster.rootAt(newest, trust);
          await space.linksFrom(ctx, trust, rosters);
          await this.activate(space);
          await this.saveCache();
          this.emit();
        });
        await this.uploadSpaceList().catch(() => undefined);
      },
      this.checkLevels.forTeam(teamId),
    );
    return Object.assign(check, { admin: { userId: admin, email }, warning: this.adminCheckWarning(teamId, admin, { seq, h }) });
  }

  /**
   * A team dropped before that the user checked with an admin of: the check says more than an acknowledgement would
   * (`acknowledgeTeam`). Its key still comes only from a list that starts from that check, never below the version it
   * was dropped at. Inside `exclusive`; the caller saves.
   */
  private async takeBack(teamId: string): Promise<void> {
    this.known.add(teamId);
    this.keepFloor(teamId);
    this.tombstones.delete(teamId);
    const s = this.spaces.get(teamId);
    if (!s?.rejoin) return;
    s.rejoin = false;
    // Confirmed meanwhile: the key offered then can be judged now.
    s.offer(s.dto, this.clock().toISOString());
    await this.activate(s);
  }

  /** Whether a list of `seq` is older than the newest one this account verified for the team (`trust.s`, or before a new check: `teamListFloor`). */
  private belowVerified(teamId: string, seq: number): boolean {
    const trust = this.lists.entry(teamId)?.trust;
    // An admin signed another list in the place of one verified here (TeamSpace.fork), which can leave fewer of them: the
    // check, tied to the newest by its hash, says which history is the team's.
    const fork = this.spaces.get(teamId)?.fork;
    const s = fork && fork.at === trust?.at && trust.s !== undefined ? Math.min(fork.seq, trust.s) : trust?.s;
    const floor = this.lists.teamListFloor(teamId);
    return s === undefined ? floor > 0 && seq <= floor : seq < Math.max(s, floor);
  }

  /**
   * What to say before this user trusts `admin` for the team (`AdminCheckWarning`), or null. `list`: the one the check
   * roots the team on; none when the server only named the admin (`confirmingAdmin`).
   */
  private adminCheckWarning(teamId: string, admin: string, list?: { seq: number; h: string }): AdminCheckWarning | null {
    const last = this.spaces.get(teamId)?.roster?.current();
    if (last && last.body.members.find((m) => m.userId === admin)?.role !== "admin") return "not_admin_before";
    const trust = this.teamTrust(teamId);
    if (trust && trust.a !== admin) return "other_admin";
    // This account verified a list (`s`/`h`), and that they are an admin in it or after it shows only when it is the
    // one offered, or the walk here got to it without meeting another history. Otherwise the server may be hiding
    // the list that removed them.
    if (trust && trust.s === undefined && !list) return "never_opened";
    if (trust?.s === undefined || (list?.seq === trust.s && list.h === trust.h)) return null;
    const reached = !!last && last.body.seq >= trust.s && !this.lists.trustConflicts().includes(teamId);
    return reached ? null : "admin_unconfirmed";
  }

  /**
   * The admin's side of the check with a member already confirmed (design §5.6.3: a team switched over to
   * signed lists; or a member's re-check after their chain broke, §5.4): the safety number of this admin and
   * the member's signing key **in the list this device trusts** (never the server's members view), asking more
   * groups after each miss for this member (`ASK_SIZES`). This admin's half is tied to that very list (number and hash), so a
   * member whose device was shown older lists, or others with the same number, reads out other digits (`checkAgain`). Nothing is signed: a pass completes the conversation
   * (the member's own device keeps its trust), and lets this device make them an admin in this app run (`setRole`,
   * R35), and take a new encryption key their checked signing key vouches for (MEMBER_CHECK_NEEDED): a key change
   * that stopped on them starts again (with signing-key rotation off: on, a member's new keys come only through
   * `reconfirm`, so they keep waiting for that). ROSTER_INVALID unless this user is an admin in that list and the member is in it; SIGNED_ROSTERS_OFF
   * while signed lists are off.
   */
  async checkMember(teamId: string, userId: string): Promise<CheckSession> {
    if (!this.signedRosters) throw new VaultError(SIGNED_ROSTERS_OFF, "Checking with a member isn't on yet");
    // The member's device gets the newest lists when the check starts: this one has to hold the same.
    await this.refreshTeams().catch(() => undefined);
    const { ref } = this.currentKey(teamId);
    const list = this.requireList(teamId, ref);
    const id = userId.toLowerCase();
    if (list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") {
      throw new VaultError(ROSTER_INVALID, "You're not an admin in this team's member list");
    }
    const member = list.body.members.find((m) => m.userId.toLowerCase() === id && m.userId !== this.userId);
    const theirs = member ? safeB64url(member.signPublicKey) : null;
    if (!theirs) throw new VaultError(ROSTER_INVALID, "This member isn't in the team's member list");
    const gen = this.lockGen;
    return startCheck(
      { userId: this.userId, key: new Uint8Array(this.signKeys().publicKey), list: { teamId, seq: list.body.seq, hash: await rosterHash(list) } },
      { userId: member!.userId, key: theirs },
      async () => {
        if (this.lockGen !== gen) throw new VaultLockedError();
        this.checkedMembers.set(`${teamId}\n${member!.userId}`, member!.signPublicKey);
        // With signing-key rotation on, a key change stops on a member only for a new signing key (RECONFIRM_NEEDED):
        // a check of the listed one doesn't vouch for it, so they keep waiting for `reconfirm`.
        if (!this.rotateSignKey) this.keyCheckDone(teamId, member!.userId);
      },
      this.checkLevels.for(teamId, member!.userId),
    );
  }

  /** A member no longer stops the team's key change (`keyCheckNeeded`): the one owed starts again. */
  private keyCheckDone(teamId: string, userId: string): void {
    const needed = this.keyCheckNeeded.get(teamId);
    if (!needed?.delete(userId)) return;
    if (needed.size === 0) this.keyCheckNeeded.delete(teamId);
    // The key change that stopped on them: again now (its outcome goes to the team's `lastError`).
    if (this.owesRotation(this.spaces.get(teamId))) void this.rotate(teamId).catch(() => undefined);
  }

  /**
   * Members of a signed team's trusted list who left, as far as the server says: missing from the members view as
   * confirmed members, with a recorded departure (`pendingRemovals`). A key change stops on them (DEPARTURE_UNCONFIRMED)
   * until this admin confirms (`confirmDepartures`). Only shown: the server could make a departure up. Empty unless this
   * user is an admin in the list. Sorted by user id.
   */
  async departuresToConfirm(teamId: string, view?: MembersList): Promise<{ userId: string; email: string }[]> {
    const s = this.spaces.get(teamId);
    if (!s || !this.signedTeam(s) || s.trustState !== "trusted") return [];
    const list = s.roster?.current();
    if (!list || list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") return [];
    const { members, pendingRemovals } = view ?? (await this.api.listMembers(teamId));
    const listed = new Set(members.flatMap((m) => (m.userId && m.status === "confirmed" ? [m.userId.toLowerCase()] : [])));
    const departed = new Map((pendingRemovals ?? []).flatMap((r) => (r.userId ? [[r.userId.toLowerCase(), r.email] as const] : [])));
    return list.body.members
      .map((m) => m.userId.toLowerCase())
      .filter((id) => id !== this.userId.toLowerCase() && !listed.has(id) && departed.has(id))
      .map((id) => ({ userId: id, email: departed.get(id) ?? "" }))
      .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  }

  /**
   * Members of a signed team's trusted list the server's members view leaves out without saying they left: they may
   * still have the team's key, under another id or not shown at all. An admin removes them with `confirmDepartures`.
   * Checked again after a refresh, since another admin may just have removed them. Empty unless this user is an admin
   * in the list. Sorted.
   *
   * `view`: the members view the admin looks at (`members`), here and in the other checks of it. Without it each check
   * asks for one of its own, and a server could show the admin one without a member and answer the check with one that
   * has them (security review 2026-12-22, second round).
   */
  async hiddenMembers(teamId: string, view?: MembersList): Promise<string[]> {
    const find = async (): Promise<string[]> => {
      const s = this.spaces.get(teamId);
      if (!s || !this.signedTeam(s) || s.trustState !== "trusted") return [];
      const { members, pendingRemovals } = view ?? (await this.api.listMembers(teamId));
      // Read after the answer: the list may have moved on meanwhile.
      const list = s.roster?.current();
      if (!list || list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") return [];
      const shown = new Set([
        ...members.flatMap((m) => (m.userId && m.status === "confirmed" ? [m.userId.toLowerCase()] : [])),
        ...(pendingRemovals ?? []).flatMap((r) => (r.userId ? [r.userId.toLowerCase()] : [])),
      ]);
      return list.body.members
        .map((m) => m.userId.toLowerCase())
        .filter((id) => id !== this.userId.toLowerCase() && !shown.has(id))
        .sort();
    };
    const first = new Set(await find());
    if (first.size === 0) return [];
    await this.refreshTeams();
    // Only those of the first time: someone confirmed since `view` was taken isn't in it either.
    return (await find()).filter((id) => first.has(id));
  }

  /**
   * The admin's confirmation that these members left (see `departuresToConfirm`): one key change without all of them,
   * signed by this device, the same as removing them (`remove`). The server accepts the ids of people already gone.
   */
  async confirmDepartures(teamId: string, departures: readonly { userId: string; email: string }[]): Promise<void> {
    const [first, ...rest] = departures;
    if (!first) return;
    const emails = new Map(departures.filter((d) => d.email).map((d) => [d.userId.toLowerCase(), d.email]));
    await this.remove(teamId, first.userId, { alongWith: rest.map((d) => d.userId), emails });
  }

  /**
   * Members of a signed team's trusted list (not this user) whose account keys changed (signing-key rotation design
   * §4.3): the admin members view serves another signing key for them than the list holds, and that key's `keySig`
   * verifies the encryption key it serves. The admin's device re-confirms them (`reconfirm`). Only shown: the server
   * could serve a key of its own, which the check in `reconfirm` refuses. Also those whose listed keys someone being removed
   * put there, once that stopped the removal, or someone who left (`membersInDoubt`). Empty unless this user is an admin in the
   * list, and while signing-key rotation is off. Sorted by user id.
   */
  async membersToReconfirm(teamId: string, view?: MembersList): Promise<string[]> {
    const s = this.spaces.get(teamId);
    if (!this.rotateSignKey || !s || !this.signedTeam(s) || s.trustState !== "trusted") return [];
    const list = s.roster?.current();
    if (!list || list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") return [];
    const { members } = view ?? (await this.api.listMembers(teamId));
    const inDoubt = new Set(this.membersInDoubt(teamId));
    return list.body.members
      .filter((entry) => entry.userId !== this.userId && (servesNewKeys(members, entry) || inDoubt.has(entry.userId)))
      .map((entry) => entry.userId)
      .sort();
  }

  /**
   * The admin's re-confirm of a member whose account keys changed (signing-key rotation design §4.3): the
   * safety-number check of this admin and the member's **new** signing key, as the admin members view serves it when
   * this starts (its encryption key and `keySig` with it, which must verify: MEMBER_KEY_UNSIGNED otherwise). `commit()`
   * throws CHECK_REQUIRED until a submit returned true in this unlock (VaultLockedError after a lock), then signs the
   * next list with exactly those three keys in the member's entry (never what the server serves by then) and sends it;
   * a 409 (the list changed meanwhile) reloads the team list and builds it once more. Once it is stored, a key change
   * that stopped on the member (RECONFIRM_NEEDED) starts again.
   *
   * ROSTER_INVALID unless this user is an admin in the trusted list, the member is in it, and the members view serves
   * another signing key for them than the list holds (the same one is never re-confirmed: the old account key could
   * vouch for any encryption key under it). SIGNED_ROSTERS_OFF while signed lists or signing-key rotation are off.
   */
  async reconfirm(teamId: string, userId: string): Promise<CheckSession & { commit(): Promise<void> }> {
    if (!this.signedRosters || !this.rotateSignKey) throw new VaultError(SIGNED_ROSTERS_OFF, "Re-confirming a member isn't on yet");
    const { ref } = this.currentKey(teamId);
    const list = this.requireList(teamId, ref);
    if (list.body.members.find((m) => m.userId === this.userId)?.role !== "admin") {
      throw new VaultError(ROSTER_INVALID, "You're not an admin in this team's member list");
    }
    const id = userId.toLowerCase();
    const listed = list.body.members.find((m) => m.userId.toLowerCase() === id && m.userId !== this.userId);
    if (!listed) throw new VaultError(ROSTER_INVALID, "This member isn't in the team's member list");
    const view = (await this.api.listMembers(teamId)).members.find((m) => m.userId?.toLowerCase() === id && m.status === "confirmed");
    const theirs = view?.signPublicKey ? safeB64url(view.signPublicKey) : null;
    const pub = view?.publicKey ? safeB64url(view.publicKey) : null;
    if (!theirs || !pub || !view?.keySig || !verifyEncryptionKey(theirs, listed.userId, pub, view.keySig)) {
      throw new VaultError(MEMBER_KEY_UNSIGNED, "This member's new keys aren't signed. Ask them to update their app and unlock it.");
    }
    assertSealable(pub, view.email);
    // The snapshot: the check runs on it, and the list carries it, whatever the server serves later.
    const snapshot = { signPublicKey: toB64url(theirs), publicKey: toB64url(pub), keySig: view.keySig };
    // The very keys the list holds, put there by someone being removed: nothing to sign then, only to check.
    const same = snapshot.signPublicKey === canonicalKey(listed.signPublicKey);
    if (same && !(this.membersInDoubt(teamId).includes(listed.userId) && snapshot.publicKey === canonicalKey(listed.publicKey))) {
      throw new VaultError(ROSTER_INVALID, "This member's signing key hasn't changed: there is nothing to re-confirm");
    }
    const gen = this.lockGen;
    let passed = false;
    const check = await startCheck(
      { userId: this.userId, key: new Uint8Array(this.signKeys().publicKey) },
      { userId: listed.userId, key: theirs },
      async () => {
        if (this.lockGen !== gen) throw new VaultLockedError();
        passed = true;
        this.checkedMembers.set(`${teamId}\n${listed.userId}`, snapshot.signPublicKey);
      },
      this.checkLevels.for(teamId, listed.userId),
    );
    return Object.assign(check, {
      commit: async () => {
        if (this.lockGen !== gen) throw new VaultLockedError();
        if (!passed) throw new VaultError(CHECK_REQUIRED, "Check the safety number with them before you re-confirm them.");
        if (same) {
          this.keyNotesOf(teamId).members.set(id, { sign: snapshot.signPublicKey, by: [] });
          await this.saveCache();
        } else await this.sendReconfirm(teamId, listed.userId, snapshot);
        this.keysInDoubt.get(teamId)?.delete(listed.userId);
        this.keyCheckDone(teamId, listed.userId);
      },
    });
  }

  /**
   * Sends the next list with the member's entry carrying `keys` (`reconfirm`), built on the list this device trusts;
   * on a 409 reloads the team list and builds it once more.
   */
  private async sendReconfirm(teamId: string, userId: string, keys: { signPublicKey: string; publicKey: string; keySig: string }): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      await this.noteReplacedKeys(teamId, userId, keys.publicKey);
      try {
        await this.withKey(teamId, async (key, ref, ready) => {
          const current = this.requireList(teamId, ref);
          if (current.body.members.find((m) => m.userId === this.userId)?.role !== "admin") {
            throw new VaultError(ROSTER_INVALID, "You're not an admin in this team's member list");
          }
          if (!current.body.members.some((m) => m.userId === userId)) {
            throw new VaultError(ROSTER_INVALID, "This member isn't in the team's member list");
          }
          const members = current.body.members.map((m) => (m.userId === userId ? { ...m, ...keys } : m));
          const next = await nextRoster(current, members, { userId: this.userId, keys: this.signKeys() }, key, ref);
          const rosterEnc = await encryptSignedRoster(key, ref, next);
          ready();
          await this.api.reconfirmMember(teamId, userId, { rosterSeq: next.body.seq, keyVersion: ref.keyVersion, rosterEnc });
        });
        break;
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "conflict") || attempt >= 2) throw err;
        await this.refreshTeams();
      }
    }
    // The new list is the team's now: pick it up.
    await this.refreshTeams();
  }

  /**
   * Whoever had the encryption key a re-confirm replaces may know the team's key: this admin owes the team a new one,
   * whatever the server says (`teamKeyKnown`). Recorded before the re-confirm is sent: the server could keep its answer.
   */
  private async noteReplacedKeys(teamId: string, userId: string, publicKey: string): Promise<void> {
    const s = this.spaces.get(teamId);
    const listed = s?.roster?.current()?.body.members.find((m) => m.userId === userId);
    if (!s || !listed || listed.publicKey === publicKey) return;
    await this.exclusive(async () => {
      if (this.lists.addTeamKeyKnown(teamId, s.version)) await this.saveCache();
    });
    await this.uploadSpaceList();
  }

  /**
   * Teams whose trusted list names this user under another signing key than the account's now (signing-key rotation
   * design §4.5): after a key change, until an admin re-confirms them ("Waiting for an admin to check your new key").
   * They keep the team key they hold and take nothing new meanwhile. Also a team closed at another admin's hand-over
   * whose newest list still names this user under a key this account replaced (two admins who both changed keys, the
   * first one's device): the check with that admin can't pass until they re-confirm this user, and showing the code
   * stores nothing, so the team stays closed until then. Empty while signing-key rotation is off.
   */
  teamsAwaitingReconfirm(): string[] {
    if (!this.rotateSignKey || !this.sign) return [];
    const mine = toB64url(this.sign.publicKey);
    const former = new Set([...this.lists.formerSignKeys()].map(canonicalKey));
    const out: string[] = [];
    for (const s of this.spaces.values()) {
      if (!this.signedTeam(s)) continue;
      if (s.trustState === "waiting_check") {
        const own = s.handover?.own ?? null;
        if (own !== null && own !== mine && former.has(own)) out.push(s.id);
        continue;
      }
      if (s.trustState !== "trusted") continue;
      const own = listedEntry(s.roster?.current(), this.userId);
      // Under a key this account never had, it isn't waiting: someone else is in its place (LISTED_WITH_OTHER_KEYS).
      const listed = own ? canonicalKey(own.signPublicKey) : null;
      if (listed !== null && listed !== mine && former.has(listed)) out.push(s.id);
    }
    return out;
  }

  /**
   * The admins a member can show their code to for a re-confirm (`showCodeForReconfirm`): the admins of the newest
   * member list of the team this device can open, other than this user, with their emails when the server gives them
   * ("" otherwise). Sorted by user id. Empty while signing-key rotation or signed lists are off, or with no list here.
   */
  async reconfirmAdmins(teamId: string): Promise<{ userId: string; email: string }[]> {
    if (!this.signedRosters || !this.rotateSignKey) return [];
    const list = await this.newestListOf(teamId).catch((err: unknown) => {
      if (err instanceof VaultLockedError || (err instanceof ApiError && err.code === "unauthorized")) throw err;
      return null;
    });
    if (!list) return [];
    const ids = list.body.members.filter((m) => m.role === "admin" && m.userId.toLowerCase() !== this.userId.toLowerCase()).map((m) => m.userId);
    if (ids.length === 0) return [];
    const emails = await this.teamAdminEmails(teamId);
    return ids.sort().map((userId) => ({ userId, email: emails?.get(userId) ?? "" }));
  }

  /**
   * The member's side of a re-confirm (signing-key rotation design §4.3), on a device of the user whose account keys
   * changed: the safety-number check of this device's (new) signing key and the key of `adminUserId` in the newest
   * member list of the team this device can open, while that admin runs `reconfirm` on theirs. Each reads out their own
   * code (`groups`) and types the other's. A pass stores nothing here: only the admin's device acts on the check (it
   * signs the list that takes in this user's new keys), so the list's word is enough to name the admin's key: a key
   * the server made up only makes this side miss. That newest list may be past the one this device trusts (an admin's
   * hand-over it waits for a check on), so a team closed here can still be re-confirmed.
   *
   * ROSTER_INVALID unless `adminUserId` is an admin in that list and isn't this user; `unknown_team` for a team the
   * space list doesn't hold as a known team; SIGNED_ROSTERS_OFF while signed lists or signing-key rotation are off.
   */
  async showCodeForReconfirm(teamId: string, adminUserId: string): Promise<CheckSession & { admin: { userId: string; email: string } }> {
    if (!this.signedRosters || !this.rotateSignKey) throw new VaultError(SIGNED_ROSTERS_OFF, "Re-confirming isn't on yet");
    const mine = new Uint8Array(this.signKeys().publicKey);
    const gen = this.lockGen;
    const id = adminUserId.toLowerCase();
    const invalid = () => new VaultError(ROSTER_INVALID, "This person isn't an admin in the team's member list");
    if (id === this.userId.toLowerCase()) throw invalid();
    const list = await this.newestListOf(teamId);
    const admin = list?.body.members.find((m) => m.userId.toLowerCase() === id && m.role === "admin");
    const theirs = admin ? safeB64url(admin.signPublicKey) : null;
    // A key equal to this device's own would compare this device's half with itself.
    if (!admin || !theirs || toB64url(theirs) === toB64url(mine)) throw invalid();
    const email = (await this.teamAdminEmails(teamId))?.get(admin.userId) ?? "";
    const check = await startCheck(
      { userId: this.userId, key: mine },
      { userId: admin.userId, key: theirs },
      async () => {
        if (this.lockGen !== gen) throw new VaultLockedError();
      },
      this.checkLevels.forTeam(teamId),
    );
    return Object.assign(check, { admin: { userId: admin.userId, email } });
  }

  /**
   * The newest member list of a known team this device can open (`openListOf` "newest"), unverified; null when none
   * opens. `unknown_team` for a team the space list doesn't hold as a known team.
   */
  private async newestListOf(teamId: string): Promise<SignedRoster | null> {
    const e = this.lists.entry(teamId);
    const s = this.spaces.get(teamId);
    if (e?.state !== "known" || e.kind !== "team" || !s) throw new VaultError("unknown_team", "Accept the invite to this team first");
    const ctx = this.activateContext();
    if (!ctx) throw new VaultLockedError();
    const { rosters } = await this.api.teamRosters(teamId, 0);
    const found = await s.openListOf(ctx, rosters, "newest");
    found?.key.fill(0);
    return found?.list ?? null;
  }

  /** The team's admins by email (R38), kept for `emailOf`; null when they can't be fetched now. */
  private async teamAdminEmails(teamId: string): Promise<ReadonlyMap<string, string> | null> {
    const admins = await this.api.teamAdmins(teamId).catch(() => null);
    if (!admins) return null;
    const emails = new Map(admins.admins.map((x) => [x.userId, x.email] as const));
    this.adminEmails.set(teamId, emails);
    return emails;
  }

  /**
   * Records `signPublicKey` (b64url) in the space list as a signing key this account replaced, and uploads the list
   * (signing-key rotation design §4.4). An account-key change calls it before it re-keys the list, so the account's
   * other devices take its hand-over lists; `rotateAccountKey` checks that the server's list holds it.
   */
  async addFormerSignKey(signPublicKey: string): Promise<void> {
    await this.exclusive(async () => {
      this.lists.addFormerSignKey(signPublicKey, this.clock().toISOString());
      await this.saveCache();
    });
    await this.uploadSpaceList();
  }

  /**
   * The hand-over lists of an account-key change that replaces the signing key (`rotateAccountKey`'s `handovers`;
   * design §4.4), for every team whose trusted list names this user its only admin who can still sign
   * (`onlyAdminWhoCanSign`: other admins whose own keys changed and weren't re-confirmed yet can't): nobody else can
   * sign a list that takes in the new key. List 1, signed with `oldSign`, is the trusted list with only this user's own entry moved to
   * `next`'s keys; list 2, signed with `next.signKeys`, has the same members. Both are checked with `verifyRosterStep`
   * (`nextRoster`). Built on the team lists as the server has them now: they are fetched again first.
   *
   * HandoverRefusedError for a team that this user administers by the server's word but has no trusted list here
   * (whether another admin could take over can't be told), or one whose current key or list this device can't use.
   */
  async handoverLists(next: NextAccountKeys, oldSign: SignKeys): Promise<HandoverDto[]> {
    if (!this.signedRosters) return [];
    this.requireUnlocked();
    await this.refreshTeams();
    const out: HandoverDto[] = [];
    for (const s of [...this.spaces.values()]) {
      if (!s.confirmed || !this.signedTeam(s)) continue;
      const trusted = s.trustState === "trusted" ? (s.roster?.current() ?? null) : null;
      // Without a trusted list here, the server's word on the role is all there is: an admin by it is refused in
      // `handover` (fail-safe), as whether another admin could take over can't be told.
      const alone = trusted ? await this.onlyAdminWhoCanSign(trusted) : s.dto.role === "admin";
      if (alone) out.push(await this.handover(s, next, oldSign));
    }
    return out;
  }

  /**
   * True when this user is an admin in the team's trusted `list` and no other admin in it can still sign the next
   * list: each one's signing key in the server's members view differs from the listed one (their account keys changed
   * and nobody re-confirmed them yet, design §4.4), or the view doesn't serve them. Such an admin's lists no longer
   * verify, so without a hand-over from this user nobody could ever sign for the team again.
   */
  private async onlyAdminWhoCanSign(list: SignedRoster): Promise<boolean> {
    const me = this.userId.toLowerCase();
    const admins = list.body.members.filter((m) => m.role === "admin" && rosterIdCanonical(m.userId));
    if (!admins.some((m) => m.userId.toLowerCase() === me)) return false;
    const others = admins.filter((m) => m.userId.toLowerCase() !== me);
    if (others.length === 0) return true;
    const { members } = await this.api.listMembers(list.body.teamId);
    return others.every((admin) => {
      const view = members.find((x) => x.userId?.toLowerCase() === admin.userId.toLowerCase() && x.status === "confirmed");
      const served = view?.signPublicKey ? safeB64url(view.signPublicKey) : null;
      return !served || toB64url(served) !== canonicalKey(admin.signPublicKey);
    });
  }

  /** The two hand-over lists of one team (see handoverLists). */
  private async handover(s: TeamSpace, next: NextAccountKeys, oldSign: SignKeys): Promise<HandoverDto> {
    try {
      // Closed here, no key held, or no trusted list at the current key version: nothing to sign the lists on.
      this.requireList(s.id, this.currentKey(s.id).ref);
    } catch (e) {
      if (e instanceof VaultLockedError) throw e;
      throw new HandoverRefusedError(s.id, shownName({ name: s.name }));
    }
    const me = this.userId.toLowerCase();
    return this.withKey(s.id, async (key, ref, ready) => {
      const current = this.requireList(s.id, ref);
      const members = current.body.members.map((m) =>
        m.userId.toLowerCase() === me ? { ...m, signPublicKey: next.signPublicKey, publicKey: next.publicKey, keySig: next.keySig } : m,
      );
      const one = await nextRoster(current, members, { userId: this.userId, keys: oldSign }, key, ref);
      const two = await nextRoster(one, members, { userId: this.userId, keys: next.signKeys }, key, ref);
      const lists = [
        { seq: one.body.seq, rosterEnc: await encryptSignedRoster(key, ref, one) },
        { seq: two.body.seq, rosterEnc: await encryptSignedRoster(key, ref, two) },
      ];
      ready();
      return { teamId: s.id, keyVersion: ref.keyVersion, lists };
    });
  }

  /**
   * True when an admin checked the signing key `entry` of the team's trusted `list` holds (`key`: its team key),
   * so that a new encryption key it vouches for may be taken (rotation, MEMBER_CHECK_NEEDED): this user's own entry;
   * an admin's (made one only after a check, R35; the signer of a first list is the one who signed it); a check
   * that passed on this device in this app run (`checkMember`, `confirm`); or one the lists show came in through
   * a confirm, whose check covered it (`signKeyFromConfirm`). Not a member a team's first signed list took from the
   * server's members view (design §5.6.2) whom nobody checked since.
   */
  private async signKeyChecked(teamId: string, list: SignedRoster, key: Uint8Array, entry: RosterMember): Promise<boolean> {
    if (entry.userId.toLowerCase() === this.userId.toLowerCase() || entry.role === "admin") return true;
    if (this.checkedMembers.get(`${teamId}\n${entry.userId}`) === entry.signPublicKey) return true;
    return signKeyFromConfirm({
      teamId,
      list,
      key,
      userId: entry.userId,
      signPublicKey: entry.signPublicKey,
      rosters: async () => (await this.api.teamRosters(teamId, 0)).rosters,
      keyLinks: async () => (await this.api.teamKeyLinks(teamId, 0)).links,
    });
  }

  /**
   * The first signed list of an existing team (admin, design §5.6.2), as `signFirstList` would sign it now: every
   * member the server lists as confirmed, the encryption key from the team's old member list and the server's
   * signing key and `keySig` for it; only this admin as an admin, the others as members (`listed` marks who is an
   * admin on the server; R35); and those who block it (see `draftFirstList`). Refused
   * for a team that has a signed list already (ROSTER_INVALID) or while signed lists are off.
   */
  async firstListDraft(teamId: string): Promise<FirstListDraft> {
    if (!this.signedRosters) throw new VaultError(SIGNED_ROSTERS_OFF, "Signed member lists aren't on yet");
    return this.withKey(teamId, (key, ref) => this.firstList(teamId, key, ref));
  }

  /**
   * Signs an existing team's first member list (`seq 1`, at the current key version; design §5.6.2) from a draft
   * worked out here and now (`firstListDraft`), never one passed in: FIRST_LIST_BLOCKED while it blocks anyone, and
   * ROSTER_INVALID "The member list changed — review it again." unless it equals `reviewed`, the draft the admin
   * was shown (members, roles, keys, and who is an admin on the server), with nothing sent (R36).
   * It goes up as a signed role change keeping this admin an admin, naming the key version it is under (the
   * server takes the list with it, as the next `seq`, only at the team's current key version). A 409 (a rotation
   * landed since the draft, or another admin signed first) stores nothing here or there: ROSTER_INVALID, "sync
   * and try again". This account then trusts it at once
   * (`trust` with this user as the checked admin), so its other devices open the team without a check; every
   * other member checks once with this admin (`checkWithAdmin`, `checkMember`).
   */
  async signFirstList(teamId: string, reviewed: FirstListDraft): Promise<void> {
    if (!this.signedRosters) throw new VaultError(SIGNED_ROSTERS_OFF, "Signed member lists aren't on yet");
    this.requireUnlocked();
    // The newest old list and key: what the draft is worked out from.
    await this.refreshTeams();
    await this.withKey(teamId, (key, ref, ready) => this.signFirst(teamId, reviewed, key, ref, ready));
    await this.refreshTeams();
    await this.uploadSpaceList();
  }

  /** The part of `signFirstList` under the team key. */
  private async signFirst(teamId: string, reviewed: FirstListDraft, key: Uint8Array, ref: TeamRef, ready: () => void): Promise<void> {
    const draft = await this.firstList(teamId, key, ref);
    if (draft.blocked.length > 0) {
      throw new VaultError(FIRST_LIST_BLOCKED, "Some members' keys can't be vouched for yet; the member list can't be signed");
    }
    if (!sameDraft(draft, reviewed)) throw new VaultError(ROSTER_INVALID, "The member list changed — review it again.");
    const sign = this.signKeys();
    const list = await signRoster({ teamId, seq: 1, keyVersion: ref.keyVersion, prevHash: null, members: draft.members, signer: this.userId }, key, sign);
    const me = { userId: this.userId, publicKey: this.keysDto.publicKey, signPublicKey: toB64url(sign.publicKey) };
    const ok = await verifyStartingList(list, null, key, { checkedAdmin: { userId: this.userId, signPublicKey: sign.publicKey }, me, mustAddMe: false });
    if (!ok.ok) throw new VaultError(ROSTER_INVALID, `This team's member list can't be signed here (${ok.reason})`);
    try {
      const rosterEnc = await encryptSignedRoster(key, ref, list);
      ready();
      await this.api.setMemberRole(teamId, this.userId, { role: "admin", rosterEnc, rosterSeq: 1, keyVersion: ref.keyVersion });
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "conflict")) throw err;
      // The team changed since the draft (a rotation, or another admin signed first): nothing was stored.
      await this.refreshTeams().catch(() => undefined);
      throw new VaultError(ROSTER_INVALID, "This team changed while its member list was being signed; sync and try again");
    }
    await this.exclusive(async () => {
      const s = this.spaces.get(teamId);
      const before = this.lists.entry(teamId)?.trust;
      const trust: TeamTrust = {
        a: this.userId,
        k: await signKeyHash(sign.publicKey),
        s: 1,
        h: await rosterHash(list),
        at: before ? this.nowAfter(before.at) : this.clock().toISOString(),
      };
      if (!s || !this.lists.setTrust(teamId, trust)) return;
      s.roster ??= new RosterTrust(teamId, me, this.ownFormer);
      s.roster.rootAt(list, trust);
      await this.saveCache();
    });
  }

  /** `firstListDraft`, worked out under the current key. */
  private async firstList(teamId: string, key: Uint8Array, ref: TeamRef): Promise<FirstListDraft> {
    if (!this.signedRosters) throw new VaultError(SIGNED_ROSTERS_OFF, "Signed member lists aren't on yet");
    const s = this.spaces.get(teamId)!;
    if (this.signedTeam(s)) throw new VaultError(ROSTER_INVALID, "This team's member list is already signed");
    // Its trust goes in the space list's team entry: a personal vault (or a team the list doesn't hold) has none.
    const e = this.lists.entry(teamId);
    if (e?.state !== "known" || e.kind !== "team") throw new VaultError("unknown_team", "This team isn't one your account knows");
    const { members } = await this.api.listMembers(teamId);
    const self = { userId: this.userId, publicKey: this.keysDto.publicKey, signPublicKey: toB64url(this.signKeys().publicKey), keySig: this.keysDto.keySig ?? "" };
    return draftFirstList({ teamKey: key, ref, rosterEnc: s.dto.rosterEnc ?? null, view: members, self });
  }

  /**
   * Makes a member an admin or a member (admin). With signed lists on, a signed team's change is the next
   * signed list with the role changed (design §5.3), sent with its `seq`; a 409 (the list changed meanwhile)
   * reloads the team list and builds it once more. Refused here (ROSTER_INVALID) when this device's trusted
   * list doesn't make this user an admin or doesn't hold the member. Making a member an admin needs a check
   * with them that passed on this device in this app run (`checkMember`, or the check of `confirm`), for the
   * signing key the trusted list holds for them (CHECK_REQUIRED otherwise, nothing sent): an admin signs the
   * lists every member accepts, so their key must be one somebody checked (R35).
   */
  async setRole(teamId: string, userId: string, role: TeamRole): Promise<void> {
    const s = this.spaces.get(teamId);
    if (!s || !this.signedTeam(s)) {
      await this.api.setMemberRole(teamId, userId, { role });
      return;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await this.withKey(teamId, async (key, ref, ready) => {
          const current = this.requireList(teamId, ref);
          if (current.body.members.find((m) => m.userId === this.userId)?.role !== "admin") {
            throw new VaultError(ROSTER_INVALID, "You're not an admin in this team's member list");
          }
          const listed = current.body.members.find((m) => m.userId === userId);
          if (!listed) throw new VaultError(ROSTER_INVALID, "This member isn't in the team's member list");
          if (role === "admin" && listed.role !== "admin" && this.checkedMembers.get(`${teamId}\n${userId}`) !== listed.signPublicKey) {
            throw new VaultError(CHECK_REQUIRED, "Check the safety number with them before you make them an admin.");
          }
          const members = current.body.members.map((m) => (m.userId === userId ? { ...m, role } : m));
          const next = await nextRoster(current, members, { userId: this.userId, keys: this.signKeys() }, key, ref);
          const rosterEnc = await encryptSignedRoster(key, ref, next);
          ready();
          await this.api.setMemberRole(teamId, userId, { role, rosterEnc, rosterSeq: next.body.seq, keyVersion: ref.keyVersion });
        });
        break;
      } catch (err) {
        if (!(err instanceof ApiError && err.code === "conflict") || attempt >= 2) throw err;
        await this.refreshTeams();
      }
    }
    await this.refreshTeams();
  }

  /**
   * Removes a member (admin) and rotates the team key at once, without them. The rotation never
   * depends on the server saying one is pending: the removal is remembered on this device until a
   * rotation that leaves them out succeeds, so a server that hides it can't keep the old key in use.
   *
   * With signed lists on, removing someone from a signed team needs the list this device trusts
   * (ROSTER_INVALID "sync and try again" without it). Someone in it is removed with one rotation request
   * (design §5.3): the next signed list without them, the new key, and their removal, all or nothing. Their access
   * is stopped first, in a request of its own: the rotation is refused each time the team changes while it is made,
   * so they could otherwise keep themselves in by writing all the time. When the rotation fails after that, they
   * stay listed as `suspended` (no access, not removed yet) and this throws; calling it again finishes it, and
   * `giveAccessBack` calls it off. A team closed at an admin's hand-over (TeamSpace.handover) can still have that admin
   * removed: it then goes on from the list before it. Someone not in it who isn't
   * confirmed (accepted: they never held the key) is a plain removal with no rotation; a confirmed member
   * missing from it (confirmed without being listed) is removed with a key change like a listed one.
   */
  /**
   * `alongWith`: other members whose removal isn't finished (`suspended`) that the admin said to finish in the same
   * step: a rotation stops at every suspended member it doesn't remove, so two of them would block each other.
   * `view`: the members view the admin picked them from (see `hiddenMembers`).
   */
  async remove(
    teamId: string,
    userId: string,
    opts: { alongWith?: readonly string[]; /** Their addresses by user id, for the passwords to change. */ emails?: ReadonlyMap<string, string>; view?: MembersList } = {},
  ): Promise<void> {
    const s = this.spaces.get(teamId);
    if (s && this.signedTeam(s)) {
      this.requireUnlocked();
      const id = userId.toLowerCase();
      if (s.handover?.admin.toLowerCase() === id && this.adminBeforeHandover(s)) return this.removeWithRotation(teamId, id, opts);
      const list = this.signedList(s, this.currentKey(teamId).ref)!;
      if (!list.body.members.some((m) => m.userId.toLowerCase() === id)) {
        // The id shown for someone isn't in the list while someone in the list isn't shown: it may be theirs, and a
        // plain removal of it would leave them the key (security review 2026-12-22).
        // Both in the view the admin saw and in one asked for now: the server can answer them differently.
        if ((opts.view && (await this.hiddenMembers(teamId, opts.view)).length > 0) || (await this.hiddenMembers(teamId)).length > 0) {
          throw new VaultError(
            TRUSTED_MEMBER_MISSING,
            "The server doesn't show everyone in the team's signed member list, so it isn't sure who this is. Nothing was changed.",
          );
        }
        const { members } = await this.api.listMembers(teamId);
        // Confirmed on the server but not in the list this device trusts: they may hold the key (an admin confirmed
        // them without listing them), so they go out with a key change like a listed member, below. Refusing here
        // would leave them in for good, and every later key change would stop on them.
        if (members.find((m) => m.userId?.toLowerCase() === id)?.status === "confirmed") return this.removeWithRotation(teamId, id, opts);
        await this.api.removeMember(teamId, userId);
        // Remembered: a list this device trusts later that has them (one the server held back) owes their removal.
        await this.exclusive(async () => {
          const set = this.removedUnlisted.get(teamId) ?? new Set<string>();
          set.add(id);
          this.removedUnlisted.set(teamId, set);
          await this.saveCache();
        });
        await this.refreshTeams();
        return;
      }
      return this.removeWithRotation(teamId, id, opts);
    }
    await this.api.removeMember(teamId, userId);
    await this.rememberRemoval(teamId, [userId.toLowerCase()]);
    await this.refreshTeams();
    if (this.userKeys && this.owesRotation(this.spaces.get(teamId))) await this.rotate(teamId);
  }

  /** A signed team's removal of a member who may hold the key: their access stopped, then a key change without them. */
  private async removeWithRotation(
    teamId: string,
    id: string,
    opts: { alongWith?: readonly string[]; emails?: ReadonlyMap<string, string> },
  ): Promise<void> {
    const stopped = await this.api.suspendMember(teamId, id).then(
      () => true,
      (e: unknown) => {
        // An older server has no such step, or they are no longer a member (see below).
        if (e instanceof ApiError && e.status === 404) return false;
        throw e;
      },
    );
    // A 404 (an older server, or one that says they are gone) changes nothing below: they are in the list this
    // device trusts, so the removal is remembered and a key change without them runs now, whatever the server says
    // is owed. Someone who really left is "gone" to the server, which accepts their id in the removal list.
    if (!stopped) await this.refreshTeams();
    const removing = new Set([id, ...(opts.alongWith ?? []).map((x) => x.toLowerCase())]);
    // Remembered on this device until a key change without them succeeds (or access is given back): the server
    // can't make an unfinished removal vanish by giving them access back and saying no key change is owed.
    await this.rememberRemoval(teamId, removing);
    const notDone = (why: string) => (stopped ? `They can no longer open this team, but they aren't fully removed yet: ${why}` : why);
    // Stopped, they add no more lists. The one they added last may not be known here yet: the key change builds on it. In its
    // place instead, it left whoever had taken that list on the old team key (security review 2026-12-25, eighth round).
    if (stopped) {
      await this.refreshTeams().catch((e: unknown) => {
        if (!(e instanceof ApiError) || e.code === "unauthorized") throw e;
        throw new VaultError(e.code, notDone(e.message));
      });
    }
    if (this.spaces.get(teamId)?.handover) {
      // Their own hand-over closed the team: opened again on the list before it, now that they are being removed.
      await this.exclusive(async () => {
        const s = this.spaces.get(teamId);
        if (s) await this.activate(s);
      });
      if (this.spaces.get(teamId)?.handover) {
        throw new VaultError(TEAM_TRUST_CONFLICT, notDone("the team's key or member list was changed again since. Check the team with an admin first."));
      }
    }
    const before = this.rotating.get(teamId);
    if (before) await before.catch(() => undefined);
    const labels = new Map([...(opts.emails ?? [])].map(([k, v]) => [k.toLowerCase(), v]));
    const err = await this.track(teamId, this.rotateNow(teamId, removing, labels));
    if (err) throw new VaultError(err.code, notDone(err.message));
    await this.forgetRemoval(teamId, id);
  }

  /**
   * Removals this device still owed that another admin finished: the lists just taken show the person off the team under
   * a new key. Owed any longer, this device would remove them again, unasked, once somebody let them back in (security
   * review 2026-12-23, third round). Kept as removed, so a list that has them again is told (`owedIfListed`).
   *
   * Only a departure in a later list than the one the removal was made from counts (fourth round): an earlier one is of
   * the time before. And when this device didn't see every list since (after a restart it starts at the one the account
   * verified last) while the team's key changed, it can't tell whether they left in between and were let back in: the
   * admin is asked, by the same warning, instead of removing them.
   */
  private async removalsDone(teamId: string, now: SignedRoster): Promise<void> {
    const owed = this.removedMembers.get(teamId);
    const trust = this.spaces.get(teamId)?.roster;
    if (!owed || !trust) return;
    const { seq, keyVersion } = now.body;
    const done: string[] = [];
    let marked = false;
    for (const [u, mark] of owed) {
      const leftAt = trust.lastLeft().get(u);
      const unseen = mark !== null && seq > mark.seq && trust.seenFrom() > mark.seq && keyVersion > mark.keyVersion;
      if ((leftAt !== undefined && leftAt > (mark?.seq ?? 0)) || unseen) done.push(u);
      else if (mark === null || seq > mark.seq) {
        // Still a member up to here.
        owed.set(u, { seq, keyVersion });
        marked = true;
      }
    }
    if (done.length === 0) {
      if (marked) await this.saveCache();
      return;
    }
    const unlisted = this.removedUnlisted.get(teamId) ?? new Set<string>();
    for (const u of done) {
      owed.delete(u);
      unlisted.add(u);
    }
    if (owed.size === 0) this.removedMembers.delete(teamId);
    this.removedUnlisted.set(teamId, unlisted);
    this.view = null;
    await this.saveCache();
  }

  /**
   * A list this device now trusts that has someone removed here while unlisted (removedUnlisted): told on the team
   * (REMOVED_MEMBER_BACK). A list carries no time, so a list the server held back (one confirming them before the
   * removal) can't be told from a later invite by another admin: the admin decides, nothing is removed on its own.
   */
  private async owedIfListed(teamId: string, roster: SignedRoster): Promise<void> {
    const unlisted = this.removedUnlisted.get(teamId);
    if (!unlisted?.size) return;
    const back = roster.body.members.map((m) => m.userId.toLowerCase()).filter((u) => unlisted.has(u));
    if (back.length === 0) return;
    const seen = this.removedBack.get(teamId) ?? new Set<string>();
    for (const u of back) {
      unlisted.delete(u);
      seen.add(u);
    }
    if (unlisted.size === 0) this.removedUnlisted.delete(teamId);
    this.removedBack.set(teamId, seen);
    this.view = null;
    await this.saveCache();
  }

  /** A dropped team taken back: the highest key version it was dropped at stays the lowest one taken (TeamSpace.floor). */
  private keepFloor(teamId: string): void {
    const v = Math.max(this.tombstones.get(teamId) ?? 0, this.floors.get(teamId) ?? 0);
    if (v <= 0) return;
    this.floors.set(teamId, v);
    const s = this.spaces.get(teamId);
    if (s) s.floor = Math.max(s.floor, v);
  }

  private rememberRemoval(teamId: string, userIds: Iterable<string>): Promise<void> {
    return this.exclusive(async () => {
      const set = this.removedMembers.get(teamId) ?? new Map<string, RemovalMark>();
      const list = this.spaces.get(teamId)?.roster?.current()?.body;
      for (const u of userIds) set.set(u.toLowerCase(), list ? { seq: list.seq, keyVersion: list.keyVersion } : null);
      this.removedMembers.set(teamId, set);
      this.view = null;
      await this.saveCache();
    });
  }

  /** Calls off a removal that isn't finished (a `suspended` member): they can use the team again. */
  async giveAccessBack(teamId: string, userId: string): Promise<void> {
    await this.api.unsuspendMember(teamId, userId);
    await this.exclusive(async () => {
      const set = this.removedMembers.get(teamId);
      this.keysInDoubt.delete(teamId);
      if (!set?.delete(userId.toLowerCase())) return;
      if (set.size === 0) this.removedMembers.delete(teamId);
      this.view = null;
      await this.saveCache();
    });
    // The failed key change was about this removal, which is called off.
    const s = this.spaces.get(teamId);
    if (s?.lastError && s.lastError.code !== TEAM_KEY_UNTRUSTED && s.lastError.code !== TEAM_KEY_ANCHOR_MISMATCH) s.lastError = null;
    await this.refreshTeams();
  }

  /**
   * Deletes the trash of My vault for good, and the rows of `also` (see Vault.undecryptable); returns how many. With the
   * password: a stolen session could otherwise destroy what its owner wants back. Only what this device has seen: rows
   * changed after its last sync stay (security review 2026-12-25, eighth round), so sync, and show what there is, first.
   */
  async emptyPersonalTrash(auth: { authKey: string; totpCode?: string }, also?: { itemIds: string[]; folderIds: string[] }): Promise<number> {
    const { removed } = await this.api.emptyTrash({ ...auth, ...also, revision: this.personal.syncedRevision() });
    this.personal.pullAllNext();
    await this.personal.sync();
    return removed;
  }

  /**
   * The team's vault while this device can say what the team's key opens: the team is trusted, on its current key, and
   * synced since the app was opened. On any other device good items could look closed too.
   */
  private judgingVault(teamId: string): Vault | null {
    const s = this.spaces.get(teamId);
    if (!this.userKeys || !s?.confirmed || !s.vault || s.anchorMismatch || s.ipRestricted || s.closedHere() || !this.known.has(teamId)) return null;
    if (s.trustState !== "trusted" && !(s.trustState === "legacy" && !this.signedRosters)) return null;
    return s.currentKey()?.ref.keyVersion === s.dto.keyVersion && s.vault.pullsDone() > 0 ? s.vault : null;
  }

  /** The team's rows no key opens (Vault.undecryptable), for `emptyTrash`; none while this device can't be sure. */
  undecryptable(teamId: string): { itemIds: string[]; folderIds: string[] } {
    const vault = this.judgingVault(teamId);
    try {
      vault?.serverRows(); // throws when they are from before a key change
      return vault?.undecryptable() ?? { itemIds: [], folderIds: [] };
    } catch (e) {
      if (e instanceof StaleKeyError || e instanceof VaultLockedError) return { itemIds: [], folderIds: [] };
      throw e;
    }
  }

  /**
   * Deletes a team's trashed items and folders for good (admin); returns how many. `also` (from `undecryptable`) goes
   * with them, with the password: junk that a member's session put there, which no app shows (security review 2026-12-25,
   * eighth round). Only what still doesn't open right after a sync. Whatever changed after what this device shows now
   * stays: nobody saw it in the trash here.
   */
  async emptyTrash(teamId: string, auth?: { authKey: string; totpCode?: string }, also?: { itemIds: string[]; folderIds: string[] }): Promise<number> {
    const vault = this.spaces.get(teamId)?.vault;
    // Before the sync below, which can bring more.
    const revision = vault?.syncedRevision();
    const named = also && also.itemIds.length + also.folderIds.length > 0 ? await this.stillClosed(teamId, also) : {};
    const { removed } = await this.api.emptyTeamTrash(teamId, { ...auth, ...named, ...(revision === undefined ? {} : { revision }) });
    vault?.pullAllNext();
    await vault?.sync();
    return removed;
  }

  /** What of `also` this device still can't open after a sync, with the key version that holds for. */
  private async stillClosed(teamId: string, also: { itemIds: string[]; folderIds: string[] }) {
    const sure = () => {
      const vault = this.judgingVault(teamId);
      if (!vault) throw new VaultError(TEAM_UNVERIFIED, "This device can't tell right now which items of this team open. Sync, and check the team on the Teams page, then try again.");
      return vault;
    };
    const before = sure();
    const pulls = before.pullsDone();
    await before.sync();
    const vault = sure();
    if (vault !== before || vault.pullsDone() === pulls) throw new VaultError("not_synced", "Can't reach the server. Nothing was deleted; try again when you're online.");
    const { keyVersion } = this.currentKey(teamId).ref;
    vault.serverRows(); // throws when they are from before a key change
    const now = vault.undecryptable();
    const both = (a: string[], b: string[]) => a.filter((id) => b.includes(id));
    return { itemIds: both(now.itemIds, also.itemIds), folderIds: both(now.folderIds, also.folderIds), keyVersion };
  }

  /**
   * A team this user administers, with an open vault, that the server or a removal made here says needs a new key,
   * or whose trusted list still has this user's encryption key from before an account-key change (account-key new
   * keypair design §3.2): whoever had the old account key holds that key, so a key change is owed whatever the
   * server says. The same while the team is on a key the space list says such a person may know (`teamKeyKnown`): a
   * hand-over puts the new encryption key in the list at the change itself, and a re-confirm does so for a member.
   * And a team stuck behind a list of this account that nobody can open (`ownListBroken`): the key change replaces it.
   *
   * Accepted risk (voluntary leaves): a member's own leave reaches admins only through the server (`rotationPending`,
   * `pendingRemovals`). A server that hides a departure from the signed list is caught in `rotateWith`
   * (TRUSTED_MEMBER_MISSING); but one that colludes with the leaver and keeps them listed as confirmed simply leaves
   * them a member, and they get the next team key. No client-side fix helps: a signed departure statement only proves a
   * leave the server chooses to deliver, and the leaver held the key until then anyway. Admins see who is a member.
   */
  private owesRotation(s: TeamSpace | undefined): s is TeamSpace & { vault: Vault } {
    return (
      this.canRotate(s) &&
      (s.dto.rotationPending === true || this.vaultKeyKnown(s) || this.teamKeyKnown(s) || (this.removedMembers.get(s.id)?.size ?? 0) > 0 || this.listedWithFormerKey(s) || s.ownListBroken)
    );
  }

  /** True for a personal vault still on a key someone else may know since an account-key change, whatever the server says. */
  private vaultKeyKnown(s: TeamSpace): boolean {
    const rekey = this.lists.vaultRekey(s.id);
    return !!rekey && s.version <= rekey.v;
  }

  /** True for a team still on a key someone who had this user's, or a re-confirmed member's, old account key may know. */
  private teamKeyKnown(s: TeamSpace): boolean {
    return !this.isPersonal(s.id) && s.version > 0 && s.version <= this.lists.teamKeyKnown(s.id);
  }

  /** Throws VAULT_KEY_CHANGE_NEEDED for such a vault: nothing new is sent under a key someone else may know. */
  private requireOwnKey(teamId: string): void {
    const s = this.spaces.get(teamId);
    if (s && this.vaultKeyKnown(s)) throw new VaultError(VAULT_KEY_CHANGE_NEEDED, VAULT_KEY_CHANGE_MESSAGE);
  }

  /** A personal vault by the account's own space list (never by the server's member count). */
  private isPersonal(id: string): boolean {
    return this.lists.entry(id)?.kind === "personal";
  }

  /** Records a personal vault's new key in the space list, on the server before the key itself goes there. */
  private async recordVaultKey(id: string, key: Uint8Array, ref: TeamRef): Promise<void> {
    const h = await teamKeyAnchor(key, ref);
    await this.exclusive(async () => {
      this.lists.addVaultKey(id, ref.keyVersion, h);
      await this.saveCache();
    });
    await this.uploadSpaceList();
    if (this.lists.waiting()) {
      const e = this.lists.lastError();
      throw new VaultError(e?.code ?? "space_list", e?.message ?? "Your list of vaults couldn't be saved, so this vault's key was not changed yet");
    }
  }

  /** True when the list this device trusts for the team names this user with another encryption key than theirs now. */
  private listedWithFormerKey(s: TeamSpace): boolean {
    // The list as trusted here, without `signedList`'s checks: a device behind on the list owes nothing it can see yet.
    const list = s.roster?.current() ?? null;
    const mine = listedEntry(list, this.userId);
    return !!mine && mine.publicKey !== this.keysDto.publicKey;
  }

  /** A team this user administers (`roleOf`: the trusted list's role, signed lists on), with an open vault. */
  private canRotate(s: TeamSpace | undefined): s is TeamSpace & { vault: Vault } {
    return !!s && !!s.vault && s.confirmed && (this.isPersonal(s.id) || this.roleOf(s) === "admin");
  }

  /** Leaves a team; it is wiped from this device at once, and dropped on the user's other devices. */
  async leave(teamId: string): Promise<void> {
    await this.api.removeMember(teamId, this.userId);
    await this.forget(teamId);
  }

  async rename(teamId: string, name: string): Promise<void> {
    this.requireOwnKey(teamId);
    const { nameEnc, version } = await this.withKey(teamId, async (key, ref, ready) => {
      const nameEnc = await encryptTeamName(key, ref, name);
      ready();
      await this.api.renameTeam(teamId, { nameEnc, keyVersion: ref.keyVersion });
      return { nameEnc, version: ref.keyVersion };
    });
    await this.exclusive(async () => {
      const s = this.spaces.get(teamId);
      // Only the name, as sent: the rest of the answer (the key version above all) is judged like any team entry.
      if (!s || s.version !== version) return;
      s.setName(name, nameEnc);
      await this.saveCache();
      this.emit();
    });
  }

  /**
   * Deletes a team (admin; needs the account password's auth key, and a TOTP code when 2FA is on).
   * It is dropped on the user's other devices too.
   */
  async deleteTeam(teamId: string, authKey: string, totpCode?: string): Promise<void> {
    await this.api.deleteTeam(teamId, { authKey, ...(totpCode !== undefined ? { totpCode } : {}) });
    await this.forget(teamId);
  }

  /**
   * My open invites (also refreshes the team list). An invite alone does not make its team known:
   * the server lists invites, so only accepting one does (`acceptInvite`).
   */
  async invites(): Promise<InviteForMeDto[]> {
    const res = await this.refreshTeams();
    for (const i of res.invites) this.inviteTeams.set(i.id, i.teamId);
    return res.invites;
  }

  /**
   * The user knows this team: an unverified one (TeamView.unverified) is shown and used like any
   * other, and a rejoined one (`rejoinedTeams`) takes the key it is listed with, on trust.
   */
  async acknowledgeTeam(teamId: string): Promise<void> {
    await this.exclusive(async () => {
      const s = this.spaces.get(teamId);
      if (!s) return;
      this.known.add(teamId);
      this.keepFloor(teamId);
      this.tombstones.delete(teamId);
      if (s.rejoin) {
        s.rejoin = false;
        s.offer(s.dto, this.clock().toISOString());
        await this.activate(s);
      }
      // Keeps the kind the list already has: a vault created on another device stays personal.
      const kind = this.lists.entry(teamId)?.kind ?? (this.personalIds.has(teamId) ? "personal" : "team");
      this.lists.set(teamId, { state: "known", kind });
      // The key just taken (if any) goes up with the entry, in the same upload.
      await this.writeAnchors();
      await this.saveCache();
      this.emit();
    });
    await this.uploadSpaceList();
    // A rejoined team's space opens empty: fetch it now.
    await this.spaces.get(teamId)?.vault?.sync();
  }

  /**
   * Confirmed teams that stay closed because the sealed key the server has for this user doesn't open: nobody can use
   * them, they count towards the team limit and they stop an account-key change (a stolen session can make them: security
   * review 2026-12-25, eighth round). Never one that is closed for another reason (a check, the IP allowlist, a device
   * that isn't confirmed). Asks the server: a device whose account key was replaced elsewhere is signed out, so its
   * old key never makes a good team look like this.
   */
  async teamsThatDontOpen(): Promise<TeamThatDoesntOpen[]> {
    const me = this.requireUnlocked();
    const ready = this.unlockedSince();
    const { teams } = await this.api.listTeams();
    const out: TeamThatDoesntOpen[] = [];
    for (const d of teams) {
      if (d.status !== "confirmed" || !d.wrappedTeamKey || d.keyVersion === null || d.ipRestricted) continue;
      if (this.spaces.get(d.id)?.vault) continue;
      const opens = await openTeamKey(me, d.wrappedTeamKey, { teamId: d.id, keyVersion: d.keyVersion }, this.userId).then(
        (k) => (k.fill(0), true),
        (e: unknown) => !(e instanceof DecryptError),
      );
      ready();
      if (opens) continue;
      let way: TeamThatDoesntOpen["way"] = "leave";
      if (d.role === "admin") {
        // Its only admin can't leave.
        const admins = await this.api.teamAdmins(d.id).then((r) => r.admins, () => null);
        way = admins === null ? null : admins.some((a) => a.userId !== this.userId) ? "leave" : "delete";
      }
      out.push({ id: d.id, role: d.role, memberCount: d.memberCount, createdAt: d.createdAt ?? null, way });
    }
    return out;
  }

  /**
   * Vaults only this user is in, whose key opens with theirs, that stay closed because the account's list of teams and
   * vaults has no key for them: that list was lost (a stolen session can overwrite it: security review 2026-12-25,
   * eighth round), and there is no one to check with. Only `acceptOwnVault` opens one: the server, or that session, could make up a vault,
   * and seal a key it knows, just as well.
   */
  async ownVaultsToAccept(): Promise<OwnVaultToAccept[]> {
    const out: OwnVaultToAccept[] = [];
    for (const s of [...this.spaces.values()]) {
      const key = await this.lostVaultKey(s);
      if (!key) continue;
      const name = s.dto.nameEnc ? await decryptTeamName(key, { teamId: s.id, keyVersion: s.version }, s.dto.nameEnc).catch(() => null) : null;
      key.fill(0);
      if (name !== null) out.push({ id: s.id, name, createdAt: s.dto.createdAt ?? null });
    }
    return out;
  }

  /** The key of a vault `ownVaultsToAccept` lists; null for anything else. The caller wipes it. */
  private async lostVaultKey(s: TeamSpace): Promise<Uint8Array | null> {
    const me = this.requireUnlocked();
    const d = s.dto;
    const anchor = this.lists.entry(s.id)?.anchor;
    if (!this.lists.received() || this.lists.unvouched() || s.trustState !== "waiting_check" || s.vault || s.rejoin || s.anchorMismatch) return null;
    if (s.sealed.size > 0 || (anchor && !("reset" in anchor)) || this.lists.vaultRekey(s.id) || this.teamTrust(s.id) || s.seenSigned) return null;
    if (d.status !== "confirmed" || d.role !== "admin" || d.memberCount !== 1 || (d.rosterSeq ?? null) !== null || d.ipRestricted || !d.wrappedTeamKey) return null;
    return openTeamKey(me, d.wrappedTeamKey, { teamId: s.id, keyVersion: s.version }, this.userId).catch(() => null);
  }

  /**
   * The user says a vault `ownVaultsToAccept` lists is theirs, after a warning: the account trusts the key it has now,
   * and it opens on every device. That key is replaced right away: an account-key change that didn't have the vault in the
   * list left no mark on it, so someone with the old account key may know it (security review 2026-12-25, ninth round).
   */
  async acceptOwnVault(id: string): Promise<void> {
    this.requireUnlocked();
    await this.exclusive(async () => {
      const s = this.spaces.get(id);
      const key = s ? await this.lostVaultKey(s) : null;
      if (!s || !key) throw new VaultError("unknown_team", "That vault isn't waiting for this any more");
      const anchor = { v: s.version, h: await teamKeyAnchor(key, { teamId: id, keyVersion: s.version }), at: this.clock().toISOString() };
      key.fill(0);
      this.known.add(id);
      this.personalIds.add(id);
      this.keepFloor(id);
      this.tombstones.delete(id);
      this.lists.set(id, { state: "known", kind: "personal", anchor });
      this.lists.addVaultRekey(id, s.version);
      await this.activate(s);
      await this.saveCache();
      this.emit();
    });
    await this.uploadSpaceList();
    await this.spaces.get(id)?.vault?.sync();
  }

  /**
   * True while this device waits for another of the account's devices to confirm its view of the account
   * (fresh-device rollback design): teams with no key held here stay closed (DEVICE_UNVOUCHED). Opening the vault on
   * another device answers it; `vouchThisDevice` is for a user who has none.
   */
  deviceUnvouched(): boolean {
    return this.lists.unvouched();
  }

  /**
   * The user vouches for this device's view of the account: they have no other device to confirm it. An explicit
   * action, after a warning: a server could be showing this device an older state of the account (for example from
   * before someone was removed from a team), and nothing else here can tell. The waiting teams then open.
   */
  async vouchThisDevice(): Promise<void> {
    this.requireUnlocked();
    await this.exclusive(async () => {
      if (!this.lists.unvouched()) return;
      this.lists.vouchSelf();
      await this.saveCache();
      for (const s of this.spaces.values()) await this.activate(s);
      if (await this.writeAnchors()) await this.saveCache();
      this.emit();
    });
    await this.uploadSpaceList();
    for (const s of this.spaces.values()) await s.vault?.sync();
  }

  /**
   * "Reset this team's trusted key" (spec §5.5): the way out when the team's anchor was written from
   * a forged key. Only for a team in `mismatchedTeams()` that check again doesn't apply to (else
   * VaultError `unknown_team`: a key taken here after the anchor is the suspect, and check again is its
   * way out). The UI confirms the master password before calling this. Needs the account unlocked.
   *
   * The new anchor is a real one dated before the anchor it replaces (the first real anchor wins, so it
   * beats that anchor in every merge on every device, also where it is still held in a cached or pending
   * list), and the entry is set `known` (an explicit user action, at now). A bare reset is never uploaded.
   *
   * - This device holds a key from before the real anchor it fails (`heldKeyMismatch`, not
   *   `canCheckAgain`): that key is kept and anchored, at the time this device took it when known (so
   *   a device that took a different key after that is offered check again, not this reset), else 1ms
   *   before the anchor it replaces. Nothing the server offers is taken; the team opens here at once.
   * - Otherwise (no key here, or a key from before a reset anchor): the team's keys and local vault cache
   *   are forgotten on this device (zeroed, sealed copies dropped; queued and refused writes never
   *   uploaded); the team stays, and the next key the server offers is taken on trust. Only then is its
   *   anchor written and uploaded (`finishResets`): 1ms before a real anchor replaced (no later than the
   *   time the key was taken), or 1ms after a reset replaced. Until a key comes (offline, or none
   *   offered), nothing goes up; the reset waits across reloads.
   *
   * An anchor time that can't be read (an older cache) gives no bound to write before: VaultError
   * `team_key`, nothing changes.
   */
  async resetTeamAnchor(teamId: string): Promise<void> {
    this.requireUnlocked();
    const kept = await this.exclusive(async () => {
      const s = this.spaces.get(teamId);
      if (!s || !s.anchorMismatch || !s.confirmed || this.canCheckAgain(s)) {
        throw new VaultError("unknown_team", "That team's key is not in question");
      }
      // Reset again while a reset waits (its offered key didn't open): it still replaces the same anchor.
      const replaces = this.pendingResets.get(teamId) ?? this.lists.entry(teamId)?.anchor;
      if (!replaces) throw new VaultError("unknown_team", "That team's key is not in question");
      if (this.heldKeyMismatch(s)) {
        await this.anchorHeldKey(s);
        return true;
      }
      if (!("reset" in replaces) && msBefore(replaces.at) === null) throw unreadableAnchorTime();
      this.pendingResets.set(teamId, replaces);
      // The reset replaces the anchor the conflict was recorded against.
      this.lists.clearConflict(teamId);
      this.known.add(teamId);
      this.tombstones.delete(teamId);
      s.rejoin = false;
      await this.wipeTeamLocally(s);
      return false;
    });
    if (!kept) {
      await this.offerTeamAfresh(teamId);
      await this.backfillAnchors();
    }
    await this.uploadSpaceList();
    await this.spaces.get(teamId)?.vault?.sync();
  }

  /**
   * The reset on a device that holds a key from before the real anchor it fails: the anchor of the key
   * held here (its current version), at `anchorTimeReplacing`. The conflict recorded here is forgotten,
   * and the held key is checked against the new anchor, which opens the team again. Runs inside
   * `exclusive`.
   */
  private async anchorHeldKey(s: TeamSpace): Promise<void> {
    const replaces = this.lists.entry(s.id)?.anchor;
    const current = s.currentKey();
    if (!replaces || "reset" in replaces || !current) throw new VaultError("unknown_team", "That team's key is not in question");
    const at = this.anchorTimeReplacing(replaces, s.trustedAt);
    if (at === null) throw unreadableAnchorTime();
    await this.setResetAnchor(s, { v: current.ref.keyVersion, h: await teamKeyAnchor(current.key, current.ref), at });
    await this.activate(s);
    await this.saveCache();
    this.emit();
  }

  /**
   * The anchors of resets made here (`pendingResets`) whose next key this device has taken now: set with
   * `lists.set` (it replaces whatever anchor the entry holds), at `anchorTimeReplacing`. Returns whether
   * anything changed. Runs inside `exclusive`.
   */
  private async finishResets(): Promise<boolean> {
    if (!this.userKeys) return false;
    let changed = false;
    for (const [id, replaces] of [...this.pendingResets]) {
      const s = this.spaces.get(id);
      if (!s) {
        this.pendingResets.delete(id);
        continue;
      }
      if (!this.pendingResetApplies(id)) {
        // A different real anchor arrived since the reset (another device's): it is not overwritten. The
        // key taken (or offered) is judged by it like any other.
        this.pendingResets.delete(id);
        await this.activate(s);
        changed = true;
        continue;
      }
      if (!s.confirmed || s.rejoin) continue;
      const current = s.currentKey();
      if (!current) {
        if (s.sealed.size > 0 && !s.anchorMismatch) {
          // The key offered was taken but doesn't open: listed with the reset again (which drops it), so
          // this is not a dead end. The reset stays pending, for the anchor it replaced.
          s.anchorMismatch = true;
          s.lastError = { code: TEAM_KEY_ANCHOR_MISMATCH, message: "The key the server offered for this team can't be opened", at: this.clock().toISOString() };
          changed = true;
        }
        continue;
      }
      const at = this.anchorTimeReplacing(replaces, s.trustedAt);
      // Checked when the reset was made; a cache edited since gets the reset's own fallback: after now.
      const h = await teamKeyAnchor(current.key, current.ref);
      this.pendingResets.delete(id);
      await this.setResetAnchor(s, { v: current.ref.keyVersion, h, at: at ?? this.clock().toISOString() });
      changed = true;
    }
    return changed;
  }

  /**
   * A reset made here is still pending for `id` and the list's anchor is still the one it replaced (or a
   * reset, or none): the next key is taken on trust. Another real anchor that arrived since ends it.
   */
  private pendingResetApplies(id: string): boolean {
    const replaces = this.pendingResets.get(id);
    if (!replaces) return false;
    const now = this.lists.entry(id)?.anchor;
    return !now || "reset" in now || JSON.stringify(now) === JSON.stringify(replaces);
  }

  /**
   * When the anchor a reset writes is dated, to win every merge against the anchor it replaces:
   * - a real anchor: 1ms before it, or the time this device took the key it anchors (`trustedAt`) when
   *   that is earlier, so a device that took a different key after this one is the late one (offered check
   *   again), and a future-dated anchor's skew isn't inherited. Null when the time can't be read.
   * - a reset (one an older build wrote, or replayed): 1ms after it, as over any reset.
   */
  private anchorTimeReplacing(replaces: TeamKeyAnchor, trustedAt: string | null): string | null {
    if ("reset" in replaces) return this.nowAfter(replaces.at);
    const before = msBefore(replaces.at);
    const taken = trustedAt !== null && ISO_MS.test(trustedAt) && trustedAt < replaces.at ? trustedAt : null;
    if (before === null) return taken;
    return taken !== null && taken < before ? taken : before;
  }

  /** The entry set `known` with the reset's new anchor (an explicit user action), its conflict forgotten. */
  private async setResetAnchor(s: TeamSpace, anchor: TeamKeyAnchor): Promise<void> {
    const kind = this.lists.entry(s.id)?.kind ?? (this.personalIds.has(s.id) ? "personal" : "team");
    this.lists.set(s.id, { state: "known", kind, anchor });
    this.lists.clearConflict(s.id);
    this.known.add(s.id);
    this.tombstones.delete(s.id);
    s.rejoin = false;
  }

  /**
   * "Check again on this device" (spec §5.5b): for a team `MismatchedTeam.canCheckAgain` offers it for
   * (a held key, taken after the real anchor was written, that fails it), drop everything this device
   * holds for the team (keys zeroed, local cache, queued and refused writes) and wait for the key the
   * server offers next, which is checked against the anchor like a first key. Writes nothing to the
   * space list, uploads nothing and needs no master password: the account's anchor stays as it is. An
   * anchor conflict recorded here for the team is forgotten (this device no longer holds the key that
   * failed the winning anchor). A forged offer is refused again; offline, the team stays closed (no
   * key) until the next sync offers one. Any team `canCheckAgain` doesn't offer it for (a first-key
   * mismatch, a reset anchor, a key held from before the anchor, any other team): VaultError
   * `unknown_team`. Needs the account unlocked.
   */
  async checkTeamAgain(teamId: string): Promise<void> {
    this.requireUnlocked();
    await this.exclusive(async () => {
      const s = this.spaces.get(teamId);
      if (!s || !this.canCheckAgain(s)) throw new VaultError("unknown_team", "That team's key is not in question");
      await this.wipeTeamLocally(s);
      // This device's key failed the anchor that won a conflict here; once it is dropped, this device has
      // no part in it, and the next key is checked against that anchor.
      this.lists.clearConflict(teamId);
      await this.saveCache();
    });
    await this.offerTeamAfresh(teamId);
    await this.spaces.get(teamId)?.vault?.sync();
  }

  /** MismatchedTeam.heldKeyMismatch: a mismatched team, a key held here, and a real anchor (under a conflict, the one that won). */
  private heldKeyMismatch(s: TeamSpace): boolean {
    const anchor = this.lists.entry(s.id)?.anchor;
    return s.anchorMismatch && s.confirmed && s.currentKey() !== null && !!anchor && !("reset" in anchor);
  }

  /**
   * MismatchedTeam.canCheckAgain, and exactly what `checkTeamAgain` accepts: a held-key mismatch where
   * this device took its key after the anchor was written.
   */
  private canCheckAgain(s: TeamSpace): boolean {
    const anchor = this.lists.entry(s.id)?.anchor;
    if (!this.heldKeyMismatch(s) || !anchor) return false;
    return s.trustedAt !== null && s.trustedAt >= anchor.at;
  }

  /**
   * Every key the space held is untrusted: wipe its local cache (rows, queued and refused writes) as
   * dropTeam does, close the vault and zero the keys, so nothing made under them is ever uploaded, and
   * clear the mismatch (a still-forged offer flags it again, a genuine one opens it). The space stays;
   * `activate` opens a fresh vault under the key taken next, which syncs the team from the server.
   * Runs inside `exclusive`.
   */
  private async wipeTeamLocally(s: TeamSpace): Promise<void> {
    // That it has signed lists was proven under a key held here; a fresh start doesn't make the server's word enough.
    const signed = s.seenSigned;
    // Nor does it end the wait for a check with an admin who handed over.
    const handover = s.handover;
    // Nor the one after another list took the place of a trusted one.
    const { fork, links } = s;
    await s.wipe(this.storage, this.userId);
    s.seenSigned = signed;
    s.handover = handover;
    s.fork = fork;
    s.links = links;
    s.vault = null;
    s.vaultVersion = null;
    s.anchorMismatch = false;
    s.lastError = null;
    await this.saveCache();
    this.emit();
  }

  /**
   * The server's current entry, offered afresh (a key this device held is not re-taken from its own
   * copy of the entry). Offline: the next sync offers it.
   */
  private async offerTeamAfresh(teamId: string): Promise<void> {
    try {
      await this.refreshTeams();
    } catch (err) {
      if (err instanceof ApiError && err.code === "unauthorized") throw err;
      const s = this.spaces.get(teamId);
      if (s) this.setError(s, this.errorOf(err));
    }
  }

  /**
   * Accepts an invite: the team then waits for an admin to confirm this user (not in `teams()` yet).
   * The user's other devices trust it too, unless this device dropped it before (then it waits for
   * an acknowledgement, see `rejoinedTeams`, or for the check with the admin, see `checkWithAdmin`).
   */
  async acceptInvite(inviteId: string): Promise<void> {
    const teamId =
      this.inviteTeams.get(inviteId) ?? (await this.api.listTeams()).invites.find((i) => i.id === inviteId)?.teamId;
    // Accepted, the vault would count as a team, and the record of which of its keys to trust with it (security review
    // 2026-12-22). Ids are compared without case, as the server may write them either way.
    const own = teamId?.toLowerCase();
    if ([...this.lists.personalVaults(), ...this.personalIds].some((id) => id.toLowerCase() === own)) {
      throw new VaultError(INVITE_REFUSED, "This invite names one of your own vaults, so it isn't a real one. Nothing was changed.");
    }
    await this.api.acceptInvite(inviteId);
    // Before the team is opened below.
    if (teamId !== undefined) await this.exclusive(async () => this.lists.noteInvited(teamId));
    await this.refreshTeams();
    if (teamId === undefined) return;
    await this.exclusive(async () => {
      if (this.tombstones.has(teamId)) return;
      this.known.add(teamId);
      this.witnessed.add(teamId);
      this.lists.set(teamId, { state: "known", kind: "team" });
      await this.saveCache();
      this.emit();
    });
    await this.uploadSpaceList();
  }

  async declineInvite(inviteId: string): Promise<void> {
    await this.api.declineInvite(inviteId);
  }

  /** The "passwords to change" list (admins), decrypted. */
  async notes(teamId: string): Promise<TeamNotes> {
    return this.withKey(teamId, async (key, ref) => {
      this.requireNotes(teamId);
      const notesEnc = this.spaces.get(teamId)?.dto.notesEnc;
      return notesEnc ? await decryptTeamNotes(key, ref, notesEnc) : { removals: [] };
    });
  }

  /** Throws while the server left the notes out and this device holds none: they must not read as empty, nor be replaced. */
  private requireNotes(teamId: string): void {
    const s = this.spaces.get(teamId);
    if (s?.dto.notesLeftOut) throw notesUnavailable();
  }

  /** Saves the "passwords to change" list (admins), e.g. with items ticked off. */
  async saveNotes(teamId: string, notes: TeamNotes): Promise<void> {
    this.requireOwnKey(teamId);
    this.requireNotes(teamId);
    const { notesEnc, version } = await this.withKey(teamId, async (key, ref, ready) => {
      const notesEnc = await encryptTeamNotes(key, ref, notes);
      ready();
      await this.api.putTeamNotes(teamId, { notesEnc, keyVersion: ref.keyVersion });
      return { notesEnc, version: ref.keyVersion };
    });
    await this.exclusive(async () => {
      const s = this.spaces.get(teamId);
      if (!s || s.dto.keyVersion !== version) return;
      s.dto = { ...s.dto, notesEnc };
      await this.saveCache();
    });
  }

  /** Personal vaults the account knows that the server doesn't list (any more): deleted, or hidden by it. */
  missingVaults(): string[] {
    return this.lists.personalVaults().filter((id) => this.spaces.get(id)?.dto.status !== "confirmed");
  }

  /** The name of a vault in `missingVaults`, when this device had it open since the last unlock; null otherwise. */
  missingVaultName(id: string): string | null {
    return this.droppedNames.get(id) ?? null;
  }

  /**
   * The user's word that these `missingVaults` are gone: taken off the account's list, on every device. Exactly the
   * ones the user was shown (`ids`), never one the server hid since; one it lists again meanwhile stays. Listed again
   * later, a vault opens only after the user acknowledges it (`rejoinedTeams`).
   */
  async forgetMissingVaults(ids: readonly string[]): Promise<void> {
    for (const id of ids) if (this.missingVaults().includes(id)) await this.forget(id);
  }

  /** The user's own leave or delete: wiped here, and dropped in the space list. */
  private async forget(teamId: string): Promise<void> {
    await this.exclusive(async () => {
      const here = this.spaces.has(teamId);
      await this.dropTeam(teamId, true);
      // One the user leaves goes altogether; of one the server hid first, the counts stay.
      if (here) this.droppedCounts.delete(teamId);
      const kind = this.lists.entry(teamId)?.kind ?? (this.personalIds.has(teamId) ? "personal" : "team");
      this.personalIds.delete(teamId);
      this.lists.set(teamId, { state: "dropped", kind, highestVersion: this.tombstones.get(teamId) ?? 0 });
      await this.saveCache();
      this.emit();
    });
    await this.uploadSpaceList();
  }

  /** Fetches the team list and applies it (as a personal sync does). */
  private async refreshTeams(): Promise<TeamsList> {
    const res = await this.api.listTeams();
    await this.exclusive(() => this.applyTeams(res.teams));
    return res;
  }

  // ---- moving items ----

  /**
   * Of `items` (items the server says moved from the personal vault into a team), the ones an open team of this
   * account holds after syncing it: true with the same content (only those personal copies go, Vault movedTo), false
   * with other content. A member picks the id and the save count of what they write, so neither proves a move
   * (security review 2026-12-23). A team whose sync didn't reach the server confirms nothing, nor a team copy that is
   * an older save than the personal one (eighth review). Then the others are null: the user may have moved them there
   * (security review 2026-12-26, eleventh round). Also for a team that isn't open here, but not for one the user never took
   * part in: whoever has a session can make one, and could keep it from answering.
   */
  async heldInTeams(items: readonly { id: string; payload?: ItemPayload }[]): Promise<ReadonlyMap<string, boolean | null>> {
    // A move to a team leaves the password history behind.
    const content = ({ passwordHistory: _, editSeq: __, ...rest }: ItemPayload) => JSON.stringify(rest);
    const want = new Map(items.map((i) => [i.id, i.payload]));
    const held = new Map<string, boolean>();
    let allAsked = true;
    for (const s of [...this.spaces.values()]) {
      const notAsked = () => {
        if (this.known.has(s.id)) allAsked = false;
      };
      const vault = s.vault;
      if (!vault) {
        notAsked();
        continue;
      }
      try {
        const before = vault.pullsDone();
        await vault.sync();
        // A stale cache confirms nothing: only a pull that completed just now counts.
        if (vault.pullsDone() === before) {
          notAsked();
          continue;
        }
        for (const i of vault.items()) {
          if (!want.has(i.id) || held.get(i.id)) continue;
          const mine = want.get(i.id);
          held.set(i.id, !mine || (!olderSave(mine, i.payload) && content(mine) === content(i.payload)));
        }
      } catch {
        // Locked, closed or offline: nothing confirmed by this team.
        notAsked();
      }
    }
    return allAsked ? held : new Map(items.map((i) => [i.id, held.get(i.id) ?? null]));
  }

  /**
   * Moves a personal item into a team: decrypts it, encrypts it under a fresh item key wrapped by
   * the team key, and moves the row (it keeps its id). Then both spaces sync. An item with local
   * changes is synced first; one that still has unsynced changes is refused. Its password history goes along only to
   * a personal vault, never to a team.
   */
  async moveToTeam(itemId: string, teamId: string, folderId: string | null): Promise<void> {
    const openTeam = () => {
      this.currentKey(teamId);
      this.requireOwnKey(teamId);
      const open = this.spaces.get(teamId)?.vault;
      if (!open) throw new VaultError("not_found", "No such team");
      if (!this.known.has(teamId)) {
        throw new VaultError(TEAM_UNVERIFIED, "This team was added without an invite you accepted; confirm you know it first");
      }
      return open;
    };
    openTeam();
    const hasLocal = () =>
      this.personal.pendingWrites().some((w) => w.id === itemId) || this.personal.rejected().some((r) => r.id === itemId);
    if (hasLocal()) await this.personal.sync();
    if (hasLocal()) throw new VaultError("not_synced", "This item has changes that are not synced yet");
    // Only now: that sync may have dropped the team, closed it or changed its key.
    const vault = openTeam();
    const item = this.personal.items().find((i) => i.id === itemId);
    if (!item) throw new VaultError("not_found", "No such item");
    if (item.deletedAt !== null) throw new VaultError("invalid_argument", "Restore the item before moving it");
    await this.withKey(teamId, async (key, ref, ready) => {
      // Teammates get the current password only: an old one may still be in use elsewhere. A vault only this user is in
      // keeps the history.
      const payload = this.team(teamId)?.kind === "personal" ? item.payload : { ...item.payload, passwordHistory: [] };
      const enc = await encryptTeamItem(key, ref, itemId, payload);
      if (enc.payloadEnc.length > MAX_PAYLOAD_CHARS) throw new VaultError(ITEM_TOO_LARGE, ITEM_TOO_LARGE_MESSAGE);
      ready();
      if (this.spaces.get(teamId)?.vault !== vault) throw new VaultError("not_found", "No such team");
      await this.api.moveItemToTeam(itemId, {
        teamId,
        keyVersion: ref.keyVersion,
        folderId,
        wrappedItemKey: enc.wrappedItemKey,
        payloadEnc: enc.payloadEnc,
        baseRevision: item.revision,
      });
    });
    // The personal delta lists the id in `moved`, which drops the personal copy once the team holds it.
    await vault.sync();
    await this.personal.sync();
  }

  /** Saves a copy of a team item as a new personal item; returns its id. */
  async copyToPersonal(itemId: string, teamId: string): Promise<string> {
    const item = this.spaces
      .get(teamId)
      ?.vault?.items()
      .find((i) => i.id === itemId);
    if (!item) throw new VaultError("not_found", "No such item");
    return this.personal.saveItem(null, item.payload, null);
  }

  // ---- lock ----

  /** Locks every space and wipes the private key and every team key held in memory. */
  lock(): void {
    this.lockGen++;
    this.personal.lock();
    this.lists.lock();
    this.droppedNames.clear();
    for (const s of this.spaces.values()) s.lock();
    this.userKeys?.privateKey.fill(0);
    this.userKeys = null;
    this.sign?.privateKey.fill(0);
    this.sign = null;
    this.emit();
  }

  /** True while the account's stored signing key is someone else's: it can't change teams until `replaceSignKey`. */
  signKeyNotOurs(): boolean {
    return this.foreignSignKey;
  }

  /**
   * The account's own signing key, "" while the stored one is someone else's: a member list signed with that one would root
   * a team without a check with an admin (security review 2026-12-26, tenth round).
   */
  private ownSignPublicKey(): string {
    return this.foreignSignKey ? "" : (this.keysDto.signPublicKey ?? "");
  }

  /**
   * Makes a signing key of this account's own and stores it in place of the one that isn't (`signKeyNotOurs`), with the
   * password (and the 2FA code when on). `accountKey` stays the caller's to wipe.
   */
  async replaceSignKey(accountKey: Uint8Array, auth: { currentAuthKey: string; totpCode?: string }): Promise<void> {
    if (!this.userKeys || this.closed) throw new VaultLockedError();
    const replaces = this.keysDto.signPublicKey;
    if (!this.foreignSignKey || !replaces || !this.api.replaceSignKey) throw new VaultError("conflict", "Your signing key is in order already");
    const gen = this.lockGen;
    const { keys, upload } = await createSignKeys(accountKey);
    const mine = { ...upload, keySig: signEncryptionKey(keys, this.userId, this.userKeys.publicKey) };
    try {
      await this.api.replaceSignKey({ ...mine, replaces, ...auth });
    } catch (e) {
      keys.privateKey.fill(0);
      throw e;
    }
    this.keysDto = { ...this.keysDto, ...mine };
    this.foreignSignKey = false;
    // Locked meanwhile: the next unlock opens it.
    if (this.lockGen !== gen || this.closed) keys.privateKey.fill(0);
    else this.sign = keys;
    this.emit();
  }

  /**
   * The account's signing key (Ed25519). Throws VaultLockedError while locked, SIGN_KEYS_UNAVAILABLE when its upload failed
   * at unlock, SIGN_KEY_MISMATCH while the stored one isn't ours.
   */
  signKeys(): SignKeys {
    if (!this.userKeys) throw new VaultLockedError();
    if (this.foreignSignKey) {
      throw new VaultError(SIGN_KEY_MISMATCH, "The signing key on your account isn't yours, so nothing can be changed in teams. Replace it in the web app, under Settings > Security.");
    }
    if (!this.sign) throw new VaultError(SIGN_KEYS_UNAVAILABLE, "Your signing key couldn't be uploaded yet. Unlock again when online.");
    return this.sign;
  }

  /**
   * Signs a request that changes a team (the api's `sign`): with only a stolen session, someone could otherwise replace a
   * team's key and items with junk for good (security review 2026-12-25, eighth round). Null while locked, or when the
   * signing key couldn't be uploaded yet: it goes unsigned then, which the server refuses once the account has signed.
   */
  readonly signTeamChange: TeamChangeSigner = async (r) => (this.sign ? signTeamChange(this.sign, { userId: this.userId, ...r }) : null);

  /** Opens the keypair again and hands every space its key. `userKeys` null: the one opened before. */
  async unlock(accountKey: Uint8Array, userKeys: UserKeysDto | null): Promise<void> {
    if (this.closed) throw new VaultLockedError();
    const gen = this.lockGen;
    const stored = userKeys ?? this.keysDto;
    assertSignKeyKept(this.keysDto, stored);
    const keys = await openUserKeys(accountKey, stored);
    let opened: Awaited<ReturnType<typeof ensureSignKeys>>;
    try {
      const had = this.keysDto.signPublicKey !== undefined && !this.foreignSignKey;
      opened = await ensureSignKeys(this.api, accountKey, this.userId, stored, keys.publicKey, this.reloadUserKeys, had);
    } catch (err) {
      keys.privateKey.fill(0);
      throw err;
    }
    if (this.lockGen !== gen || this.closed) {
      // Locked again while the keys were opening: that lock wins.
      keys.privateKey.fill(0);
      opened.sign?.privateKey.fill(0);
      throw new VaultLockedError();
    }
    this.userKeys?.privateKey.fill(0);
    this.sign?.privateKey.fill(0);
    this.keysDto = opened.dto;
    this.userKeys = keys;
    this.sign = opened.sign;
    this.foreignSignKey = opened.notOurs === true;
    await this.personal.unlock(personalCrypto(accountKey));
    if (this.lockGen !== gen) {
      this.personal.lock();
      throw new VaultLockedError();
    }
    this.lists.unlock(spaceListCrypto(accountKey, this.userId, this.signedRosters));
    const anchored = await this.exclusive(async () => {
      for (const s of this.spaces.values()) await this.activate(s);
      const changed = await this.writeAnchors();
      await this.saveCache();
      this.emit();
      return changed;
    });
    if (anchored) await this.uploadSpaceList();
  }

  /** Ends the account for good (sign-out): closes and locks every space. */
  close(): void {
    this.closed = true;
    this.personal.close();
    for (const s of this.spaces.values()) s.vault?.close();
    this.storage.close();
    this.lock();
  }

  /** Resolves once nothing this account writes to storage is under way: after `close()`, before storage is cleared. */
  written(): Promise<void> {
    return this.storage.written();
  }

  // ---- internals ----

  private requireUnlocked(): UserKeys {
    if (!this.userKeys) throw new VaultLockedError();
    return this.userKeys;
  }

  /** This user as a roster entry: their own public key, known on this device. */
  private selfInRoster(): { userId: string; publicKey: string } {
    return { userId: this.userId, publicKey: this.keysDto.publicKey };
  }

  /**
   * Runs `fn` with the team's current key: a copy, wiped afterwards. The live key is zeroed by a lock or when the team
   * is dropped, also while something is being encrypted under it. `ready()` throws once this unlock has ended: call it
   * right before sending, because what was signed after a lock is signed with a wiped key.
   */
  private async withKey<T>(teamId: string, fn: (key: Uint8Array, ref: TeamRef, ready: () => void) => Promise<T>): Promise<T> {
    const ready = this.unlockedSince();
    const { key, ref } = this.currentKey(teamId);
    const copy = new Uint8Array(key);
    try {
      return await fn(copy, ref, ready);
    } finally {
      copy.fill(0);
    }
  }

  /** Throws VaultLockedError once the account was locked after this call, also when it is unlocked again. */
  private unlockedSince(): () => void {
    const gen = this.lockGen;
    return () => {
      if (this.lockGen !== gen || !this.userKeys) throw new VaultLockedError();
    };
  }

  /**
   * The current key of a confirmed team (VaultLockedError while locked). The live one: `withKey` for anything that
   * awaits while it uses the key.
   */
  private currentKey(teamId: string): { key: Uint8Array; ref: TeamRef } {
    this.requireUnlocked();
    const s = this.spaces.get(teamId);
    if (!s?.confirmed) throw new VaultError("not_found", "No such team");
    if (s.anchorMismatch) throw new VaultError(TEAM_KEY_ANCHOR_MISMATCH, "This team's key doesn't match the one your account trusts");
    if (s.trustState === "conflict") throw new VaultError(TEAM_TRUST_CONFLICT, "This team's member list doesn't match on your devices — check again with an admin");
    // Closed on this device (activate): nothing is written under its key either, a rename, notes or a confirm.
    if (s.closedHere()) throw new VaultError(TEAM_TRUST_CONFLICT, "This team is closed on this device until it is checked again");
    const current = s.currentKey();
    if (!current) throw new VaultError("team_key", "The team key is not available");
    return current;
  }

  /**
   * Loads the cached team list and sealed keys, removes cached spaces of teams it no longer holds
   * (left over by an interrupted removal) and opens the cached teams.
   */
  private async loadCache(): Promise<void> {
    const cached = await this.storage.loadTeams(this.userId);
    if (cached && cached.userId === this.userId) {
      for (const id of cached.known ?? []) this.known.add(id);
      for (const id of cached.witnessed ?? []) this.witnessed.add(id);
      for (const id of cached.personal ?? []) this.personalIds.add(id);
      for (const r of cached.removedMembers ?? []) {
        this.removedMembers.set(r.teamId, new Map(r.userIds.map((u, i) => [u, r.marks?.[i] ?? null])));
      }
      for (const r of cached.removedUnlisted ?? []) this.removedUnlisted.set(r.teamId, new Set(r.userIds));
      for (const r of cached.removedBack ?? []) this.removedBack.set(r.teamId, new Set(r.userIds));
      for (const n of cached.keyNotes ?? []) this.keyNotes.set(n.teamId, { ...(n.last ? { last: n.last } : {}), members: new Map(n.members) });
      for (const f of cached.versionFloors ?? []) this.floors.set(f.teamId, f.keyVersion);
      this.lists.load(cached);
      for (const t of cached.dropped ?? []) this.tombstones.set(t.teamId, t.highestVersion);
      for (const d of cached.droppedCounts ?? []) this.droppedCounts.set(d.teamId, d.rows);
      for (const r of cached.pendingResets ?? []) this.pendingResets.set(r.teamId, r.replaces);
      const mismatched = new Set(cached.anchorMismatch ?? []);
      const trustedAt = new Map((cached.trustedAt ?? []).map((t) => [t.teamId, t]));
      const checkedAnchor = new Map((cached.checkedAnchor ?? []).map((c) => [c.teamId, c.anchor]));
      const seenSigned = new Set(cached.signedTeams ?? []);
      const held = new Set(cached.teams.map((t) => t.id));
      for (const id of seenSigned) if (!held.has(id)) this.droppedSigned.add(id);
      const handovers = new Map((cached.handovers ?? []).map(({ teamId, ...mark }) => [teamId, mark]));
      for (const [id, mark] of handovers) if (!held.has(id)) this.droppedHandovers.set(id, mark);
      const links = new Map((cached.listLinks ?? []).map(({ teamId, ...l }) => [teamId, l]));
      const forks = new Map((cached.forks ?? []).map(({ teamId, ...f }) => [teamId, f]));
      for (const [id, l] of links) if (!held.has(id)) this.droppedLinks.set(id, l);
      for (const [id, f] of forks) if (!held.has(id)) this.droppedForks.set(id, f);
      const ownErrors = new Map((cached.ownEntryErrors ?? []).map(({ teamId, ...e }) => [teamId, { code: TEAM_KEY_UNTRUSTED, ...e }]));
      for (const [id, e] of ownErrors) if (!held.has(id)) this.droppedOwnErrors.set(id, e);
      const names = new Map((cached.names ?? []).map(({ teamId, ...n }) => [teamId, n]));
      const renamed = new Map((cached.renamed ?? []).map(({ teamId, ...r }) => [teamId, r]));
      for (const [id, n] of names) if (!held.has(id)) this.droppedNamed.set(id, n);
      for (const [id, r] of renamed) if (!held.has(id)) this.droppedRenamed.set(id, r);
      this.checkLevels.load(cached.checkLevels ?? []);
      const at = this.clock().toISOString();
      const sealedKeys = (await this.heldKeysStillOpen(cached)) ? cached.sealedKeys : this.forgetHeldKeys(cached);
      for (const d of cached.teams) {
        const keys = sealedKeys.filter((k) => k.teamId === d.id);
        const s = new TeamSpace(d, new Map(keys.map((k) => [k.keyVersion, k.wrappedTeamKey])), this.floors.get(d.id) ?? 0);
        s.rejoin = this.tombstones.has(d.id);
        s.trustedAt = trustedAt.get(d.id)?.at ?? null;
        s.takenOnTrust = trustedAt.get(d.id)?.onTrust ?? false;
        s.checkedAnchor = checkedAnchor.get(d.id) ?? null;
        s.seenSigned = seenSigned.has(d.id);
        s.handover = handovers.get(d.id) ?? null;
        s.links = links.get(d.id) ?? null;
        s.fork = forks.get(d.id) ?? null;
        s.ownEntryError = ownErrors.get(d.id) ?? null;
        s.named = names.get(d.id) ?? null;
        s.renamed = renamed.get(d.id) ?? null;
        if (mismatched.has(d.id)) {
          // Still closed after a reload (no key is taken by it); activation checks a held key again.
          s.anchorMismatch = true;
          s.lastError = { code: TEAM_KEY_ANCHOR_MISMATCH, message: "This team's key doesn't match the one your account trusts", at };
        }
        this.spaces.set(d.id, s);
      }
    }
    for (const space of await this.storage.listSpaces(this.userId)) {
      if (space === PERSONAL_SPACE || this.spaces.get(space)?.confirmed) continue;
      const kept = await this.unsentOf(space);
      if (kept) this.leftBehind.set(space, kept.pending.length + kept.rejected.length);
      else await this.storage.removeSpace(this.userId, space);
    }
    this.tellLeftBehind();
    await this.exclusive(async () => {
      for (const s of this.spaces.values()) await this.activate(s);
    });
  }

  /**
   * False when the cached sealed team keys were sealed to another encryption key than the account's now: an
   * account-key change with a new keypair on another device (account-key new keypair design §3.2). They open nothing
   * here any more, and keeping them would make the server's copy sealed to the new key look like a forged key.
   */
  private async heldKeysStillOpen(cached: CachedTeams): Promise<boolean> {
    if (cached.sealedTo !== undefined) return cached.sealedTo === this.keysDto.publicKey;
    const one = cached.sealedKeys[0];
    if (!one || !this.userKeys) return true;
    try {
      const key = await openTeamKey(this.userKeys, one.wrappedTeamKey, { teamId: one.teamId, keyVersion: one.keyVersion }, this.userId);
      key.fill(0);
      return true;
    } catch (err) {
      if (err instanceof DecryptError) return false;
      throw err;
    }
  }

  /**
   * Drops the held sealed keys, so each team takes its key as a new device does (checked against the space list's
   * anchor). The highest version held stays the lowest one taken (the team's floor): the server can't use the drop
   * to bring back an older key. All of them count as known to whoever had the old account key (`noteHeldBefore`).
   */
  private forgetHeldKeys(cached: CachedTeams): CachedTeams["sealedKeys"] {
    for (const k of cached.sealedKeys) {
      this.floors.set(k.teamId, Math.max(this.floors.get(k.teamId) ?? 0, k.keyVersion));
    }
    for (const [id, v] of [...this.tombstones, ...this.floors]) this.lists.noteHeldBefore(id, v);
    this.lists.noteListedBefore();
    this.lists.outdate();
    return [];
  }

  private saveCache(): Promise<void> {
    const v: CachedTeams = {
      userId: this.userId,
      teams: [...this.spaces.values()].map((s) => s.dto),
      sealedKeys: [...this.spaces.values()].flatMap((s) => s.cachedKeys()),
      sealedTo: this.keysDto.publicKey,
      known: [...this.known],
      witnessed: [...this.witnessed],
      dropped: [...this.tombstones].map(([teamId, highestVersion]) => ({ teamId, highestVersion })),
      ...(this.droppedCounts.size > 0 ? { droppedCounts: [...this.droppedCounts].map(([teamId, rows]) => ({ teamId, rows })) } : {}),
      personal: [...this.personalIds],
      removedMembers: [...this.removedMembers].map(([teamId, ids]) => ({ teamId, userIds: [...ids.keys()], marks: [...ids.values()] })),
      removedUnlisted: [...this.removedUnlisted].map(([teamId, ids]) => ({ teamId, userIds: [...ids] })),
      removedBack: [...this.removedBack].map(([teamId, ids]) => ({ teamId, userIds: [...ids] })),
      keyNotes: [...this.keyNotes].flatMap(([teamId, n]) =>
        n.last || n.members.size > 0 ? [{ teamId, ...(n.last ? { last: n.last } : {}), members: [...n.members] }] : [],
      ),
      versionFloors: [...this.floors].map(([teamId, keyVersion]) => ({ teamId, keyVersion })),
      ...this.lists.cacheFields(),
      anchorMismatch: [...this.spaces.values()].filter((s) => s.anchorMismatch).map((s) => s.id),
      signedTeams: [
        ...new Set([...this.droppedSigned, ...[...this.spaces.values()].filter((s) => s.seenSigned).map((s) => s.id)]),
      ],
      handovers: [
        ...[...this.droppedHandovers].map(([teamId, mark]) => ({ teamId, ...mark })),
        ...[...this.spaces.values()].flatMap((s) => (s.handover ? [{ teamId: s.id, ...s.handover }] : [])),
      ],
      listLinks: [
        ...[...this.droppedLinks].map(([teamId, l]) => ({ teamId, ...l })),
        ...[...this.spaces.values()].flatMap((s) => (s.links ? [{ teamId: s.id, ...s.links }] : [])),
      ],
      forks: [
        ...[...this.droppedForks].map(([teamId, f]) => ({ teamId, ...f })),
        ...[...this.spaces.values()].flatMap((s) => (s.fork ? [{ teamId: s.id, ...s.fork }] : [])),
      ],
      ownEntryErrors: [
        ...this.droppedOwnErrors,
        ...[...this.spaces.values()].flatMap((s) => (s.ownEntryError ? [[s.id, s.ownEntryError] as const] : [])),
      ].map(([teamId, { message, at, list }]) => ({ teamId, message, at, ...(list ? { list } : {}) })),
      renamed: [
        ...[...this.droppedRenamed].map(([teamId, r]) => ({ teamId, ...r })),
        ...[...this.spaces.values()].flatMap((s) => (s.renamed ? [{ teamId: s.id, ...s.renamed }] : [])),
      ],
      names: [
        ...[...this.droppedNamed].map(([teamId, n]) => ({ teamId, ...n })),
        ...[...this.spaces.values()].flatMap((s) => (s.named ? [{ teamId: s.id, ...s.named }] : [])),
      ],
      checkLevels: this.checkLevels.entries(),
      trustedAt: [...this.spaces.values()].flatMap((s) => (s.trustedAt !== null ? [{ teamId: s.id, at: s.trustedAt, ...(s.takenOnTrust ? { onTrust: true as const } : {}) }] : [])),
      checkedAnchor: [...this.spaces.values()].flatMap((s) => (s.checkedAnchor !== null ? [{ teamId: s.id, anchor: s.checkedAnchor }] : [])),
      pendingResets: [...this.pendingResets].map(([teamId, replaces]) => ({ teamId, replaces })),
    };
    return this.storage.saveTeams(this.userId, v);
  }

  /**
   * Now, or 1ms after `at` when that is later (an anchor time from another device's clock). An `at` that
   * doesn't parse sets no lower bound (it must never throw inside sync or unlock).
   */
  private nowAfter(at: string): string {
    const now = this.clock().toISOString();
    const t = Date.parse(at);
    if (!Number.isFinite(t)) return now;
    const after = new Date(t + 1);
    return Number.isFinite(after.getTime()) && after.toISOString() > now ? after.toISOString() : now;
  }

  private errorOf(e: unknown): SyncError {
    const at = this.clock().toISOString();
    if (e instanceof ApiError) return { code: e.code, message: e.serverBody ? plainServerMessage(e.message) : e.message, at };
    if (e instanceof VaultError) return { code: e.code, message: e.message, at };
    return { code: "client_error", message: e instanceof Error ? e.message : String(e), at };
  }

  private emit(): void {
    this.view = null;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // A listener's failure must not break the account.
      }
    }
  }
}

/**
 * 1ms before `at`, as `toISOString` writes it and sorting before `at` as a string (anchors merge on
 * that order); null when `at` doesn't parse or there is no such time.
 */
function msBefore(at: string): string | null {
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return null;
  const before = new Date(t - 1);
  if (!Number.isFinite(before.getTime())) return null;
  const iso = before.toISOString();
  return ISO_MS.test(iso) && iso < at ? iso : null;
}

/** An anchor time as the wire takes it (`toISOString`, UTC, milliseconds). */
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const unreadableAnchorTime = () =>
  new VaultError("team_key", "This team's trusted key can't be reset on this device: the time of the key your account trusts can't be read");

/** The same members, in the same order, with the same keys and roles, and the same admins on the server. */
function sameDraft(x: FirstListDraft, y: FirstListDraft): boolean {
  const members = (d: FirstListDraft) =>
    JSON.stringify(d.members.map((m) => [m.userId, m.publicKey, m.signPublicKey, m.keySig, m.role]));
  const listed = (d: FirstListDraft) => JSON.stringify((d.listed ?? []).map((m) => [m.userId, m.role, m.adminOnServer]));
  return members(x) === members(y) && listed(x) === listed(y);
}

/** The bytes of a b64url string, or null when it isn't one. */
function safeB64url(s: string): Uint8Array | null {
  try {
    return fromB64url(s);
  } catch {
    return null;
  }
}

/** A b64url key in one spelling (as `toB64url` writes it), so two spellings of the same bytes compare equal. */
function canonicalKey(s: string): string {
  const bytes = safeB64url(s);
  return bytes ? toB64url(bytes) : s;
}

/**
 * True when the admin members view serves `entry`'s member (confirmed) under another signing key than the list
 * holds, with a `keySig` by that key over the encryption key it serves: new account keys, to re-confirm.
 */
function servesNewKeys(view: MembersList["members"], entry: RosterMember): boolean {
  const m = view.find((x) => x.userId?.toLowerCase() === entry.userId.toLowerCase() && x.status === "confirmed");
  const sign = m?.signPublicKey ? safeB64url(m.signPublicKey) : null;
  const pub = m?.publicKey ? safeB64url(m.publicKey) : null;
  if (!sign || !pub || !m?.keySig || toB64url(sign) === canonicalKey(entry.signPublicKey)) return false;
  return verifyEncryptionKey(sign, entry.userId, pub, m.keySig);
}
