import { ApiError, createApiClient, type ApiClient, type Tokens, type UserKeysDto } from "@vault/api-client";
import {
  DecryptError,
  KDF_MIN,
  VaultError,
  assertKdfParams,
  createAccount,
  deriveLoginKeys,
  type KdfParams,
  deriveRecoveryAuth,
  openAccountKey,
  recoverAccount,
  rewrapForNewPassword,
  createRecoveryMaterial,
} from "@vault/core";
import {
  LOGIN_ATTEMPT_TTL_MS,
  LOGIN_EXPIRED,
  LOGIN_EXPIRED_MESSAGE,
  assertLoginMatchesPrelogin,
  assertSignKeyKept,
  assertSignKeyOurs,
  PASSWORD_CHANGED_ELSEWHERE,
  PASSWORD_CHANGED_MESSAGE,
  ROTATION_UNCERTAIN,
  USER_KEYS_CHANGED,
  Vault,
  VaultAccount,
  cacheIsStale,
  compareAccountKey,
  followKeyChange,
  keyChangeNotice,
  keyVersionOfRecord,
  materialApplied,
  moveCacheToNewKey,
  replyLost,
  rotateAccountKey,
  withKeyId,
  otherKeyRecords,
  rememberKeyId,
  wrapKeysForRecords,
  type KeyChangeAnswer,
  type AccountApi,
  type RotatedAccount,
  type VaultStorage,
  nothingHeld,
  unsyncedCount,
} from "@vault/vault-client";
import { deviceName as defaultDeviceName } from "./device";
import type { AccountCache, AccountRecord } from "./idb-storage";

// ---- auto-lock ----

export const AUTO_LOCK_KEY = "vault.autoLockMinutes";
/** Minutes; 0 means never. */
export const AUTO_LOCK_CHOICES = [1, 5, 15, 60, 0] as const;
export const DEFAULT_AUTO_LOCK_MINUTES = 15;

export function getAutoLockMinutes(local: Storage): number {
  let raw: string | null;
  try {
    raw = local.getItem(AUTO_LOCK_KEY);
  } catch {
    raw = null;
  }
  const n = raw === null ? NaN : Number(raw);
  return (AUTO_LOCK_CHOICES as readonly number[]).includes(n) ? n : DEFAULT_AUTO_LOCK_MINUTES;
}

/** Fired on window when the auto-lock setting changes, so a running idle timer can restart. */
export const AUTO_LOCK_EVENT = "vault:autolock";

export function setAutoLockMinutes(local: Storage, minutes: number): void {
  local.setItem(AUTO_LOCK_KEY, String(minutes));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(AUTO_LOCK_EVENT));
}

/** What counts as activity: pointer, keyboard, scrolling, and the tab becoming visible again. */
const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "visibilitychange"];
/** Backstop check: hidden tabs throttle timers, so the deadline is also checked on a tick. */
export const IDLE_TICK_MS = 15_000;

/**
 * Calls `onIdle` once when `timeoutMs` have passed since the last activity on `target`. 0 disables
 * it. The time gone by is measured, not taken from a timer firing on time: at each check the most either of two clocks
 * moved is added up. The computer's clock (`now`) also runs while it sleeps but can be set back; `monotonic` can't be,
 * but may stand still in sleep (security review 2026-12-23). It
 * is checked on a timer, on a 15 s tick and on every event before that event counts as activity,
 * so a tab hidden for longer than the timeout locks the moment it becomes visible. Hiding the tab
 * is not activity. Returns a function that stops the timers and the listeners.
 */
export function createIdleLock(o: {
  timeoutMs: number;
  onIdle: () => void;
  target: EventTarget & { visibilityState?: DocumentVisibilityState };
  now?: () => number;
  monotonic?: () => number;
}): () => void {
  if (o.timeoutMs <= 0) return () => {};
  const now = o.now ?? (() => Date.now());
  const monotonic = o.monotonic ?? (() => performance.now());
  let wall = now();
  let mono = monotonic();
  /** Time since the last activity, as added up so far. */
  let idle = 0;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    done = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    clearInterval(tick);
    for (const e of ACTIVITY_EVENTS) o.target.removeEventListener(e, onEvent);
  };
  /** Locks when the deadline has passed; true when it did. */
  const expired = () => {
    if (done) return true;
    const [w, m] = [now(), monotonic()];
    idle += Math.max(0, w - wall, m - mono);
    [wall, mono] = [w, m];
    if (idle < o.timeoutMs) return false;
    stop();
    o.onIdle();
    return true;
  };
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!expired()) arm();
    }, Math.max(0, o.timeoutMs - idle));
  };
  const onEvent = (e: Event) => {
    if (expired()) return;
    if (e.type === "visibilitychange" && o.target.visibilityState === "hidden") return;
    idle = 0;
    arm();
  };
  const tick = setInterval(expired, IDLE_TICK_MS);
  for (const e of ACTIVITY_EVENTS) o.target.addEventListener(e, onEvent, { passive: true });
  arm();
  return stop;
}

// ---- session ----

export const LAST_USER_KEY = "vault.lastUser";

/** The user id in a stored LAST_USER_KEY value; null when it can't be read. */
const lastUserOf = (raw: string): string | null => {
  try {
    const v = JSON.parse(raw) as { userId?: unknown };
    return typeof v?.userId === "string" ? v.userId : null;
  } catch {
    return null;
  }
};
/** Set while a rotation's new recovery key isn't saved yet, so a closed tab still leaves the user a warning. */
export const unsavedRecoveryFlag = (userId: string) => `vault.recoveryUnsaved.${userId}`;
/** The value of that mark when a recovery set it (a rotation sets "1"). */
const RECOVERED = "recovery";
export const refreshKey = (userId: string) => `${REFRESH}${userId}`;
const REFRESH = "vault.refresh.";
const SIGN_OUT = "vault.signOut.";
/** The token that can only end the session whose refresh token is stored next to it. */
const signOutKey = (userId: string) => `${SIGN_OUT}${userId}`;
/** After a sign-out the server didn't confirm: what this browser held is gone, but its session may still be open. */
export const SIGN_OUT_UNSURE_NOTICE =
  "You are signed out here, but the server didn't confirm it. To be sure, sign in again and end the old session under Settings, Devices.";
/** A sign-in that ended because the user left the page or another one started. */
export const LOGIN_CANCELLED = "login_cancelled";
/** `rotateAccountKey` refused: changes made on this device are still waiting to reach the server. */
export const PENDING_CHANGES = "pending_changes";
/** The notice after a rotation that went through while the new recovery key couldn't be shown (see `rotateAccountKey`). */
export const ROTATED_KEY_UNSEEN =
  "Your vault was re-encrypted, but it closed before you said you saved your new recovery key. Your old recovery key no longer works. If you didn't save the new one, make another under Settings > Security.";
/** Set when a recovery is sent, until its new recovery key is saved. By email: who the user is isn't known yet. */
const recoveredFlag = (email: string) => `vault.recoveryUnsaved.email.${email.trim().toLowerCase()}`;
/** The notice at the next sign-in after a recovery whose new recovery key the user never said they saved. */
export const RECOVERED_KEY_UNSEEN =
  "Your master password was reset with your recovery key, but the page closed before you said you saved your new recovery key. The old one may no longer work. If you didn't save the new one, make another under Settings > Security.";
/** The notice after a rotation whose outcome the server never told. */
export const ROTATION_UNKNOWN =
  "The server stopped answering while your vault was being re-encrypted, so it isn't clear whether that went through. If your recovery key no longer works, make a new one under Settings > Security.";
export const SYNC_INTERVAL_MS = 60_000;
export const WRITE_SYNC_DEBOUNCE_MS = 1_000;

export type Phase = "loading" | "anon" | "locked" | "unlocked";
export type SessionState = { phase: Phase; userId: string | null; email: string | null };

/** A server session this tab opened itself: its sign-out token (null from an older server) and its tokens. */
type OwnSession = { mark: string | null; tokens: Tokens };

/** The result of prelogin + one Argon2 run. Re-used as is when the server asks for a TOTP code. */
export type LoginAttempt = {
  readonly email: string;
  readonly authKey: string;
  readonly wrapKey: Uint8Array;
  /** The wrap keys for this device's records of the email that have another salt (see `wrapKeysForRecords`). */
  readonly oldWrapKeys?: Uint8Array[] | undefined;
  /** What the user said when an earlier try stopped on a changed account key. */
  readonly answer?: KeyChangeAnswer | undefined;
  /** What pre-login gave: the login reply must name the same (assertLoginMatchesPrelogin). */
  readonly salt: string;
  readonly kdf: KdfParams;
  /** When it was made: the 2FA code is taken for LOGIN_ATTEMPT_TTL_MS at most. */
  readonly at: number;
  /** Which sign-in of this tab it is: only the latest one, on a page nobody left, may open anything. */
  readonly turn: number;
};

/**
 * Recovery after the recovery key checked out. `rewrap` (the new password's keys) is kept only to
 * re-send the same material with a TOTP code or after a lost reply. The password itself is not kept:
 * a password given again is checked against `material` with one more Argon2 run.
 */
