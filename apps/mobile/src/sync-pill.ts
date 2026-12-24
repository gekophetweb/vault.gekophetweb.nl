import type { SyncStatus } from "./vault-data";

export type SyncPillState = { tone: "ok" | "warn" | "danger"; text: string };

/** What the sync status in the header says, over all vaults (spec §8.10): the web app's pill (StatusPill.tsx), in its order. */
export function syncPill(s: SyncStatus): SyncPillState {
  if (s.rejected > 0) return { tone: "danger", text: `${s.rejected} ${s.rejected === 1 ? "change" : "changes"} rejected` };
  if (s.syncing) return { tone: "ok", text: "Syncing" };
  if (s.offline) return { tone: "warn", text: s.pending > 0 ? `Offline (${s.pending} pending)` : "Offline" };
  if (s.error) return { tone: "danger", text: "Sync problem" };
  if (s.warnings.length > 0) return { tone: "danger", text: "Check your vaults" };
  if (s.pending > 0) return { tone: "ok", text: `${s.pending} pending` };
  return { tone: "ok", text: "Synced" };
}
