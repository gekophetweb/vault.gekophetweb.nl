import { ApiError, createApiClient, type ApiClient, type RegionsInfo, type Tokens, type UserKeysDto } from "@vault/api-client";
import { DecryptError, KDF_MIN, VaultError, assertKdfParams, deriveLoginKeys, openAccountKey, type KdfParams } from "@vault/core";
import { clearClipboardIfPending } from "./clipboard";
import { LOGIN_ATTEMPT_TTL_MS, LOGIN_EXPIRED, LOGIN_EXPIRED_MESSAGE, assertLoginMatchesPrelogin, assertSignKeyKept, assertSignKeyOurs, PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE, USER_KEYS_CHANGED, Vault, VaultAccount, cacheIsStale, compareAccountKey, followKeyChange, keyChangeNotice, keyVersionOfRecord, otherKeyRecords, rememberKeyId, nothingHeld, unsyncedCount, wrapKeysForRecords, type KeyChangeAnswer } from "@vault/vault-client";
import type { AccountRecord, IdbStorage } from "./storage/idb";
import { browser } from "wxt/browser";
import { isAllowedServer } from "./server-url";
import { AUTO_LOCK_CHOICES, local, session } from "./storage/stores";

import { AUTO_LOCK_ALARM, SYNC_ALARM } from "./alarm-names";
import { clearTimer, setTimer } from "./timers";
const SYNC_SOON_MS = 1000;
/** How far back the computer's clock may go between two looks before it counts as set back (lockDue). */
const CLOCK_CORRECTION_MS = 30_000;

/** The user chose "Start over" while the sign-in was on its way. */
class LoginCancelled extends Error {}

export type Phase = "loading" | "anon" | "locked" | "unlocked";
export type SessionState = {
  phase: Phase;
  userId: string | null;
  email: string | null;
  server: string;
  totpRequired: boolean;
  notice: string | null;
};

export type SessionDeps = {
  storage: IdbStorage;
  fetch?: typeof fetch;
  now?: () => number;
  deviceName?: string;
  /** Empties the clipboard at a lock or sign-out when a copied password is still on it (default: clipboard.ts). */
  clearClipboard?: () => Promise<void>;
  /**
   * Whether an account-key change also replaces the signing key (`AccountOptions.rotateSignKey`). Left out: the
   * account default (off). background.ts sets it from the build (`WXT_ROTATE_SIGN_KEY`; on unless switched off).
   * This app starts no account-key change itself.
   */
  rotateSignKey?: boolean;
};

/**
 * Whether this build replaces the signing key with the account key: yes, unless the variable is `0` or `false`.
 * Off, a stolen old account key keeps its signing key valid.
 */
export function rotateSignKeyFromEnv(value: string | undefined): boolean {
  return value !== "0" && value !== "false";
}

/** The result of prelogin + one Argon2 run, kept to re-send with a TOTP code. */
type LoginAttempt = {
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
  /** When it was made: the 2FA step takes a code for LOGIN_ATTEMPT_TTL_MS at most. */
  readonly at: number;
};

export const SESSION_ENDED_NOTICE = "Your session ended. Sign in again.";
/** After a sign-out the server didn't confirm: what this browser held is gone, but its session may still be open. */
export const SIGN_OUT_UNSURE_NOTICE =
  "You are signed out here, but the server didn't confirm it. To be sure, end this device's session in the web app: Settings, Devices.";

export class WrongPasswordError extends VaultError {
  constructor() {
    super("wrong_password", "Wrong master password");
    this.name = "WrongPasswordError";
  }
}

/** "<Browser> extension" for the server's sessions list. */
export function deviceName(userAgent: string): string {
  if (userAgent.includes("Firefox/")) return "Firefox extension";
  if (userAgent.includes("Edg/")) return "Edge extension";
  return "Chrome extension";
}

/**
 * The background's session: the one ApiClient and the one VaultAccount (spec §6–§8.1).
 *
 * - Account key: while unlocked it is kept in `storage.session` (memory, cleared with the browser),
 *   so a background the browser stopped reopens the account from the cache on its next start. Every
 *   other copy this class makes is wiped once used. Lock and sign-out remove it.
 * - Access token: in memory and in `storage.session` (written only while unlocked).
 * - Refresh token: in `storage.local`, written before anything else when a token pair arrives.
 * - One ApiClient per signed-in stretch (`epoch`): a refresh still running when the user signs out
 *   (or the server ends the session) belongs to an older client, and its callbacks do nothing.
 */
export class ExtensionSession {
  /** Resolves once the stored session (if any) has been restored. */
  readonly ready: Promise<void>;

