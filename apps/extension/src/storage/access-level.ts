import { browser } from "wxt/browser";

/**
 * The account key lives in storage.session: only extension pages may read it, never a content script (should one ever
 * be added). Chrome's default today, set explicitly so it stays that way. Browsers without the call keep their default.
 */
export function lockSessionStorage(area: { setAccessLevel?: (o: { accessLevel: "TRUSTED_CONTEXTS" }) => Promise<void> } = browser.storage.session as never): void {
  void area.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch((e: unknown) => console.warn("setAccessLevel failed", e));
}
