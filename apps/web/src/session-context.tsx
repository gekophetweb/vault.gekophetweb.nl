import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { compareNames } from "@vault/core";
import { shownName, vaultLabel } from "@vault/vault-client";
import type {
  DecryptedFolder,
  DecryptedItem,
  TeamView,
  UnsupportedItem,
  Vault,
  VaultAccount,
  VaultStatus,
} from "@vault/vault-client";
import type { Session, SessionState } from "./session";

export const SessionContext = createContext<Session | null>(null);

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

/** The `?space=` value of the personal vault (and the default). */
export const PERSONAL = "personal";
/** The `?space=` value of "All items": every space at once. */
export const ALL_SPACES = "all";

export type VaultView = {
  vault: Vault;
  items: readonly DecryptedItem[];
  folders: readonly DecryptedFolder[];
  unsupported: readonly UnsupportedItem[];
  status: VaultStatus;
};

/** One space (My vault, a personal vault or a confirmed team) with its data. */
export type SpaceView = VaultView & {
  /** PERSONAL or the team id. */
  id: string;
  /** "My vault" or the team's name. */
  name: string;
  /** The name as shown (vaultLabel): a team says it is one. */
  label: string;
  /** The team space (kind "team" or "personal"), or null for My vault. */
  team: TeamView | null;
};

/** The open account (null while signed out); re-renders when the session changes phase. */
export function useAccount(): VaultAccount | null {
  const session = useSession();
  useSessionState();
  return session.account;
}

const NO_TEAMS: readonly TeamView[] = Object.freeze([]);

/** The confirmed teams, re-read on every account change. */
export function useTeams(): readonly TeamView[] {
  const account = useAccount();
  const subscribe = useCallback((fn: () => void) => (account ? account.subscribe(fn) : () => {}), [account]);
  return useSyncExternalStore(subscribe, () => account?.teams() ?? NO_TEAMS);
}

/**
 * Every space of the unlocked account, personal first, re-read on every change of the account (the
 * team list) or of any of its vaults. Null while locked or signed out. The snapshot only changes
 * identity when something reports a change. Unverified teams (added without an invite accepted on
 * this device) are left out until the user acknowledges them on the Teams page: they are no space
 * to switch to, search or move items into.
 */
export function useSpaces(): readonly SpaceView[] | null {
  const account = useAccount();
  const { phase } = useSessionState();
  const version = useRef(0);
  const cache = useRef<{ account: VaultAccount | null; phase: string; version: number; view: readonly SpaceView[] | null }>({
    account: null,
    phase: "",
    version: -1,
    view: null,
  });
  const subscribe = useCallback(
    (fn: () => void) => {
      if (!account) return () => {};
      const bump = () => {
        version.current++;
        fn();
      };
      let offVaults: (() => void)[] = [];
      // The set of vaults changes with the team list: re-wire on every account change.
      const wire = () => {
        for (const off of offVaults) off();
        offVaults = [account.personal, ...account.teams().map((t) => t.vault)].map((v) => v.subscribe(bump));
      };
      wire();
      const offAccount = account.subscribe(() => {
        wire();
        bump();
      });
      return () => {
        offAccount();
        for (const off of offVaults) off();
      };
    },
    [account],
  );
  const get = (): readonly SpaceView[] | null => {
    const c = cache.current;
    if (c.account === account && c.phase === phase && c.version === version.current) return c.view;
    let view: SpaceView[] | null = null;
    if (account && phase === "unlocked") {
      try {
        // Each group by name, as the extension and the phone list them.
        const byName = (list: readonly TeamView[]) =>
          list
            .filter((t) => !t.unverified)
            .sort((a, b) => compareNames(a.name, b.name))
            .map((t) => spaceView(t.id, t.name, t, t.vault));
        view = [
          spaceView(PERSONAL, "My vault", null, account.personal),
          ...byName(account.personalVaults()),
          ...byName(account.realTeams()),
        ];
      } catch {
        view = null; // locked between the notification and this read
      }
    }
    cache.current = { account, phase, version: version.current, view };
    return view;
  };
  return useSyncExternalStore(subscribe, get);
}

function spaceView(id: string, name: string, team: TeamView | null, vault: Vault): SpaceView {
  return {
    id,
    name,
    label: vaultLabel(team ? shownName(team) : name, team?.kind === "team"),
    team,
    vault,
    items: vault.items(),
    folders: vault.folders(),
    unsupported: vault.unsupported(),
    status: vault.status(),
  };
}

/**
 * One space of the unlocked account: `spaceId` (PERSONAL or a team id), the personal vault by
 * default. Null while locked or signed out, or when there is no such team.
 */
export function useVaultView(spaceId: string = PERSONAL): SpaceView | null {
  const spaces = useSpaces();
  return spaces?.find((s) => s.id === spaceId) ?? null;
}

/** The `?space=` of the current URL: PERSONAL (the default), ALL_SPACES or a team id. */
export function useSpaceParam(): string {
  const [params] = useSearchParams();
  return params.get("space") || PERSONAL;
}

/** Under ALL_SPACES: the `?in=` of an item's page, the space whose item it is (ids of two spaces can be the same). */
export const ITEM_SPACE = "in";

/** The space a one-space page (trash, import, export) works on: `?space=`, else the personal vault. */
export function useCurrentSpace(): SpaceView | null {
  const spaces = useSpaces();
  const param = useSpaceParam();
  return spaces ? (spaces.find((s) => s.id === param) ?? spaces[0] ?? null) : null;
}

/** A space's `?space=` search string ("" for the personal vault, the default). */
export const spaceSearch = (spaceId: string): string => (spaceId === PERSONAL ? "" : `?space=${encodeURIComponent(spaceId)}`);
