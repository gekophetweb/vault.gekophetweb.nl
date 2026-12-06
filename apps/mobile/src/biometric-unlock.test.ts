import { describe, expect, it } from "vitest";
import { PASSWORD_EVERY_MS, biometricStatus, readFailure } from "./biometric-unlock";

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
