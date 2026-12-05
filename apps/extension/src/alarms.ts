import type { ExtensionSession } from "./session";
import { CLIPBOARD_ALARM, clearClipboard } from "./clipboard";

export { CLIPBOARD_CLEAR_MS, clearClipboard, scheduleClipboardClear } from "./clipboard";

export const AUTO_LOCK_ALARM = "auto-lock";
export const SYNC_ALARM = "sync";

/** Runs what an alarm stands for. `clear` is injectable for tests. */
export async function handleAlarm(
  session: ExtensionSession,
  alarm: { name: string },
  clear: () => Promise<void> = clearClipboard,
): Promise<void> {
  switch (alarm.name) {
    case AUTO_LOCK_ALARM:
      await session.lockIfExpired();
      break;
    case SYNC_ALARM:
      session.syncNow();
      break;
    case CLIPBOARD_ALARM:
      await clear();
      break;
  }
}
