import {
  ApiError,
  createApiClient,
  type ApiClient,
  type FeedbackContext,
  type FeedbackType,
  type RegionsInfo,
  type Tokens,
  type UserKeysDto,
} from "@vault/api-client";
import { DecryptError, KDF_MIN, VaultError, assertKdfParams, deriveLoginKeys, openAccountKey, type KdfParams } from "@vault/core";
import { LOGIN_ATTEMPT_TTL_MS, LOGIN_EXPIRED, LOGIN_EXPIRED_MESSAGE, assertLoginMatchesPrelogin, assertSignKeyKept, assertSignKeyOurs, PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE, USER_KEYS_CHANGED, Vault, VaultAccount, cacheIsStale, compareAccountKey, followKeyChange, keyChangeNotice, keyVersionOfRecord, otherKeyRecords, rememberKeyId, nothingHeld, unsyncedCount, wrapKeysForRecords, type KeyChangeAnswer } from "@vault/vault-client";
import type { Secrets } from "./platform/secrets";
import { AutoLock } from "./auto-lock";
import { BiometricUnlock, type BiometricStatus } from "./biometric-unlock";
import { DEFAULT_SERVER, DEFAULT_SETTINGS, type AppearanceChoice, type AutoLockChoice, type GeneratorSettings, type Settings, type VaultChoice } from "./platform/settings";
import { normalizeServer } from "./server-url";
import type { AccountRecord, FileVaultStorage } from "./storage";
import type { ItemFormValues } from "./item-form";
import { VaultData, totpNow, type MismatchedTeamRow, type RefusedRow, type SyncStatus, type TeamCheck, type TeamToConfirm, type VaultOption } from "./vault-data";
import type { EditStart, FolderRow, ItemRow, TeamToCheck } from "./views";

const SYNC_SOON_MS = 1000;
const SYNC_LOOP_MS = 60_000;
/** How long a sign-out waits for the server (see logoutQuickly). */
const LOGOUT_WAIT_MS = 5_000;
const IDLE_REARM_MS = 1000;

export type Phase = "loading" | "anon" | "locked" | "unlocked";
export type SessionState = {
  phase: Phase;
  userId: string | null;
  email: string | null;
  server: string;
  totpRequired: boolean;
  notice: string | null;
  biometric: BiometricStatus;
  /** Show the one-time "unlock with biometrics?" offer (after the first master-password unlock). */
  offerBiometrics: boolean;
  /** The vault the list shows: "all", "personal" or a team id. Survives lock and restart. */
  vaultChoice: VaultChoice;
  /** Light, dark or as the phone: the phone's setting, kept through a lock, a sign-out and a restart. */
  appearance: AppearanceChoice;
};

export type SessionDeps = {
  storage: FileVaultStorage;
  secrets: Secrets;
  settings: Settings;
  /** The phone's model for the server's sessions list (e.g. "Pixel 8"). */
  deviceName: string;
  /** Debug builds: http to the local machine, the emulator's host or a private network is allowed. */
  allowDevHttp: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  /**
   * Milliseconds on a clock nobody can set, that also runs while the phone sleeps (the time since boot): the auto-lock
   * runs on it, so setting the phone's clock back doesn't put the lock off (security review 2026-12-23). Left out: `now`.
   */
  uptime?: () => number;
  /**
   * Whether an account-key change also replaces the signing key (`AccountOptions.rotateSignKey`). Left out: the account default (off); the build passes on unless switched off.
   * _layout.tsx sets it from the build (`EXPO_PUBLIC_ROTATE_SIGN_KEY`, see rotate-sign-key.ts). This app starts no account-key change itself.
   */
  rotateSignKey?: boolean;
};

/** The result of prelogin + one Argon2 run, kept to re-send with a TOTP code. */
/** A new feedback thread, as the web app's feedback form sends it. */
export type FeedbackInput = { type: FeedbackType; title: string; body: string; context?: FeedbackContext };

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
/** After a sign-out the server didn't confirm: what this phone held is gone, but its session may still be open. */
export const SIGN_OUT_UNSURE_NOTICE =
  "You are signed out here, but the server didn't confirm it. To be sure, end this phone's session in the web app: Settings, Devices.";

/** The state fields of a signed-out session. */
const SIGNED_OUT = { phase: "anon", userId: null, email: null, totpRequired: false, biometric: "off", offerBiometrics: false } as const;

export class WrongPasswordError extends VaultError {
  constructor() {
    super("wrong_password", "Wrong master password");
    this.name = "WrongPasswordError";
  }
}

export class NetworkError extends VaultError {
  constructor() {
    super("network", "Can't reach the server");
    this.name = "NetworkError";
  }
}

/** A request that never reached the server (the ApiClient wraps fetch's TypeError) becomes a NetworkError. */
function networkAware(e: unknown): unknown {
  return e instanceof ApiError && e.code === "network" && e.status === 0 ? new NetworkError() : e;
}

/**
 * The app's session: the one ApiClient and the one VaultAccount (spec §6–§8.1). Ported from the
 * extension's ExtensionSession, without alarms (auto-lock and the sync loop are separate) and
 * without `storage.session`:
 *
 * - Account key: only in memory, inside the open VaultAccount; every other copy is wiped once used.
 *   A process restart (or a kill) is locked by definition.
 * - Access token: only in memory, dropped on lock.
 * - Refresh token: in `Secrets` (Keystore), written before anything else when a token pair arrives.
 * - One ApiClient per signed-in stretch (`epoch`): a refresh still running when the user signs out
 *   (or the server ends the session) belongs to an older client, and its callbacks do nothing.
 */
