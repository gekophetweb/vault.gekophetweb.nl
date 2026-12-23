import { browser } from "wxt/browser";

/*
 * Timers that don't follow the computer's clock. Chrome's alarms do: set the clock back an hour and an alarm (each
 * one, so also the one that looks for a clock set back) fires an hour late, with the vault open and a copied password
 * on the clipboard all that time (security review 2026-12-23, third round). A service worker's own timers end with it
 * after 30 seconds, so Chrome's hidden page counts instead. The alarms stay as the fallback: they also cover a
 * computer that slept, or a hidden page that went away. Firefox has no hidden page and needs none: its alarms count
 * time gone by.
 */

const OFFSCREEN_URL = "offscreen.html";
export const SET_TIMER = "set-timer";
export const CLEAR_TIMER = "clear-timer";
export const TIMER_FIRED = "timer-fired";

/** `mark`: the moment (by the clock then) the timer stands for, so that the background knows which one fired. */
export type TimerFired = { type: typeof TIMER_FIRED; name: string; mark: number };

export const offscreenUrl = () => browser.runtime.getURL(`/${OFFSCREEN_URL}` as never);

/** A fired timer from this extension's own hidden page (`url`), not a message of a web page or another extension. */
export function isTimerFired(message: unknown, sender: { id?: string; url?: string }, url: string = offscreenUrl()): message is TimerFired {
  const m = message as Partial<TimerFired> | null;
  return m?.type === TIMER_FIRED && typeof m.name === "string" && typeof m.mark === "number" && sender.id === browser.runtime.id && sender.url === url;
}

export const hasOffscreen = (): boolean => {
  try {
    return !!browser.offscreen?.createDocument;
  } catch {
    return false;
  }
};

const offscreenOpen = async () => (await browser.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0;

let creating: Promise<void> | null = null;

/** Opens the hidden page when it isn't there. Chrome allows one, so callers at the same time share it. */
export async function ensureOffscreen(): Promise<void> {
  creating ??= (async () => {
    if (await offscreenOpen()) return;
    await browser.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["CLIPBOARD"],
      justification: "Clear copied passwords from the clipboard after 30 seconds, and lock the vault on time",
    });
  })().finally(() => {
    creating = null;
  });
  return creating;
}

// One after the other: a clear mustn't overtake the set before it.
let queue: Promise<void> = Promise.resolve();
const enqueue = (fn: () => Promise<unknown>) => {
  if (!hasOffscreen()) return;
  queue = queue.then(fn).then(
    () => undefined,
    () => console.warn("The hidden page's timer failed; the alarm stands"),
  );
};

/** (Re)starts a timer in the hidden page. Doesn't wait and never throws: the alarm is set too. */
export function setTimer(name: string, mark: number, delayMs: number): void {
  enqueue(async () => {
    await ensureOffscreen();
    await browser.runtime.sendMessage({ type: SET_TIMER, name, mark, delayMs });
  });
}

export function clearTimer(name: string): void {
  enqueue(async () => {
    if (await offscreenOpen()) await browser.runtime.sendMessage({ type: CLEAR_TIMER, name });
  });
}
