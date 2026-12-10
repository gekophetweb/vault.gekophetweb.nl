import { describe, expect, it } from "vitest";
import { BiometricUnlock, PASSWORD_EVERY_MS, biometricStatus, readFailure } from "./biometric-unlock";
import { DEFAULT_SETTINGS, type Settings, type SettingsValues } from "./platform/settings";
import { FakeSecrets } from "./test/fake-secrets";

describe("biometricStatus", () => {
  const t = Date.UTC(2026, 11, 1);
  const on = (last: number | null) => ({ enabled: true, lastPasswordUnlockAt: last, offered: true });

  it("is on for 14 days after the last master-password unlock, then needs the password", () => {
    expect(PASSWORD_EVERY_MS).toBe(14 * 24 * 60 * 60 * 1000);
    expect(biometricStatus(on(t), t)).toBe("on");
    expect(biometricStatus(on(t), t + PASSWORD_EVERY_MS - 1)).toBe("on");
    expect(biometricStatus(on(t), t + PASSWORD_EVERY_MS)).toBe("password_required");
  });

  it("needs the password when the clock moved back or no password unlock is known", () => {
    expect(biometricStatus(on(t), t - 1)).toBe("password_required");
    expect(biometricStatus(on(null), t)).toBe("password_required");
  });

  it("is off when turned off, whatever the dates", () => {
    expect(biometricStatus({ enabled: false, lastPasswordUnlockAt: t, offered: true }, t)).toBe("off");
  });
});

describe("readFailure", () => {
  it("turns biometrics off only when the key is gone or invalidated", () => {
    expect(readFailure("invalidated").turnOff).toBe(true);
    expect(readFailure("missing").turnOff).toBe(true);
    expect(readFailure("cancelled")).toEqual({ turnOff: false, notice: null });
    expect(readFailure("lockout").turnOff).toBe(false);
    expect(readFailure("unavailable").turnOff).toBe(false);
  });
});

describe("BiometricUnlock.enable", () => {
  class MemorySettings implements Settings {
    v: SettingsValues = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as SettingsValues;
    get = async () => this.v;
    update = async (patch: Partial<SettingsValues>) => {
      this.v = { ...this.v, ...patch };
    };
  }

  it("a failed store leaves biometrics off, also when they were marked on", async () => {
    const t = Date.UTC(2026, 11, 1);
    const secrets = new FakeSecrets();
    const settings = new MemorySettings();
    const bio = new BiometricUnlock(secrets, settings, () => t);
    // Marked on, but due for the master password: enable goes ahead and replaces the key.
    bio.load({ enabled: true, lastPasswordUnlockAt: null, offered: true });
    await secrets.setBiometricKey("u", new Uint8Array(32));
    secrets.failSet = true;
    let released = 0;
    await expect(bio.enable("u", new Uint8Array(32), () => released++)).rejects.toThrow();
    expect(released).toBe(1);
    expect(secrets.values.has("bio.u")).toBe(false);
    expect(bio.status()).toBe("off");
    expect(settings.v.biometric.enabled).toBe(false);
  });
});
