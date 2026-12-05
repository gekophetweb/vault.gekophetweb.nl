import { useEffect, useState } from "react";
import { send } from "../../../src/messages";

/**
 * Copies `value()` to the clipboard, then tells the background so it arms the 30 s clipboard clear
 * (the popup may be gone by then). `value` may be async (a TOTP code is computed on click).
 */
export function CopyButton({
  value,
  label,
  text = "Copy",
  className,
  disabled,
}: {
  value: () => string | Promise<string>;
  label: string;
  /** Visible text when idle; `label` stays the accessible name. */
  text?: string;
  className?: string;
  disabled?: boolean;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      className={`btn btn-small ${className ?? ""}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(await value());
        } catch {
          setState("failed");
          return;
        }
        setState("copied");
        send({ type: "copied" }).catch(() => undefined);
      }}
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Can't copy" : text}
    </button>
  );
}
