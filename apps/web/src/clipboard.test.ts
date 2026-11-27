import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyWithAutoClear } from "./clipboard";

function fakeClipboard(opts: { readable?: boolean } = {}) {
  const box = { value: "" };
  return {
    box,
    writeText: vi.fn(async (t: string) => {
      box.value = t;
    }),
    readText: vi.fn(async () => {
      if (opts.readable === false) throw new DOMException("denied", "NotAllowedError");
      return box.value;
    }),
  };
}

describe("copyWithAutoClear", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears the clipboard after 30 s when it still holds our value", async () => {
    const cb = fakeClipboard();
    await copyWithAutoClear("s3cret", cb);
    expect(cb.box.value).toBe("s3cret");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(cb.box.value).toBe("s3cret");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cb.box.value).toBe("");
  });

  it("leaves the clipboard alone when the user copied something else", async () => {
    const cb = fakeClipboard();
    await copyWithAutoClear("s3cret", cb);
    cb.box.value = "other";
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cb.box.value).toBe("other");
  });

  it("writes an empty string when reading is not permitted", async () => {
    const cb = fakeClipboard({ readable: false });
    await copyWithAutoClear("s3cret", cb);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cb.writeText).toHaveBeenLastCalledWith("");
  });
});
