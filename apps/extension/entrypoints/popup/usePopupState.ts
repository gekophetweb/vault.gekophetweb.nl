import { useEffect, useState } from "react";
import { browser } from "wxt/browser";
import { send, type PopupState } from "../../src/messages";

/** The background's state: asked for on mount and again on every `{ type: "changed" }` broadcast. */
export function usePopupState(): PopupState | null {
  const [state, setState] = useState<PopupState | null>(null);
  useEffect(() => {
    let live = true;
    let latest = 0;
    const refresh = () => {
      const n = ++latest;
      send<PopupState>({ type: "state" }).then(
        (s) => {
          if (live && n === latest) setState(s);
        },
        () => undefined,
      );
    };
    const onMessage = (m: unknown) => {
      if (typeof m === "object" && m !== null && (m as { type?: unknown }).type === "changed") refresh();
    };
    browser.runtime.onMessage.addListener(onMessage);
    refresh();
    return () => {
      live = false;
      browser.runtime.onMessage.removeListener(onMessage);
    };
  }, []);
  return state;
}
