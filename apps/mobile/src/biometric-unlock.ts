import { VaultError } from "@vault/core";
import { DEFAULT_SETTINGS, type BiometricPrefs, type Settings } from "./platform/settings";
import type { BiometricFailure, Secrets } from "./platform/secrets";

/** Even with biometrics on, the master password is asked every 14 days, so it isn't forgotten (spec §7.3). */
export const PASSWORD_EVERY_MS = 14 * 24 * 60 * 60 * 1000;
/** The biometric prompt's title. */
export const BIOMETRIC_PROMPT = "Unlock Vault";
export const BIOMETRICS_CHANGED_NOTICE =
  "Biometrics on this phone changed. Unlock with your master password, then turn biometric unlock on again.";
export const BIOMETRIC_OFF_NOTICE = "Biometric unlock was turned off. Unlock with your master password.";
export const BIOMETRIC_LOCKOUT_NOTICE = "Too many attempts. Unlock with your master password.";
export const BIOMETRIC_UNAVAILABLE_NOTICE = "Biometric unlock isn't available right now. Unlock with your master password.";

export type BiometricStatus = "off" | "on" | "password_required";

/**
 * "on" only while turned on and the last master-password unlock is less than 14 days ago. A clock
 * earlier than that unlock (moved back) counts as expired, so it can't stretch the 14 days.
 */
export function biometricStatus(p: BiometricPrefs, now: number): BiometricStatus {
  if (!p.enabled) return "off";
  const last = p.lastPasswordUnlockAt;
  if (last === null || now < last || now - last >= PASSWORD_EVERY_MS) return "password_required";
  return "on";
}

/**
 * What a failed read means. A key that is gone or invalidated (biometrics changed) turns biometrics
 * off until the user turns them on again; a cancel, a lockout or a passing hardware problem keeps
 * them on and the master password is the way in this time.
 */
export function readFailure(reason: BiometricFailure): { turnOff: boolean; notice: string | null } {
  switch (reason) {
    case "invalidated":
      return { turnOff: true, notice: BIOMETRICS_CHANGED_NOTICE };
    case "missing":
      return { turnOff: true, notice: BIOMETRIC_OFF_NOTICE };
    case "lockout":
      return { turnOff: false, notice: BIOMETRIC_LOCKOUT_NOTICE };
    case "unavailable":
      return { turnOff: false, notice: BIOMETRIC_UNAVAILABLE_NOTICE };
    case "cancelled":
      return { turnOff: false, notice: null };
  }
}

export type BiometricOutcome = { ok: true; key: Uint8Array } | { ok: false; notice: string | null };

/**
 * The biometric preferences and the biometric key, for MobileSession (which serializes the calls).
 * The preferences are kept in memory (the source while running) and written to Settings.
 */
export class BiometricUnlock {
  private prefs: BiometricPrefs = { ...DEFAULT_SETTINGS.biometric };

  constructor(
    private readonly secrets: Secrets,
    private readonly settings: Settings,
    private readonly now: () => number,
  ) {}

  /** The preferences read at start-up. */
  load(prefs: BiometricPrefs): void {
    this.prefs = { ...prefs };
  }

  status(): BiometricStatus {
    return biometricStatus(this.prefs, this.now());
  }

  /**
   * A master-password unlock or sign-in succeeded: the 14 days start over. Returns whether to offer
   * biometrics now: once only, when they are off and the phone has a strong biometric. Best effort:
   * a failure here never fails the unlock.
   */
  async passwordUsed(): Promise<boolean> {
    const next = { ...this.prefs, lastPasswordUnlockAt: this.now() };
    const offerNow =
      !next.enabled &&
      !next.offered &&
      (await this.secrets.biometricsAvailable().catch(() => false));
    if (offerNow) next.offered = true;
    await this.save(next).catch(() => undefined);
    return offerNow;
  }

  /** Refuses (throws) unless biometrics are on: off, or the master password is due. */
  assertOn(): void {
    const status = this.status();
    if (status === "off") throw new VaultError("biometrics_off", "Biometric unlock is off");
    if (status === "password_required") {
      throw new VaultError("password_required", "Enter your master password (required every 14 days)");
    }
  }

  /**
   * Stores `accountKey` behind strong biometrics (the prompt may show) and turns them on. `release`
   * ends the auto-lock hold taken for the prompt.
   */
  async enable(userId: string, accountKey: Uint8Array, release: () => void): Promise<void> {
    try {
      if (!(await this.secrets.biometricsAvailable())) {
        throw new VaultError("biometrics_unavailable", "No strong biometric is set up on this phone");
      }
      try {
        await this.secrets.setBiometricKey(userId, accountKey);
      } catch (e) {
        // A failed store may have removed the old key (the native module replaces it): never "on" without one.
        if (this.prefs.enabled) await this.save({ ...this.prefs, enabled: false }).catch(() => undefined);
        throw e;
      }
    } finally {
      release();
    }
    try {
      await this.save({ ...this.prefs, enabled: true, offered: true });
    } catch (e) {
      await this.secrets.deleteBiometricKey(userId).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Turns biometrics off and deletes the key. `forget`: the phone forgets the user (sign-out), so
   * the preferences go back to their defaults, the one-time offer included. Never rejects.
   */
  async turnOff(userId: string | null, forget = false): Promise<void> {
    const next = forget ? { ...DEFAULT_SETTINGS.biometric } : { ...this.prefs, enabled: false };
    // Memory first: a failed write below still leaves biometrics off while running.
    this.prefs = next;
    if (userId) await this.secrets.deleteBiometricKey(userId).catch(() => undefined);
    await this.save(next).catch(() => undefined);
  }

  /**
   * Shows the prompt and reads the key (`release` ends the auto-lock hold taken for the prompt). A
   * failure that turns biometrics off deletes the key.
   */
  async read(userId: string, release: () => void): Promise<BiometricOutcome> {
    const r = await this.secrets
      .readBiometricKey(userId, BIOMETRIC_PROMPT)
      .catch(() => ({ ok: false, reason: "unavailable" }) as const)
      .finally(release);
    if (r.ok) return r;
    const { turnOff, notice } = readFailure(r.reason);
    if (turnOff) await this.turnOff(userId);
    return { ok: false, notice };
  }

  private async save(prefs: BiometricPrefs): Promise<void> {
    this.prefs = prefs;
    await this.settings.update({ biometric: prefs });
  }
}
