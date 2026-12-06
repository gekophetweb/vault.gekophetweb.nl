import type { Secrets } from "../platform/secrets";

/** Secrets in a Map (tests only; the app uses ExpoSecrets). `values` shows everything stored. */
export class FakeSecrets implements Secrets {
  readonly values = new Map<string, string>();

  getRefreshToken = async (userId: string): Promise<string | null> => this.values.get(`refresh.${userId}`) ?? null;

  setRefreshToken = async (userId: string, token: string): Promise<void> => {
    this.values.set(`refresh.${userId}`, token);
  };

  deleteRefreshToken = async (userId: string): Promise<void> => {
    this.values.delete(`refresh.${userId}`);
  };
}
