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
  PASSWORD_CHANGED_ELSEWHERE,
  PASSWORD_CHANGED_MESSAGE,
  USER_KEYS_CHANGED,
  Vault,
  VaultAccount,
  cacheIsStale,
  rotateAccountKey,
  type AccountApi,
  type RotatedAccount,
  type VaultStorage,
} from "@vault/vault-client";
import { deviceName as defaultDeviceName } from "./device";
import type { AccountCache } from "./idb-storage";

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
 * it. The deadline is measured with the clock (`now`), not by trusting a timer to fire on time: it
 * is checked on a timer, on a 15 s tick and on every event before that event counts as activity,
 * so a tab hidden for longer than the timeout locks the moment it becomes visible. Hiding the tab
 * is not activity. Returns a function that stops the timers and the listeners.
 */
export function createIdleLock(o: {
  timeoutMs: number;
  onIdle: () => void;
  target: EventTarget & { visibilityState?: DocumentVisibilityState };
  now?: () => number;
}): () => void {
  if (o.timeoutMs <= 0) return () => {};
  const now = o.now ?? (() => Date.now());
  let last = now();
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
    if (now() - last < o.timeoutMs) return false;
    stop();
    o.onIdle();
    return true;
  };
  const arm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!expired()) arm();
    }, Math.max(0, o.timeoutMs - (now() - last)));
  };
  const onEvent = (e: Event) => {
    if (expired()) return;
    if (e.type === "visibilitychange" && o.target.visibilityState === "hidden") return;
    last = now();
    arm();
  };
  const tick = setInterval(expired, IDLE_TICK_MS);
  for (const e of ACTIVITY_EVENTS) o.target.addEventListener(e, onEvent, { passive: true });
  arm();
  return stop;
}

// ---- session ----

export const LAST_USER_KEY = "vault.lastUser";
export const refreshKey = (userId: string) => `vault.refresh.${userId}`;
/** `rotateAccountKey` refused: changes made on this device are still waiting to reach the server. */
export const PENDING_CHANGES = "pending_changes";
/** The notice after a rotation this device couldn't open again (see `rotateAccountKey`). */
export const ROTATED_REOPEN_FAILED =
  "Your vault was re-encrypted, but this device couldn't open it again. Unlock it, then save your new recovery key under Settings > Security.";
export const SYNC_INTERVAL_MS = 60_000;
export const WRITE_SYNC_DEBOUNCE_MS = 1_000;

export type Phase = "loading" | "anon" | "locked" | "unlocked";
export type SessionState = { phase: Phase; userId: string | null; email: string | null };

/** The result of prelogin + one Argon2 run. Re-used as is when the server asks for a TOTP code. */
export type LoginAttempt = { readonly email: string; readonly authKey: string; readonly wrapKey: Uint8Array };

/**
 * Recovery after the recovery key checked out. `rewrap` (the new password's keys) is kept only to
 * re-send the same material with a TOTP code; it is tied to the exact password it was made from.
 */
export type RecoveryState = {
  readonly email: string;
  readonly recoveryAuth: string;
  readonly accountKey: Uint8Array;
  rewrap: {
    password: string;
    material: Awaited<ReturnType<typeof rewrapForNewPassword>>;
    /** The new recovery key sent with it (the one just used stops working). */
    recovery: Awaited<ReturnType<typeof createRecoveryMaterial>>;
  } | null;
};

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
  /** Where `online` and `focus` fire (defaults to window). */
  events?: EventTarget;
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
};

/**
 * Whether this build turns signed member lists on: yes (release B), unless it is built with
 * `VITE_SIGNED_ROSTERS=false`, a way back to release A for a build that must work beside old apps.
 */
