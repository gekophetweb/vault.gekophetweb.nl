import { browser } from "wxt/browser";
import type { ExtensionSession } from "./session";
import { AUTO_LOCK_ALARM, CLIPBOARD_ALARM, SYNC_ALARM } from "./alarm-names";
import { clearClipboard, clipboardClearLate } from "./clipboard";
import { clearTimer, type TimerFired } from "./timers";

export { CLIPBOARD_CLEAR_MS, clearClipboard, scheduleClipboardClear } from "./clipboard";


/** Runs what a timer of the hidden page stands for: the time is up, whatever the computer's clock says (timers.ts). */
export async function handleTimer(
  session: ExtensionSession,
  timer: Pick<TimerFired, "name" | "mark">,
  clear: () => Promise<void> = clearClipboard,
): Promise<void> {
  if (timer.name === AUTO_LOCK_ALARM) await session.lockAtDeadline(timer.mark);
  if (timer.name === CLIPBOARD_ALARM) {
    // Its alarm goes too: later it would wipe something the user copied since.
    await browser.alarms.clear(CLIPBOARD_ALARM);
    await clear();
  }
}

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
        clearTimer(CLIPBOARD_ALARM);
        await clear();
      }
      session.syncNow();
      break;
    case CLIPBOARD_ALARM:
      clearTimer(CLIPBOARD_ALARM);
      await clear();
      break;
  }
}
