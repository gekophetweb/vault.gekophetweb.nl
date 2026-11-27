import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { DecryptedFolder, DecryptedItem, UnsupportedItem, Vault, VaultStatus } from "@vault/vault-client";
import type { Session, SessionState } from "./session";

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ session, children }: { session: Session; children: ReactNode }) {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

export function useSessionState(): SessionState {
  const s = useSession();
  return useSyncExternalStore(s.subscribe, () => s.state());
}

export type VaultView = {
  vault: Vault;
  items: readonly DecryptedItem[];
  folders: readonly DecryptedFolder[];
  unsupported: readonly UnsupportedItem[];
  status: VaultStatus;
};

/**
 * The unlocked vault's data, re-read on every `Vault.subscribe` notification. Returns null while
 * locked or signed out. The snapshot only changes identity when the vault reports a change.
 */
export function useVaultView(): VaultView | null {
  const session = useSession();
  const { phase } = useSessionState();
  const vault = session.vault;
  const cache = useRef<{ vault: Vault | null; phase: string; version: number; view: VaultView | null }>({
    vault: null,
    phase: "",
    version: -1,
    view: null,
  });
  const version = useRef(0);
  const subscribe = useCallback(
    (fn: () => void) => {
      if (!vault) return () => {};
      return vault.subscribe(() => {
        version.current++;
        fn();
      });
    },
    [vault],
  );
  const get = (): VaultView | null => {
    const c = cache.current;
    if (c.vault === vault && c.phase === phase && c.version === version.current) return c.view;
    let view: VaultView | null = null;
    if (vault && phase === "unlocked") {
      try {
        view = {
          vault,
          items: vault.items(),
          folders: vault.folders(),
          unsupported: vault.unsupported(),
          status: vault.status(),
        };
      } catch {
        view = null; // locked between the notification and this read
      }
    }
    cache.current = { vault, phase, version: version.current, view };
    return view;
  };
  return useSyncExternalStore(subscribe, get);
}

