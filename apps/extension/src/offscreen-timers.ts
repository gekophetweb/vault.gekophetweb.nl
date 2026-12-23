import { CLEAR_TIMER, SET_TIMER, TIMER_FIRED, type TimerFired } from "./timers";

/** The hidden page's side of timers.ts: takes its messages and calls `fire` when a timer runs out. */
export function offscreenTimers(fire: (m: TimerFired) => void): (message: unknown) => void {
  const running = new Map<string, { mark: number; timer: ReturnType<typeof setTimeout> }>();
  const stop = (name: string) => {
    clearTimeout(running.get(name)?.timer);
    running.delete(name);
  };
  return (message) => {
    const m = message as { type?: string; name?: string; mark?: number; delayMs?: number } | null;
    if (typeof m?.name !== "string") return;
    const { name, mark, delayMs } = m;
    if (m.type === CLEAR_TIMER) stop(name);
    if (m.type !== SET_TIMER || typeof mark !== "number" || typeof delayMs !== "number") return;
    // The same moment again, from a background that started again: what is left by the clock may be wrong by now.
    if (running.get(name)?.mark === mark) return;
    stop(name);
    const timer = setTimeout(() => {
      running.delete(name);
      fire({ type: TIMER_FIRED, name, mark });
    }, Math.max(0, delayMs));
    running.set(name, { mark, timer });
  };
}
