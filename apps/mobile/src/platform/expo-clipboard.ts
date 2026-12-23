import * as Clipboard from "expo-clipboard";
import { ClipboardGuard } from "./clipboard";
import { uptime } from "./uptime";

/**
 * The phone's clipboard for the guard. A sensitive copy sets `ClipDescription.EXTRA_IS_SENSITIVE` (Android 13+;
 * the same flag by its string name on older versions): the clipboard preview then does not show the text. The 30 s go by
 * the time since the phone started: a clock set back would keep a password longer (security review 2026-12-23).
 */
export function createClipboardGuard(now: () => number = uptime): ClipboardGuard {
  return new ClipboardGuard({
    set: async (text, sensitive) => {
      await Clipboard.setStringAsync(text, { android: { isSensitive: sensitive } });
    },
    get: () => Clipboard.getStringAsync(),
    now,
  });
}
