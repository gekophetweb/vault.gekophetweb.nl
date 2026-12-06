import type { RegionsInfo } from "@vault/api-client";
import type { MobileSession, SessionState } from "../session";

export const BASE_STATE: SessionState = {
  phase: "anon",
  userId: null,
  email: null,
  server: "https://vault.gekophetweb.nl",
  totpRequired: false,
  notice: null,
  biometric: "off",
  offerBiometrics: false,
};

/** A MobileSession stand-in for screen tests (Jest): every method a screen calls is a jest.fn. */
export class FakeSession {
  private st: SessionState;
  private readonly listeners = new Set<() => void>();
  regionsResult: RegionsInfo | null = null;

  readonly signIn = jest.fn<Promise<void>, [email: string, password: string]>(async () => {});
  readonly submitTotp = jest.fn<Promise<void>, [code: string]>(async () => {});
  readonly cancelSignIn = jest.fn(async () => {});
  readonly setServer = jest.fn<Promise<void>, [input: string]>(async () => {});
  readonly unlock = jest.fn<Promise<void>, [password: string]>(async () => {});
  readonly unlockWithBiometrics = jest.fn(async () => {});
  readonly enableBiometrics = jest.fn(async () => {});
  readonly declineBiometricOffer = jest.fn(async () => {});
  readonly onAppState = jest.fn<void, [state: "active" | "background"]>(() => {});
  readonly pendingCount = jest.fn<Promise<number>, []>(async () => 0);
  readonly signOut = jest.fn(async () => {});
  readonly touch = jest.fn(() => {});
  readonly regions = jest.fn(async () => this.regionsResult);

  constructor(patch: Partial<SessionState> = {}) {
    this.st = { ...BASE_STATE, ...patch };
  }

  state = (): SessionState => this.st;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** Changes the state the way the real session does: a new object, then every listener. */
  set(patch: Partial<SessionState>): void {
    this.st = { ...this.st, ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  asSession(): MobileSession {
    return this as unknown as MobileSession;
  }
}

export const EU_REGIONS: RegionsInfo = {
  current: "eu",
  regions: [
    { id: "eu", name: "Europe", origin: "https://vault.gekophetweb.nl" },
    { id: "us", name: "United States", origin: "https://us.vault.gekophetweb.nl" },
  ],
};

/**
 * An error with a code, as ApiError and VaultError have (the screens read the code, never the class:
 * Jest cannot load @vault/core). The real classes are covered by src/ui/errors.test.ts.
 */
export function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
