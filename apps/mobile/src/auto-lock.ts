import type { AutoLockChoice } from "./platform/settings";

const MINUTE_MS = 60_000;

/**
 * The auto-lock clock (spec §8.1). It only measures time: the session decides about locking.
 *
 * - Background: the clock starts when the app goes to the background and is checked when it returns.
 *   "immediately" is due on any return; "never" is never due.
 * - Foreground: due after the same number of minutes without a touch ("immediately" and "never" have
 *   no foreground limit).
 * - Holds: while the app itself has a system picker or permission dialog open, going to the background
 *   does not start the clock. Holds nest.
 * - A `now()` earlier than a stored mark (the clock moved back) counts as due.
 */
export class AutoLock {
  private readonly now: () => number;
  private choice: AutoLockChoice;
  /** Whether the app is in the background (a hold may keep the clock from running meanwhile). */
  private inBackground = false;
  /** When the background clock started; null in the foreground or while a hold keeps it stopped. */
  private backgroundAt: number | null = null;
  /** The background period that just ended was long enough: still due after `foreground()`. */
  private expired = false;
  private lastTouch: number;
  private holds = 0;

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
    this.backgroundAt = this.holds > 0 ? null : this.now();
  }

  foreground(): void {
    // A second "active" while already in front changes nothing (it must not extend the idle clock).
    if (!this.inBackground) return;
    if (this.backgroundAt !== null && this.elapsedDue(this.backgroundAt)) this.expired = true;
    this.inBackground = false;
    this.backgroundAt = null;
    this.lastTouch = this.now();
  }

  /** A system picker or permission dialog is open. Returns the release; releasing twice does nothing. */
  hold(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      // Released while still in the background: the clock starts now.
      if (this.holds === 0 && this.inBackground && this.backgroundAt === null) this.backgroundAt = this.now();
    };
  }

  /** Forgets what made the lock due (after the lock happened or a new unlock). */
  reset(): void {
    this.expired = false;
    this.backgroundAt = this.inBackground && this.holds === 0 ? this.now() : null;
    this.lastTouch = this.now();
  }

  /** Should lock now. */
  due(): boolean {
    if (this.expired) return true;
    if (this.backgroundAt !== null) return this.elapsedDue(this.backgroundAt);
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
