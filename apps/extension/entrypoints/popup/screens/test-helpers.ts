import { browser } from "wxt/browser";
import { vi } from "vitest";
import type { PopupState } from "../../../src/messages";

export const DEFAULT_SERVER = "https://vault.gekophetweb.nl";

export function popupState(over: Partial<PopupState> = {}): PopupState {
  return {
    phase: "anon",
    userId: null,
    email: null,
    server: DEFAULT_SERVER,
    totpRequired: false,
    notice: null,
    autoLockMinutes: 15,
    vaultChoice: "all",
    vaults: [],
    teamsToConfirm: [],
    status: { pending: 0, lastError: null },
    ...over,
  };
}

type Perms = { contains: (o: unknown) => Promise<boolean>; request: (o: unknown) => Promise<boolean> };

/** Spies on the promise form of `permissions.contains` / `request` (the fake's types only know callbacks). */
export function stubPermissions(contains = true, request = true) {
  const perms = browser.permissions as unknown as Perms;
  return {
    contains: vi.spyOn(perms, "contains").mockResolvedValue(contains),
    request: vi.spyOn(perms, "request").mockResolvedValue(request),
  };
}
