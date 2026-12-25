import { PERSONAL_SPACE, type VaultStorage } from "./storage.js";
import { Vault } from "./vault.js";

/** The open vaults of an account, as `unsyncedCount` reads them. */
export type OpenVaults = { personal: Vault; teams(): readonly { id: string; vault: Vault }[] };

/**
 * Changes that aren't on the server (waiting, or refused by it) in every space of `userId` on this device: what signing
 * out would delete. Open vaults say it themselves; any other is read from storage, which needs no key. So a team that is
 * closed here for now, while it waits for a check, counts too (security review 2026-12-23, fourth round).
 */
export async function unsyncedCount(storage: VaultStorage, userId: string, open: OpenVaults | null): Promise<number> {
  const vaults = new Map<string, Vault>(open ? [[PERSONAL_SPACE, open.personal], ...open.teams().map((t) => [t.id, t.vault] as const)] : []);
  const counts: { pending: number; rejected: number }[] = [...vaults.values()].map((v) => v.status());
  for (const space of await storage.listSpaces(userId)) {
    if (!vaults.has(space)) counts.push(await Vault.peekStatus(storage, userId, space));
  }
  return counts.reduce((n, s) => n + s.pending + s.rejected, 0);
}

/**
 * Whether this device holds nothing of `userId` that must outlive a sign-in that fails: no account record, and no changes
 * that aren't on the server. What such a sign-in wrote goes again, as its record can be used to guess the master password
 * offline (security review 2026-12-25, eighth round). False when it can't be read.
 */
export async function nothingHeld(storage: VaultStorage & { getAccount(userId: string): Promise<unknown> }, userId: string): Promise<boolean> {
  try {
    return (await storage.getAccount(userId)) === null && (await unsyncedCount(storage, userId, null)) === 0;
  } catch {
    return false;
  }
}

/** A space's name as every screen shows it: a team is marked as one, because its admin can name it "My vault" too. */
export const vaultLabel = (name: string, team: boolean): string => (team ? `Team: ${name}` : name);
