import * as Clipboard from "expo-clipboard";
import { ClipboardGuard } from "./clipboard";

/**
 * The phone's clipboard for the guard. A sensitive copy sets `ClipDescription.EXTRA_IS_SENSITIVE` (Android 13+;
 * the same flag by its string name on older versions): the clipboard preview then does not show the text.
 */
export function createClipboardGuard(now: () => number = () => Date.now()): ClipboardGuard {
  return new ClipboardGuard({
    set: async (text, sensitive) => {
      await Clipboard.setStringAsync(text, { android: { isSensitive: sensitive } });
    },
    get: () => Clipboard.getStringAsync(),
    now,
  });
}
