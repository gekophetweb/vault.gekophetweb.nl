import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { handleTimer, scheduleClipboardClear } from "./alarms";
import { offscreenTimers } from "./offscreen-timers";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { isTimerFired, setTimer, type TimerFired } from "./timers";
import { fakeServer, installFastArgon2 } from "./test/fake-server";

// Chrome's alarms follow the computer's clock: set back an hour, an alarm fires an hour late. The hidden page's own
// timers don't (security review 2026-12-23, third round). The fake alarms here never fire, as that clock would have it.
const MIN = 60_000;
let fired: TimerFired[] = [];
let created = 0;

/** Chrome's offscreen document, with the page's real timer code in it. */
function fakeOffscreen(onFire: (m: TimerFired) => void = () => {}) {
  const page = offscreenTimers((m) => {
    fired.push(m);
    onFire(m);
  });
  let open = false;
  const b = browser as unknown as { offscreen?: object; runtime: Record<string, unknown> };
  b.offscreen = {
    createDocument: async () => {
      await Promise.resolve();
      if (open) throw new Error("Only a single offscreen document may be created.");
      open = true;
      created++;
    },
  };
  b.runtime.getContexts = async () => (open ? [{}] : []);
  b.runtime.sendMessage = async (m: unknown) => {
    page(m);
    return true;
  };
}

beforeEach(() => {
  fired = [];
  created = 0;
  installFastArgon2();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  delete (browser as unknown as { offscreen?: object }).offscreen;
  vi.restoreAllMocks();
});

/** Lets queued storage and message work finish (not on the fake timers). */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe("timers that don't follow the clock", () => {
  it("fires once, for the newest time set, and not after a clear", async () => {
    const out: TimerFired[] = [];
    const page = offscreenTimers((m) => out.push(m));
    page({ type: "set-timer", name: "a", mark: 1, delayMs: 1000 });
    page({ type: "set-timer", name: "a", mark: 2, delayMs: 5000 });
    page({ type: "set-timer", name: "b", mark: 3, delayMs: 2000 });
    page({ type: "clear-timer", name: "b" });
    // The background started again and asks for the same moment, by a clock that is wrong now: the first count stands.
    page({ type: "set-timer", name: "a", mark: 2, delayMs: 3_600_000 });
    vi.advanceTimersByTime(4999);
    expect(out).toEqual([]);
    vi.advanceTimersByTime(4_000_000);
    expect(out).toEqual([{ type: "timer-fired", name: "a", mark: 2 }]);
  });

  it("two at once make one hidden page", async () => {
    fakeOffscreen();
    setTimer("a", 1, 10);
    setTimer("b", 2, 10);
    await settle();
    vi.advanceTimersByTime(10);
    expect(fired.map((m) => m.name)).toEqual(["a", "b"]);
    expect(created).toBe(1);
  });

  it("only this extension's hidden page is believed", () => {
    const m = { type: "timer-fired", name: "auto-lock", mark: 1 };
    const url = "chrome-extension://x/offscreen.html";
    expect(isTimerFired(m, { id: browser.runtime.id, url }, url)).toBe(true);
    expect(isTimerFired(m, { id: browser.runtime.id, url: "https://evil.example/" }, url)).toBe(false);
    expect(isTimerFired(m, { id: "other", url }, url)).toBe(false);
    expect(isTimerFired({ type: "state" }, { id: browser.runtime.id, url }, url)).toBe(false);
  });

  it("the vault locks on time although the clock was set back", async () => {
    const server = await fakeServer();
    const clock = { t: 1_000_000_000 };
    const s = new ExtensionSession({ storage: new IdbStorage(`timers-${Math.random()}`), fetch: server.fetch, now: () => clock.t });
    await s.ready;
    fakeOffscreen((m) => void handleTimer(s, m));
    await s.signIn("a@example.com", server.password);
    await settle();
    clock.t += 10 * MIN;
    vi.advanceTimersByTime(10 * MIN);
    await s.touch();
    await settle();
    clock.t -= 20_000; // too small to count as set back
    vi.advanceTimersByTime(14 * MIN);
    await settle();
    expect(s.state().phase).toBe("unlocked");
    vi.advanceTimersByTime(MIN);
    await settle();
    await vi.waitFor(() => expect(s.state().phase).toBe("locked"));
  });

  it("a copied password goes after 30 s although the clock was set back", async () => {
    const server = await fakeServer();
    const s = new ExtensionSession({ storage: new IdbStorage(`timers-${Math.random()}`), fetch: server.fetch });
    await s.ready;
    const clear = vi.fn(async () => undefined);
    fakeOffscreen((m) => void handleTimer(s, m, clear));
    await scheduleClipboardClear();
    await settle();
    const back = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60 * MIN);
    vi.advanceTimersByTime(30_000);
    await settle();
    back.mockRestore();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(await browser.alarms.get("clipboard")).toBeUndefined();
  });
});
