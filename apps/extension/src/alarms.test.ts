import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { handleAlarm, scheduleClipboardClear, CLIPBOARD_CLEAR_MS } from "./alarms";
import { newItemPayload } from "@vault/core";
import { handle } from "./handlers";
import type { Request } from "./messages";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { local, session } from "./storage/stores";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

let dbCounter = 0;
const freshStorage = () => new IdbStorage(`ext-alarms-test-${++dbCounter}`);
type Server = Awaited<ReturnType<typeof fakeServer>>;
const EMAIL = "a@example.com";
const MIN = 60_000;

const alarm = (name: string) => browser.alarms.get(name);

function setup(server: Server, clock: { t: number }, storage = freshStorage()) {
  return new ExtensionSession({ storage, fetch: server.fetch, now: () => clock.t, deviceName: "Chrome extension" });
}

async function signedIn(server: Server, clock: { t: number }, storage = freshStorage()) {
  const s = setup(server, clock, storage);
  await s.ready;
  await s.signIn(EMAIL, server.password);
  await s.account()!.personal.idle();
  return s;
}

describe("auto-lock, sync and clipboard alarms", () => {
  let clock: { t: number };
  beforeEach(() => {
    installFastArgon2();
    clock = { t: 1_000_000 };
  });

  it("locks when the deadline passed while the background was stopped", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    await signedIn(server, clock, storage);
    expect(await session.getLockDeadline()).toBe(clock.t + 15 * MIN);
    clock.t += 16 * MIN;
    const s2 = setup(server, clock, storage);
    await s2.ready;
    expect(s2.state()).toMatchObject({ phase: "locked", userId: USER_ID });
    expect(s2.account()).toBeNull();
    expect(await session.getUnlocked()).toBeNull();
    expect(await session.getLockDeadline()).toBeNull();
  });

  it("keeps the deadline and the alarm when the background restarts in time", async () => {
    const server = await fakeServer();
    const storage = freshStorage();
    await signedIn(server, clock, storage);
    const deadline = clock.t + 15 * MIN;
    await browser.alarms.clearAll();
    clock.t += 5 * MIN;
    const s2 = setup(server, clock, storage);
    await s2.ready;
    expect(s2.state().phase).toBe("unlocked");
    expect(await session.getLockDeadline()).toBe(deadline);
    expect((await alarm("auto-lock"))?.scheduledTime).toBe(deadline);
    expect(await alarm("sync")).toBeDefined();
  });

  it("a clock set back locks: the stored deadline would be further away than the time chosen (security review 2026-12-23)", async () => {
    const server = await fakeServer();
    // Seen by the minute alarm, by use of the popup, and by a background that starts again.
    for (const seen of ["alarm", "use", "restart"] as const) {
      clock.t = 1_000_000_000;
      const storage = freshStorage();
      const s = await signedIn(server, clock, storage);
      clock.t += 5 * MIN;
      await handleAlarm(s, { name: "sync" });
      expect(s.state().phase).toBe("unlocked");
      // A small correction, as computers make all the time, changes nothing.
      clock.t -= 2_000;
      await handleAlarm(s, { name: "sync" });
      expect(s.state().phase).toBe("unlocked");
      clock.t -= 3 * MIN;
      let now = s;
      if (seen === "alarm") await handleAlarm(s, { name: "sync" });
      else if (seen === "use") await s.touch();
      else {
        now = setup(server, clock, storage);
        await now.ready;
      }
      expect({ seen, phase: now.state().phase }).toEqual({ seen, phase: "locked" });
      expect(await session.getUnlocked()).toBeNull();
      await browser.storage.session.clear();
      await browser.storage.local.clear();
    }
  });

  it("with auto-lock off, a clock set back locks nothing", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    await s.setAutoLockMinutes(0);
    clock.t -= 60 * MIN;
    await handleAlarm(s, { name: "sync" });
    expect(s.state().phase).toBe("unlocked");
  });

  it("auto-lock alarm locks at the deadline, not before", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    expect((await alarm("auto-lock"))?.scheduledTime).toBe(clock.t + 15 * MIN);
    clock.t += 14 * MIN;
    await handleAlarm(s, { name: "auto-lock" });
    expect(s.state().phase).toBe("unlocked");
    clock.t += MIN;
    await handleAlarm(s, { name: "auto-lock" });
    expect(s.state().phase).toBe("locked");
    expect(await session.getUnlocked()).toBeNull();
  });

  it.each(["state", "items", "item", "folders", "pendingCount"] as const)(
    "after the computer slept past the deadline, a '%s' request locks first, whatever the alarm does (security review 2026-12-23)",
    async (type) => {
      const server = await fakeServer();
      const s = await signedIn(server, clock);
      await s.account()!.personal.saveItem(null, newItemPayload({ name: "Bank", password: "secret-pw" }), null);
      const ask = () => handle(s, { type, query: "", tabUrl: null, vault: "personal" } as unknown as Request, { id: browser.runtime.id });
      const deadline = await session.getLockDeadline();
      clock.t += MIN;
      await ask();
      expect(s.state().phase).toBe("unlocked");
      expect(await session.getLockDeadline()).toBe(deadline); // looking isn't activity
      clock.t += 10 * 60 * MIN;
      const res = await ask();
      expect(s.state().phase).toBe("locked");
      expect(JSON.stringify(res)).not.toContain("secret-pw");
      expect(JSON.stringify(res)).not.toContain("Bank");
    },
  );

  it("never (0) sets no alarm and no deadline", async () => {
    const server = await fakeServer();
    await local.setAutoLockMinutes(0);
    const s = await signedIn(server, clock);
    expect(await alarm("auto-lock")).toBeUndefined();
    expect(await session.getLockDeadline()).toBeNull();
    clock.t += 1000 * MIN;
    await handleAlarm(s, { name: "auto-lock" });
    expect(s.state().phase).toBe("unlocked");
  });

  it("touch moves the deadline and the alarm", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    clock.t += 10 * MIN;
    await s.touch();
    const deadline = clock.t + 15 * MIN;
    expect(await session.getLockDeadline()).toBe(deadline);
    expect((await alarm("auto-lock"))?.scheduledTime).toBe(deadline);
    // The old deadline passing no longer locks.
    clock.t += 6 * MIN;
    await handleAlarm(s, { name: "auto-lock" });
    expect(s.state().phase).toBe("unlocked");
  });

  it("touch racing a lock leaves no alarm or deadline behind", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    await Promise.all([s.touch(), s.lock()]);
    expect(s.state().phase).toBe("locked");
    expect(await alarm("auto-lock")).toBeUndefined();
    expect(await session.getLockDeadline()).toBeNull();
    const s2 = await signedIn(server, clock);
    await Promise.all([s2.lock(), s2.touch(), s2.touch()]);
    expect(await alarm("auto-lock")).toBeUndefined();
    expect(await session.getLockDeadline()).toBeNull();
  });

  it("touch does not extend an expired deadline: it locks", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    clock.t += 16 * MIN;
    await s.touch();
    expect(s.state().phase).toBe("locked");
    expect(await session.getLockDeadline()).toBeNull();
    expect(await alarm("auto-lock")).toBeUndefined();
  });

  it("unlock overwrites a stale expired deadline instead of deadlocking on it", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    await s.lock();
    await session.setLockDeadline(clock.t - MIN); // left behind by a worker that died mid-lock
    const guard = new Promise<never>((_, rej) => setTimeout(() => rej(new Error("unlock deadlocked")), 3000));
    await Promise.race([s.unlock(server.password), guard]);
    expect(s.state().phase).toBe("unlocked");
    expect(await session.getLockDeadline()).toBe(clock.t + 15 * MIN);
    expect((await alarm("auto-lock"))?.scheduledTime).toBe(clock.t + 15 * MIN);
  });

  it("touch does nothing while locked", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    await s.lock();
    await s.touch();
    expect(await alarm("auto-lock")).toBeUndefined();
    expect(await session.getLockDeadline()).toBeNull();
  });

  it("setAutoLockMinutes stores the choice and moves the deadline", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    await s.setAutoLockMinutes(5);
    expect(await local.getAutoLockMinutes()).toBe(5);
    expect(await session.getLockDeadline()).toBe(clock.t + 5 * MIN);
    await s.setAutoLockMinutes(0);
    expect(await alarm("auto-lock")).toBeUndefined();
    expect(await session.getLockDeadline()).toBeNull();
    await expect(s.setAutoLockMinutes(7)).rejects.toMatchObject({ code: "invalid_auto_lock" });
  });

  it("the sync alarm exists only while unlocked", async () => {
    const server = await fakeServer();
    const s = setup(server, clock);
    await s.ready;
    expect(await alarm("sync")).toBeUndefined();
    await s.signIn(EMAIL, server.password);
    expect((await alarm("sync"))?.periodInMinutes).toBe(1);
    await s.lock();
    expect(await alarm("sync")).toBeUndefined();
    expect(await alarm("auto-lock")).toBeUndefined();
    await s.unlock(server.password);
    expect(await alarm("sync")).toBeDefined();
    expect(await alarm("auto-lock")).toBeDefined();
    await s.signOut();
    expect(await alarm("sync")).toBeUndefined();
    expect(await alarm("auto-lock")).toBeUndefined();
    expect(await session.getLockDeadline()).toBeNull();
  });

  it("the sync alarm syncs, and does nothing while locked", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    const spy = vi.spyOn(s, "syncNow");
    await handleAlarm(s, { name: "sync" });
    expect(spy).toHaveBeenCalledTimes(1);
    await s.lock();
    await handleAlarm(s, { name: "sync" });
    expect(s.account()).toBeNull();
  });

  it("syncSoon debounces to one sync 1 000 ms after the last call", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(s, "syncNow").mockImplementation(() => undefined);
      s.syncSoon();
      vi.advanceTimersByTime(600);
      s.syncSoon();
      vi.advanceTimersByTime(999);
      expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the clipboard alarm calls clearClipboard", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    const clear = vi.fn(async () => undefined);
    await scheduleClipboardClear();
    const a = await alarm("clipboard");
    expect(a).toBeDefined();
    expect(a!.scheduledTime - Date.now()).toBeGreaterThan(CLIPBOARD_CLEAR_MS - 2000);
    expect(a!.scheduledTime - Date.now()).toBeLessThanOrEqual(CLIPBOARD_CLEAR_MS);
    await handleAlarm(s, { name: "clipboard" }, clear);
    expect(clear).toHaveBeenCalledTimes(1);
    await handleAlarm(s, { name: "other" }, clear);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("a clock set back doesn't keep a password on the clipboard: the next sync alarm clears it (security review 2026-12-23)", async () => {
    const server = await fakeServer();
    const s = await signedIn(server, clock);
    await s.setAutoLockMinutes(0);
    vi.spyOn(s, "syncNow").mockImplementation(() => undefined);
    const clear = vi.fn(async () => undefined);
    await scheduleClipboardClear();
    await handleAlarm(s, { name: "sync" }, clear);
    expect(clear).not.toHaveBeenCalled();
    const back = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 60 * MIN);
    try {
      await handleAlarm(s, { name: "sync" }, clear);
    } finally {
      back.mockRestore();
    }
    expect(clear).toHaveBeenCalledTimes(1);
    expect(await alarm("clipboard")).toBeUndefined();
  });
});