export class MobileSession {
  /** Resolves once the stored session (if any) has been restored. */
  readonly ready: Promise<void>;

  private st: SessionState = {
    phase: "loading",
    userId: null,
    email: null,
    server: DEFAULT_SERVER,
    totpRequired: false,
    notice: null,
    biometric: "off",
    offerBiometrics: false,
    vaultChoice: DEFAULT_SETTINGS.vaultChoice,
    appearance: DEFAULT_SETTINGS.appearance,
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
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;
  /** Every state-changing operation runs here, one after the other (restore first). */
  private queue: Promise<unknown> = Promise.resolve();
  /** Refresh-token writes in order: a stale write checks again right before it lands. */
  private tokenWrites: Promise<unknown> = Promise.resolve();
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  /** The 60 s sync loop: runs only while unlocked and in front. */
  private syncLoop: ReturnType<typeof setInterval> | null = null;
  /** The foreground inactivity lock: fires when the auto-lock time passed without a touch. */
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the idle timer was last set: touches re-arm it at most once a second (its callback re-checks). */
  private idleArmedAt = 0;
  private readonly autoLock: AutoLock;
  /** Whether the app is in front (the app starts in front). */
  private active = true;
  /** The refresh token in memory (the source while running); Secrets is read only when it isn't here. */
  private refresh: { userId: string; token: string } | null = null;
  /** Bumped by every refresh-token write or delete: a Secrets read that raced one is not cached. */
  private refreshGen = 0;
  private readonly bio: BiometricUnlock;
  /** What the vault screens read of the open account (rows, folders, teams, status). */
  private readonly data = new VaultData(() => this.account());
  /** A copy of the account key while unlocked, only to turn biometrics on; wiped by every lock. */
  private accountKey: Uint8Array | null = null;

  constructor(private readonly deps: SessionDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.autoLock = new AutoLock({ now: deps.uptime ?? this.now, choice: DEFAULT_SETTINGS.autoLock });
    this.bio = new BiometricUnlock(deps.secrets, deps.settings, this.now);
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

  /** Queues a refresh-token write or delete. */
  private tokenWrite(fn: () => Promise<void>): Promise<void> {
    const result = this.tokenWrites.then(fn);
    this.tokenWrites = result.catch(() => undefined);
    return result;
  }

  private async getRefresh(userId: string): Promise<string | null> {
    if (this.refresh?.userId === userId) return this.refresh.token;
    const gen = this.refreshGen;
    const token = await this.deps.secrets.getRefreshToken(userId);
    if (token !== null && gen === this.refreshGen) this.refresh = { userId, token };
    return token;
  }

  private async setRefresh(userId: string, token: string): Promise<void> {
    // Memory first: a rotated token is the only valid one, even if the Secrets write fails.
    this.refreshGen++;
    this.refresh = { userId, token };
    await this.deps.secrets.setRefreshToken(userId, token);
  }

  private async deleteRefresh(userId: string): Promise<void> {
    this.refreshGen++;
    if (this.refresh?.userId === userId) this.refresh = null;
    // The sign-out token is of the same session.
    await this.deps.secrets.deleteSignOutToken(userId).catch(() => undefined);
    await this.deps.secrets.deleteRefreshToken(userId);
  }

  /** Keeps the token that can end this session and do nothing else; undefined (an older server) drops the one before. */
  private async setSignOut(userId: string, token: string | undefined): Promise<void> {
    const { secrets } = this.deps;
    try {
      if (token === undefined) await secrets.deleteSignOutToken(userId);
      else if ((await secrets.getSignOutToken(userId)) !== token) await secrets.setSignOutToken(userId, token);
    } catch {
      // Best effort: only ending the session at a later sign-in or change of server needs it.
    }
  }

  /**
   * The request that ends the session this phone still has tokens of for `userId`, at `server`, or null when there is none.
   * Read now, as the tokens go next; sent by the caller, who doesn't wait for it (best effort).
   */
  private async sessionEnd(userId: string, server: string): Promise<(() => void) | null> {
    const { secrets } = this.deps;
    const signOutToken = await secrets.getSignOutToken(userId).catch(() => null);
    // Signed in with an older version of this app: only the refresh token can end that session.
    let tokens: Tokens | null = null;
    if (signOutToken === null) {
      const refreshToken = await this.getRefresh(userId).catch(() => null);
      if (refreshToken === null) return null;
      tokens = { accessToken: "", refreshToken };
    }
    const api = createApiClient({
      baseUrl: server,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      getTokens: () => tokens,
      setTokens: (t) => {
        tokens = t;
      },
      onLoggedOut: () => undefined,
    });
    return () => void (signOutToken === null ? api.logout() : api.endSession({ signOutToken })).catch(() => undefined);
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
      await this.deps.settings.update({ regions: { server, info } });
      return info;
    } catch {
      const kept = await this.deps.settings.get().then((s) => s.regions, () => null);
      return kept?.server === server ? kept.info : null;
    }
  }

  /** Another server (only while signed out). `input` as typed: normalized, https unless a dev build. */
  setServer(input: string): Promise<void> {
    return this.run(() => this.doSetServer(input));
  }

  private async doSetServer(input: string): Promise<void> {
    const r = normalizeServer(input, this.deps.allowDevHttp);
    if (!r.ok) throw new VaultError("bad_server", r.message);
    if (this.st.phase !== "anon") throw new VaultError("signed_in", "Sign out before changing the server");
    // A login waiting for its 2FA code belongs to the old server: its credential must never go to this one.
    this.dropAttempt();
    const { server, userId } = await this.deps.settings.get();
    if (r.origin !== server || r.origin !== this.st.server) {
      // Nor may a token of a session there that wasn't ended: this phone can look signed out while it still has one, when
      // the secure storage didn't answer at the start (security review 2026-12-25, eighth round). The cache stays, with any
      // changes that weren't sent yet, for the next sign-in as that user.
      const end = userId ? await this.sessionEnd(userId, server) : null;
      await this.forgetUsers(null);
      end?.();
    }
    await this.deps.settings.update({ server: r.origin });
    this.newApi(r.origin);
    this.set({ ...this.st, server: r.origin, totpRequired: false });
  }

  // ---- sign in ----

  /**
   * prelogin, refuse weak KDF params, one Argon2 run, login. On `totp_required` the attempt is kept,
   * `totpRequired` turns true and this resolves: `submitTotp` finishes it.
   */
  signIn(email: string, password: string, answer?: KeyChangeAnswer): Promise<void> {
    return this.run(() => this.doSignIn(email, password, answer)).catch((e: unknown) => {
      throw networkAware(e);
    });
  }

  private async doSignIn(email: string, password: string, answer?: KeyChangeAnswer): Promise<void> {
    if (this.st.phase === "unlocked") throw new VaultError("signed_in", "Already signed in");
    this.dropAttempt();
    if (this.st.totpRequired) this.set({ ...this.st, totpRequired: false });
    const pre = await this.api.prelogin({ email });
    assertKdfParams(pre.kdf, KDF_MIN);
    const { authKey, wrapKey } = await deriveLoginKeys(password, pre.salt, pre.kdf);
    const oldWrapKeys = await wrapKeysForRecords(this.deps.storage, email, answer?.previousPassword || password, pre.salt, KDF_MIN);
    this.attempt = { email, authKey, wrapKey, oldWrapKeys, answer, salt: pre.salt, kdf: pre.kdf, at: this.now() };
    await this.sendAttempt();
  }

  /** Sends the kept attempt again with the 2FA code. */
  submitTotp(code: string): Promise<void> {
    return this.run(async () => {
      if (!this.attempt) throw new VaultError("no_login", "Sign in again");
      if (this.attemptExpired()) {
        this.dropAttempt();
        this.set({ ...this.st, totpRequired: false });
        throw new VaultError(LOGIN_EXPIRED, LOGIN_EXPIRED_MESSAGE);
      }
      await this.sendAttempt(code);
    }).catch((e: unknown) => {
      throw networkAware(e);
    });
  }

  private async sendAttempt(totpCode?: string): Promise<void> {
    const a = this.attempt!;
    try {
      await this.completeLogin(a, totpCode);
    } catch (e) {
      if (e instanceof ApiError && (e.code === "totp_required" || e.code === "totp_invalid")) {
        // The login request itself was refused: the attempt (and its wrapKey) stays for the code.
        if (!this.st.totpRequired) this.set({ ...this.st, totpRequired: true });
        if (e.code === "totp_required") return;
        throw e;
      }
      this.dropAttempt();
      if (this.st.totpRequired) this.set({ ...this.st, totpRequired: false });
      throw e;
    }
    this.attempt = null; // completeLogin wiped its wrapKey
  }

  /** Leaves the 2FA step: the kept attempt is wiped and the sign-in form is back. */
  cancelSignIn(): Promise<void> {
    return this.run(async () => {
      if (!this.attempt && !this.st.totpRequired) return;
      this.dropAttempt();
      if (this.st.phase === "anon") this.set({ ...this.st, totpRequired: false });
    });
  }

  /**
   * A 2FA step left open past LOGIN_ATTEMPT_TTL_MS (a phone left lying around): whoever has the code must not
   * need the password. Not ended by going to the background: that is where the authenticator app is.
   */
  private attemptExpired(): boolean {
    return this.attempt !== null && this.now() - this.attempt.at > LOGIN_ATTEMPT_TTL_MS;
  }

  private dropAttempt(): void {
    this.attempt?.wrapKey.fill(0);
    for (const k of this.attempt?.oldWrapKeys ?? []) k.fill(0);
    this.attempt = null;
  }

  /** Sends the attempt and opens the account. Errors before the login response leave the attempt intact. */
  private async completeLogin(a: LoginAttempt, totpCode?: string): Promise<void> {
    const res = await this.api.login({
      email: a.email,
      authKey: a.authKey,
      deviceName: this.deps.deviceName,
      deviceType: "android",
      ...(totpCode ? { totpCode } : {}),
    });
    // From here the server holds a session for us: any failure below must end it again (unless
    // the server already ended it: then `epoch` moved on and its notice stays).
    const epoch = this.epoch;
    let fresh = false;
    try {
      this.signingIn = res.userId;
      this.accessToken = res.accessToken;
      // Not announced yet: listeners hear "unlocked" once the account is open.
      this.st = { ...this.st, userId: res.userId, email: a.email, notice: null };
      // One signed-in user per phone: the previous user's refresh token goes. The user is stored
      // before its token, so a kill in between never leaves a token SecureStore can't list.
      const before = await this.deps.settings.get();
      const previous = before.userId;
      // The session this phone had before: its tokens go now, so no later sign-out could end it (the web app and the
      // extension do the same). At its own server, should the settings have failed to load at the start.
      const endEarlier = previous ? await this.sessionEnd(previous, before.server) : null;
      if (previous && previous !== res.userId) {
        await this.tokenWrite(() => this.deleteRefresh(previous));
        await this.bio.turnOff(previous, true);
      }
      await this.deps.settings.update({ userId: res.userId, server: this.st.server });
      await this.tokenWrite(async () => {
        await this.setSignOut(res.userId, res.signOutToken);
        await this.setRefresh(res.userId, res.refreshToken);
      });
      endEarlier?.();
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
        await this.openAccount(res.userId, accountKey, res.keys, accountKeyVersion);
        if (notice) this.set({ ...this.st, notice });
      } finally {
        accountKey.fill(0);
      }
      await this.passwordUsed();
    } catch (e) {
      if (epoch === this.epoch) await this.abortLogin();
      if (fresh) {
        // What this sign-in wrote goes, on a phone that held nothing of this user before.
        await this.closing;
        await this.deps.storage.wipeUser(res.userId).catch(() => undefined);
      }
      throw e;
    } finally {
      this.signingIn = null;
      a.wrapKey.fill(0);
      for (const k of a.oldWrapKeys ?? []) k.fill(0);
    }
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
    // The key behind the fingerprint is the old one.
    await this.bio.turnOff(userId);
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
    return this.run(() => this.doUnlock(password)).catch((e: unknown) => {
      throw networkAware(e);
    });
  }

