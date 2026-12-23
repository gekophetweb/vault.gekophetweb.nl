import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipboardGuard } from "./clipboard";

function setup(opts: { focused?: boolean } = {}) {
  const box = { value: "" };
  const state = { focused: opts.focused ?? true, visibility: "visible" as DocumentVisibilityState };
  const clipboard = {
    writeText: vi.fn(async (t: string) => {
      // Browsers reject clipboard writes from a page without focus.
      if (!state.focused) throw new DOMException("Document is not focused", "NotAllowedError");
      box.value = t;
    }),
  };
  const doc = Object.assign(new EventTarget(), {
    hasFocus: () => state.focused,
    get visibilityState() {
      return state.visibility;
    },
  });
  const win = new EventTarget();
  const guard = new ClipboardGuard({ clipboard: () => clipboard, doc, win });
  return { box, state, clipboard, doc, win, guard };
}

describe("ClipboardGuard", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears it on time when the clock is set back meanwhile, also when it has to wait for focus (security review 2026-12-23)", async () => {
    for (const focused of [true, false]) {
      const { guard, box, state, win } = setup();
      await guard.copy("s3cret");
      await vi.advanceTimersByTimeAsync(10_000);
      vi.setSystemTime(Date.now() - 3_600_000);
      state.focused = focused;
      await vi.advanceTimersByTimeAsync(20_000);
      if (!focused) {
        expect(box.value).toBe("s3cret");
        state.focused = true;
        win.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(box.value).toBe("");
      expect(guard.hasPending()).toBe(false);
    }
  });

  it("clears the clipboard 30 s after a copy", async () => {
    const { guard, box } = setup();
    await guard.copy("s3cret");
    expect(box.value).toBe("s3cret");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(box.value).toBe("s3cret");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(box.value).toBe("");
    expect(guard.hasPending()).toBe(false);
  });

  it("a newer copy owns the clear: the older timer doesn't wipe it early", async () => {
    const { guard, box } = setup();
    await guard.copy("first");
    await vi.advanceTimersByTimeAsync(20_000);
    await guard.copy("second");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(box.value).toBe("second");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(box.value).toBe("");
  });

  it("when the page is unfocused at the deadline, clears on the next focus", async () => {
    const { guard, box, state, win } = setup();
    await guard.copy("s3cret");
    state.focused = false;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(box.value).toBe("s3cret");
    expect(guard.hasPending()).toBe(true);
    state.focused = true;
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toBe("");
  });

  it("when the write itself fails, retries when the tab becomes visible again", async () => {
    const { guard, box, state, doc, clipboard } = setup();
    await guard.copy("s3cret");
    clipboard.writeText.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(box.value).toBe("s3cret");
    state.visibility = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toBe("");
  });

  it("clearNow (lock, sign-out) clears before the deadline", async () => {
    const { guard, box } = setup();
    await guard.copy("s3cret");
    await guard.clearNow();
    expect(box.value).toBe("");
    expect(guard.hasPending()).toBe(false);
  });

  it("clearNow while unfocused is retried on focus", async () => {
    const { guard, box, state, win } = setup();
    await guard.copy("s3cret");
    state.focused = false;
    await guard.clearNow();
    expect(box.value).toBe("s3cret");
    state.focused = true;
    win.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(box.value).toBe("");
  });
});
