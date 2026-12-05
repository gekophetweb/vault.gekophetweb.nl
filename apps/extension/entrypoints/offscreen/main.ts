// Chrome/Edge only: a service worker cannot touch the clipboard, this hidden page does.
import { browser } from "wxt/browser";
import { CLEAR_CLIPBOARD_MESSAGE } from "../../src/clipboard";

async function clear(): Promise<void> {
  try {
    await navigator.clipboard.writeText("");
  } catch {
    // No focus: the legacy copy of a one-space selection replaces the clipboard content.
    const box = document.createElement("textarea");
    box.value = " ";
    document.body.append(box);
    box.select();
    document.execCommand("copy");
    box.remove();
  }
}

browser.runtime.onMessage.addListener((message: unknown) => {
  if ((message as { type?: string } | null)?.type !== CLEAR_CLIPBOARD_MESSAGE) return undefined;
  return clear().then(() => true);
});
