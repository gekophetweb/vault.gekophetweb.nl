import { useCallback, useEffect, useRef, useState } from "react";
import { browser } from "wxt/browser";
import { send, type PopupState } from "../../src/messages";

/**
 * The background's state: asked for on mount, on every `{ type: "changed" }` broadcast, and whenever
 * the popup calls `refresh` itself (after a change it made, so it never depends on the broadcast).
 */
export function usePopupState(): { state: PopupState | null; failed: boolean; refresh: () => void } {
  const [state, setState] = useState<PopupState | null>(null);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    const n = ++latest.current;
    send<PopupState>({ type: "state" }).then(
      (s) => {
        if (live.current && n === latest.current) {
          setState(s);
          setFailed(false);
        }
      },
      () => {
        if (live.current && n === latest.current) setFailed(true);
      },
    );
  }, []);
  useEffect(() => {
    live.current = true;
    const onMessage = (m: unknown) => {
      if (typeof m === "object" && m !== null && (m as { type?: unknown }).type === "changed") refresh();
    };
    browser.runtime.onMessage.addListener(onMessage);
    refresh();
    return () => {
      live.current = false;
      browser.runtime.onMessage.removeListener(onMessage);
    };
  }, [refresh]);
  return { state, failed, refresh };
}
