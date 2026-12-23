import { browser } from "wxt/browser";
import { CLIPBOARD_ALARM } from "./alarm-names";
import { clearTimer, ensureOffscreen, hasOffscreen, setTimer } from "./timers";

export const CLIPBOARD_CLEAR_MS = 30_000;
export const CLEAR_CLIPBOARD_MESSAGE = "clear-clipboard";

/** Arms the 30 s clipboard clear. A new copy replaces the alarm, so the last copy gets its full 30 s. */
export async function scheduleClipboardClear(): Promise<void> {
  const when = Date.now() + CLIPBOARD_CLEAR_MS;
  await browser.alarms.create(CLIPBOARD_ALARM, { when });
  setTimer(CLIPBOARD_ALARM, when, CLIPBOARD_CLEAR_MS);
}

/** True when the clear alarm is further away than it is ever set: the clock was set back since (security review 2026-12-23). */
export async function clipboardClearLate(): Promise<boolean> {
  const alarm = await browser.alarms.get(CLIPBOARD_ALARM);
  return alarm !== undefined && alarm.scheduledTime > Date.now() + CLIPBOARD_CLEAR_MS;
}

/**
 * At a lock or sign-out: a password copied less than 30 s ago (the clear alarm still pending) goes now, not
 * after the user walked away. Best effort.
 */
export async function clearClipboardIfPending(): Promise<void> {
  try {
    if (!(await browser.alarms.get(CLIPBOARD_ALARM))) return;
    await browser.alarms.clear(CLIPBOARD_ALARM);
    clearTimer(CLIPBOARD_ALARM);
    await clearClipboard();
  } catch {
    // No clipboard here: the alarm was the only other way, and it is gone either way.
  }
}

/**
 * Empties the clipboard from the background (the popup may be gone).
 * - Firefox: the event page has a DOM, `clipboardWrite` lets it write.
 * - Chrome/Edge: a service worker has no clipboard; an offscreen document (reason CLIPBOARD) does it.
 */
export async function clearClipboard(): Promise<void> {
  if (!hasOffscreen()) {
    await navigator.clipboard.writeText("");
    return;
  }
  await ensureOffscreen();
  const cleared: unknown = await browser.runtime.sendMessage({ type: CLEAR_CLIPBOARD_MESSAGE });
  if (cleared === false) throw new Error("Could not clear the clipboard");
}
