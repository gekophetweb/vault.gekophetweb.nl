import * as SecureStore from "expo-secure-store";
import type { Secrets } from "./secrets";

// SecureStore keys allow only [A-Za-z0-9._-]; user ids are UUIDs.
const refreshKey = (userId: string): string => `refresh.${userId}`;

/** The refresh token in expo-secure-store: encrypted with a Keystore key, no user authentication (spec §7.2). */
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
}
