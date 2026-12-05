import { browser } from "wxt/browser";
import { handleAlarm } from "../src/alarms";
import { ExtensionSession } from "../src/session";
import { IdbStorage } from "../src/storage/idb";

// Message handlers and the sync status are added in later tasks.
export default defineBackground(() => {
  const session = new ExtensionSession({ storage: new IdbStorage() });
  // Registered synchronously at start: a background woken by an alarm must see its listener.
  browser.alarms.onAlarm.addListener((alarm) => {
    void session.ready.then(() => handleAlarm(session, alarm)).catch((e) => console.warn("Alarm failed", alarm.name, e));
  });
});
