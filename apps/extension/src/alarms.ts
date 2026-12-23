import { browser } from "wxt/browser";
import type { ExtensionSession } from "./session";
import { AUTO_LOCK_ALARM, CLIPBOARD_ALARM, SYNC_ALARM } from "./alarm-names";
import { clearClipboard, clipboardClearLate } from "./clipboard";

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
      // Every minute: a clock set back is noticed here (lockDue, and the clipboard's alarm).
      await session.lockIfExpired();
      if (await clipboardClearLate()) {
        await browser.alarms.clear(CLIPBOARD_ALARM);
        await clear();
      }
      session.syncNow();
      break;
    case CLIPBOARD_ALARM:
      await clear();
      break;
  }
}
