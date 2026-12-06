import { createContext, useContext, type ReactNode } from "react";
import type { ClipboardGuard } from "../platform/clipboard";

const ClipboardContext = createContext<ClipboardGuard | null>(null);

export function ClipboardProvider({ guard, children }: { guard: ClipboardGuard; children: ReactNode }) {
  return <ClipboardContext.Provider value={guard}>{children}</ClipboardContext.Provider>;
}

/** The app's clipboard guard: every copy of vault data goes through it (secrets are cleared after 30 s). */
export function useClipboard(): ClipboardGuard {
  const guard = useContext(ClipboardContext);
  if (!guard) throw new Error("useClipboard needs a ClipboardProvider");
  return guard;
}
