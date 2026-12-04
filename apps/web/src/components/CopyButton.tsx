import { useEffect, useState } from "react";
import { copyWithAutoClear } from "../clipboard";

/** Copies `value()` and clears the clipboard 30 s later if it still holds it. */
export function CopyButton({ value, label, className }: { value: () => string; label: string; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      className={`btn btn-quiet ${className ?? ""}`}
      aria-label={label}
      title={label}
      onClick={async () => {
        try {
          await copyWithAutoClear(value());
          setState("copied");
        } catch {
          setState("failed");
        }
      }}
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Can't copy" : "Copy"}
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? " Copied. The clipboard clears in 30 seconds." : ""}
      </span>
    </button>
  );
}
