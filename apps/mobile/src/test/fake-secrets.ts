import { fromB64url, toB64url } from "@vault/core";
import type { BiometricFailure, BiometricRead, Secrets } from "../platform/secrets";

/** Secrets in a Map (tests only; the app uses ExpoSecrets). `values` shows everything stored. */
export class FakeSecrets implements Secrets {
  readonly values = new Map<string, string>();
  /** Whether a strong biometric is enrolled. */
  available = true;
  /** The prompt titles shown, in order. */
  readonly prompts: string[] = [];
  /** Results the next biometric reads return instead of the key, one per read (the stored key stays). */
  readonly failReads: BiometricFailure[] = [];
  /** The array last passed to `setBiometricKey`, and the one last returned by a read (to check they get wiped). */
  lastSet: Uint8Array | null = null;
  lastRead: Uint8Array | null = null;

  getRefreshToken = async (userId: string): Promise<string | null> => this.values.get(`refresh.${userId}`) ?? null;

  setRefreshToken = async (userId: string, token: string): Promise<void> => {
    this.values.set(`refresh.${userId}`, token);
  };

  deleteRefreshToken = async (userId: string): Promise<void> => {
    this.values.delete(`refresh.${userId}`);
  };

  getSignOutToken = async (userId: string): Promise<string | null> => this.values.get(`signout.${userId}`) ?? null;

  setSignOutToken = async (userId: string, token: string): Promise<void> => {
    this.values.set(`signout.${userId}`, token);
  };

  deleteSignOutToken = async (userId: string): Promise<void> => {
    this.values.delete(`signout.${userId}`);
  };

  /** setBiometricKey calls, and whether they fail (after deleting the old key, as the native module does). */
  setCalls = 0;
  failSet = false;

  setBiometricKey = async (userId: string, key: Uint8Array): Promise<void> => {
    this.setCalls++;
    if (!this.available) throw new Error("No strong biometric enrolled");
    if (this.failSet) {
      this.values.delete(`bio.${userId}`);
      throw new Error("Biometric prompt ended: cancelled");
    }
    this.lastSet = key;
    this.values.set(`bio.${userId}`, toB64url(key));
  };

  readBiometricKey = async (userId: string, prompt: string): Promise<BiometricRead> => {
    this.prompts.push(prompt);
    const reason = this.failReads.shift();
    if (reason) return { ok: false, reason };
    const stored = this.values.get(`bio.${userId}`);
    if (stored === undefined) return { ok: false, reason: "missing" };
    this.lastRead = fromB64url(stored);
    return { ok: true, key: this.lastRead };
  };

  deleteBiometricKey = async (userId: string): Promise<void> => {
    this.values.delete(`bio.${userId}`);
  };

  biometricsAvailable = async (): Promise<boolean> => this.available;
}
