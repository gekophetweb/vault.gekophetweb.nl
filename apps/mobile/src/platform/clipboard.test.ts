import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_CLEAR_MS, CLIPBOARD_RETRIES, CLIPBOARD_RETRY_MS, ClipboardGuard } from "./clipboard";

class FakeClipboard {
  text = "";
  sensitive = false;
  failRead = false;
  sets: { text: string; sensitive: boolean }[] = [];
  set = async (text: string, sensitive: boolean) => {
    this.text = text;
    this.sensitive = sensitive;
    this.sets.push({ text, sensitive });
  };
  get = async () => {
    if (this.failRead) throw new Error("not allowed in the background");
    return this.text;
  };
}

let clip: FakeClipboard;
let g: ClipboardGuard;

beforeEach(() => {
  vi.useFakeTimers();
  clip = new FakeClipboard();
  g = new ClipboardGuard({ set: clip.set, get: clip.get, now: () => Date.now() });
});
afterEach(() => vi.useRealTimers());

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("ClipboardGuard", () => {
  it("is 30 seconds", () => {
    expect(CLIPBOARD_CLEAR_MS).toBe(30_000);
  });

  it("clears a copied secret after 30 s if it is still ours", async () => {
    await g.copy("hunter2", true);
    expect(clip.text).toBe("hunter2");
    expect(clip.sensitive).toBe(true);
    await tick(29_999);
    expect(clip.text).toBe("hunter2");
    await tick(1);
    expect(clip.text).toBe("");
  });

  it("leaves the clipboard alone when the user copied something else", async () => {
    await g.copy("hunter2", true);
    clip.text = "a shopping list";
    await tick(30_000);
    expect(clip.text).toBe("a shopping list");
  });

  it("a second copy restarts the clock", async () => {
    await g.copy("one", true);
    await tick(20_000);
    await g.copy("two", true);
    await tick(15_000);
    expect(await clip.get()).toBe("two");
    await tick(15_000);
    expect(await clip.get()).toBe("");
  });

  it("onForeground clears a secret whose time ran out while away", async () => {
    await g.copy("hunter2", true);
    // The app was in the background: JS timers did not run, but the clock did.
    vi.setSystemTime(Date.now() + 31_000);
    clip.sets.length = 0;
    await g.onForeground();
    expect(clip.text).toBe("");
  });

  it("onForeground leaves a secret with time left, and the clock goes on", async () => {
    await g.copy("hunter2", true);
    await tick(10_000);
    await g.onForeground();
    expect(clip.text).toBe("hunter2");
    await tick(20_000);
    expect(clip.text).toBe("");
  });

  it("onForeground leaves the clipboard alone when it is no longer ours", async () => {
    await g.copy("hunter2", true);
    clip.text = "other";
    vi.setSystemTime(Date.now() + 60_000);
    await g.onForeground();
    expect(clip.text).toBe("other");
  });

  it("non-secret copies (username) are not marked sensitive and not cleared", async () => {
    await g.copy("jan@example.nl", false);
    expect(clip.sensitive).toBe(false);
    await tick(60_000);
    expect(clip.text).toBe("jan@example.nl");
  });

  it("a username copied after a secret ends the secret's clear", async () => {
    await g.copy("hunter2", true);
    await g.copy("jan", false);
    await tick(60_000);
    expect(clip.text).toBe("jan");
  });

  it("clearNow clears a secret that is still ours, and nothing else", async () => {
    await g.copy("hunter2", true);
    await g.clearNow();
    expect(clip.text).toBe("");
    clip.text = "mine";
    await g.clearNow();
    expect(clip.text).toBe("mine");
    await g.copy("pw", true);
    clip.text = "other";
    await g.clearNow();
    expect(clip.text).toBe("other");
  });

  it("clearNow with nothing copied does not touch the clipboard", async () => {
    clip.text = "mine";
    await g.clearNow();
    expect(clip.sets).toEqual([]);
  });

  it("a read that fails in the background keeps the secret for the next foreground", async () => {
    await g.copy("hunter2", true);
    clip.failRead = true;
    await tick(30_000);
    expect(clip.text).toBe("hunter2");
    clip.failRead = false;
    await g.onForeground();
    expect(clip.text).toBe("");
  });

  it("an empty read at timer time (background) keeps the secret; the next foreground clears it", async () => {
    let background = true;
    g = new ClipboardGuard({ set: clip.set, get: async () => (background ? "" : clip.text), now: () => Date.now() });
    await g.copy("hunter2", true);
    await tick(30_000);
    expect(clip.text).toBe("hunter2");
    background = false;
    await g.onForeground();
    expect(clip.text).toBe("");
  });

  it("clearNow with an unreadable (empty) clipboard keeps the secret and clears it on the next foreground", async () => {
    let readable = false;
    g = new ClipboardGuard({ set: clip.set, get: async () => (readable ? clip.text : ""), now: () => Date.now() });
    await g.copy("hunter2", true);
    await g.clearNow();
    expect(clip.text).toBe("hunter2");
    readable = true;
    vi.setSystemTime(Date.now() + 31_000);
    await g.onForeground();
    expect(clip.text).toBe("");
  });

  it("onForeground with an unreadable (empty) clipboard keeps the secret and tries again", async () => {
    let readable = false;
    g = new ClipboardGuard({ set: clip.set, get: async () => (readable ? clip.text : ""), now: () => Date.now() });
    await g.copy("hunter2", true);
    vi.setSystemTime(Date.now() + 31_000);
    await g.onForeground();
    expect(clip.text).toBe("hunter2");
    readable = true;
    await g.onForeground();
    expect(clip.text).toBe("");
  });

  it("a failing copy is not remembered", async () => {
    const failing = new ClipboardGuard({ set: async () => { throw new Error("no"); }, get: clip.get, now: () => Date.now() });
    await expect(failing.copy("x", true)).rejects.toThrow("no");
    clip.text = "other";
    await tick(60_000);
    expect(clip.text).toBe("other");
  });

  describe("retries an empty read while the app is in front (Android 10+ reads nothing before the window has focus)", () => {
    function unreadableAtFirst() {
      const r = { readable: false, reads: 0 };
      g = new ClipboardGuard({
        set: clip.set,
        get: async () => {
          r.reads++;
          return r.readable ? clip.text : "";
        },
        now: () => Date.now(),
      });
      return r;
    }

    it("onForeground: an empty read, then a readable one a moment later, clears the secret", async () => {
      const r = unreadableAtFirst();
      await g.copy("hunter2", true);
      vi.setSystemTime(Date.now() + 31_000);
      await g.onForeground();
      expect(clip.text).toBe("hunter2");
      r.readable = true;
      await tick(CLIPBOARD_RETRY_MS);
      expect(clip.text).toBe("");
    });

    it("clearNow: an empty read, then a readable one a moment later, clears the secret", async () => {
      const r = unreadableAtFirst();
      await g.copy("hunter2", true);
      await g.clearNow();
      expect(clip.text).toBe("hunter2");
      r.readable = true;
      await tick(CLIPBOARD_RETRY_MS);
      expect(clip.text).toBe("");
    });

    it("a failed read is retried the same way", async () => {
      await g.copy("hunter2", true);
      clip.failRead = true;
      await g.clearNow();
      clip.failRead = false;
      await tick(CLIPBOARD_RETRY_MS);
      expect(clip.text).toBe("");
    });

    it("a new copy cancels the retry", async () => {
      const r = unreadableAtFirst();
      await g.copy("hunter2", true);
      vi.setSystemTime(Date.now() + 31_000);
      await g.onForeground();
      await g.copy("new secret", true);
      r.readable = true;
      const reads = r.reads;
      await tick(CLIPBOARD_RETRY_MS * (CLIPBOARD_RETRIES + 1));
      expect(r.reads).toBe(reads);
      expect(clip.text).toBe("new secret");
    });

    it("going to the background cancels the retry; the next foreground tries again", async () => {
      const r = unreadableAtFirst();
      await g.copy("hunter2", true);
      vi.setSystemTime(Date.now() + 31_000);
      await g.onForeground();
      g.onBackground();
      r.readable = true;
      const reads = r.reads;
      await tick(CLIPBOARD_RETRY_MS * (CLIPBOARD_RETRIES + 1));
      expect(r.reads).toBe(reads);
      expect(clip.text).toBe("hunter2");
      await g.onForeground();
      expect(clip.text).toBe("");
    });

    it("does not retry while the app is in the background", async () => {
      const r = unreadableAtFirst();
      await g.copy("hunter2", true);
      g.onBackground();
      await tick(30_000);
      const reads = r.reads;
      await tick(CLIPBOARD_RETRY_MS * (CLIPBOARD_RETRIES + 1));
      expect(r.reads).toBe(reads);
    });

    it("gives up after a few tries and keeps the secret for the next foreground or lock", async () => {
      const r = unreadableAtFirst();
      await g.copy("hunter2", true);
      await g.clearNow();
      await tick(CLIPBOARD_RETRY_MS * (CLIPBOARD_RETRIES + 1)); // less than the 30 s timer
      expect(r.reads).toBe(1 + CLIPBOARD_RETRIES);
      expect(clip.text).toBe("hunter2");
      expect(clip.sets.filter((s) => s.text === "")).toEqual([]);
      r.readable = true;
      await g.clearNow();
      expect(clip.text).toBe("");
    });
  });
});