  private st: SessionState = {
    phase: "loading",
    userId: null,
    email: null,
    server: "",
    totpRequired: false,
    notice: null,
  };
  private api!: ApiClient;
  private epoch = 0;
  private acct: VaultAccount | null = null;
  /** Whose account `acct` is (a sign-in from the lock screen may be another user). */
  private acctUser: string | null = null;
  /** The last account being closed: its saves must land before its cache is touched. */
  private closing: Promise<unknown> = Promise.resolve();
  /** The accounts `close` still waits for: a sign-out closes them at once. */
  private readonly retiring = new Set<VaultAccount>();
  private accessToken: string | null = null;
  /** The user whose login is being finished (phase still "anon"): token writes are allowed for it. */
  private signingIn: string | null = null;
  /** Kept after `totp_required` so the code is sent with the same keys (Argon2 runs once). */
  private attempt: LoginAttempt | null = null;
  /** Bumped at once by "Start over", not queued: a sign-in asked for before it opens nothing any more. */
  private cancels = 0;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  /** Every state-changing operation runs here, one after the other (restore first). */
  private queue: Promise<unknown> = Promise.resolve();
  /** Refresh-token writes in order: a stale write checks again right before it lands. */
  private tokenWrites: Promise<unknown> = Promise.resolve();
  /** During a sign-out: the refresh token the logout request sends, held here while storage is already emptied. */
  private signingOutToken: string | null = null;
  /** Bumped whenever the timers are stopped (lock, sign-out): a `touch` that started before must not write after. */
  private timerGen = 0;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: SessionDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.ready = this.run(() => this.restore());
  }

  /**
   * Queues a state-changing operation: a lock or sign-out asked for during an unlock runs after it,
   * so it locks or wipes what the unlock opened, and a second unlock finds the first one done.
   */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Queues a write of `storage.local` refresh tokens (they are read-modify-write). */
  private tokenWrite(fn: () => Promise<void>): Promise<void> {
    const result = this.tokenWrites.then(fn);
    this.tokenWrites = result.catch(() => undefined);
    return result;
  }

  state(): SessionState {
    return this.st;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** The open account, only while unlocked. */
  account(): VaultAccount | null {
    return this.st.phase === "unlocked" ? this.acct : null;
  }

  // ---- server ----

  /**
   * The current server's region list, kept per server. When the server cannot answer, the kept list
   * of that same server; otherwise null. Not queued behind sign-in work.
   */
  async regions(): Promise<RegionsInfo | null> {
    const server = this.st.server;
    try {
      const info = await this.api.regions();
      await local.setRegions({ server, info });
      return info;
    } catch {
      const kept = await local.getRegions();
      return kept?.server === server ? kept.info : null;
    }
  }

  /** Another server (only while signed out). */
  setServer(origin: string): Promise<void> {
    return this.run(() => this.doSetServer(origin));
  }

  private async doSetServer(origin: string): Promise<void> {
    if (!isAllowedServer(origin)) throw new VaultError("bad_server", "Use an https:// address (http:// only for localhost)");
    if (this.st.phase !== "anon") throw new VaultError("signed_in", "Sign out before changing the server");
    // A login waiting for its 2FA code belongs to the old server: its credential must never go to this one.
    this.dropAttempt();
    if (origin !== this.st.server) {
      // Nor may a token of a session there that wasn't ended (security review 2026-12-25, seventh round).
      this.endSessions(await local.signOutTokens());
      await this.tokenWrite(() => local.clearRefreshTokens());
      await local.clearLastUser();
    }
    await local.setServer(origin);
    this.newApi(origin);
    this.set({ ...this.st, server: origin, totpRequired: false });
  }

  // ---- sign in ----

  /**
   * prelogin, refuse weak KDF params, one Argon2 run, login. On `totp_required` the attempt is kept,
   * `totpRequired` turns true and this resolves: `submitTotp` finishes it.
   */
  signIn(email: string, password: string, answer?: KeyChangeAnswer): Promise<void> {
    const turn = this.cancels;
    return this.run(() => this.doSignIn(email, password, answer, turn));
  }

  private async doSignIn(email: string, password: string, answer: KeyChangeAnswer | undefined, turn: number): Promise<void> {
    if (this.st.phase === "unlocked") throw new VaultError("signed_in", "Already signed in");
    this.dropAttempt();
    if (this.st.totpRequired) this.set({ ...this.st, totpRequired: false });
    const pre = await this.api.prelogin({ email });
    assertKdfParams(pre.kdf, KDF_MIN);
    const { authKey, wrapKey } = await deriveLoginKeys(password, pre.salt, pre.kdf);
    const oldWrapKeys = await wrapKeysForRecords(this.deps.storage, email, answer?.previousPassword || password, pre.salt, KDF_MIN);
    this.attempt = { email, authKey, wrapKey, oldWrapKeys, answer, salt: pre.salt, kdf: pre.kdf, at: this.now() };
    await this.sendAttempt(turn);
  }

  /** Sends the kept attempt again with the 2FA code. */
  submitTotp(code: string): Promise<void> {
    const turn = this.cancels;
    return this.run(async () => {
      if (!this.attempt) throw new VaultError("no_login", "Sign in again");
      if (this.now() - this.attempt.at > LOGIN_ATTEMPT_TTL_MS) {
        // Left open too long (an unattended device): whoever has the code must not need the password.
        this.dropAttempt();
        this.set({ ...this.st, totpRequired: false });
        throw new VaultError(LOGIN_EXPIRED, LOGIN_EXPIRED_MESSAGE);
      }
      await this.sendAttempt(turn, code);
    });
  }

  private async sendAttempt(turn: number, totpCode?: string): Promise<void> {
    const a = this.attempt!;
    try {
      await this.completeLogin(a, turn, totpCode);
    } catch (e) {
      if (e instanceof ApiError && (e.code === "totp_required" || e.code === "totp_invalid")) {
        // The login request itself was refused: the attempt (and its wrapKey) stays for the code.
        if (!this.st.totpRequired) this.set({ ...this.st, totpRequired: true });
        if (e.code === "totp_required") return;
        throw e;
      }
      this.dropAttempt();
      if (this.st.totpRequired) this.set({ ...this.st, totpRequired: false });
      // Asked for by the user: nothing to report.
      if (e instanceof LoginCancelled) return;
      throw e;
    }
    this.attempt = null; // completeLogin wiped its wrapKey
  }

  /**
   * Leaves the 2FA step: the kept attempt is wiped and the sign-in form is back. A code already on its way opens nothing
   * (security review 2026-12-23, fourth round).
   */
  cancelSignIn(): Promise<void> {
    this.cancels++;
    return this.run(async () => {
      if (!this.attempt && !this.st.totpRequired) return;
      this.dropAttempt();
      if (this.st.phase === "anon") this.set({ ...this.st, totpRequired: false });
    });
  }

  /** Ends sessions at the server in use now, with their sign-out tokens (best effort). */
  private endSessions(signOutTokens: readonly string[]): void {
    for (const signOutToken of signOutTokens) void this.api.endSession({ signOutToken }).catch(() => undefined);
  }

  private dropAttempt(): void {
    this.attempt?.wrapKey.fill(0);
    for (const k of this.attempt?.oldWrapKeys ?? []) k.fill(0);
    this.attempt = null;
  }

  /** Sends the attempt and opens the account. Errors before the login response leave the attempt intact. */
  private async completeLogin(a: LoginAttempt, turn: number, totpCode?: string): Promise<void> {
    const res = await this.api.login({
      email: a.email,
      authKey: a.authKey,
      deviceName: this.deps.deviceName ?? deviceName(globalThis.navigator?.userAgent ?? ""),
      deviceType: "extension",
      ...(totpCode ? { totpCode } : {}),
    });
    // From here the server holds a session for us: any failure below must end it again (unless
    // the server already ended it: then `epoch` moved on and its notice stays).
    const epoch = this.epoch;
    let fresh = false;
    const stillWanted = () => {
      if (this.cancels !== turn) throw new LoginCancelled();
    };
    try {
      this.signingIn = res.userId;
      this.accessToken = res.accessToken;
      // Not announced yet: listeners hear "unlocked" once the account is open.
      this.st = { ...this.st, userId: res.userId, email: a.email, notice: null };
      // Sessions this browser had before: their tokens go now, so no later sign-out could end them (security review
      // 2026-12-25, seventh round; the web app does the same).
      let earlier: string[] = [];
      await this.tokenWrite(async () => {
        earlier = await local.signOutTokens();
        await local.setRefreshToken(res.userId, res.refreshToken);
        await local.setSignOutToken(res.userId, res.signOutToken);
      });
      this.endSessions(earlier);
      stillWanted();
      assertKdfParams(res.kdf, KDF_MIN);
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
        const { notice, keyIds } = await this.followKey(res.userId, accountKeyVersion, a, accountKey);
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
        // One signed-in user per browser profile: drop other users' refresh tokens.
        await this.tokenWrite(() => local.retainRefreshToken(res.userId));
        await local.setLastUser({ userId: res.userId, email: a.email });
        stillWanted();
        await this.openAccount(res.userId, accountKey, res.keys, accountKeyVersion, true);
        stillWanted();
        if (notice) this.set({ ...this.st, notice });
      } finally {
        accountKey.fill(0);
      }
    } catch (e) {
      if (epoch === this.epoch) await this.abortLogin();
      if (fresh) await this.forgetSignIn(res.userId).catch(() => undefined);
      throw e;
    } finally {
      this.signingIn = null;
      a.wrapKey.fill(0);
      for (const k of a.oldWrapKeys ?? []) k.fill(0);
    }
  }

  /** What a failed or cancelled sign-in wrote goes, in a browser that held nothing of this user before (`nothingHeld`). */
  private async forgetSignIn(userId: string): Promise<void> {
    await this.closing;
    if ((await local.getLastUser())?.userId === userId) await local.clearLastUser();
    await this.deps.storage.wipeUser(userId);
  }

  /**
   * The account key was rotated since this device's record was written: its cache moves to the new key (queued
   * changes are kept). Returns what the user must know about it (or null) and the fingerprints for the new record.
   * Throws when the user has to say something about it first (see `KeyChangeAnswer`).
   */
  private async followKey(userId: string, accountKeyVersion: number, a: LoginAttempt, accountKey: Uint8Array): Promise<{ notice: string | null; keyIds: string[] }> {
    const cached = await this.deps.storage.getAccount(userId);
    const others = await otherKeyRecords(this.deps.storage, a.email, userId);
    const { change, keyIds } = await compareAccountKey({ cached, accountKeyVersion, accountKey, answer: a.answer, others });
    if (!change) return { notice: null, keyIds };
    // The account this device still holds open (locked) is under the old key: it ends here.
    const kept = this.acct;
    this.acct = null;
    if (kept) {
      kept.lock();
      this.close(kept);
    }
    await this.closing;
    const moved = await followKeyChange({
      storage: this.deps.storage,
      userId,
      cached,
      change,
      answer: a.answer,
      wrapKeys: [a.wrapKey, ...(a.oldWrapKeys ?? [])],
      keyIds,
      accountKey,
    });
    return { notice: keyChangeNotice(moved), keyIds: moved?.keyIds ?? keyIds };
  }

  /** Closes an account in the background (its saves land first). */
  private close(account: VaultAccount): void {
    const prev = this.closing;
    this.retiring.add(account);
    const run = closeAccount(account).then(
      () => void this.retiring.delete(account),
      () => void this.retiring.delete(account),
    );
    this.closing = Promise.all([prev, run]);
  }

  /** Closes `account` and what `close` still waits for, without letting their saves land: for a sign-out, which wipes it all. */
  private async closeNow(account: VaultAccount | null): Promise<void> {
    const all = [...new Set([...this.retiring, ...(account ? [account] : [])])];
    for (const a of all) a.close();
    this.closing = Promise.resolve();
    await Promise.all(all.map((a) => a.written()));
  }

  /** The user read the notice shown over the open vault. */
  dismissNotice(): void {
    if (this.st.notice !== null) this.set({ ...this.st, notice: null });
  }

  // ---- unlock / lock ----

  /** Offline unlock: Argon2 over the cached KDF params, then unwrap the cached account key. */
  unlock(password: string): Promise<void> {
    return this.run(() => this.doUnlock(password));
  }

  private async doUnlock(password: string): Promise<void> {
    // A second submit queued behind the first finds the account already open.
    if (this.st.phase === "unlocked") return;
    const userId = this.st.userId;
    const rec = this.st.phase === "locked" && userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) throw new VaultError("not_signed_in", "Sign in again on this device");
    assertKdfParams(rec.kdf, KDF_MIN);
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
    await rememberKeyId(this.deps.storage, rec, accountKey);
    if (await cacheIsStale(this.api, this.st.email, rec.salt)) {
      accountKey.fill(0);
      await this.abortLogin(PASSWORD_CHANGED_MESSAGE);
      throw new VaultError(PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE);
    }
    try {
      await this.openAccount(userId, accountKey, rec.keys ?? null, keyVersionOfRecord(rec), true);
    } catch (e) {
      if (e instanceof VaultError && e.code === USER_KEYS_CHANGED) {
        // These keys can't open the account any more: a fresh sign-in gets the current ones.
        await this.abortLogin(e.message);
      }
      throw e;
    } finally {
      accountKey.fill(0);
    }
  }

  /**
   * Re-authentication for a sensitive action (deleting a vault): checks the master password against this browser's
   * cached account record (no network) and returns the `authKey` to send where the server needs proof. Throws
   * WrongPasswordError for a wrong password.
   */
  async confirmPassword(password: string): Promise<string> {
    const userId = this.st.userId;
    const rec = this.st.phase === "unlocked" && userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) throw new VaultError("not_signed_in", "Sign in again on this device");
    assertKdfParams(rec.kdf, KDF_MIN);
    const { authKey, wrapKey } = await deriveLoginKeys(password, rec.salt, rec.kdf);
    try {
      (await openAccountKey(wrapKey, rec.wrappedAccountKey)).fill(0);
    } catch (e) {
      if (e instanceof DecryptError) throw new WrongPasswordError();
      throw e;
    } finally {
      wrapKey.fill(0);
    }
    return authKey;
  }

  /** Locks the account and removes the account key and access token from `storage.session`. */
  lock(): Promise<void> {
    return this.run(() => this.doLock());
  }

  /** Clears a copied secret; never waits more than CLIPBOARD_WAIT_MS, so a stuck clear can't hold up the queue. */
  private clearCopied(): Promise<void> {
    const clear = (this.deps.clearClipboard ?? clearClipboardIfPending)().catch(() => undefined);
    return settleWithin(clear, CLIPBOARD_WAIT_MS).catch(() => undefined);
  }

  private async doLock(): Promise<void> {
    // A 2FA step left open is ended by the lock too: its keys don't outlive it.
    if (this.attempt) {
      this.dropAttempt();
      if (this.st.totpRequired) this.set({ ...this.st, totpRequired: false });
    }
    if (this.st.phase === "unlocked") {
      // The phase changes first: a token write racing this lock sees "locked" and skips storage.session.
      this.set({ ...this.st, phase: "locked" });
      this.timerGen++;
      this.acct?.lock();
      this.accessToken = null;
      // The key in session storage goes before the deadline does (eighth review): a background that stops in between
      // must not find a key with no deadline and open the vault again.
      await session.clearUnlocked();
      // Locked, the refresh token is only on disk, sealed under the account key (a refresh still under way may put
      // its new one back in memory: the next unlock seals that).
      await this.tokenWrite(() => local.lockRefreshTokens());
      await this.stopTimers();
    }
    // The clipboard last: a slow clear doesn't hold the lock up.
    await this.clearCopied();
  }

  /** The auto-lock alarm: locks when the stored deadline has passed (a later `touch` moved it otherwise). */
  lockIfExpired(): Promise<void> {
    return this.run(async () => {
      if (await this.lockDue()) await this.doLock();
    });
  }

  /**
   * The hidden page counted down to `deadline`: when that is still the deadline, the auto-lock time has gone by,
   * also when the computer's clock says otherwise.
   */
  lockAtDeadline(deadline: number): Promise<void> {
    return this.run(async () => {
      if ((await session.getLockDeadline()) === deadline || (await this.lockDue())) await this.doLock();
    });
  }

  /**
   * Whether the stored deadline has passed, or the computer's clock was set back since it was last looked at (each
   * minute, by the sync alarm): the deadline would then be further away than the time the user chose, by hours when a
   * wrong clock is put right (security review 2026-12-23). Small corrections don't count.
   */
  private async lockDue(): Promise<boolean> {
    const deadline = await session.getLockDeadline();
    if (deadline === null) return false;
    const seen = await session.getLockClock();
    const now = this.now();
    if (now >= deadline || (seen !== null && now < seen - CLOCK_CORRECTION_MS)) return true;
    await session.setLockClock(now);
    return false;
  }

  // ---- auto-lock ----

  /**
   * Use of the extension: moves the lock deadline to now + the auto-lock time (none for "never").
   * Not queued: it only writes the deadline and the alarm, and does nothing unless unlocked.
   */
  async touch(): Promise<void> {
    if (this.st.phase !== "unlocked") return;
    // Expired but not locked yet (a late alarm): activity must not extend it.
    if (await this.lockIfLate()) return;
    await this.armTimers();
  }

  /** Locks when the deadline passed without its alarm. True when it had. Queues nothing otherwise, so a read never waits. */
  async lockIfLate(): Promise<boolean> {
    if (this.st.phase !== "unlocked" || !(await this.lockDue())) return false;
    await this.lockIfExpired();
    return true;
  }

  /**
   * Writes a fresh deadline and alarm, unconditionally. Unqueued, so the queued unlock/restore may call
   * it (a successful unlock is fresh activity: a stale deadline is overwritten, not honoured).
   */
  private async armTimers(): Promise<void> {
    if (this.st.phase !== "unlocked") return;
    const gen = this.timerGen;
    // Still the same unlocked stretch? Checked after every await.
    const live = () => this.st.phase === "unlocked" && gen === this.timerGen;
    // A lock since: it cleared the timers. A newer unlock since: its timers are not ours to clear.
    const undo = async () => {
      if (this.st.phase !== "unlocked") await this.clearDeadline();
    };
    const minutes = await local.getAutoLockMinutes();
    if (!live()) return;
    if (minutes === 0) {
      await this.clearDeadline();
      return;
    }
    const deadline = this.now() + minutes * 60_000;
    await session.setLockClock(this.now());
    await session.setLockDeadline(deadline);
    if (!live()) return void (await undo());
    await browser.alarms.create(AUTO_LOCK_ALARM, { when: deadline });
    setTimer(AUTO_LOCK_ALARM, deadline, minutes * 60_000);
    if (!live()) await undo();
  }

  async setAutoLockMinutes(minutes: number): Promise<void> {
    if (!(AUTO_LOCK_CHOICES as readonly number[]).includes(minutes)) {
      throw new VaultError("invalid_auto_lock", "Pick one of the offered auto-lock times");
    }
    await local.setAutoLockMinutes(minutes);
    await this.touch();
  }

  private async clearDeadline(): Promise<void> {
    await browser.alarms.clear(AUTO_LOCK_ALARM);
    clearTimer(AUTO_LOCK_ALARM);
    await session.setLockDeadline(null);
  }

  /** Clears the alarms and the deadline (lock, sign-out, session ended). Best effort. */
  private async stopTimers(): Promise<void> {
    this.timerGen++;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    try {
      await browser.alarms.clear(SYNC_ALARM);
      await this.clearDeadline();
    } catch {
      // Storage unavailable: nothing more to clear.
    }
  }

  // ---- sign out ----

  /**
   * Writes that aren't on the server (waiting to sync, or refused by it), in every space (needs no key while locked).
   * Sign-out would discard them.
   */
  async pendingCount(): Promise<number> {
    const { userId, phase } = this.st;
    return userId ? unsyncedCount(this.deps.storage, userId, phase === "unlocked" ? this.acct : null) : 0;
  }

  /** Revokes the server session (a notice says when that isn't sure) and removes everything this browser holds for the user. */
  signOut(): Promise<void> {
    return this.run(() => this.doSignOut());
  }

  private async doSignOut(): Promise<void> {
    this.dropAttempt();
    const userId = this.st.userId;
    const attempt = async (fn: () => unknown) => {
      try {
        await fn();
      } catch {
        // Best effort: every step is tried.
      }
    };
    // Closed here first: the server's answer may take long, and the vault mustn't stay open meanwhile. The key in
    // session storage goes too, or a restart of the background while waiting would open it again.
    this.acct?.lock();
    // Not "unlocked" while the server is asked: timers and alarms see a closed vault and arm nothing.
    if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
    // A new client first: a refresh still running on the old one can no longer store tokens.
    this.newApi(this.st.server);
    // The logout request still sends the refresh token: held here, not in storage, while it is asked. After a lock only
    // the sealed one is left, and the sign-out token ends the session instead.
    this.signingOutToken = userId ? await local.getRefreshToken(userId).catch(() => null) : null;
    const signOutToken = userId && !this.signingOutToken ? await local.getSignOutToken(userId).catch(() => null) : null;
    await attempt(() => session.clearUnlocked());
    await attempt(() => this.tokenWrite(() => local.lockRefreshTokens()));
    await attempt(() => this.stopTimers());
    await this.clearCopied();
    let ended = !userId;
    const end = async () => {
      if (this.signingOutToken) {
        await this.api.logout().catch((e: unknown) => {
          // Refused as unknown: the session was over already.
          if (!(e instanceof ApiError && e.code === "unauthorized")) throw e;
        });
      } else if (signOutToken) await this.api.endSession({ signOutToken });
      else return;
      ended = true;
    };
    // Offline, or an answer that takes too long: the local sign-out below still happens, and says so.
    if (userId) await attempt(() => settleWithin(end(), LOGOUT_WAIT_MS));
    const account = this.acct;
    this.newApi(this.st.server);
    this.signingOutToken = null;
    this.acct = null;
    this.accessToken = null;
    this.set({ ...this.st, phase: "anon", userId: null, email: null, totpRequired: false, notice: ended ? null : SIGN_OUT_UNSURE_NOTICE });
    // Without waiting for the server: one that didn't answer a sync kept all of it on the device (security review
    // 2026-12-25, ninth round).
    await attempt(() => this.closeNow(account));
    // Again: a token stored meanwhile (by the logout request's own refresh) goes too.
    await attempt(() => session.clearUnlocked());
    await attempt(() => this.tokenWrite(() => local.clearRefreshTokens()));
    if (userId) await attempt(() => this.deps.storage.wipeUser(userId));
  }

  // ---- sync ----

  /** Syncs 1 000 ms after the last call (after a write). A stopped background loses it: the minute alarm covers that. */
  syncSoon(): void {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncNow();
    }, SYNC_SOON_MS);
  }

  /** Syncs every space now. Failures are recorded in each vault's status; never rejects. */
  syncNow(): void {
    this.account()
      ?.sync()
      .catch(() => {
        // `unauthorized` is rethrown by sync(); onLoggedOut already handled it.
      });
  }

  // ---- internals ----

  /** A storage failure while restoring must not leave `ready` rejected for good: fall back to locked (known user) or signed out. */
  private async restore(): Promise<void> {
    try {
      await this.restoreFromStorage();
    } catch {
      await this.stopTimers().catch(() => undefined);
      await session.clearUnlocked().catch(() => undefined);
      this.acct = null;
      this.accessToken = null;
      // The throw may have come before the api client existed (reading the server failed): sign-in and
      // unlock need one, so build it for the server the state still names (the default before restore).
      if (!this.api) this.newApi(this.st.server);
      this.set({ ...this.st, phase: this.st.userId ? "locked" : "anon" });
    }
  }

  private async restoreFromStorage(): Promise<void> {
    const server = await local.getServer();
    this.newApi(server);
    this.st = { ...this.st, server };
    const last = await local.getLastUser();
    // Sealed on disk after a browser restart (it opens at the unlock): having one is enough here.
    const refresh = last ? await local.hasRefreshToken(last.userId) : false;
    const rec = last && refresh ? await this.deps.storage.getAccount(last.userId).catch(() => null) : null;
    const unlocked = await session.getUnlocked();
    if (!last || !refresh || !rec) {
      unlocked?.accountKey.fill(0);
      if (unlocked) await session.clearUnlocked();
      await this.stopTimers();
      this.set({ ...this.st, phase: "anon", userId: null, email: null });
      return;
    }
    this.st = { ...this.st, userId: last.userId, email: last.email };
    if (!unlocked || unlocked.userId !== last.userId) {
      unlocked?.accountKey.fill(0);
      if (unlocked) {
        await session.clearUnlocked();
        await local.lockRefreshTokens();
      }
      await this.stopTimers();
      this.set({ ...this.st, phase: "locked" });
      return;
    }
    if (await this.lockDue()) {
      // The deadline passed while the background was stopped.
      unlocked.accountKey.fill(0);
      await this.stopTimers();
      await session.clearUnlocked().catch(() => undefined);
      await local.lockRefreshTokens().catch(() => undefined);
      this.set({ ...this.st, phase: "locked" });
      return;
    }
    // The background was stopped while unlocked: reopen from the cache, no password, no login.
    this.accessToken = unlocked.accessToken;
    try {
      await this.openAccount(last.userId, unlocked.accountKey, rec.keys ?? null, keyVersionOfRecord(rec), false);
    } catch {
      this.accessToken = null;
      await session.clearUnlocked().catch(() => undefined);
      this.set({ ...this.st, phase: "locked" });
    } finally {
      unlocked.accountKey.fill(0);
    }
  }

  /**
   * Opens (or unlocks the kept) account with `accountKey` (the caller wipes it), keeps the key in
   * `storage.session` when `remember`, then announces "unlocked" and syncs.
   */
  private async openAccount(
    userId: string,
    accountKey: Uint8Array,
    keys: AccountRecord["keys"] | null,
    accountKeyVersion: number,
    remember: boolean,
  ): Promise<void> {
    // The refresh token needs the account key: sealed to disk now (a new or rotated one), or opened from there into
    // memory (after a browser restart), before anything here asks the server.
    await this.tokenWrite(() => local.syncRefreshToken(userId, accountKey));
    // The server may end the session while this awaits (a 401 on the keypair upload): then the
    // account opened here is locked again and the key leaves storage.session.
    const epoch = this.epoch;
    const ended = async () => {
      if (epoch === this.epoch) return false;
      this.acct?.lock();
      await session.clearUnlocked().catch(() => undefined);
      return true;
    };
    let kept = this.acct && !this.acct.personal.isClosed() ? this.acct : null;
    if (kept && this.acctUser !== userId) {
      // Another user signed in from the lock screen: the old account ends here.
      kept.lock();
      this.close(kept);
      this.acct = null;
      kept = null;
    }
    let account: VaultAccount;
    try {
      if (kept) {
        await kept.unlock(accountKey, keys ?? null);
        account = kept;
      } else {
        let told = false;
        const opened: VaultAccount = await VaultAccount.open({
          // The account key was changed on another device: nothing more can be saved under this one.
          onKeyChanged: () => {
            if (told || this.acct !== opened || this.st.phase !== "unlocked") return;
            told = true;
            void this.run(async () => {
              if (this.acct === opened) await this.abortLogin(PASSWORD_CHANGED_MESSAGE);
            }).catch(() => undefined);
          },
          api: this.api,
          storage: this.deps.storage,
          userId,
          accountKey,
          accountKeyVersion,
          userKeys: keys ?? null,
          now: () => new Date(this.now()),
          ...(this.deps.rotateSignKey === undefined ? {} : { rotateSignKey: this.deps.rotateSignKey }),
        });
        account = opened;
        this.acct = account;
        this.acctUser = userId;
      }
      if (await ended()) throw new VaultError("session_ended", SESSION_ENDED_NOTICE);
      if (remember) await session.setUnlocked({ userId, accountKey, accessToken: this.accessToken });
      await this.cacheKeys(userId, account.userKeysDto());
      if (await ended()) throw new VaultError("session_ended", SESSION_ENDED_NOTICE);
    } catch (e) {
      this.acct?.lock();
      throw e;
    }
    this.set({ ...this.st, phase: "unlocked", userId, totpRequired: false });
    // A restart keeps the stored deadline (and re-arms its alarm); a fresh unlock starts a new one.
    if (remember) await this.armTimers();
    else await this.rearm();
    await browser.alarms.create(SYNC_ALARM, { periodInMinutes: 1 });
    this.syncNow();
  }

  /** After a restart: the alarm for the stored deadline (a missing deadline is a new one). */
  private async rearm(): Promise<void> {
    const deadline = await session.getLockDeadline();
    if (deadline === null) await this.armTimers();
    else {
      await browser.alarms.create(AUTO_LOCK_ALARM, { when: deadline });
      setTimer(AUTO_LOCK_ALARM, deadline, deadline - this.now());
    }
  }

  /** Keeps the keypair upload in the account record for offline unlocks (best effort). */
  private async cacheKeys(userId: string, keys: UserKeysDto): Promise<void> {
    try {
      const rec = await this.deps.storage.getAccount(userId);
      if (rec && JSON.stringify(rec.keys ?? null) !== JSON.stringify(keys)) {
        await this.deps.storage.putAccount({ ...rec, keys });
      }
    } catch {
      console.warn("Could not cache the account keys in this browser");
    }
  }

  /**
   * The server accepted the login (or a cached key turned stale) but finishing failed: revoke that
   * server session (best effort), drop the tokens and the key, and go back to anon.
   */
  private async abortLogin(notice: string | null = null): Promise<void> {
    // Closed before the server is asked anything, and that wait is bounded: a server holding the logout open can't
    // keep the vault usable (or the queue, and with it lock and sign-out, blocked).
    const account = this.acct;
    this.acct = null;
    account?.lock();
    if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
    await session.clearUnlocked().catch(() => undefined);
    // A new client first (as in sign-out): a refresh still running on the old one can no longer store tokens.
    this.newApi(this.st.server);
    try {
      await settleWithin(this.api.logout(), LOGOUT_WAIT_MS);
    } catch {
      // Offline: the tokens are dropped below; the server session expires on its own.
    }
    if (account) this.close(account);
    this.accessToken = null;
    this.signingIn = null;
    this.newApi(this.st.server);
    this.set({ ...this.st, phase: "anon", userId: null, email: null, totpRequired: false, notice });
    await this.stopTimers();
    await session.clearUnlocked().catch(() => undefined);
    await this.tokenWrite(() => local.clearRefreshTokens()).catch(() => undefined);
  }

  /** A fresh ApiClient; the previous one's token callbacks go quiet. */
  private newApi(server: string): void {
    const epoch = ++this.epoch;
    const current = () => epoch === this.epoch;
    this.api = createApiClient({
      baseUrl: server,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      getTokens: () => (current() ? this.tokens() : null),
      setTokens: (t) => (current() ? this.storeTokens(t, current) : undefined),
      onLoggedOut: (presented) => {
        if (current()) void this.signedOutByServer(presented);
      },
    });
  }

  private async tokens(): Promise<Tokens | null> {
    const userId = this.st.userId;
    const refreshToken = this.signingOutToken ?? (userId ? await local.getRefreshToken(userId) : null);
    if (!refreshToken) return null;
    // No access token yet (after lock or a restart without one): send none, the 401 refreshes.
    return { accessToken: this.accessToken ?? "", refreshToken };
  }

  /**
   * A new token pair from a refresh. Written only while the user is still signed in here: the
   * refresh token first (storage.local, also while locked, or the rotated one would be lost), then
   * the access token to storage.session, and that only while unlocked: after lock or sign-out it must
   * not reappear there.
   */
  private async storeTokens(t: Tokens, current: () => boolean): Promise<void> {
    const userId = this.st.userId;
    // Checked again after every await: a sign-out (new client) or lock may have happened meanwhile.
    const signedIn = () =>
      current() &&
      this.st.userId === userId &&
      (this.st.phase === "unlocked" || this.st.phase === "locked" || this.signingIn === userId);
    if (!userId || !signedIn()) return;
    this.accessToken = t.accessToken;
    await this.tokenWrite(async () => {
      if (!signedIn()) return;
      await local.setRefreshToken(userId, t.refreshToken);
      if (t.signOutToken !== undefined) await local.setSignOutToken(userId, t.signOutToken);
    });
    if (signedIn() && this.st.phase === "unlocked") await session.setAccessToken(t.accessToken);
  }

  /**
   * The server ended the session (refresh refused). The cache with any queued changes stays for the
   * next sign-in as the same user; the key and the refused refresh token go.
   *
   * Without `presented` no token was sent, so the server refused nothing: this browser had none to send. After a lock
   * that is so until the unlock, and a sync still under way then said "signed out" while the session lived on, with its
   * tokens here (security review 2026-12-25, seventh round).
   */
  private async signedOutByServer(presented?: string): Promise<void> {
    const userId = this.st.userId;
    if (!userId) return;
    if (presented === undefined) {
      const epoch = this.epoch;
      const locked = () => this.st.phase === "locked";
      if (locked() || (await local.getRefreshToken(userId).catch(() => null)) !== null) return;
      if (locked() || epoch !== this.epoch) return;
    }
    const account = this.acct;
    this.acct = null;
    account?.lock();
    if (account) this.close(account);
    this.accessToken = null;
    this.signingIn = null;
    this.dropAttempt();
    this.newApi(this.st.server);
    this.set({ ...this.st, phase: "anon", userId: null, email: null, totpRequired: false, notice: SESSION_ENDED_NOTICE });
    try {
      await this.stopTimers();
      await session.clearUnlocked();
      await this.tokenWrite(async () => {
        if (presented !== undefined && (await local.getRefreshToken(userId)) === presented) await local.clearRefreshTokens();
      });
    } catch {
      // Storage unavailable: nothing more to remove.
    }
  }

  private set(st: SessionState): void {
    this.st = st;
    for (const fn of this.listeners) fn();
  }
}

/** Lets in-flight saves land, then closes the account (it writes nothing more). */
async function closeAccount(account: VaultAccount): Promise<void> {
  const spaces: Vault[] = [account.personal, ...account.teams().map((t) => t.vault)];
  await Promise.all(spaces.map((v) => v.idle()));
  account.close();
  await Promise.all(spaces.map((v) => v.idle()));
  await account.written();
}

/** How long a sign-out waits for the server before it finishes here anyway. */
export const LOGOUT_WAIT_MS = 5_000;
/** How long a lock or sign-out waits for the clipboard to be cleared before going on. */
export const CLIPBOARD_WAIT_MS = 2_000;

/** `p`, or a quiet end after `ms`: a server that never answers can't hold the sign-out (and every queued step) up. */
async function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}