export type RecoveryState = {
  readonly email: string;
  readonly recoveryAuth: string;
  readonly accountKey: Uint8Array;
  /** When the recovery key was taken: the new password is taken for RECOVERY_TTL_MS at most (ninth review). */
  readonly at: number;
  rewrap: {
    material: Awaited<ReturnType<typeof rewrapForNewPassword>>;
    /** The new recovery key sent with it (the one just used stops working). */
    recovery: Awaited<ReturnType<typeof createRecoveryMaterial>>;
  } | null;
};

/** How long a recovery waits for its new master password (ninth review): as long as a sign-in's 2FA step. */
export const RECOVERY_TTL_MS = LOGIN_ATTEMPT_TTL_MS;
/** `VaultError` code: the recovery took longer than RECOVERY_TTL_MS. */
export const RECOVERY_EXPIRED = "recovery_expired";
export const RECOVERY_EXPIRED_MESSAGE = "The recovery took too long. Enter your recovery key again.";

/** `VaultError` code: finishRecovery was asked to re-send kept keys, but none are kept (enter the new password again). */
export const RECOVERY_PASSWORD_NEEDED = "recovery_password_needed";
export const RECOVERY_PASSWORD_NEEDED_MESSAGE = "Enter your new master password again.";

/** Whether `password` is the one `material` was made from: one Argon2 run with its salt and KDF. */
async function sameRewrapPassword(material: RecoveryRewrap["material"], password: string): Promise<boolean> {
  const { authKey, wrapKey } = await deriveLoginKeys(password, material.salt, material.kdf);
  wrapKey.fill(0);
  return authKey === material.authKey;
}

type RecoveryRewrap = NonNullable<RecoveryState["rewrap"]>;

/** Wipes a recovery's keys (it can't be finished after). */
export function wipeRecovery(r: RecoveryState): void {
  r.accountKey.fill(0);
  r.rewrap = null;
}

export class WrongPasswordError extends VaultError {
  constructor() {
    super("wrong_password", "Wrong master password");
    this.name = "WrongPasswordError";
  }
}

export class WrongRecoveryKeyError extends VaultError {
  constructor() {
    super("wrong_recovery_key", "That recovery key does not match this account");
    this.name = "WrongRecoveryKeyError";
  }
}

export type SessionDeps = {
  storage: VaultStorage & AccountCache;
  local: Storage;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Minimum KDF cost accepted from the server (tests may lower it). */
  kdfMin?: { memoryKiB: number; iterations: number };
  deviceName?: string;
  /** Where `online` and `focus` fire (defaults to window); also `storage`, for a sign-out in another tab. */
  events?: EventTarget;
  /** The clock (tests). */
  now?: () => number;
  /** Cleared on lock and sign-out (a copied password must not outlive the session). */
  clipboard?: { clearNow(): Promise<void> | void };
  /**
   * The single-writer lock (defaults to `navigator.locks`). Null, or a browser without Web Locks,
   * means no cross-tab guard: the session just proceeds (see `Session`).
   */
  locks?: WriterLocks | null;
  /** Where the account's vault and team calls go (defaults to `api`; tests pass an in-memory server). */
  accountApi?: AccountApi;
  /**
   * Signed member lists for the account (`AccountOptions.signedRosters`; design §5.7). Left out, the account's
   * default applies: on (release B). main.tsx sets it from the build (`signedRostersFromEnv`).
   */
  signedRosters?: boolean;
  /**
   * Whether an account-key change also replaces the signing key (`AccountOptions.rotateSignKey`). Left out: the account default (off); the build passes on unless switched off.
   * main.tsx sets it from the build (`rotateSignKeyFromEnv`).
   */
  rotateSignKey?: boolean;
};

/**
 * Whether this build turns signed member lists on: yes (release B), unless it is built with
 * `VITE_SIGNED_ROSTERS=false`, a way back to release A for a build that must work beside old apps.
 */
export function signedRostersFromEnv(env: { VITE_SIGNED_ROSTERS?: string }): boolean {
  return env.VITE_SIGNED_ROSTERS !== "false";
}

/**
 * Whether this build replaces the signing key with the account key: yes, unless it is built with
 * `VITE_ROTATE_SIGN_KEY` as `0` or `false`. Off, a stolen old account key keeps its signing key valid.
 */
export function rotateSignKeyFromEnv(env: { VITE_ROTATE_SIGN_KEY?: string }): boolean {
  return env.VITE_ROTATE_SIGN_KEY !== "0" && env.VITE_ROTATE_SIGN_KEY !== "false";
}

type LastUser = { userId: string; email: string };

