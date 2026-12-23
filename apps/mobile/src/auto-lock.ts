import type { AutoLockChoice } from "./platform/settings";

const MINUTE_MS = 60_000;
/** A hold released in the background still covers it if "active" follows this soon (Android delivers the result first). */
export const HOLD_RELEASE_GRACE_MS = 3_000;
/** A hold covers at most this long: time beyond it counts as background time, so a forgotten picker still locks. */
export const HOLD_CAP_MS = 10 * MINUTE_MS;

/**
 * The auto-lock clock (spec §8.1). It only measures time: the session decides about locking.
 *
 * - Background: the clock starts when the app goes to the background and is checked when it returns.
 *   "immediately" is due on any return; "never" is never due.
 * - Foreground: due after the same number of minutes without a touch ("immediately" and "never" have
 *   no foreground limit).
 * - Holds: while the app itself has a system picker or permission dialog open, going to the background
 *   does not start the clock. Holds nest. Android may deliver the result (and so the release) before
 *   "active": a release in the background followed by "active" within `HOLD_RELEASE_GRACE_MS` counts as
 *   covered. A hold covers at most `HOLD_CAP_MS` from when it began; background time beyond that counts.
 * - `now` is the phone's time since boot (SessionDeps.uptime), which can't be set. Should it be earlier than a stored
 *   mark all the same, that counts as due.
 */
export class AutoLock {
  private readonly now: () => number;
  private choice: AutoLockChoice;
  /** Whether the app is in the background (a hold may keep the clock from running meanwhile). */
  private inBackground = false;
  /** When the app went to the background; null in the foreground. */
  private backgroundSince: number | null = null;
  /** When the background clock started; null in the foreground or while a hold keeps it stopped. */
  private backgroundAt: number | null = null;
  /** The background period that just ended was long enough: still due after `foreground()`. */
  private expired = false;
  private lastTouch: number;
  private holds = 0;
  /** When the outermost hold began; null without holds. */
  private holdSince: number | null = null;
  /** When the last hold was released in the background, within its cap (the grace runs from here). */
  private releasedAt: number | null = null;

  constructor(opts: { now: () => number; choice: AutoLockChoice }) {
    this.now = opts.now;
    this.choice = opts.choice;
    this.lastTouch = this.now();
  }

  setChoice(c: AutoLockChoice): void {
    this.choice = c;
  }

  /** User activity in the foreground. */
  touch(): void {
    this.lastTouch = this.now();
  }

  background(): void {
    this.inBackground = true;
    this.backgroundSince = this.now();
    this.backgroundAt = this.holds > 0 ? null : this.now();
    this.releasedAt = null;
  }

  foreground(): void {
    // A second "active" while already in front changes nothing (it must not extend the idle clock).
    if (!this.inBackground) return;
    const now = this.now();
    const graced = this.releasedAt !== null && now >= this.releasedAt && now - this.releasedAt <= HOLD_RELEASE_GRACE_MS;
    const mark = this.clockMark();
    if (!graced && mark !== null && this.elapsedDue(mark)) this.expired = true;
    this.inBackground = false;
    this.backgroundSince = null;
    this.backgroundAt = null;
    this.releasedAt = null;
    this.lastTouch = now;
  }

  /** A system picker or permission dialog is open. Returns the release; releasing twice does nothing. */
  hold(): () => void {
    if (this.holds === 0) this.holdSince = this.now();
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      if (this.holds > 0) return;
      const capEnd = (this.holdSince ?? this.now()) + HOLD_CAP_MS;
      this.holdSince = null;
      if (!this.inBackground || this.backgroundAt !== null) return;
      const now = this.now();
      if (now <= capEnd) {
        // Released while still in the background: the clock starts now (for "immediately", "active" within the
        // grace is still covered).
        this.backgroundAt = now;
        this.releasedAt = now;
      } else {
        // The hold ran past its cap: the time beyond it counts.
        this.backgroundAt = Math.max(this.backgroundSince ?? capEnd, capEnd);
      }
    };
  }

  /** Forgets what made the lock due (after the lock happened or a new unlock). */
  reset(): void {
    this.expired = false;
    this.backgroundAt = this.inBackground && this.holds === 0 ? this.now() : null;
    if (this.inBackground) this.backgroundSince = this.now();
    this.releasedAt = null;
    this.lastTouch = this.now();
  }

  /** Should lock now. */
  due(): boolean {
    if (this.expired) return true;
    const mark = this.clockMark();
    if (mark !== null) return this.elapsedDue(mark);
    return this.choice !== "immediately" && this.elapsedDue(this.lastTouch);
  }

  /** Milliseconds until the foreground inactivity lock; null when there is none (or never). */
  msUntilDue(): number | null {
    const limit = this.limitMs();
    if (limit === null) return null;
    const mark = this.backgroundAt ?? this.lastTouch;
    const elapsed = this.now() - mark;
    if (elapsed < 0) return 0;
    return Math.max(0, limit - elapsed);
  }

  /**
   * Where the background clock runs from, or null when it does not run: the background mark, or, while a hold
   * is past its cap, the cap's end (but not before the app left).
   */
  private clockMark(): number | null {
    if (this.backgroundAt !== null) return this.backgroundAt;
    if (!this.inBackground || this.holds === 0 || this.holdSince === null || this.backgroundSince === null) return null;
    const capEnd = this.holdSince + HOLD_CAP_MS;
    return this.now() > capEnd ? Math.max(this.backgroundSince, capEnd) : null;
  }

  /** Minutes in ms; 0 for "immediately" (background only); null for "never". */
  private limitMs(): number | null {
    if (this.choice === "never" || this.choice === "immediately") return null;
    return this.choice * MINUTE_MS;
  }

  private elapsedDue(mark: number): boolean {
    if (this.choice === "never") return false;
    const elapsed = this.now() - mark;
    if (elapsed < 0) return true;
    if (this.choice === "immediately") return true;
    return elapsed >= this.choice * MINUTE_MS;
  }
}
