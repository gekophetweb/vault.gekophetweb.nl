import { describe, expect, it, vi } from "vitest";
import { lockSessionStorage } from "./access-level";

describe("lockSessionStorage", () => {
  it("limits storage.session to extension pages", () => {
    const setAccessLevel = vi.fn(async () => {});
    lockSessionStorage({ setAccessLevel });
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
  });

  it("does nothing on a browser without the call", () => {
    expect(() => lockSessionStorage({})).not.toThrow();
  });
});
