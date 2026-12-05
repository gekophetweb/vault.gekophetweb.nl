import { browser } from "wxt/browser";
import type { ExtensionSession } from "./session";
import type { Broadcast } from "./messages";

const THROTTLE_MS = 100;

/** Tells an open popup to ask again; a missing popup (no receiver) is not an error. */
export function broadcastChanged(): void {
  try {
    void Promise.resolve(browser.runtime.sendMessage({ type: "changed" } satisfies Broadcast)).catch(() => undefined);
  } catch {
    // No receiver.
  }
}

/** Broadcasts "changed" (throttled) on session state, account and vault changes. */
export function watchChanges(session: ExtensionSession, notify: () => void = broadcastChanged): void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      notify();
    }, THROTTLE_MS);
  };
  let unsubs: (() => void)[] = [];
  // Vault subscriptions follow the account's team list; rewired outside the notify loop.
  const rewire = () => {
    for (const u of unsubs) u();
    unsubs = [];
    const account = session.account();
    if (!account) return;
    const vaults = [account.personal, ...account.teams().map((t) => t.vault)];
    unsubs = [
      account.subscribe(() => {
        fire();
        queueMicrotask(rewire);
      }),
      ...vaults.map((v) => v.subscribe(fire)),
    ];
  };
  session.subscribe(() => {
    rewire();
    fire();
  });
}
