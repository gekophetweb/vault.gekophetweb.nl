import { createContext, useCallback, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { MobileSession, SessionState } from "../session";

const SessionContext = createContext<MobileSession | null>(null);

export function SessionProvider({ session, children }: { session: MobileSession; children: ReactNode }) {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

/** The session and its current state; re-renders whenever the state changes. */
export function useSession(): { state: SessionState; session: MobileSession } {
  const session = useContext(SessionContext);
  // Stable per session: new callbacks every render would make React unsubscribe and subscribe again each time.
  const subscribe = useCallback((fn: () => void) => session?.subscribe(fn) ?? (() => undefined), [session]);
  const snapshot = useCallback(() => session?.state() ?? null, [session]);
  const state = useSyncExternalStore(subscribe, snapshot);
  if (!session || !state) throw new Error("useSession needs a SessionProvider");
  return { state, session };
}
