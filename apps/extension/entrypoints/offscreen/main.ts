// Chrome/Edge only: a service worker cannot touch the clipboard, this hidden page does. It also keeps the timers that
// must not follow the computer's clock (src/timers.ts).
import { browser } from "wxt/browser";
import { CLEAR_CLIPBOARD_MESSAGE } from "../../src/clipboard";
import { offscreenTimers } from "../../src/offscreen-timers";

const timers = offscreenTimers((m) => {
  // Wakes the background when it was stopped.
  void browser.runtime.sendMessage(m).catch(() => undefined);
});

async function clear(): Promise<void> {
  try {
    await navigator.clipboard.writeText("");
  } catch {
    // No focus, so writeText rejects. The legacy copy replaces the clipboard with the selection; an
    // empty selection copies nothing, hence the single space.
    const box = document.createElement("textarea");
    box.value = " ";
    document.body.append(box);
    box.select();
    const ok = document.execCommand("copy");
    box.remove();
    // Never report success while the secret may still be on the clipboard.
    if (!ok) throw new Error("Could not clear the clipboard");
  }
}

// Chrome only treats `return true` plus sendResponse as an async reply (a returned Promise is ignored).
browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse: (r: boolean) => void) => {
  timers(message);
  if ((message as { type?: string } | null)?.type !== CLEAR_CLIPBOARD_MESSAGE) return undefined;
  clear().then(
    () => sendResponse(true),
    () => sendResponse(false),
  );
  return true;
});
