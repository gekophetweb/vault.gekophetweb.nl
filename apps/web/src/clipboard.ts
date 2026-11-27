export const CLIPBOARD_CLEAR_MS = 30_000;

type ClipboardLike = Pick<Clipboard, "writeText" | "readText">;

/**
 * Copies `text`, then after 30 s clears the clipboard, but only if it still holds what we wrote
 * (the user may have copied something else since). When the browser won't let us read the
 * clipboard we can't tell, so we clear it anyway: a stale secret is worse than a lost copy.
 */
export async function copyWithAutoClear(
  text: string,
  clipboard: ClipboardLike | undefined = globalThis.navigator?.clipboard,
  delayMs = CLIPBOARD_CLEAR_MS,
): Promise<void> {
  if (!clipboard) throw new Error("Clipboard is not available");
  await clipboard.writeText(text);
  setTimeout(() => {
    void (async () => {
      let current: string | null = null;
      try {
        current = await clipboard.readText();
      } catch {
        current = null;
      }
      if (current === null || current === text) {
        await clipboard.writeText("").catch(() => {});
      }
    })();
  }, delayMs);
}
