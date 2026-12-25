/** Why the biometric key could not be read. */
export type BiometricFailure = "invalidated" | "cancelled" | "lockout" | "unavailable" | "missing";
export type BiometricRead = { ok: true; key: Uint8Array } | { ok: false; reason: BiometricFailure };

/**
 * Secrets kept in the platform's secure storage (Android Keystore): the refresh token, and the
 * account key behind strong biometrics when the user turned biometric unlock on (spec §7.2–7.3).
 * The access token never leaves memory.
 */
export interface Secrets {
  getRefreshToken(userId: string): Promise<string | null>;
  setRefreshToken(userId: string, token: string): Promise<void>;
  deleteRefreshToken(userId: string): Promise<void>;
  /** The session's sign-out token: it can end that session at the server and do nothing else. */
  getSignOutToken(userId: string): Promise<string | null>;
  setSignOutToken(userId: string, token: string): Promise<void>;
  deleteSignOutToken(userId: string): Promise<void>;

  /**
   * Stores `key` encrypted with a Keystore key that only a strong (class 3) biometric unlocks, for
   * every use, and that is invalidated when biometrics on the phone change. May show the prompt.
   */
  setBiometricKey(userId: string, key: Uint8Array): Promise<void>;
  /** Shows the biometric prompt (`prompt` is its title) and returns the stored key; never rejects. */
  readBiometricKey(userId: string, prompt: string): Promise<BiometricRead>;
  /** Removes the stored key and its Keystore key. */
  deleteBiometricKey(userId: string): Promise<void>;
  /** Whether a strong (class 3) biometric is enrolled and usable. */
  biometricsAvailable(): Promise<boolean>;
}
