import { describe, expect, it } from "vitest";
import { AutoLock, HOLD_CAP_MS, HOLD_RELEASE_GRACE_MS } from "./auto-lock";

const MIN = 60_000;

function make(choice: ConstructorParameters<typeof AutoLock>[0]["choice"]) {
  const clock = { t: 1_000_000 };
  const lock = new AutoLock({ now: () => clock.t, choice });
  return { clock, lock };
}

describe("AutoLock", () => {
  it("locks after the chosen minutes in the background", () => {
    const { clock, lock } = make(5);
    lock.background();
    clock.t += 5 * MIN - 1;
    lock.foreground();
    expect(lock.due()).toBe(false);

    lock.background();
    clock.t += 5 * MIN;
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("immediately locks on any return from the background", () => {
    const { clock, lock } = make("immediately");
    lock.background();
    clock.t += 1;
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("immediately does not lock in the foreground", () => {
    const { clock, lock } = make("immediately");
    lock.touch();
    clock.t += 10 * MIN;
    expect(lock.due()).toBe(false);
    expect(lock.msUntilDue()).toBeNull();
  });

  it("never does not lock on time", () => {
    const { clock, lock } = make("never");
    lock.background();
    clock.t += 10 * 24 * 60 * MIN;
    lock.foreground();
    expect(lock.due()).toBe(false);
    expect(lock.msUntilDue()).toBeNull();
  });

  it("a hold pauses the background clock", () => {
    const { clock, lock } = make("immediately");
    const release = lock.hold();
    lock.background();
    clock.t += 5;
    lock.foreground();
    release();
    expect(lock.due()).toBe(false);
  });

  it("after release the next background counts again", () => {
    const { clock, lock } = make("immediately");
    lock.hold()();
    lock.background();
    clock.t += 5;
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("releasing twice is harmless and overlapping holds nest", () => {
    const { clock, lock } = make("immediately");
    const a = lock.hold();
    const b = lock.hold();
    a();
    a();
    lock.background();
    clock.t += 5;
    lock.foreground();
    expect(lock.due()).toBe(false); // b still holds
    b();
    lock.background();
    clock.t += 5;
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("locks in the foreground after the same time without a touch", () => {
    const { clock, lock } = make(1);
    lock.touch();
    expect(lock.msUntilDue()).toBe(60_000);
    clock.t += 59_999;
    expect(lock.due()).toBe(false);
    expect(lock.msUntilDue()).toBe(1);
    lock.touch();
    clock.t += 59_999;
    expect(lock.due()).toBe(false);
    clock.t += 1;
    expect(lock.due()).toBe(true);
    expect(lock.msUntilDue()).toBe(0);
  });

  it("clock moved back locks", () => {
    const { clock, lock } = make(5);
    lock.background();
    clock.t -= 60 * MIN;
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("a new choice applies to the clock already running", () => {
    const { clock, lock } = make(60);
    lock.background();
    clock.t += 2 * MIN;
    lock.setChoice(1);
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("a second foreground does not extend the inactivity lock", () => {
    const { clock, lock } = make(1);
    lock.touch();
    clock.t += 50_000;
    lock.foreground();
    clock.t += 10_000;
    expect(lock.due()).toBe(true);
  });

  it("a hold released while still in the background starts the clock then", () => {
    const { clock, lock } = make(5);
    const release = lock.hold();
    lock.background();
    clock.t += 10 * MIN;
    release();
    clock.t += 5 * MIN - 1;
    lock.foreground();
    expect(lock.due()).toBe(false);

    const again = lock.hold();
    lock.background();
    again();
    clock.t += 5 * MIN;
    lock.foreground();
    expect(lock.due()).toBe(true);
  });

  it("reset forgets an expired lock", () => {
    const { clock, lock } = make("immediately");
    lock.background();
    clock.t += 1;
    lock.foreground();
    lock.reset();
    expect(lock.due()).toBe(false);
  });

  describe("holds for the app's own system UI (picker, permission dialog)", () => {
    it("immediately: active, then release, is covered by the hold", () => {
      const { clock, lock } = make("immediately");
      const release = lock.hold();
      lock.background();
      clock.t += 20_000;
      lock.foreground();
      release();
      expect(lock.due()).toBe(false);
    });

    it("immediately: release in the background, then active within the grace, is covered by the hold", () => {
      // Android delivers the picker or permission result (onActivityResult) before onResume.
      const { clock, lock } = make("immediately");
      const release = lock.hold();
      lock.background();
      clock.t += 20_000;
      release();
      clock.t += HOLD_RELEASE_GRACE_MS;
      lock.foreground();
      expect(lock.due()).toBe(false);
    });

    it("immediately: release in the background, then active after the grace, locks", () => {
      const { clock, lock } = make("immediately");
      const release = lock.hold();
      lock.background();
      release();
      clock.t += HOLD_RELEASE_GRACE_MS + 1;
      lock.foreground();
      expect(lock.due()).toBe(true);
    });

    it("the grace covers only the return that follows: the next trip to the background counts", () => {
      const { clock, lock } = make("immediately");
      const release = lock.hold();
      lock.background();
      release();
      lock.foreground();
      expect(lock.due()).toBe(false);
      lock.background();
      clock.t += 1;
      lock.foreground();
      expect(lock.due()).toBe(true);
    });

    it("a release in the background and then a clock moved back still locks", () => {
      const { clock, lock } = make(5);
      const release = lock.hold();
      lock.background();
      release();
      clock.t -= 60 * MIN;
      lock.foreground();
      expect(lock.due()).toBe(true);
    });

    it("immediately: a hold still held past the cap locks on return (active, then release)", () => {
      const { clock, lock } = make("immediately");
      const release = lock.hold();
      lock.background();
      clock.t += HOLD_CAP_MS - 1;
      lock.foreground();
      expect(lock.due()).toBe(false);
      lock.reset();

      lock.background();
      clock.t += 2;
      lock.foreground();
      release();
      expect(lock.due()).toBe(true);
    });

    it("immediately: a hold released past the cap locks, even within the grace", () => {
      const { clock, lock } = make("immediately");
      const release = lock.hold();
      lock.background();
      clock.t += HOLD_CAP_MS + 1;
      release();
      lock.foreground();
      expect(lock.due()).toBe(true);
    });

    it("minutes: the time beyond the cap counts as background time", () => {
      const { clock, lock } = make(5);
      const release = lock.hold();
      lock.background();
      clock.t += HOLD_CAP_MS + 5 * MIN - 1;
      lock.foreground();
      expect(lock.due()).toBe(false);
      release();

      const again = lock.hold();
      lock.background();
      clock.t += HOLD_CAP_MS + 5 * MIN;
      lock.foreground();
      again();
      expect(lock.due()).toBe(true);
    });

    it("minutes: a hold released past the cap counts from the cap, not from the release", () => {
      const { clock, lock } = make(5);
      const release = lock.hold();
      lock.background();
      clock.t += HOLD_CAP_MS + 4 * MIN;
      release();
      clock.t += MIN;
      lock.foreground();
      expect(lock.due()).toBe(true);
    });

    it("the cap counts from when the hold began, but never before the app left", () => {
      const { clock, lock } = make(5);
      const release = lock.hold();
      clock.t += HOLD_CAP_MS + 60 * MIN; // in front all along (a dialog that does not pause the app)
      lock.touch();
      lock.background();
      clock.t += 5 * MIN - 1;
      lock.foreground();
      release();
      expect(lock.due()).toBe(false);
    });
  });
});
