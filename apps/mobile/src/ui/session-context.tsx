import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import type { MobileSession, SessionState } from "../session";

const SessionContext = createContext<MobileSession | null>(null);

export function SessionProvider({ session, children }: { session: MobileSession; children: ReactNode }) {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

/** The session and its current state; re-renders whenever the state changes. */
export function useSession(): { state: SessionState; session: MobileSession } {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession needs a SessionProvider");
  const state = useSyncExternalStore(session.subscribe.bind(session), session.state.bind(session));
  return { state, session };
}
