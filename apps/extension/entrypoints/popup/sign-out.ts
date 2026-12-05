import { send } from "../../src/messages";

/**
 * Signs out, but first asks when changes have not synced yet: signing out removes this browser's
 * copy together with its waiting writes. A "no" keeps the user signed in.
 */
export async function confirmedSignOut(): Promise<void> {
  const pending = await send<number>({ type: "pendingCount" });
  if (typeof pending === "number" && pending > 0) {
    const what = pending === 1 ? "1 change has" : `${pending} changes have`;
    if (!window.confirm(`${what} not synced yet and will be lost if you sign out. Sign out anyway?`)) return;
  }
  await send({ type: "signOut" });
}
