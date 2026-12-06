/**
 * Secrets kept in the platform's secure storage (Android Keystore). Only the refresh token here:
 * the account key and the access token never leave memory (spec §7.1–7.2).
 */
export interface Secrets {
  getRefreshToken(userId: string): Promise<string | null>;
  setRefreshToken(userId: string, token: string): Promise<void>;
  deleteRefreshToken(userId: string): Promise<void>;
  // biometric key: Task 6
}