export function signedRostersFromEnv(env: { VITE_SIGNED_ROSTERS?: string }): boolean {
  return env.VITE_SIGNED_ROSTERS !== "false";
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
  readonly api: ApiClient;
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
  /** The recovery key a rotation made, until the user says they saved it (the screen showing it may remount). */
  private rotatedRecoveryKey: string | null = null;
  private stopTriggers: (() => void) | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly kdfMin: { memoryKiB: number; iterations: number };
  /** The writer lock this tab holds, if any. */
  private writer: { userId: string; release: () => void } | null = null;
  /** A lock() or sign-out still finishing: the old vault's saves, then the writer lock's release. */
  private releasing: Promise<void> | null = null;
  private otherTab = false;

  constructor(private readonly deps: SessionDeps) {
    this.kdfMin = deps.kdfMin ?? KDF_MIN;
    this.api = createApiClient({
      baseUrl: deps.baseUrl ?? "",
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      getTokens: () => this.tokens(),
      setTokens: (t) => this.storeTokens(t),
      onLoggedOut: (presented) => this.signedOutByServer(presented),
    });
    this.ready = this.restore();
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
   * (one Argon2 run, as for sign-in) goes with it, so a sign-up someone else put over this one can't be
   * confirmed by its owner clicking the newest mail.
   */
  async verifyEmail(token: string, email: string, password: string): Promise<void> {
    const a = await this.prepareLogin(email, password);
    try {
      await this.api.verifyEmail({ token, authKey: a.authKey });
    } finally {
      a.wrapKey.fill(0);
    }
  }

  // ---- login / unlock ----

  /** prelogin, refuse weak KDF params (a hostile server could downgrade them), one Argon2 run. */
  async prepareLogin(email: string, password: string): Promise<LoginAttempt> {
    const pre = await this.api.prelogin({ email });
    assertKdfParams(pre.kdf, this.kdfMin);
    const { authKey, wrapKey } = await deriveLoginKeys(password, pre.salt, pre.kdf);
    return { email, authKey, wrapKey };
  }

  /** Sends the attempt (again, with `totpCode` after `totp_required`) and opens the vault. */
  async completeLogin(a: LoginAttempt, totpCode?: string): Promise<void> {
    const res = await this.api.login({
      email: a.email,
      authKey: a.authKey,
      deviceName: this.deps.deviceName ?? defaultDeviceName(),
      deviceType: "web",
      ...(totpCode ? { totpCode } : {}),
    });
    // From here the server holds a session for us: any failure below must end it again, or a
    // half-signed-in state (tokens stored, no vault) would be left behind.
    this.notice = null;
    this.accessToken = res.accessToken;
    // Not announced yet: listeners hear "unlocked" once the vault is open.
    this.st = { phase: this.st.phase, userId: res.userId, email: a.email };
    this.deps.local.setItem(refreshKey(res.userId), res.refreshToken);
    try {
      assertKdfParams(res.kdf, this.kdfMin);
      let accountKey: Uint8Array;
      try {
        accountKey = await openAccountKey(a.wrapKey, res.wrappedAccountKey);
      } catch (e) {
        if (e instanceof DecryptError) throw new WrongPasswordError();
        throw e;
      }
      try {
        await this.deps.storage.putAccount({
          userId: res.userId,
          email: a.email,
          kdf: res.kdf,
          salt: res.salt,
          wrappedAccountKey: res.wrappedAccountKey,
          keys: res.keys,
        });
        // One signed-in user per browser profile: drop other users' refresh tokens.
        this.removeRefreshTokens(res.userId);
        this.deps.local.setItem(LAST_USER_KEY, JSON.stringify({ userId: res.userId, email: a.email }));
        await this.openVault(accountKey, res.keys);
      } finally {
        // openVault wipes it too; this also covers a failure before it (putAccount, storage ...).
        accountKey.fill(0);
      }
    } catch (e) {
      await this.abortLogin(res.userId);
      throw e;
    } finally {
      a.wrapKey.fill(0);
    }
  }

  /** Offline unlock: Argon2 over the cached KDF params, then unwrap the cached account key. */
  async unlock(password: string): Promise<void> {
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
    if (await cacheIsStale(this.api, this.st.email, rec.salt)) {
      accountKey.fill(0);
      this.notice = PASSWORD_CHANGED_MESSAGE;
      await this.abortLogin(userId);
      throw new VaultError(PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE);
    }
    try {
      // A cache written before keypairs existed has none: the account then creates them (or finds
      // the server already has some, which is USER_KEYS_CHANGED).
      await this.openVault(accountKey, rec.keys ?? null);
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
    this.rotatedRecoveryKey = null;
    this.stopBackground();
    const account = this.account;
    account?.lock();
    void this.deps.clipboard?.clearNow();
    this.set({ ...this.st, phase: "locked" });
    // Another tab may take over while this one is locked, so this account ends here (its in-flight
    // saves still land first) and the writer lock is released; unlock opens the cache afresh.
    if (account) this.retire(account);
  }

  /** Writes waiting to sync in every space, for the lock screen (needs no key). */
  async pendingCount(): Promise<number> {
    const userId = this.st.userId;
    return userId ? this.pendingOf(userId) : 0;
  }

  private async pendingOf(userId: string): Promise<number> {
    const a = this.openAccountOrNull();
    if (a) return spacesOf(a).reduce((n, v) => n + v.status().pending, 0);
    let n = 0;
    for (const space of await this.deps.storage.listSpaces(userId)) {
      n += (await Vault.peekStatus(this.deps.storage, userId, space)).pending;
    }
    return n;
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
    try {
      await this.api.logout();
    } catch {
      // Offline or already revoked: the local sign-out below still happens.
    }
    await this.endSession(userId);
    return true;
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

  /** After a password change: the cached record must match the server's, or the old password would keep unlocking offline. */
  async updateAccountCache(m: { kdf: KdfParams; salt: string; wrappedAccountKey: string }): Promise<void> {
    const userId = this.st.userId;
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
    this.rotatedRecoveryKey = null;
  }

  /**
   * Re-encrypts the whole account under a new account key (Settings > Security) and returns the new recovery key,
   * to show once: the old one stops working. Changes waiting on this device are pushed first; while any can't be,
   * it refuses (PENDING_CHANGES) and changes nothing. The server signs out every other device. This one drops its
   * cache, which holds rows under the old key, and opens the account again under the new key with a full sync.
   */
  async rotateAccountKey(password: string, totpCode?: string): Promise<{ recoveryKey: string }> {
    const userId = this.st.userId;
    const account = this.openAccountOrNull();
    const rec = userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !account || !rec) throw new VaultError("not_signed_in", "Unlock the vault first");
    const { authKey, accountKey } = await this.confirmPassword(password);
    let rotated: RotatedAccount;
    try {
      await this.syncAndWait();
      if ((await this.pendingCount()) > 0) {
        throw new VaultError(PENDING_CHANGES, "Some changes on this device haven't reached the server yet. Try again once they have.");
      }
      // No sync or save of the old key may land between the upload and the commit (it would only cost a retry).
      this.stopBackground();
      rotated = await rotateAccountKey({
        api: this.api,
        userId,
        accountKey,
        password,
        kdf: rec.kdf,
        currentAuthKey: authKey,
        ...(totpCode ? { totpCode } : {}),
        userKeys: account.userKeysDto(),
      });
    } catch (e) {
      this.resumeBackground();
      throw e;
    } finally {
      accountKey.fill(0);
    }
    // The server holds the new key now: the old account and its cache must go, whatever happens next. The new
    // recovery key waits here until the user saves it (the screen showing it remounts while the vault reopens).
    this.rotatedRecoveryKey = rotated.recoveryKey;
    this.account = null;
    this.vault = null;
    this.vaultUser = null;
    this.lastAccount = null;
    this.retire(account);
    try {
      await this.releasing;
      await this.deps.storage.clear(userId);
      await this.deps.storage.putAccount({
        ...rec,
        kdf: rotated.kdf,
        salt: rotated.salt,
        wrappedAccountKey: rotated.wrappedAccountKey,
        keys: rotated.userKeys,
      });
      await this.openVault(rotated.accountKey, rotated.userKeys);
    } catch (e) {
      rotated.accountKey.fill(0);
      // The vault is re-encrypted, but this device couldn't open it again: unlocking does (the cache has the new
      // key's material), and the recovery key stays here for Settings to show after that (lock() isn't called).
      this.notice = ROTATED_REOPEN_FAILED;
      this.set({ ...this.st, phase: "locked" });
      throw e;
    }
    return { recoveryKey: rotated.recoveryKey };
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
    return this.endSession(userId);
  }

  /** The local half of signing out: stop timers, lock, clear the cache and every token. Each step is best effort. */
  private async endSession(userId: string): Promise<boolean> {
    let clean = true;
    const attempt = async (fn: () => unknown) => {
      try {
        await fn();
      } catch {
        clean = false;
      }
    };
    this.stopBackground();
    this.notice = null;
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
    if (account) {
      await attempt(async () => {
        // Closed, the vaults queue and save nothing more; idle() also waits for a save still
        // encrypting, so nothing can write this user's slots again after we clear them.
        const spaces = spacesOf(account);
        account.close();
        await Promise.all(spaces.map((v) => v.idle()));
      });
    }
    await attempt(() => this.deps.storage.clear(userId));
    await attempt(async () => {
      await this.releasing;
      this.releaseWriter();
    });
    this.otherTab = false;
    this.accessToken = null;
    await attempt(() => this.removeRefreshTokens());
    await attempt(() => this.deps.local.removeItem(LAST_USER_KEY));
    this.set({ phase: "anon", userId: null, email: null });
    return clean;
  }

  // ---- recovery ----

  async startRecovery(email: string, recoveryKey: string): Promise<RecoveryState> {
    const recoveryAuth = await deriveRecoveryAuth(recoveryKey);
    const { wrappedAccountKeyRecovery } = await this.api.recoverChallenge({ email, recoveryAuth });
    try {
      const accountKey = await recoverAccount(recoveryKey, wrappedAccountKeyRecovery);
      return { email, recoveryAuth, accountKey, rewrap: null };
    } catch (e) {
      if (e instanceof DecryptError) throw new WrongRecoveryKeyError();
      throw e;
    }
  }

  /**
   * Sets the new master password. The keys derived from it are re-used only to re-send the very
   * same password with a TOTP code (`totp_required` / `totp_invalid`); a different password, or
   * any other failure, derives them again, so the server never gets keys for a stale password.
   */
  async finishRecovery(r: RecoveryState, newPassword: string, totpCode?: string): Promise<{ recoveryKey: string }> {
    if (!r.rewrap || r.rewrap.password !== newPassword) {
      r.rewrap = {
        password: newPassword,
        material: await rewrapForNewPassword(r.accountKey, newPassword),
        recovery: await createRecoveryMaterial(r.accountKey),
      };
    }
    const { material, recovery } = r.rewrap;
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
      const totp = e instanceof ApiError && (e.code === "totp_required" || e.code === "totp_invalid");
      if (!totp) r.rewrap = null;
      throw e;
    }
    r.rewrap = null;
    r.accountKey.fill(0);
    // The old master password must not keep unlocking this device's cache offline.
    const last = this.lastUser();
    const cached =
      last && last.email.toLowerCase() === r.email.toLowerCase() ? await this.deps.storage.getAccount(last.userId) : null;
    if (cached) {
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
    const rec = last && refresh ? await this.deps.storage.getAccount(last.userId).catch(() => null) : null;
    if (last && refresh && rec) this.set({ phase: "locked", userId: last.userId, email: last.email });
    else this.set({ phase: "anon", userId: null, email: null });
  }

  /**
   * Opens (or unlocks) the account with its keypair upload (`keys`; null: the account has none yet).
   * The personal Vault keeps its own copy of the account key; ours is wiped. Throws USER_KEYS_CHANGED
   * when another device created the keypair meanwhile.
   */
  private async openVault(accountKey: Uint8Array, keys: UserKeysDto | null): Promise<void> {
    const userId = this.st.userId!;
    try {
      await this.releasing;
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
          const account = await VaultAccount.open({
            api: this.deps.accountApi ?? this.api,
            storage: this.deps.storage,
            userId,
            accountKey,
            userKeys: keys,
            ...(this.deps.signedRosters === undefined ? {} : { signedRosters: this.deps.signedRosters }),
          });
          this.account = account;
          this.vault = account.personal;
          this.lastAccount = account;
          this.vaultUser = userId;
          await this.cacheKeys(userId, account.userKeysDto());
        }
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
    const run = (async () => {
      await prev;
      const spaces = spacesOf(account);
      await Promise.all(spaces.map((v) => v.idle()));
      account.close();
      await Promise.all(spaces.map((v) => v.idle()));
      // Not when a newer account of this session took the lock in the meantime.
      if (!this.openAccountOrNull()) this.releaseWriter();
    })();
    const settled = run.catch(() => undefined);
    this.releasing = settled;
    void settled.then(() => {
      if (this.releasing === settled) this.releasing = null;
    });
  }

  private tokens(): Tokens | null {
    const userId = this.st.userId;
    const refreshToken = userId ? this.deps.local.getItem(refreshKey(userId)) : null;
    if (!refreshToken) return null;
    // No access token yet after a reload: send none, the 401 triggers a refresh.
    return { accessToken: this.accessToken ?? "", refreshToken };
  }

  private storeTokens(t: Tokens): void {
    const userId = this.st.userId;
    if (!userId) return;
    this.accessToken = t.accessToken;
    this.deps.local.setItem(refreshKey(userId), t.refreshToken);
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
      if (presented !== undefined && this.deps.local.getItem(key) === presented) this.deps.local.removeItem(key);
    } catch {
      // Storage unavailable: nothing more to remove.
    }
    this.set({ phase: "anon", userId: null, email: null });
  }

  /**
   * The server accepted the login but finishing it here failed (wrong key material, storage
   * error ...): revoke that server session (best effort), drop its token and start over as anon.
   */
  private async abortLogin(userId: string): Promise<void> {
    this.stopBackground();
    try {
      await this.api.logout();
    } catch {
      // Offline: the refresh token is dropped below; the server session expires on its own.
    }
    const account = this.account;
    account?.lock();
    if (account) this.retire(account);
    else this.releaseWriter();
    this.account = null;
    this.vault = null;
    this.vaultUser = null;
    this.accessToken = null;
    this.deps.local.removeItem(refreshKey(userId));
    this.set({ phase: "anon", userId: null, email: null });
  }

  /** Removes stored refresh tokens, except `keep`'s. */
  private removeRefreshTokens(keep?: string): void {
    const local = this.deps.local;
    const keys: string[] = [];
    for (let i = 0; i < local.length; i++) {
      const k = local.key(i);
      if (k?.startsWith("vault.refresh.") && (keep === undefined || k !== refreshKey(keep))) keys.push(k);
    }
    for (const k of keys) local.removeItem(k);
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
