import type { ExtensionSession } from "./session";
import { AUTO_LOCK_ALARM, CLIPBOARD_ALARM, SYNC_ALARM } from "./alarm-names";
import { clearClipboard } from "./clipboard";

export { CLIPBOARD_CLEAR_MS, clearClipboard, scheduleClipboardClear } from "./clipboard";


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
      // Every minute: a clock set back is noticed here (lockDue).
      await session.lockIfExpired();
      session.syncNow();
      break;
    case CLIPBOARD_ALARM:
      await clear();
      break;
  }
}
