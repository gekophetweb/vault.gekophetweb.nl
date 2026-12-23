import { browser } from "wxt/browser";
import { CLIPBOARD_ALARM } from "./alarm-names";

export const CLIPBOARD_CLEAR_MS = 30_000;
export const CLEAR_CLIPBOARD_MESSAGE = "clear-clipboard";
const OFFSCREEN_URL = "offscreen.html";

/** Arms the 30 s clipboard clear. A new copy replaces the alarm, so the last copy gets its full 30 s. */
export async function scheduleClipboardClear(): Promise<void> {
  await browser.alarms.create(CLIPBOARD_ALARM, { when: Date.now() + CLIPBOARD_CLEAR_MS });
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
  if (!browser.offscreen?.createDocument) {
    await navigator.clipboard.writeText("");
    return;
  }
  const existing = await browser.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  if (existing.length === 0) {
    await browser.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ["CLIPBOARD"],
      justification: "Clear copied passwords from the clipboard after 30 seconds",
    });
  }
  const cleared: unknown = await browser.runtime.sendMessage({ type: CLEAR_CLIPBOARD_MESSAGE });
  if (cleared === false) throw new Error("Could not clear the clipboard");
}