/** The slice of the Web Locks API (`navigator.locks`) the session uses. */
export type WriterLocks = {
  request(
    name: string,
    options: { mode: "exclusive"; ifAvailable: true },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<unknown>;
};

/** The Web Lock held by the tab that writes a user's vault cache. */
export const writerLockName = (userId: string) => `vault:${userId}`;

/**
 * The signed-in user, the open vault and the tokens.
 *
 * - The access token lives in memory only.
 * - The refresh token is kept in localStorage under `vault.refresh.<userId>` so a reload doesn't
 *   need a full login. It is a bearer credential: anyone who can read this origin's storage (an XSS
 *   bug, a malicious extension) can use it until it is rotated or revoked. It can't decrypt anything.
 * - The account key lives in memory only (inside the Vault), never in any storage.
 * - Single writer per user: an open vault holds the Web Lock `vault:<userId>` (exclusive, taken
 *   with ifAvailable). A second tab of the same browser profile that finds it taken opens no vault
 *   and writes nothing; `inOtherTab()` turns true and the app shows a full-screen notice. The lock
 *   is released on lock, sign-out and dispose (unmount). Browsers without `navigator.locks` (very
 *   old ones) get no guard: the session proceeds as if the lock were free.
 */
export class Session {
  /**
   * The client of this signed-in stretch, replaced at every sign-in (`newApi`): read it here each time, don't keep it.
   * A request still running from the user before belongs to an older one, whose token callbacks do nothing.
   */
  api!: ApiClient;
  private apiEpoch = 0;
  /** The open account: the personal vault and the teams (locked or unlocked), or null when signed out. */
  account: VaultAccount | null = null;
  /** The account's personal vault (locked or unlocked), or null when signed out. */
  vault: Vault | null = null;
  /** Resolves once the stored session (if any) has been checked. */
  readonly ready: Promise<void>;

  private st: SessionState = { phase: "loading", userId: null, email: null };
  private accessToken: string | null = null;
  private readonly listeners = new Set<() => void>();
  private vaultUser: string | null = null;
  /** The account of the signed-in user even after a 401 dropped `account`: the wipe must wait for its saves. */
  private lastAccount: VaultAccount | null = null;
  /** Why this session sent the user back to sign in, for the login page (cleared by the next login). */
  private notice: string | null = null;
  /** What the user must know about a change of the account key, until they dismiss it (a banner on every page). */
  private keyNote: string | null = null;
  /** The user `keyNote` is about: another user who signs in on this tab doesn't see it. */
  private keyNoteFor: string | null = null;
  /** What `followKey` found to tell about the sign-in under way. */
  private foundKeyNote: string | null = null;
  /** The account-key rotation that is running: unlocking and signing in wait for it. */
  private rotating: Promise<unknown> | null = null;
  /** Bumped by lock, sign-out and session loss: work that started before must not go on as if nothing happened. */
  private endGen = 0;
  /** Bumped by every new sign-in and by leaving the sign-in page: an earlier sign-in opens nothing any more. */
  private turn = 0;
  /** The sign-in the server accepted that is opening the vault now: the next one waits for it to open or end. */
  private finishing: Promise<unknown> | null = null;
  /** Bumped when a sign-in takes this session over: what still ends the one before it leaves the new one alone. */
  private signIns = 0;
  /** Bumped by a sign-out, not by a lock: what still writes for that user removes it again. */
  private outGen = 0;
  /**
   * The session `endAtServer` is ending, as it was when that started: another tab may sign in as the same user
   * meanwhile, and the stored tokens are that sign-in's then.
   */
  private leaving: { userId: string; mark: string | null; tokens: Tokens } | null = null;
  /** The recovery key a rotation made, until the user says they saved it (the screen showing it may remount). */
  private rotatedRecoveryKey: string | null = null;
  private stopTriggers: (() => void) | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly kdfMin: { memoryKiB: number; iterations: number };
  /** The writer lock this tab holds, if any. */
  private writer: { userId: string; release: () => void } | null = null;
  /** A lock() or sign-out still finishing: the old vault's saves, then the writer lock's release. */
  private releasing: Promise<void> | null = null;
  /** The accounts `retire` still waits for: a sign-out closes them at once. */
  private readonly retiring = new Set<VaultAccount>();
  /** Sign-outs under way: nothing is unlocked meanwhile. */
  private signingOut = 0;
  /** An unlock under way (and those before it): a sign-out clears what it wrote only once it is done. */
  private unlocking: Promise<void> | null = null;
  private otherTab = false;

  constructor(private readonly deps: SessionDeps) {
    this.kdfMin = deps.kdfMin ?? KDF_MIN;
    this.newApi();
    this.ready = this.restore();
    // Signed out in another tab (it removed the last user): this tab closes its vault too, at once.
    const target = deps.events ?? (typeof window !== "undefined" ? window : null);
    target?.addEventListener("storage", (e) => {
      const key = (e as StorageEvent).key;
      const now = (e as StorageEvent).newValue;
      if ((key === LAST_USER_KEY || key === null) && now === null) {
        const before = (e as StorageEvent).oldValue;
        const whose = before === null ? null : lastUserOf(before);
        // Someone else's sign-out, while this tab is finishing its own sign-in: not about that one (security review
        // 2026-12-25, seventh round).
        if (whose !== null && this.st.userId !== null && whose !== this.st.userId) return;
        void this.signedOutElsewhere(whose);
      } else if (key === LAST_USER_KEY && now !== null && this.st.userId && lastUserOf(now) !== this.st.userId) {
        // Another tab signed in as someone else (eighth review): it removed this user's refresh token, and this tab
        // must not stay open under the old user.
        this.signedOutByServer();
      }
    });
  }

  state(): SessionState {
    return this.st;
  }

  /** True when another tab holds this user's vault: this tab opened nothing and writes nothing. */
  inOtherTab(): boolean {
    return this.otherTab;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Why the user was sent back to sign in (for the login page), or null. A login clears it. */
  signInNotice(): string | null {
    return this.notice;
  }

  /** What the user must know about a change of the account key, or null. */
  keyNotice(): string | null {
    return this.keyNote;
  }

  dismissKeyNotice(): void {
    if ([ROTATED_KEY_UNSEEN, RECOVERED_KEY_UNSEEN].some((t) => this.keyNote?.includes(t)) && this.keyNoteFor) this.markRecoveryUnsaved(false, this.keyNoteFor);
    this.noteKey(null);
  }

  private noteKey(text: string | null): void {
    this.setKeyNote(text);
    this.set(this.st);
  }

  private setKeyNote(text: string | null, userId = this.st.userId ?? this.lastUser()?.userId ?? null): void {
    this.keyNote = text;
    this.keyNoteFor = text === null ? null : userId;
  }

  /**
   * At sign-in of `userId`: a note about another user goes; one about this user stays, the stored warning about an
   * unsaved recovery key comes back, and `more` (about a key change found now) is added, not put in their place.
   */
  private keyNoteAtSignIn(userId: string, email: string, more: string | null): void {
    const kept = this.keyNoteFor === userId ? this.keyNote : null;
    try {
      // From here on the mark of a recovery is this user's, as that of a rotation.
      if (this.deps.local.getItem(recoveredFlag(email)) !== null) {
        this.deps.local.setItem(unsavedRecoveryFlag(userId), RECOVERED);
        this.deps.local.removeItem(recoveredFlag(email));
      }
    } catch {
      // Storage unavailable.
    }
    const parts = [kept ?? this.unsavedKeyNote(userId), more].filter((x): x is string => !!x);
    this.setKeyNote(parts.length > 0 ? [...new Set(parts)].join(" ") : null, userId);
  }

  /** The stored warning about a new recovery key this user never said they saved, or null. */
  private unsavedKeyNote(userId: string): string | null {
    const mark = this.recoveryMark(userId);
    return mark === null ? null : mark === RECOVERED ? RECOVERED_KEY_UNSEEN : ROTATED_KEY_UNSEEN;
  }

  /** What is stored about a recovery key of this user that isn't saved, or null. */
  private recoveryMark(userId: string): string | null {
    try {
      return this.deps.local.getItem(unsavedRecoveryFlag(userId));
    } catch {
      return null; // Storage unavailable.
    }
  }

  private markRecovered(email: string, on: boolean): void {
    try {
      if (on) this.deps.local.setItem(recoveredFlag(email), "1");
      else this.deps.local.removeItem(recoveredFlag(email));
    } catch {
      // Storage unavailable: no warning after a closed tab.
    }
  }

  /** The user saved the recovery key `finishRecovery` returned. */
  recoveredKeySaved(email: string): void {
    this.markRecovered(email, false);
  }

  /** The vault closes while a new recovery key isn't saved: it can't be shown again, so the user must know. */
  private dropRecoveryKey(): void {
    if (this.rotatedRecoveryKey === null) return;
    this.rotatedRecoveryKey = null;
    this.setKeyNote(ROTATED_KEY_UNSEEN);
  }

  private markRecoveryUnsaved(on: boolean, userId = this.st.userId ?? this.lastUser()?.userId, mark = "1"): void {
    if (!userId) return;
    try {
      if (on) this.deps.local.setItem(unsavedRecoveryFlag(userId), mark);
      else this.deps.local.removeItem(unsavedRecoveryFlag(userId));
    } catch {
      // Storage unavailable: only a reload forgets it.
    }
  }

  /** The last signed-in user on this device (for the login form). */
  lastUser(): LastUser | null {
    try {
      const raw = this.deps.local.getItem(LAST_USER_KEY);
      const v = raw ? (JSON.parse(raw) as LastUser) : null;
      return v && typeof v.userId === "string" && typeof v.email === "string" ? v : null;
    } catch {
      return null;
    }
  }

  // ---- register / verify ----

  /**
   * Creates the account. Only the registration (public params and ciphertext) and recoveryAuth go
   * to the server. The recovery key is returned to be shown once; the account key is wiped.
   */
  async register(email: string, password: string): Promise<{ recoveryKey: string }> {
    const { registration, secrets } = await createAccount(password);
    try {
      const recoveryAuth = await deriveRecoveryAuth(secrets.recoveryKey);
      await this.api.register({ email, ...registration, recoveryAuth });
      return { recoveryKey: secrets.recoveryKey };
    } finally {
      secrets.accountKey.fill(0);
    }
  }

  /**
   * Confirms the email of a new account. The link alone is not enough: the login key of the sign-up
   * (one Argon2 run, as for sign-in) goes with it, so a sign-up someone else made for this address can't be
   * confirmed by its owner clicking the newest mail. Each sign-up has its own salt, which the link names.
   */
  async verifyEmail(token: string, password: string): Promise<void> {
    const { kdf, salt } = await this.api.verifyEmailParams({ token });
    assertKdfParams(kdf, this.kdfMin);
    const { authKey, wrapKey } = await deriveLoginKeys(password, salt, kdf);
    wrapKey.fill(0);
    await this.api.verifyEmail({ token, authKey });
  }

  // ---- login / unlock ----

  /** prelogin, refuse weak KDF params (a hostile server could downgrade them), one Argon2 run. */
  async prepareLogin(email: string, password: string, answer?: KeyChangeAnswer): Promise<LoginAttempt> {
    this.cancelLogin();
    const turn = this.turn;
    const pre = await this.api.prelogin({ email });
    assertKdfParams(pre.kdf, this.kdfMin);
    const { authKey, wrapKey } = await deriveLoginKeys(password, pre.salt, pre.kdf);
    const oldWrapKeys = await wrapKeysForRecords(this.deps.storage, email, answer?.previousPassword || password, pre.salt, this.kdfMin);
    return { email, authKey, wrapKey, oldWrapKeys, salt: pre.salt, kdf: pre.kdf, at: (this.deps.now ?? Date.now)(), turn, ...(answer ? { answer } : {}) };
  }

  /**
   * Ends a sign-in that is under way: the user left the page, or starts another one. On a shared tab the server's late
   * answer opened the first user's vault for the next (security review 2026-12-23, fourth round).
   */
  cancelLogin(): void {
    this.turn++;
    if (this.finishing && this.st.phase !== "unlocked") this.endGen++;
  }

  /** Sends the attempt (again, with `totpCode` after `totp_required`) and opens the vault. */
  async completeLogin(a: LoginAttempt, totpCode?: string): Promise<void> {
    // A 2FA step left open too long (an unattended browser): whoever has the code must not need the password.
    if (totpCode !== undefined && (this.deps.now ?? Date.now)() - a.at > LOGIN_ATTEMPT_TTL_MS) {
      throw new VaultError(LOGIN_EXPIRED, LOGIN_EXPIRED_MESSAGE);
    }
    await this.rotating;
    const over = () => {
      if (a.turn === this.turn) return;
      a.wrapKey.fill(0);
      for (const k of a.oldWrapKeys ?? []) k.fill(0);
      throw new VaultError(LOGIN_CANCELLED, "This sign-in was cancelled. Sign in again.");
    };
    over();
    const res = await this.api.login({
      email: a.email,
      authKey: a.authKey,
      deviceName: this.deps.deviceName ?? defaultDeviceName(),
      deviceType: "web",
      ...(totpCode ? { totpCode } : {}),
    });
    await this.finishing;
    if (a.turn !== this.turn) this.endUnused(res);
    over();
    const run = this.finishLogin(a, res);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.finishing = settled;
    void settled.then(() => {
      if (this.finishing === settled) this.finishing = null;
    });
    return run;
  }

  /** Ends the server session of a sign-in that opens nothing here (best effort), without touching this one's. */
  private endUnused(t: Tokens): void {
    createApiClient({
      baseUrl: this.deps.baseUrl ?? "",
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      getTokens: () => ({ accessToken: t.accessToken, refreshToken: t.refreshToken }),
      setTokens: () => undefined,
      onLoggedOut: () => undefined,
    })
      .logout()
      .catch(() => undefined);
  }

  private async finishLogin(a: LoginAttempt, res: Awaited<ReturnType<ApiClient["login"]>>): Promise<void> {
    // From here the server holds a session for us: any failure below must end it again, or a
    // half-signed-in state (tokens stored, no vault) would be left behind.
    const gen = this.endGen;
    this.signIns++;
    this.notice = null;
    this.newApi();
    this.accessToken = res.accessToken;
    // Not announced yet: listeners hear "unlocked" once the vault is open.
    this.st = { phase: this.st.phase, userId: res.userId, email: a.email };
    // Sessions this browser had before, of this user (a sign-in in another tab) or another one: their tokens go now, so no
    // later sign-out could end them (security review 2026-12-24, sixth round). Ended once the new token is stored: a tab
    // still on one of them goes on with that.
    const earlier = this.signOutTokens();
    this.deps.local.setItem(refreshKey(res.userId), res.refreshToken);
    if (res.signOutToken === undefined) this.deps.local.removeItem(signOutKey(res.userId));
    else this.deps.local.setItem(signOutKey(res.userId), res.signOutToken);
    for (const signOutToken of earlier) void this.api.endSession({ signOutToken }).catch(() => undefined);
    let fresh = false;
    // Cancelled here, or signed out in another tab, which removed the tokens and everything of this user: nothing may be
    // written after that (security review 2026-12-25, seventh round).
    const goOn = () => {
      if (a.turn === this.turn && this.endGen === gen && this.deps.local.getItem(refreshKey(res.userId)) !== null) return;
      throw new VaultError(LOGIN_CANCELLED, "This sign-in was cancelled. Sign in again.");
    };
    try {
      assertKdfParams(res.kdf, this.kdfMin);
      assertLoginMatchesPrelogin(a, res);
      fresh = await nothingHeld(this.deps.storage, res.userId);
      // The server never removes a signing key: an answer without the one this device had is refused.
      const hadKeys = (await this.deps.storage.getAccount(res.userId))?.keys;
      assertSignKeyKept(hadKeys, res.keys);
      let accountKey: Uint8Array;
      try {
        accountKey = await openAccountKey(a.wrapKey, res.wrappedAccountKey);
      } catch (e) {
        if (e instanceof DecryptError) throw new WrongPasswordError();
        throw e;
      }
      try {
        await assertSignKeyOurs(accountKey, hadKeys, res.keys);
        const accountKeyVersion = keyVersionOfRecord(res);
        // Not when another tab writes this user's cache: that tab signs in again by itself.
        this.foundKeyNote = null;
        goOn();
        const keyIds = await this.followKey(res.userId, accountKeyVersion, a, accountKey);
        goOn();
        this.keyNoteAtSignIn(res.userId, a.email, this.foundKeyNote);
        if (keyIds) {
          await this.deps.storage.putAccount({
            userId: res.userId,
            email: a.email,
            kdf: res.kdf,
            salt: res.salt,
            wrappedAccountKey: res.wrappedAccountKey,
            accountKeyVersion,
            keyIds,
            keys: res.keys,
          });
        }
        goOn();
        // One signed-in user per browser profile: drop other users' refresh tokens.
        this.removeRefreshTokens(res.userId);
        this.deps.local.setItem(LAST_USER_KEY, JSON.stringify({ userId: res.userId, email: a.email }));
        await this.openVault(accountKey, res.keys, accountKeyVersion);
      } finally {
        // openVault wipes it too; this also covers a failure before it (putAccount, storage ...).
        accountKey.fill(0);
      }
    } catch (e) {
      // Signed out in another tab: the tokens that would end this session here went with it.
      if (this.tokens() === null) this.endUnused(res);
      // Named, not read back: the stored tokens may be those of a sign-in in another tab by now.
      await this.abortLogin(res.userId, { mark: res.signOutToken ?? null, tokens: { accessToken: res.accessToken, refreshToken: res.refreshToken } });
      if (fresh) await this.forgetSignIn(res.userId).catch(() => undefined);
      throw e;
    } finally {
      a.wrapKey.fill(0);
      for (const k of a.oldWrapKeys ?? []) k.fill(0);
    }
  }

  /**
   * The account key was rotated since this device's record was written: its cache moves to the new key (queued
   * changes are kept). Returns the fingerprints for the new record; null when another tab holds the cache: nothing was
   * written. Throws when the user has to say something about it first (see `KeyChangeAnswer`).
   */
  private async followKey(userId: string, accountKeyVersion: number, a: LoginAttempt, accountKey: Uint8Array): Promise<string[] | null> {
    const { storage } = this.deps;
    const cached = await storage.getAccount(userId);
    const others = await otherKeyRecords(this.deps.storage, a.email, userId);
    const { change, keyIds } = await compareAccountKey({ cached, accountKeyVersion, accountKey, answer: a.answer, others });
    if (!change) return keyIds;
    await this.releasing;
    if (!(await this.acquireWriter(userId))) return null;
    const moved = await followKeyChange({
      storage,
      userId,
      cached,
      change,
      answer: a.answer,
      wrapKeys: [a.wrapKey, ...(a.oldWrapKeys ?? [])],
      keyIds,
      accountKey,
    });
    this.foundKeyNote = keyChangeNotice(moved);
    return moved?.keyIds ?? keyIds;
  }

  /** Offline unlock: Argon2 over the cached KDF params, then unwrap the cached account key. */
  async unlock(password: string): Promise<void> {
    // The unlock page shows while a sign-out waits for the server: what opened then stayed open behind the sign-in page
    // (security review 2026-12-25, ninth round).
    if (this.signingOut > 0) throw new VaultError("not_signed_in", "You're being signed out. Sign in again in a moment.");
    const run = this.unlockNow(password);
    const settled = Promise.allSettled([this.unlocking, run]).then(() => undefined);
    this.unlocking = settled;
    void settled.then(() => {
      if (this.unlocking === settled) this.unlocking = null;
    });
    return run;
  }

  private async unlockNow(password: string): Promise<void> {
    await this.rotating;
    // A sign-out (here or in another tab) while Argon2 runs ends this unlock: nothing opens afterwards.
    const gen = this.endGen;
    const userId = this.st.userId;
    const rec = userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) throw new VaultError("not_signed_in", "Sign in again on this device");
    assertKdfParams(rec.kdf, this.kdfMin);
    const { wrapKey } = await deriveLoginKeys(password, rec.salt, rec.kdf);
    let accountKey: Uint8Array;
    try {
      accountKey = await openAccountKey(wrapKey, rec.wrappedAccountKey);
    } catch (e) {
      if (e instanceof DecryptError) throw new WrongPasswordError();
      throw e;
    } finally {
      wrapKey.fill(0);
    }
    const ended = () => this.endGen !== gen || this.st.userId !== userId;
    if (ended()) {
      accountKey.fill(0);
      throw new VaultError("not_signed_in", "Sign in again on this device");
    }
    await rememberKeyId(this.deps.storage, rec, accountKey);
    const stale = await cacheIsStale(this.api, this.st.email, rec.salt);
    if (ended()) {
      accountKey.fill(0);
      throw new VaultError("not_signed_in", "Sign in again on this device");
    }
    if (stale) {
      accountKey.fill(0);
      this.notice = PASSWORD_CHANGED_MESSAGE;
      await this.abortLogin(userId);
      throw new VaultError(PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE);
    }
    try {
      // A cache written before keypairs existed has none: the account then creates them (or finds
      // the server already has some, which is USER_KEYS_CHANGED).
      await this.openVault(accountKey, rec.keys ?? null, keyVersionOfRecord(rec));
    } catch (e) {
      if (e instanceof VaultError && e.code === USER_KEYS_CHANGED) {
        // These keys can't open the account any more: a fresh sign-in gets the current ones.
        this.notice = e.message;
        await this.abortLogin(userId);
      }
      throw e;
    }
  }

  /**
   * Drops the account key (the vault wipes its copy) and clears a copied secret; the vault and
   * its queue stay for `unlock`.
   */
  lock(): void {
    if (this.st.phase !== "unlocked") return;
    this.endGen++;
    this.dropRecoveryKey();
    this.stopBackground();
    const account = this.account;
    account?.lock();
    void this.deps.clipboard?.clearNow();
    this.set({ ...this.st, phase: "locked" });
    // Another tab may take over while this one is locked, so this account ends here (its in-flight
    // saves still land first) and the writer lock is released; unlock opens the cache afresh.
    if (account) this.retire(account);
  }

  /** Writes that aren't on the server (waiting to sync, or refused by it) in every space, for the lock screen (needs no key). */
  async pendingCount(): Promise<number> {
    const userId = this.st.userId;
    return userId ? this.pendingOf(userId) : 0;
  }

  private async pendingOf(userId: string): Promise<number> {
    const a = this.openAccountOrNull();
    return unsyncedCount(this.deps.storage, userId, a);
  }

  /**
   * Signs out. With unsynced changes `confirm(pending)` decides first; false keeps everything
   * (still signed in) so the changes can sync later. Returns whether the user was signed out.
   */
  async logout(confirm: (pending: number) => boolean | Promise<boolean>): Promise<boolean> {
    const userId = this.st.userId;
    if (!userId) return true;
    const pending = await this.pendingOf(userId);
    if (pending > 0 && !(await confirm(pending))) return false;
    this.signingOut++;
    try {
      return await this.logoutNow(userId);
    } finally {
      this.signingOut--;
    }
  }

  private async logoutNow(userId: string): Promise<boolean> {
    // The keys go first: the vault is closed while the server is told, however long that takes.
    this.endGen++;
    this.stopBackground();
    this.dropRecoveryKey();
    this.account?.lock();
    void this.deps.clipboard?.clearNow();
    // Shown locked while the server is told (eighth review): no plaintext stays on screen for up to LOGOUT_WAIT_MS.
    if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
    const signIns = this.signIns;
    // Offline or already revoked: the local sign-out below still happens, and says so unless the session was over already.
    const { ended, mark } = await this.endAtServer(userId);
    if (this.signIns === signIns) await this.endSession(userId, ended ? null : SIGN_OUT_UNSURE_NOTICE, mark);
    // Something else ended this session meanwhile and somebody signed in: only what is left of this user goes.
    else if (this.st.userId !== userId) await this.wipeLocal(userId);
    return true;
  }

  /**
   * Asks the server to end this session, for LOGOUT_WAIT_MS at most (never rejects). `ended`: whether it surely is over.
   * `mark` names the session: its sign-out token, for `replaced`. That session is ended with it too: this tab's access
   * token may still be of the one before, when this user signed in again in another tab, and the tokens removed here are
   * the new one's (security review 2026-12-25, eighth round). `own`: the session, when it isn't the stored one.
   */
  private async endAtServer(userId: string, own?: OwnSession): Promise<{ ended: boolean; mark: string | null }> {
    let ended = false;
    let mark: string | null = own?.mark ?? null;
    // Refused as unknown: the session was over already.
    const over = (p: Promise<unknown>) =>
      p.then(
        () => true,
        (e: unknown) => e instanceof ApiError && e.code === "unauthorized",
      );
    try {
      if (!own) mark = this.deps.local.getItem(signOutKey(userId));
      const tokens = own?.tokens ?? this.tokens();
      this.leaving = tokens && { userId, mark, tokens };
      const { api } = this;
      const end = async () => {
        const left = await over(api.logout());
        const stored = mark === null || (await over(api.endSession({ signOutToken: mark })));
        ended = left && stored;
      };
      await settleWithin(end(), LOGOUT_WAIT_MS);
    } catch {
      // Storage unavailable: not confirmed.
    } finally {
      this.leaving = null;
    }
    return { ended, mark };
  }

  /**
   * Whether this user signed in again since, in another tab: the stored sign-out token is of another session than
   * `mark`'s (it stays the same as long as a session lives). What this browser holds for the user is that sign-in's then
   * (security review 2026-12-25, seventh round).
   */
  private replaced(userId: string, mark: string | null): boolean {
    if (mark === null) return false;
    const now = this.deps.local.getItem(signOutKey(userId));
    return now !== null && now !== mark;
  }

  /**
   * Re-authentication for sensitive actions (plain export, password change, 2FA, deletion): checks
   * the master password against this device's cached account record, with no network call. Returns
   * the `authKey` to send where the server needs proof, and the account key (the caller wipes it).
   * Throws WrongPasswordError for a wrong password.
   */
  async confirmPassword(password: string): Promise<{ authKey: string; accountKey: Uint8Array }> {
    const userId = this.st.userId;
    const rec = userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) throw new VaultError("not_signed_in", "Sign in again on this device");
    assertKdfParams(rec.kdf, this.kdfMin);
    const { authKey, wrapKey } = await deriveLoginKeys(password, rec.salt, rec.kdf);
    try {
      return { authKey, accountKey: await openAccountKey(wrapKey, rec.wrappedAccountKey) };
    } catch (e) {
      if (e instanceof DecryptError) throw new WrongPasswordError();
      throw e;
    } finally {
      wrapKey.fill(0);
    }
  }

  /**
   * Replaces a signing key on the account that isn't the user's (`VaultAccount.signKeyNotOurs`), with what
   * `confirmPassword` gave. The caller wipes `accountKey`.
   */
  async replaceSignKey(auth: { authKey: string; totpCode?: string }, accountKey: Uint8Array): Promise<void> {
    const userId = this.st.userId;
    const account = this.openAccountOrNull();
    if (!userId || !account) throw new VaultError("not_signed_in", "Unlock the vault first");
    await account.replaceSignKey(accountKey, { currentAuthKey: auth.authKey, ...(auth.totpCode === undefined ? {} : { totpCode: auth.totpCode }) });
    await this.cacheKeys(userId, account.userKeysDto());
  }

  /**
   * After a password change by `userId`: the cached record must match the server's, or the old password would keep
   * unlocking offline. The user is the one who asked, not whoever is signed in once the server answers (security
   * review 2026-12-23): their record would no longer open.
   */
  async updateAccountCache(userId: string | null, m: { kdf: KdfParams; salt: string; wrappedAccountKey: string }): Promise<void> {
    const rec = userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) return;
    await this.deps.storage.putAccount({ ...rec, kdf: m.kdf, salt: m.salt, wrappedAccountKey: m.wrappedAccountKey });
  }

  /** The recovery key the last rotation made, while the user hasn't confirmed saving it; else null. */
  unsavedRecoveryKey(): string | null {
    return this.rotatedRecoveryKey;
  }

  /** The user saved the rotation's recovery key: forget it. */
  recoveryKeySaved(): void {
    this.markRecoveryUnsaved(false);
    this.rotatedRecoveryKey = null;
  }

  /**
   * Re-encrypts the whole account under a new account key (Settings > Security) and returns the new recovery key,
   * to show once: the old one stops working. Changes waiting on this device are pushed first; while any can't be,
   * it refuses (PENDING_CHANGES) and changes nothing. The server signs out every other device. This one moves its
   * cache to the new key (a change made meanwhile comes along) and opens the account again with a full sync.
   *
   * A lock or sign-out while it runs stops it, as long as the server wasn't asked to commit yet. After that the
   * rotation stands: a locked vault stays locked, its cache ready for the new key, and since the new recovery key
   * was never shown the user is told to make another.
   */
  async rotateAccountKey(password: string, totpCode?: string): Promise<{ recoveryKey: string }> {
    if (this.rotating) throw new VaultError("busy", "Your vault is already being re-encrypted");
    const run = this.rotateNow(password, totpCode);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.rotating = settled;
    void settled.then(() => {
      if (this.rotating === settled) this.rotating = null;
    });
    return run;
  }

  private async rotateNow(password: string, totpCode: string | undefined): Promise<{ recoveryKey: string }> {
    const gen = this.endGen;
    const ended = () => this.endGen !== gen;
    const outGen = this.outGen;
    const signedOut = () => this.outGen !== outGen;
    const userId = this.st.userId;
    const account = this.openAccountOrNull();
    const rec = userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !account || !rec) throw new VaultError("not_signed_in", "Unlock the vault first");
    // Without a signing key the keypair can't be replaced (SIGN_KEYS_UNAVAILABLE): said before the password is asked for.
    account.signKeys();
    const { authKey, accountKey } = await this.confirmPassword(password);
    let rotated: RotatedAccount | null = null;
    /** The mark of an earlier unsaved recovery key, before this change put its own in its place (undefined: it didn't). */
    let earlier: string | null | undefined;
    try {
      await this.syncAndWait();
      if (!ended() && account.personal.status().pending > 0) {
        throw new VaultError(PENDING_CHANGES, "Some changes on this device haven't reached the server yet. Try again once they have.");
      }
      // No sync or save of the old key may land between the upload and the commit (it would only cost a retry).
      this.stopBackground();
      rotated = await rotateAccountKey({
        api: this.api,
        userId,
        email: rec.email,
        accountKey,
        accountKeyVersion: keyVersionOfRecord(rec),
        held: () => account.heldForRotation(),
        beforeCommit: () => {
          if (ended()) throw new VaultError("session_ended", "The vault was locked, so nothing was changed. Unlock it and try again.");
          if (earlier === undefined) earlier = this.recoveryMark(userId);
          // Before the commit goes out: a tab closed while it is on its way still leaves the warning behind.
          this.markRecoveryUnsaved(true, userId);
        },
        password,
        kdf: rec.kdf,
        currentAuthKey: authKey,
        ...(totpCode ? { totpCode } : {}),
        userKeys: account.userKeysDto(),
        // With the signing key replaced too, the change needs the hand-overs and the former key's record (it refuses without).
        ...(account.rotateSignKey
          ? {
              rotateSignKey: true,
              handovers: (next, oldSign) => account.handoverLists(next, oldSign),
              recordFormerSignKey: (k) => account.addFormerSignKey(k),
            }
          : {}),
      });
      return await this.openRotated(userId, rec, account, accountKey, rotated, ended, signedOut);
    } catch (e) {
      if (rotated) {
        // The server has the new key, but this device couldn't open the vault again. Unlocking does, or signing in.
        rotated.accountKey.fill(0);
        this.rotatedRecoveryKey = null;
        if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
        this.noteKey(ROTATED_KEY_UNSEEN);
      } else if (e instanceof VaultError && e.code === ROTATION_UNCERTAIN) {
        // Nothing is written: signing in finds out which key the account has, and moves the cache if needed.
        this.lock();
        this.noteKey(ROTATION_UNKNOWN);
      } else {
        // Nothing was changed: there is no new recovery key to warn about, but an earlier one may still be unsaved.
        if (earlier !== undefined) this.markRecoveryUnsaved(earlier !== null, userId, earlier ?? undefined);
        this.resumeBackground();
      }
      throw e;
    } finally {
      accountKey.fill(0);
      // Signed out while this wrote the new account record and cache: the sign-out may have cleared them before that. The
      // record can be used to guess the master password offline (security review 2026-12-23, fourth round). Nobody signs
      // in before this is done (`rotating`).
      if (rotated && signedOut()) await this.deps.storage.clear(userId).catch(() => undefined);
    }
  }

  /** The server holds the new key: this device's cache follows, and the account opens again unless the user left. */
  private async openRotated(
    userId: string,
    rec: AccountRecord,
    account: VaultAccount,
    oldKey: Uint8Array,
    rotated: RotatedAccount,
    ended: () => boolean,
    signedOut: () => boolean,
  ): Promise<{ recoveryKey: string }> {
    const { recoveryKey } = rotated;
    this.markRecoveryUnsaved(true, userId);
    if (this.st.userId !== userId) {
      // Signed out meanwhile: the cache is gone, or the next sign-in moves it.
      rotated.accountKey.fill(0);
      this.noteKey(ROTATED_KEY_UNSEEN);
      return { recoveryKey };
    }
    if (!ended()) {
      // Kept until the user saves it: the screen showing it remounts while the vault reopens.
      this.rotatedRecoveryKey = recoveryKey;
      this.account = null;
      this.vault = null;
      this.vaultUser = null;
      this.lastAccount = null;
      this.retire(account);
    }
    await this.releasing;
    // Another tab that took over meanwhile owns the cache: it has to sign in again, which moves it.
    const mine = !signedOut() && (await this.acquireWriter(userId));
    if (mine && !signedOut()) {
      await moveCacheToNewKey(this.deps.storage, userId, oldKey, rotated.accountKey);
      const keyIds = await withKeyId(await withKeyId(rec.keyIds, oldKey), rotated.accountKey);
      if (!signedOut()) {
        await this.deps.storage.putAccount({
          ...rec,
          kdf: rotated.kdf,
          salt: rotated.salt,
          wrappedAccountKey: rotated.wrappedAccountKey,
          accountKeyVersion: rotated.accountKeyVersion,
          keyIds,
          keys: rotated.userKeys,
        });
      }
    }
    if (ended()) {
      rotated.accountKey.fill(0);
      if (mine) this.releaseWriter();
      this.noteKey(ROTATED_KEY_UNSEEN);
      return { recoveryKey };
    }
    await this.openVault(rotated.accountKey, rotated.userKeys, rotated.accountKeyVersion);
    if (ended()) {
      // Locked while it opened: that wins.
      this.lock();
      this.noteKey(ROTATED_KEY_UNSEEN);
    }
    return { recoveryKey };
  }

  /**
   * Before deleting the account: stops the sync loop and timers (a sync or refresh must not fight
   * the deletion) and returns the user id to wipe afterwards, which stays valid even if a 401 ends
   * the session in between. Call `resumeBackground` if the deletion fails.
   */
  pauseBackground(): string | null {
    this.stopBackground();
    return this.st.userId;
  }

  resumeBackground(): void {
    if (this.st.phase === "unlocked") this.startBackground();
  }

  /**
   * After the account was deleted on the server: drops everything this device holds for it.
   * Every step is tried even if another fails. Returns false when something could not be removed.
   */
  async wipeLocal(userId: string | null): Promise<boolean> {
    if (!userId) return true;
    if (this.st.userId !== null && this.st.userId !== userId) {
      // Someone else signed in before the server answered: only what is left of the deleted account goes.
      try {
        this.removeTokens(userId);
        await this.deps.storage.clear(userId);
        return true;
      } catch {
        return false;
      }
    }
    return this.endSession(userId);
  }

  /**
   * The local half of signing out: stop timers, lock, clear the cache and the user's tokens. Each step is best effort.
   * `notice`: for the sign-in page. `mark`: the session that ends; what a sign-in in another tab since then stored, of this
   * user or another one, stays.
   */
  private async endSession(userId: string, notice: string | null = null, mark: string | null = null): Promise<boolean> {
    let clean = true;
    const attempt = async (fn: () => unknown) => {
      try {
        await fn();
      } catch {
        clean = false;
      }
    };
    this.stopBackground();
    this.endGen++;
    this.outGen++;
    this.notice = notice;
    // A warning about an unsaved recovery key stays stored for this user: it is shown at their next sign-in.
    if (this.rotatedRecoveryKey !== null) this.markRecoveryUnsaved(true, userId);
    this.setKeyNote(null);
    this.rotatedRecoveryKey = null;
    await attempt(async () => {
      await this.deps.clipboard?.clearNow();
    });
    // After a 401 `this.account` is already null; the last one may still have a save or sync running.
    const account = this.account ?? this.lastAccount;
    this.lastAccount = null;
    this.account = null;
    this.vault = null;
    this.vaultUser = null;
    // Nothing here waits for the server: one that didn't answer a sync kept the tokens and the vault on this device
    // (security review 2026-12-25, ninth round).
    await attempt(() => this.closeNow(account));
    this.releasing = null;
    this.releaseWriter();
    const { unlocking } = this;
    const signIns = this.signIns;
    const clear = () => (this.replaced(userId, mark) ? undefined : this.deps.storage.clear(userId));
    await attempt(clear);
    this.otherTab = false;
    this.accessToken = null;
    await attempt(() => {
      if (this.replaced(userId, mark)) return;
      this.removeTokens(userId);
      if ((this.lastUser()?.userId ?? userId) === userId) this.deps.local.removeItem(LAST_USER_KEY);
    });
    // An unlock this ended may still be writing the account record (security review 2026-12-25, eighth round): that goes
    // again, now or, when the unlock waits for the server, once it is done. Not if somebody signed in since.
    const again = () => (this.signIns === signIns && this.deps.local.getItem(refreshKey(userId)) === null ? clear() : undefined);
    if (unlocking) {
      let done = false;
      const late = unlocking.then(async () => {
        done = true;
        await attempt(again);
      });
      await settleWithin(late, UNLOCK_WAIT_MS);
      if (!done) await attempt(again);
    }
    this.set({ phase: "anon", userId: null, email: null });
    return clean;
  }

  // ---- recovery ----

  async startRecovery(email: string, recoveryKey: string): Promise<RecoveryState> {
    const recoveryAuth = await deriveRecoveryAuth(recoveryKey);
    const { wrappedAccountKeyRecovery } = await this.api.recoverChallenge({ email, recoveryAuth });
    try {
      const accountKey = await recoverAccount(recoveryKey, wrappedAccountKeyRecovery);
      return { email, recoveryAuth, accountKey, at: (this.deps.now ?? Date.now)(), rewrap: null };
    } catch (e) {
      if (e instanceof DecryptError) throw new WrongRecoveryKeyError();
      throw e;
    }
  }

  /**
   * Sets the new master password. The keys derived from it are re-used only to re-send the very
   * same password with a TOTP code (`totp_required` / `totp_invalid`) or after a lost reply; a
   * different password, or any other failure, derives them again, so the server never gets keys for
   * a stale password. `newPassword` null re-sends the kept keys (the TOTP step, where the form no
   * longer holds the password); it throws RECOVERY_PASSWORD_NEEDED when none are kept.
   */
  async finishRecovery(r: RecoveryState, newPassword: string | null, totpCode?: string): Promise<{ recoveryKey: string }> {
    // A recovery left open (the account key in memory, the next step only a new password away) ends: whoever comes
    // to this screen later starts again with the recovery key (ninth review).
    if ((this.deps.now ?? Date.now)() - r.at > RECOVERY_TTL_MS) {
      wipeRecovery(r);
      throw new VaultError(RECOVERY_EXPIRED, RECOVERY_EXPIRED_MESSAGE);
    }
    if (r.accountKey.every((b) => b === 0)) throw new VaultError(RECOVERY_EXPIRED, RECOVERY_EXPIRED_MESSAGE);
    if (newPassword === null) {
      if (!r.rewrap) throw new VaultError(RECOVERY_PASSWORD_NEEDED, RECOVERY_PASSWORD_NEEDED_MESSAGE);
    } else if (!r.rewrap || !(await sameRewrapPassword(r.rewrap.material, newPassword))) {
      r.rewrap = {
        material: await rewrapForNewPassword(r.accountKey, newPassword),
        recovery: await createRecoveryMaterial(r.accountKey),
      };
    }
    const { material, recovery } = r.rewrap;
    // Before it is sent: the page may close while the answer is on its way, and the new recovery key with it.
    this.markRecovered(r.email, true);
    try {
      await this.api.recover({
        email: r.email,
        recoveryAuth: r.recoveryAuth,
        ...material,
        // The recovery key just used is replaced too: it may be how someone else got in.
        newRecovery: { recoveryAuth: recovery.recoveryAuth, wrappedAccountKeyRecovery: recovery.wrappedAccountKeyRecovery },
        ...(totpCode ? { totpCode } : {}),
      });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : null;
      const totp = code === "totp_required" || code === "totp_invalid";
      // No answer, or (sending it again after that) "wrong recovery key" because the first one went through and
      // replaced it: the server's salt tells. Else the user would never see the new recovery key.
      const maybeApplied = replyLost(e) || code === "invalid_credentials";
      const applied = maybeApplied ? await materialApplied(this.api, r.email, material.salt, { settled: !replyLost(e) }) : false;
      if (applied !== true) {
        // After a lost reply it may still arrive there.
        if (applied === false && !replyLost(e)) this.markRecovered(r.email, false);
        // After a lost reply the same material is kept, so that sending it again can still be recognized.
        if (!totp && !replyLost(e)) r.rewrap = null;
        throw e;
      }
    }
    r.rewrap = null;
    // The old master password must not keep unlocking this device's cache offline.
    const last = this.lastUser();
    const cached =
      last && last.email.toLowerCase() === r.email.toLowerCase() ? await this.deps.storage.getAccount(last.userId) : null;
    // Not when the vault was re-encrypted since: the record's key is then another one, which changes still waiting
    // here are under. The next sign-in sorts that out.
    const current =
      cached &&
      (await compareAccountKey({ cached, accountKeyVersion: keyVersionOfRecord(cached), accountKey: r.accountKey }).then(
        () => true,
        () => false,
      ));
    r.accountKey.fill(0);
    if (cached && current) {
      const { kdf, salt, wrappedAccountKey } = material;
      await this.deps.storage.putAccount({ ...cached, kdf, salt, wrappedAccountKey });
    }
    return { recoveryKey: recovery.recoveryKey };
  }

  // ---- sync ----

  /** Syncs every space now. Failures are recorded in each vault's status; never rejects. */
  syncNow(): void {
    this.account?.sync().catch(() => {
      // `unauthorized` is rethrown by sync(); onLoggedOut already handled it.
    });
  }

  /** Syncs and waits for it (an import wants to know what the server refused). Never rejects. */
  async syncAndWait(): Promise<void> {
    try {
      await this.account?.sync();
    } catch {
      // Recorded in vault.status(); onLoggedOut handled `unauthorized`.
    }
  }

  /** Call after each local write: syncs once writes have paused for a second. */
  noteWrite(): void {
    if (this.writeTimer !== null) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.syncNow();
    }, WRITE_SYNC_DEBOUNCE_MS);
  }

  /** Stops timers and listeners and ends the open vault, releasing the writer lock (unmount, tests). */
  dispose(): void {
    this.stopBackground();
    const account = this.account;
    if (account) this.retire(account);
    else this.releaseWriter();
  }

  // ---- internals ----

  private async restore(): Promise<void> {
    const last = this.lastUser();
    let refresh: string | null;
    try {
      refresh = last ? this.deps.local.getItem(refreshKey(last.userId)) : null;
    } catch {
      refresh = null;
    }
    const unsaved = last && this.unsavedKeyNote(last.userId);
    if (unsaved) this.setKeyNote(unsaved, last.userId);
    const rec = last && refresh ? await this.deps.storage.getAccount(last.userId).catch(() => null) : null;
    if (last && refresh && rec) this.set({ phase: "locked", userId: last.userId, email: last.email });
    else this.set({ phase: "anon", userId: null, email: null });
  }

  /**
   * Opens (or unlocks) the account with its keypair upload (`keys`; null: the account has none yet).
   * The personal Vault keeps its own copy of the account key; ours is wiped. Throws USER_KEYS_CHANGED
   * when another device created the keypair meanwhile.
   */
  private async openVault(accountKey: Uint8Array, keys: UserKeysDto | null, accountKeyVersion: number): Promise<void> {
    const userId = this.st.userId!;
    // A sign-out (here or in another tab) while this waits ends it: nothing opens after it (eighth review).
    const gen = this.endGen;
    const ended = () => this.endGen !== gen || this.st.userId !== userId;
    try {
      await this.releasing;
      if (ended()) throw new VaultError("not_signed_in", "Sign in again on this device");
      if (!(await this.acquireWriter(userId))) {
        // Another tab writes this user's cache: open nothing here, write nothing.
        this.otherTab = true;
        this.set({ ...this.st, phase: "locked" });
        return;
      }
      this.otherTab = false;
      try {
        const open = this.openAccountOrNull();
        if (open && this.vaultUser === userId) {
          await open.unlock(accountKey, keys);
        } else {
          // No reloadUserKeys: the api has no way to fetch the keys short of a new login, so a lost
          // keypair upload race ends in USER_KEYS_CHANGED (sign in again).
          let told = false;
          const account: VaultAccount = await VaultAccount.open({
            // The account key was changed on another device: nothing more can be saved under this one.
            onKeyChanged: () => {
              if (told || this.rotating || this.account !== account || this.st.phase !== "unlocked") return;
              told = true;
              this.notice = PASSWORD_CHANGED_MESSAGE;
              void this.abortLogin(userId);
            },
            api: this.deps.accountApi ?? this.api,
            storage: this.deps.storage,
            userId,
            accountKey,
            accountKeyVersion,
            userKeys: keys,
            ...(this.deps.signedRosters === undefined ? {} : { signedRosters: this.deps.signedRosters }),
            ...(this.deps.rotateSignKey === undefined ? {} : { rotateSignKey: this.deps.rotateSignKey }),
          });
          this.account = account;
          this.vault = account.personal;
          this.lastAccount = account;
          this.vaultUser = userId;
          await this.cacheKeys(userId, account.userKeysDto());
        }
        if (ended()) throw new VaultError("not_signed_in", "Sign in again on this device");
      } catch (e) {
        // Whatever got opened or unlocked must not stay unlocked behind a "locked" phase (lock()
        // returns early then): wipe its keys and end it, which also releases the writer lock.
        const account = this.account;
        if (account) {
          account.lock();
          this.retire(account);
        } else {
          this.releaseWriter();
        }
        if (ended()) {
          this.account = null;
          this.vault = null;
          this.vaultUser = null;
        }
        throw e;
      }
    } finally {
      accountKey.fill(0);
    }
    this.set({ ...this.st, phase: "unlocked" });
    this.startBackground();
    this.syncNow();
  }

  /** Sync on `online` and `focus`, and every 60 s, while unlocked. */
  private startBackground(): void {
    this.stopBackground();
    const target = this.deps.events ?? (typeof window !== "undefined" ? window : null);
    const onEvent = () => this.syncNow();
    target?.addEventListener("online", onEvent);
    target?.addEventListener("focus", onEvent);
    const interval = setInterval(onEvent, SYNC_INTERVAL_MS);
    this.stopTriggers = () => {
      target?.removeEventListener("online", onEvent);
      target?.removeEventListener("focus", onEvent);
      clearInterval(interval);
    };
  }

  private stopBackground(): void {
    this.stopTriggers?.();
    this.stopTriggers = null;
    if (this.writeTimer !== null) clearTimeout(this.writeTimer);
    this.writeTimer = null;
  }

  /** The account when it is open (not closed by a lock or sign-out), else null. */
  private openAccountOrNull(): VaultAccount | null {
    return this.account && !this.account.personal.isClosed() ? this.account : null;
  }

  /** Keeps the keypair upload (public key, encrypted private key) in the account record for offline unlocks. */
  private async cacheKeys(userId: string, keys: UserKeysDto): Promise<void> {
    // Best effort: without it a later unlock from this cache may end in "sign in again" (it holds
    // no keys to open). It must never fail an open that already succeeded.
    try {
      const rec = await this.deps.storage.getAccount(userId);
      if (rec && JSON.stringify(rec.keys ?? null) !== JSON.stringify(keys)) {
        await this.deps.storage.putAccount({ ...rec, keys });
      }
    } catch {
      console.warn("Could not cache the account keys on this device");
    }
  }

  /**
   * Takes the writer lock for `userId` if no other tab holds it. True when this tab may open the
   * vault (also when Web Locks are unavailable: no guard, see the class comment).
   */
  private acquireWriter(userId: string): Promise<boolean> {
    if (this.writer?.userId === userId) return Promise.resolve(true);
    this.releaseWriter();
    const locks = this.deps.locks !== undefined ? this.deps.locks : (globalThis.navigator?.locks ?? null);
    if (!locks) return Promise.resolve(true);
    return new Promise<boolean>((resolve, reject) => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      locks
        .request(writerLockName(userId), { mode: "exclusive", ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            return;
          }
          this.writer = { userId, release };
          resolve(true);
          return held; // held until releaseWriter()
        })
        .catch(reject);
    });
  }

  private releaseWriter(): void {
    const w = this.writer;
    this.writer = null;
    w?.release();
  }

  /**
   * Ends an account this session is done with: its in-flight saves land, then it is closed (it
   * writes nothing more) and the writer lock is released. `openVault` and sign-out wait for this.
   */
  private retire(account: VaultAccount): void {
    const prev = this.releasing;
    const { writer } = this;
    this.retiring.add(account);
    const run = (async () => {
      await prev;
      const spaces = spacesOf(account);
      await Promise.all(spaces.map((v) => v.idle()));
      account.close();
      await Promise.all(spaces.map((v) => v.idle()));
      await account.written();
      // Not when a newer account of this session took the lock in the meantime.
      if (!this.openAccountOrNull() && this.writer === writer) this.releaseWriter();
    })();
    const settled = run.catch(() => undefined).then(() => void this.retiring.delete(account));
    this.releasing = settled;
    void settled.then(() => {
      if (this.releasing === settled) this.releasing = null;
    });
  }

  /**
   * Closes `account` and what `retire` still waits for, without letting their saves land: for a sign-out, which clears it
   * all. Resolves once what they were writing is written; nothing follows it.
   */
  private async closeNow(account: VaultAccount | null): Promise<void> {
    const all = [...new Set([...this.retiring, ...(account ? [account] : [])])];
    for (const a of all) a.close();
    await Promise.all(all.map((a) => a.written()));
  }

  /**
   * A fresh ApiClient; the previous one's callbacks go quiet. Without it, an answer for the last user that came after
   * the next one signed in on this tab would store that user's tokens as this one's, or send their request again as
   * this one.
   */
  private newApi(): void {
    const epoch = ++this.apiEpoch;
    const current = () => epoch === this.apiEpoch;
    this.api = createApiClient({
      baseUrl: this.deps.baseUrl ?? "",
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      getTokens: () => (current() ? this.tokens() : null),
      setTokens: (t) => {
        if (current()) this.storeTokens(t);
      },
      onLoggedOut: (presented) => {
        if (current()) this.signedOutByServer(presented);
      },
    });
  }

  private tokens(): Tokens | null {
    const userId = this.st.userId;
    const own = this.leaving;
    if (own && own.userId === userId && this.replaced(userId, own.mark)) return own.tokens;
    const refreshToken = userId ? this.deps.local.getItem(refreshKey(userId)) : null;
    if (!refreshToken) return null;
    // No access token yet after a reload: send none, the 401 triggers a refresh.
    return { accessToken: this.accessToken ?? "", refreshToken };
  }

  private storeTokens(t: Tokens): void {
    const userId = this.st.userId;
    if (!userId) return;
    // A refresh answered after a sign-out in another tab (which removed the stored token) doesn't put one back.
    if (this.deps.local.getItem(refreshKey(userId)) === null) return;
    // Nor does one of a session this user has replaced by a new sign-in in another tab.
    if (this.replaced(userId, t.signOutToken ?? null)) return;
    this.accessToken = t.accessToken;
    this.deps.local.setItem(refreshKey(userId), t.refreshToken);
    if (t.signOutToken !== undefined) this.deps.local.setItem(signOutKey(userId), t.signOutToken);
  }

  /**
   * The server ended the session (refresh token revoked or expired). The offline cache, with any
   * queued changes, stays: they are pushed after the next login as the same user.
   * Only the refresh token the server refused is removed, and only while it is still the stored
   * one: another tab may already have stored a newer one.
   */
  private signedOutByServer(presented?: string): void {
    const userId = this.st.userId;
    if (!userId) return;
    this.endGen++;
    this.dropRecoveryKey();
    this.stopBackground();
    const account = this.account;
    account?.lock();
    if (account) this.retire(account);
    this.account = null;
    this.vault = null;
    this.vaultUser = null;
    this.accessToken = null;
    void this.deps.clipboard?.clearNow();
    try {
      const key = refreshKey(userId);
      if (presented !== undefined && this.deps.local.getItem(key) === presented) this.removeTokens(userId);
    } catch {
      // Storage unavailable: nothing more to remove.
    }
    this.set({ phase: "anon", userId: null, email: null });
  }

  /**
   * Another tab signed out (`whose`: the last user it removed) and cleared what this browser held. This tab closes too,
   * and what it was still writing, a save, a re-encryption's new account record, or a sign-in or unlock being finished, goes
   * again once that is done (security review 2026-12-24, fifth round). Not when someone signed in meanwhile: then it is that
   * sign-in's.
   */
  private async signedOutElsewhere(whose: string | null): Promise<void> {
    const userId = this.st.userId ?? whose;
    const signIns = this.signIns;
    this.signedOutByServer();
    const closing = this.closeNow(null);
    if (!userId || (!this.rotating && !this.releasing && !this.finishing && !this.unlocking)) return;
    await this.finishing;
    await this.unlocking;
    await this.rotating;
    await closing;
    // A sign-in or unlock that was ended opened an account of its own.
    await this.closeNow(null);
    if (this.signIns !== signIns || this.lastUser()?.userId === userId || this.deps.local.getItem(refreshKey(userId)) !== null) return;
    await this.deps.storage.clear(userId).catch(() => undefined);
  }

  /**
   * The server accepted the login but finishing it here failed (wrong key material, storage
   * error ...): revoke that server session (best effort), drop its token and start over as anon. `own`: see `endAtServer`.
   */
  private async abortLogin(userId: string, own?: OwnSession): Promise<void> {
    this.endGen++;
    this.dropRecoveryKey();
    this.stopBackground();
    // Locked before the server is asked anything: a server that holds the logout open keeps nothing open here.
    const account = this.account;
    account?.lock();
    if (account) this.retire(account);
    else this.releaseWriter();
    this.account = null;
    this.vault = null;
    this.vaultUser = null;
    if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
    const signIns = this.signIns;
    // A failed logout (offline, a server error) doesn't stop the rest: the token still goes (eighth review).
    const { mark } = await this.endAtServer(userId, own);
    // Somebody signed in meanwhile (which removed other users' tokens): this session is theirs now.
    if (this.signIns !== signIns) return;
    this.accessToken = null;
    if (!this.replaced(userId, mark)) this.removeTokens(userId);
    this.set({ phase: "anon", userId: null, email: null });
  }

  /**
   * What a failed or cancelled sign-in wrote goes, on a browser that held nothing of this user before (`nothingHeld`).
   * Not when they signed in in another tab meanwhile: then it is that sign-in's.
   */
  private async forgetSignIn(userId: string): Promise<void> {
    await this.releasing;
    if (this.deps.local.getItem(refreshKey(userId)) !== null) return;
    if (this.lastUser()?.userId === userId) this.deps.local.removeItem(LAST_USER_KEY);
    await this.deps.storage.clear(userId);
  }

  private removeTokens(userId: string): void {
    this.deps.local.removeItem(refreshKey(userId));
    this.deps.local.removeItem(signOutKey(userId));
  }

  /** The stored keys that start with one of `prefixes`. */
  private storedKeys(...prefixes: string[]): string[] {
    const local = this.deps.local;
    const keys = Array.from({ length: local.length }, (_, i) => local.key(i));
    return keys.filter((k): k is string => k !== null && prefixes.some((p) => k.startsWith(p)));
  }

  /** The sign-out tokens of every session this browser holds. */
  private signOutTokens(): string[] {
    return this.storedKeys(SIGN_OUT).flatMap((k) => this.deps.local.getItem(k) ?? []);
  }

  /** Removes stored refresh and sign-out tokens, except `keep`'s. */
  private removeRefreshTokens(keep: string): void {
    for (const k of this.storedKeys(REFRESH, SIGN_OUT)) {
      if (k !== refreshKey(keep) && k !== signOutKey(keep)) this.deps.local.removeItem(k);
    }
  }

  private set(st: SessionState): void {
    this.st = st;
    for (const fn of this.listeners) fn();
  }
}

/** Every open space of an account: the personal vault, then each confirmed team's. */
function spacesOf(a: VaultAccount): Vault[] {
  return [a.personal, ...a.teams().map((t) => t.vault)];
}

/** How long a sign-out waits for the server before it finishes here anyway. */
export const LOGOUT_WAIT_MS = 5_000;
/** How long a sign-out waits for an unlock it ended; the device is cleared before that. */
const UNLOCK_WAIT_MS = 2_000;

/** `p`, or a quiet end after `ms`: a server that never answers can't hold anything open. */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