  private async doUnlock(password: string): Promise<void> {
    // A second submit queued behind the first finds the account already open.
    if (this.st.phase === "unlocked") return;
    const { userId, rec } = await this.lockedAccount();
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
    await this.openCached(userId, accountKey, rec);
    await this.passwordUsed();
  }

  /** The master password opened the account (unlock or sign-in): the 14 days start over; the one-time offer may show. */
  private async passwordUsed(): Promise<void> {
    const offerNow = await this.bio.passwordUsed();
    if (this.st.phase === "unlocked") this.set({ ...this.st, biometric: this.bio.status(), offerBiometrics: offerNow });
  }

  /** The locked user and its cached account record. */
  private async lockedAccount(): Promise<{ userId: string; rec: AccountRecord }> {
    const userId = this.st.userId;
    const rec = this.st.phase === "locked" && userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) throw new VaultError("not_signed_in", "Sign in again on this device");
    return { userId, rec };
  }

  /** Opens the cached account with `accountKey`, then wipes it. */
  private async openCached(userId: string, accountKey: Uint8Array, rec: AccountRecord): Promise<void> {
    try {
      await rememberKeyId(this.deps.storage, rec, accountKey);
      // Also after a biometric unlock: the stored key outlives a password change made elsewhere.
      if (await cacheIsStale(this.api, this.st.email, rec.salt)) {
        await this.abortLogin(PASSWORD_CHANGED_MESSAGE);
        throw new VaultError(PASSWORD_CHANGED_ELSEWHERE, PASSWORD_CHANGED_MESSAGE);
      }
      await this.openAccount(userId, accountKey, rec.keys ?? null, keyVersionOfRecord(rec));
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
   * Locks the account: the key and the decrypted vault are dropped, the access token too. At once, and again when what
   * runs now is done: an unlock may be on its way, and a fingerprint prompt may never answer (security review
   * 2026-12-23).
   */
  lock(): Promise<void> {
    this.doLock();
    return this.run(async () => this.doLock());
  }

  private doLock(): void {
    this.autoLock.reset();
    if (this.st.phase !== "unlocked") return;
    this.set({ ...this.st, phase: "locked", biometric: this.bio.status(), offerBiometrics: false });
    this.acct?.lock();
    this.dropKey();
    this.accessToken = null;
    this.stopTimers();
  }

  private dropKey(): void {
    this.accountKey?.fill(0);
    this.accountKey = null;
  }

  // ---- biometric unlock (spec §7.3; the rules are in BiometricUnlock) ----

  /** Stores the account key behind strong biometrics (only while unlocked; shows the prompt). */
  enableBiometrics(): Promise<void> {
    return this.run(async () => {
      const userId = this.st.userId;
      if (this.st.phase !== "unlocked" || !userId || !this.accountKey) throw new VaultError("locked", "Unlock first");
      // Already on: storing again would replace a working key (and a cancelled prompt would lose it).
      if (this.bio.status() === "on") return;
      // A copy: a lock wipes the key while the prompt is still open.
      const key = this.accountKey.slice();
      try {
        await this.bio.enable(userId, key, this.autoLock.hold());
      } finally {
        key.fill(0);
      }
      // Only locked meanwhile: biometrics are on all the same.
      if (this.state().phase === "anon" || this.st.userId !== userId) {
        // The server ended the session meanwhile: its key must not stay.
        await this.bio.turnOff(userId);
        throw new VaultError("session_ended", SESSION_ENDED_NOTICE);
      }
      this.set({ ...this.st, biometric: this.bio.status(), offerBiometrics: false });
    });
  }

  disableBiometrics(): Promise<void> {
    return this.run(async () => {
      await this.bio.turnOff(this.st.userId);
      this.set({ ...this.st, biometric: "off", offerBiometrics: false });
    });
  }

  declineBiometricOffer(): Promise<void> {
    return this.run(async () => {
      if (this.st.offerBiometrics) this.set({ ...this.st, offerBiometrics: false });
    });
  }

  /**
   * The biometric prompt opens the stored key, which opens the cached account (no Argon2). Refuses
   * when biometrics are off or the master password is due. A failed read resolves still locked:
   * `notice` says why, and an invalidated key has turned biometrics off.
   */
  unlockWithBiometrics(): Promise<void> {
    return this.run(async () => {
      if (this.st.phase === "unlocked") return;
      const { userId, rec } = await this.lockedAccount();
      if (this.bio.status() !== this.st.biometric) this.set({ ...this.st, biometric: this.bio.status() });
      this.bio.assertOn();
      // The prompt is the app's own: it must not start the auto-lock clock.
      const r = await this.bio.read(userId, this.autoLock.hold());
      if (r.ok) return this.openCached(userId, r.key, rec);
      this.set({ ...this.st, biometric: this.bio.status(), notice: r.notice });
    }).catch((e: unknown) => {
      throw networkAware(e);
    });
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

  /** Revokes the server session (best effort) and removes everything this phone holds for the user. */
  signOut(): Promise<void> {
    // Closed at once, as by a lock: what runs now may take long.
    if (this.st.phase === "unlocked") this.doLock();
    return this.run(() => this.doSignOut());
  }

  private async doSignOut(): Promise<void> {
    this.dropAttempt();
    this.stopTimers();
    const userId = this.st.userId;
    // Closed here first: the server's answer may take long (or never come), and the vault mustn't stay open meanwhile.
    this.acct?.lock();
    this.dropKey();
    // Shown locked while the server is told (eighth review): screens with plaintext close, the clipboard is cleared.
    if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
    // A new client first: a refresh still running on the old one can no longer store tokens.
    this.newApi(this.st.server);
    const ended = !userId || (await this.logoutQuickly());
    const account = this.acct;
    this.newApi(this.st.server);
    this.acct = null;
    this.dropKey();
    this.accessToken = null;
    this.stopTimers();
    this.set({ ...this.st, ...SIGNED_OUT, notice: ended ? null : SIGN_OUT_UNSURE_NOTICE });
    const attempt = async (fn: () => unknown) => {
      try {
        await fn();
      } catch {
        // Best effort: every step is tried.
      }
    };
    // Without waiting for the server: one that didn't answer a sync kept all of it on the device (security review
    // 2026-12-25, ninth round).
    await attempt(() => this.closeNow(account));
    await attempt(() => this.forgetUsers(userId));
    if (userId) await attempt(() => this.deps.storage.wipeUser(userId));
  }

  // ---- sync ----

  /** Syncs 1 000 ms after the last call (after a write). */
  syncSoon(): void {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncNow();
    }, SYNC_SOON_MS);
  }

  /** Syncs every space now; resolves when done. Failures are recorded in each vault's status; never rejects. */
  async syncNow(): Promise<void> {
    try {
      await this.account()?.sync();
    } catch {
      // `unauthorized` is rethrown by sync(); onLoggedOut already handled it.
    }
  }

  // ---- vault data for the screens (the logic is in VaultData) ----

  rows(choice: VaultChoice): ItemRow[] {
    return this.data.rows(choice);
  }

  folders(choice: VaultChoice): FolderRow[] {
    return this.data.folders(choice);
  }

  item(vault: string, id: string): ItemRow | null {
    return this.data.item(vault, id);
  }

  vaultOptions(): VaultOption[] {
    return this.data.vaultOptions();
  }

  teamsToConfirm(): TeamToConfirm[] {
    return this.data.teamsToConfirm();
  }

  acknowledgeTeam(teamId: string): Promise<void> {
    return this.data.acknowledgeTeam(teamId);
  }

  /** Teams waiting for the user's check with an admin, or in conflict; empty while signed member lists are off. */
  teamsToCheck(): TeamToCheck[] {
    return this.data.teamsToCheck();
  }

  /** Teams waiting for an admin to check the user's new key after an account-key change; empty while signed member lists are off. */
  teamsAwaitingReconfirm(): { id: string; name: string }[] {
    return this.data.teamsAwaitingReconfirm();
  }

  /** The admins who can check the user's new key in a team `teamsAwaitingReconfirm` lists. */
  async reconfirmAdmins(teamId: string): Promise<{ userId: string; label: string }[]> {
    try {
      return await this.data.reconfirmAdmins(teamId);
    } catch (e) {
      throw networkAware(e);
    }
  }

  /** Starts the user's side of an admin's re-confirm of their new key (they show their code, and check the admin's). */
  async startReconfirmCheck(teamId: string, adminUserId: string): Promise<TeamCheck> {
    try {
      return await this.data.startReconfirmCheck(teamId, adminUserId);
    } catch (e) {
      throw networkAware(e);
    }
  }

  /** Starts the member's safety-number check with an admin of a team `teamsToCheck` lists. */
  async startTeamCheck(teamId: string): Promise<TeamCheck> {
    try {
      return await this.data.startTeamCheck(teamId);
    } catch (e) {
      throw networkAware(e);
    }
  }

  mismatchedTeams(): MismatchedTeamRow[] {
    return this.data.mismatchedTeams();
  }

  /** True while this phone waits for another of the user's devices to confirm it (its teams stay closed). */
  deviceUnvouched(): boolean {
    return this.data.deviceUnvouched();
  }

  /** The user has no other device to confirm this phone: its teams open. */
  async vouchDevice(): Promise<void> {
    try {
      await this.data.vouchDevice();
    } catch (e) {
      throw networkAware(e);
    }
  }

  /** Checks a mismatched team again on this phone: no master password, nothing written to the synced list. */
  async checkTeamAgain(teamId: string): Promise<void> {
    try {
      await this.data.checkTeamAgain(teamId);
    } catch (e) {
      throw networkAware(e);
    }
  }

  /**
   * Resets a mismatched team's trusted key after the master password (checked on this phone): a key this phone
   * holds for it becomes the account's trusted key; holding none, this phone accepts the next key the server
   * offers for it, and drops what it holds of the team.
   */
  async resetTeamAnchor(teamId: string, password: string): Promise<void> {
    const { accountKey } = await this.confirmPassword(password);
    accountKey.fill(0);
    try {
      await this.data.resetTeamAnchor(teamId);
    } catch (e) {
      throw networkAware(e);
    }
  }

  /** A new personal vault; resolves to its id. */
  createVault(name: string): Promise<string> {
    return this.data.createVault(name).catch((e: unknown) => {
      throw networkAware(e);
    });
  }

  createTeam(name: string): Promise<string> {
    return this.data.createTeam(name).catch((e: unknown) => {
      throw networkAware(e);
    });
  }

  renameSpace(id: string, name: string): Promise<void> {
    return this.data.renameSpace(id, name).catch((e: unknown) => {
      throw networkAware(e);
    });
  }

  /**
   * Deletes a personal vault (or team) after the master password (checked on this phone first; only the derived
   * auth key goes to the server) and the 2FA code when the account has one (`totp_required` says so).
   */
  async deleteSpace(id: string, password: string, totpCode?: string): Promise<void> {
    const { authKey, accountKey } = await this.confirmPassword(password);
    accountKey.fill(0);
    try {
      await this.data.deleteSpace(id, authKey, totpCode);
    } catch (e) {
      throw networkAware(e);
    }
    if (this.st.vaultChoice === id) await this.setVaultChoice("all");
  }

  /**
   * Re-authentication for a sensitive action: checks the master password against this phone's cached account
   * record (no network). Returns the `authKey` to send where the server needs proof, and the account key (the
   * caller wipes it). Throws WrongPasswordError for a wrong password.
   */
  async confirmPassword(password: string): Promise<{ authKey: string; accountKey: Uint8Array }> {
    const userId = this.st.userId;
    const rec = this.st.phase === "unlocked" && userId ? await this.deps.storage.getAccount(userId) : null;
    if (!userId || !rec) throw new VaultError("not_signed_in", "Sign in again on this device");
    assertKdfParams(rec.kdf, KDF_MIN);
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

  /** Moves an item to the trash and syncs soon. */
  async deleteItem(vault: string, id: string): Promise<void> {
    await this.data.deleteItem(vault, id);
    this.syncSoon();
  }

  writableVaults(): VaultOption[] {
    return this.data.writableVaults();
  }

  /** Creates an item, or saves an edit of `start` (the snapshot the form opened on), and syncs soon. */
  async saveItem(values: ItemFormValues, start?: EditStart): Promise<string> {
    const id = await this.data.saveItem(values, start);
    this.syncSoon();
    return id;
  }

  refusedChanges(): RefusedRow[] {
    return this.data.refusedChanges();
  }

  /** Saves a change the server refused again, and syncs soon. */
  async saveRefused(vault: string, id: string): Promise<void> {
    await this.data.saveRefused(vault, id);
    this.syncSoon();
  }

  discardRefused(vault: string, id: string): Promise<void> {
    return this.data.discardRefused(vault, id);
  }

  syncStatus(): SyncStatus {
    return this.data.syncStatus();
  }

  /**
   * Sends feedback to the server, as the web app's feedback form does: plaintext the server's operators
   * read, so the form warns against pasting secrets. Returns the new thread's id.
   */
  async sendFeedback(input: FeedbackInput): Promise<string> {
    if (this.st.phase !== "unlocked") throw new VaultError("locked", "Unlock the vault first.");
    try {
      const thread = await this.api.createFeedback(input);
      return thread.id;
    } catch (e) {
      throw networkAware(e);
    }
  }

  /** Calls `fn` when items or teams change (of the account open now: subscribe again after an unlock). */
  subscribeData(fn: () => void): () => void {
    return this.data.subscribe(fn);
  }

  async setVaultChoice(choice: VaultChoice): Promise<void> {
    await this.deps.settings.update({ vaultChoice: choice });
    this.set({ ...this.st, vaultChoice: choice });
  }

  /** The current one-time code of a TOTP item and the seconds it has left. */
  totp(config: Parameters<typeof totpNow>[0]): ReturnType<typeof totpNow> {
    return totpNow(config, this.now());
  }

  // ---- auto-lock and app lifecycle ----

  /**
   * The app went to the background or came to the front. Coming back: past the deadline it locks
   * (through the queue, so after an unlock still running) before anything syncs; otherwise it syncs
   * and the 60 s loop starts again. In the background the loop and the inactivity timer stop.
   */
  onAppState(state: "active" | "background"): void {
    if (state === "background") {
      this.active = false;
      this.autoLock.background();
      this.stopLoops();
      return;
    }
    this.active = true;
    this.autoLock.foreground();
    if (this.attemptExpired()) {
      // Back after the 2FA step expired: its keys go now, and the sign-in form is back.
      this.dropAttempt();
      if (this.st.phase === "anon") this.set({ ...this.st, totpRequired: false, notice: LOGIN_EXPIRED_MESSAGE });
    }
    if (this.autoLock.due()) {
      void this.lock();
      return;
    }
    if (this.st.phase === "unlocked") {
      this.syncNow();
      this.startLoops();
    }
  }

  /** User activity in the foreground: the inactivity clock starts over. */
  touch(): void {
    this.autoLock.touch();
    if (this.st.phase === "unlocked" && this.now() - this.idleArmedAt >= IDLE_REARM_MS) this.armIdleTimer();
  }

  /**
   * The app itself opened a system picker or permission dialog: until the returned release is
   * called, leaving the app does not start the auto-lock clock. Releasing twice is harmless.
   */
  holdForSystemUi(): () => void {
    return this.autoLock.hold();
  }

  async setAppearance(choice: AppearanceChoice): Promise<void> {
    await this.deps.settings.update({ appearance: choice });
    this.set({ ...this.st, appearance: choice });
  }

  async setAutoLock(choice: AutoLockChoice): Promise<void> {
    await this.deps.settings.update({ autoLock: choice });
    this.autoLock.setChoice(choice);
    this.armIdleTimer();
  }

  /** The auto-lock choice as stored (5 minutes until one is set). */
  async autoLockChoice(): Promise<AutoLockChoice> {
    return (await this.deps.settings.get()).autoLock;
  }

  /** The password generator's last options. */
  async generatorSettings(): Promise<GeneratorSettings> {
    return (await this.deps.settings.get()).generator;
  }

  async saveGeneratorSettings(generator: GeneratorSettings): Promise<void> {
    await this.deps.settings.update({ generator });
  }

  /** Whether the phone has a strong (class 3) biometric set up; false when that cannot be told. */
  biometricsAvailable(): Promise<boolean> {
    return this.deps.secrets.biometricsAvailable().catch(() => false);
  }

  // ---- internals ----

  /** A storage failure while restoring must not leave `ready` rejected for good: fall back to locked (known user) or signed out. */
  private async restore(): Promise<void> {
    try {
      await this.restoreFromStorage();
    } catch {
      this.acct = null;
      this.accessToken = null;
      // The throw may have come before the api client existed (reading the settings failed): sign-in
      // and unlock need one, so build it for the server the state still names (the default before restore).
      if (!this.api) this.newApi(this.st.server);
      this.set({ ...this.st, phase: this.st.userId ? "locked" : "anon" });
    }
  }

  /** Locked when a user, its refresh token and its account record are all here; otherwise signed out. */
  private async restoreFromStorage(): Promise<void> {
    const settings = await this.deps.settings.get();
    this.newApi(settings.server);
    this.autoLock.setChoice(settings.autoLock);
    this.bio.load(settings.biometric);
    this.st = { ...this.st, server: settings.server, vaultChoice: settings.vaultChoice, appearance: settings.appearance };
    const userId = settings.userId;
    const refresh = userId ? await this.getRefresh(userId) : null;
    if (!userId || !refresh) {
      this.set({ ...this.st, phase: "anon", userId: null, email: null });
      return;
    }
    this.st = { ...this.st, userId };
    const rec = await this.deps.storage.getAccount(userId);
    if (!rec) {
      this.set({ ...this.st, phase: "anon", userId: null, email: null });
      return;
    }
    this.set({ ...this.st, phase: "locked", email: rec.email, biometric: this.bio.status() });
  }

  /** Opens (or unlocks the kept) account with `accountKey` (the caller wipes it), then announces "unlocked" and syncs. */
  private async openAccount(
    userId: string,
    accountKey: Uint8Array,
    keys: AccountRecord["keys"] | null,
    accountKeyVersion: number,
  ): Promise<void> {
    // The server may end the session while this awaits (a 401 on the keypair upload): then the
    // account opened here is locked again.
    const epoch = this.epoch;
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
      if (epoch !== this.epoch) throw new VaultError("session_ended", SESSION_ENDED_NOTICE);
      await this.cacheKeys(userId, account.userKeysDto());
      if (epoch !== this.epoch) throw new VaultError("session_ended", SESSION_ENDED_NOTICE);
    } catch (e) {
      this.acct?.lock();
      this.dropKey();
      throw e;
    }
    this.autoLock.touch();
    this.dropKey();
    this.accountKey = accountKey.slice();
    this.set({ ...this.st, phase: "unlocked", userId, totpRequired: false, notice: null });
    // Not while in the background (spec §8.10); coming back to the front syncs.
    if (this.active) this.syncNow();
    this.startLoops();
  }

  /** Keeps the keypair upload in the account record for offline unlocks (best effort). */
  private async cacheKeys(userId: string, keys: UserKeysDto): Promise<void> {
    try {
      const rec = await this.deps.storage.getAccount(userId);
      if (rec && JSON.stringify(rec.keys ?? null) !== JSON.stringify(keys)) {
        await this.deps.storage.putAccount({ ...rec, keys });
      }
    } catch {
      console.warn("Could not cache the account keys on this phone");
    }
  }

  /**
   * The server accepted the login (or a cached key turned stale) but finishing failed: revoke that
   * server session (best effort), drop the tokens and the key, and go back to anon.
   */
  /**
   * Ends the session on the server, waiting LOGOUT_WAIT_MS at most: offline, revoked or stalled, the local sign-out
   * goes on (the server session expires on its own). False when the server didn't confirm it.
   */
  private async logoutQuickly(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ended = await Promise.race([
      this.api.logout().then(
        () => true,
        // Refused as unknown: the session was over already.
        (e: unknown) => e instanceof ApiError && e.code === "unauthorized",
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), LOGOUT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    return ended;
  }

  private async abortLogin(notice: string | null = null): Promise<void> {
    // Closed here first, as for a sign-out, and shown locked while the server is told.
    this.acct?.lock();
    this.dropKey();
    if (this.st.phase === "unlocked") this.set({ ...this.st, phase: "locked" });
    await this.logoutQuickly();
    const userId = this.st.userId;
    const account = this.acct;
    this.acct = null;
    this.dropKey();
    account?.lock();
    if (account) this.close(account);
    this.accessToken = null;
    this.signingIn = null;
    this.newApi(this.st.server);
    this.stopTimers();
    this.set({ ...this.st, ...SIGNED_OUT, notice });
    await this.forgetUsers(userId).catch(() => undefined);
  }

  /**
   * Signed out: the refresh tokens and biometric keys of `userId` and of the stored user (another
   * user, when a sign-in from the lock screen failed) go, the biometric preferences start over (the
   * one-time offer included), and no user is stored any more.
   */
  private async forgetUsers(userId: string | null): Promise<void> {
    const stored = await this.deps.settings.get().then((s) => s.userId, () => null);
    for (const u of new Set([userId, stored])) {
      if (u) await this.tokenWrite(() => this.deleteRefresh(u)).catch(() => undefined);
      await this.bio.turnOff(u, true);
    }
    await this.deps.settings.update({ userId: null });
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
    const refreshToken = userId ? await this.getRefresh(userId) : null;
    if (!refreshToken) return null;
    // No access token yet (after lock or a restart): send none, the 401 refreshes.
    return { accessToken: this.accessToken ?? "", refreshToken };
  }

  /**
   * A new token pair from a refresh. Written only while the user is still signed in here: the
   * refresh token (also while locked, or the rotated one would be lost), and the access token to
   * memory only while unlocked.
   */
  private async storeTokens(t: Tokens, current: () => boolean): Promise<void> {
    const userId = this.st.userId;
    // Checked again after every await: a sign-out (new client) or lock may have happened meanwhile.
    const signedIn = () =>
      current() &&
      this.st.userId === userId &&
      (this.st.phase === "unlocked" || this.st.phase === "locked" || this.signingIn === userId);
    if (!userId || !signedIn()) return;
    if (this.st.phase !== "locked") this.accessToken = t.accessToken;
    await this.tokenWrite(async () => {
      if (signedIn()) await this.setRefresh(userId, t.refreshToken);
      if (signedIn() && t.signOutToken !== undefined) await this.setSignOut(userId, t.signOutToken);
    });
  }

  /**
   * The server ended the session (refresh refused). The cache with any queued changes stays for the
   * next sign-in as the same user; the key and the refused refresh token go.
   */
  private async signedOutByServer(presented?: string): Promise<void> {
    const userId = this.st.userId;
    if (!userId) return;
    const account = this.acct;
    this.acct = null;
    this.dropKey();
    account?.lock();
    if (account) this.close(account);
    this.accessToken = null;
    this.signingIn = null;
    this.dropAttempt();
    this.newApi(this.st.server);
    this.stopTimers();
    this.set({ ...this.st, ...SIGNED_OUT, notice: SESSION_ENDED_NOTICE });
    await this.bio.turnOff(userId);
    try {
      await this.tokenWrite(async () => {
        if (presented !== undefined && (await this.getRefresh(userId)) === presented) {
          await this.deleteRefresh(userId);
        }
      });
    } catch {
      // Secure storage unavailable: nothing more to remove.
    }
  }

  private stopTimers(): void {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    this.stopLoops();
  }

  private stopLoops(): void {
    if (this.syncLoop) clearInterval(this.syncLoop);
    this.syncLoop = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** The sync interval and the inactivity timer run only while unlocked and in front. */
  private startLoops(): void {
    this.stopLoops();
    if (this.st.phase !== "unlocked" || !this.active) return;
    this.syncLoop = setInterval(() => this.syncNow(), SYNC_LOOP_MS);
    this.armIdleTimer();
  }

  private armIdleTimer(): void {
    this.idleArmedAt = this.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.st.phase !== "unlocked" || !this.active) return;
    const ms = this.autoLock.msUntilDue();
    if (ms === null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.autoLock.due()) void this.lock();
      else this.armIdleTimer();
    }, ms);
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
