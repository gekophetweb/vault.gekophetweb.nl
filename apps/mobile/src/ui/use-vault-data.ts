import { useEffect, useReducer } from "react";
import { useSession } from "./session-context";

/**
 * Re-renders the screen whenever the vault's items or teams change (a sync, a save, a delete). The screen reads
 * what it shows from the session while rendering. It subscribes again after a lock and unlock, as the account
 * is a new one then. Returns a number that changes with the data, to key memoised reads on.
 */
export function useVaultData(): number {
  const { session, state } = useSession();
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => session.subscribeData(bump), [session, state.phase]);
  return version;
}
