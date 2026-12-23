import { browser } from "wxt/browser";
import { handleAlarm, handleTimer } from "../src/alarms";
import { watchChanges } from "../src/changes";
import { handle } from "../src/handlers";
import { isRequest } from "../src/messages";
import { ExtensionSession, rotateSignKeyFromEnv } from "../src/session";
import { lockSessionStorage } from "../src/storage/access-level";
import { IdbStorage } from "../src/storage/idb";
import { isTimerFired } from "../src/timers";

export default defineBackground(() => {
  lockSessionStorage();
  const session = new ExtensionSession({
    storage: new IdbStorage(),
    rotateSignKey: rotateSignKeyFromEnv(import.meta.env.WXT_ROTATE_SIGN_KEY),
  });
  // Registered synchronously at start: a background woken by an alarm must see its listener.
  browser.alarms.onAlarm.addListener((alarm) => {
    void session.ready.then(() => handleAlarm(session, alarm)).catch((e) => console.warn("Alarm failed", alarm.name, e));
  });
  watchChanges(session);
  // Answers with sendResponse (a returned promise only works in Firefox).
  browser.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (isTimerFired(message, sender)) {
      void session.ready.then(() => handleTimer(session, message)).catch((e) => console.warn("Timer failed", message.name, e));
      return undefined;
    }
    if (!isRequest(message)) return undefined;
    void handle(session, message, sender).then(sendResponse);
    return true;
  });
});
