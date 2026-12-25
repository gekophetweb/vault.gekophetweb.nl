import { fromB64url, toB64url } from "@vault/core";
import * as SecureStore from "expo-secure-store";
import VaultKeystore from "../../modules/vault-keystore";
import type { BiometricFailure, BiometricRead, Secrets } from "./secrets";

// SecureStore keys allow only [A-Za-z0-9._-]; user ids are UUIDs.
const refreshKey = (userId: string): string => `refresh.${userId}`;
const signOutKey = (userId: string): string => `signout.${userId}`;

const FAILURES: readonly BiometricFailure[] = ["invalidated", "cancelled", "lockout", "unavailable", "missing"];

/**
 * The refresh token in expo-secure-store: encrypted with a Keystore key, no user authentication
 * (spec §7.2). The biometric key in the local `vault-keystore` module, not expo-secure-store: its
 * `requireAuthentication` sets neither `setInvalidatedByBiometricEnrollment` nor the prompt's
 * allowed authenticators explicitly, and reads an invalidated key as null, so "biometrics changed"
 * could not be told apart from "nothing stored" (spec §7.3, Task 6 step 5).
 */
export class ExpoSecrets implements Secrets {
  getRefreshToken(userId: string): Promise<string | null> {
    return SecureStore.getItemAsync(refreshKey(userId));
  }

  setRefreshToken(userId: string, token: string): Promise<void> {
    return SecureStore.setItemAsync(refreshKey(userId), token);
  }

  deleteRefreshToken(userId: string): Promise<void> {
    return SecureStore.deleteItemAsync(refreshKey(userId));
  }

  getSignOutToken(userId: string): Promise<string | null> {
    return SecureStore.getItemAsync(signOutKey(userId));
  }

  setSignOutToken(userId: string, token: string): Promise<void> {
    return SecureStore.setItemAsync(signOutKey(userId), token);
  }

  deleteSignOutToken(userId: string): Promise<void> {
    return SecureStore.deleteItemAsync(signOutKey(userId));
  }

  setBiometricKey(userId: string, key: Uint8Array): Promise<void> {
    return VaultKeystore.set(userId, toB64url(key), "Turn on biometric unlock", "Cancel");
  }

  async readBiometricKey(userId: string, prompt: string): Promise<BiometricRead> {
    try {
      const r = await VaultKeystore.read(userId, prompt, "Use master password");
      if (r.ok) return { ok: true, key: fromB64url(r.key) };
      const reason = FAILURES.find((f) => f === r.reason) ?? "unavailable";
      return { ok: false, reason };
    } catch {
      return { ok: false, reason: "unavailable" };
    }
  }

  deleteBiometricKey(userId: string): Promise<void> {
    return VaultKeystore.delete(userId);
  }

  async biometricsAvailable(): Promise<boolean> {
    try {
      return VaultKeystore.available();
    } catch {
      return false;
    }
  }
}
