import { ApiError } from "@vault/api-client";
import { KdfParamsError, VaultError } from "@vault/core";
import { describe, expect, it } from "vitest";
import { NetworkError, WrongPasswordError } from "../session";
import { describeError, formatWait } from "./errors";

const api = (code: string, message = "server says no", status = 400, body?: unknown) =>
  new ApiError(code as ApiError["code"], message, status, body);

describe("describeError", () => {
  it("says the master password is wrong; the server's refusal may also mean an email that isn't confirmed", () => {
    expect(describeError(new WrongPasswordError())).toBe("Wrong master password");
    expect(describeError(api("invalid_credentials", "x", 401))).toMatch(/^Wrong email or master password.*confirm your email/);
  });

  it("passes on the account's own wording for a check before the admin opened the confirmation (R40b)", () => {
    const msg = "Your admin hasn't opened your confirmation yet — ask them to start it, then try again.";
    expect(describeError(new VaultError("confirm_not_started", msg))).toBe(msg);
  });

  it("says the server cannot be reached", () => {
    expect(describeError(new NetworkError())).toBe("Can't reach the server");
    expect(describeError(api("network", "Failed", 0))).toBe("Can't reach the server");
  });

  it("explains the other known codes", () => {
    expect(describeError(api("email_unverified"))).toMatch(/Confirm your email/);
    expect(describeError(api("totp_invalid"))).toMatch(/code didn't work/);
    expect(describeError(api("totp_required"))).toMatch(/6-digit code/);
    expect(describeError(api("internal", "x", 500))).toMatch(/server had a problem/);
    expect(describeError(api("limit", "x", 409))).toBe("You've reached the limit of 20 teams and vaults.");
  });

  it("tells how long to wait when locked or rate limited", () => {
    expect(describeError(api("locked", "x", 423, { retryAfter: 120 }))).toBe("Too many failed attempts. Try again in 2 minutes.");
    expect(describeError(api("rate_limited", "x", 429, { retryAfter: 30 }))).toBe("Too many requests. Try again in 30 seconds.");
    expect(describeError(api("rate_limited", "x", 429))).toMatch(/Wait a moment/);
  });

  it("passes the server's message for other ApiErrors and VaultErrors", () => {
    expect(describeError(api("weird", "Teapot"))).toBe("Teapot");
    expect(describeError(new VaultError("bad_server", "That is not a server address"))).toBe("That is not a server address");
  });

  it("explains refused KDF parameters", () => {
    expect(describeError(new KdfParamsError("weak"))).toMatch(/weaker than this app allows/);
  });

  it("falls back for anything else", () => {
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(describeError("nope")).toBe("Something went wrong.");
  });
});

describe("formatWait", () => {
  it("rounds to seconds, minutes and hours", () => {
    expect(formatWait(1)).toBe("1 second");
    expect(formatWait(61)).toBe("2 minutes");
    expect(formatWait(3601)).toBe("2 hours");
  });
});
