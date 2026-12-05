import { useCallback, useEffect, useState } from "react";
import { browser } from "wxt/browser";

/** Whether the extension may talk to `server` (Firefox withholds optional hosts until asked). */
export function useServerAccess(server: string): { missing: boolean; host: string; request: () => void } {
  const [granted, setGranted] = useState(true);
  useEffect(() => {
    let live = true;
    browser.permissions.contains({ origins: [`${server}/*`] }).then(
      (ok) => live && setGranted(ok),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [server]);
  // Called straight from the click handler: permissions.request needs the user gesture.
  const request = useCallback(() => {
    browser.permissions.request({ origins: [`${server}/*`] }).then(
      (ok) => ok && setGranted(true),
      () => undefined,
    );
  }, [server]);
  return { missing: !granted, host: safeHost(server), request };
}

function safeHost(server: string): string {
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
}
