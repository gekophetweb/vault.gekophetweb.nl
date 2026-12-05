import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { broadcastChanged, watchChanges } from "./changes";
import type { ExtensionSession } from "./session";

describe("changes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("throttles session changes into one notification", () => {
    let fn = () => {};
    const session = { subscribe: (f: () => void) => ((fn = f), () => {}), account: () => null } as unknown as ExtensionSession;
    const notify = vi.fn();
    watchChanges(session, notify);
    fn();
    fn();
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("swallows a missing popup", async () => {
    vi.spyOn(browser.runtime, "sendMessage").mockRejectedValue(new Error("Receiving end does not exist"));
    expect(() => broadcastChanged()).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
  });
});
