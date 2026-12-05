import { browser } from "wxt/browser";
import { CLIPBOARD_ALARM } from "./alarm-names";

export const CLIPBOARD_CLEAR_MS = 30_000;
export const CLEAR_CLIPBOARD_MESSAGE = "clear-clipboard";
const OFFSCREEN_URL = "offscreen.html";

/** Arms the 30 s clipboard clear. A new copy replaces the alarm, so the last copy gets its full 30 s. */
export async function scheduleClipboardClear(): Promise<void> {
  await browser.alarms.create(CLIPBOARD_ALARM, { when: Date.now() + CLIPBOARD_CLEAR_MS });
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
