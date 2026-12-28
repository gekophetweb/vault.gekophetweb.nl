import type { SyncError, VaultStatus } from "@vault/vault-client";

export type PillState = { tone: "ok" | "busy" | "warn" | "danger"; text: string; detail?: string };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The status of all vaults and teams as one, for the pill: a team's refused or unsent change must not read "Synced" while
 * My vault is shown (security review 2026-12-26, eleventh round). `shown` is the one on the screen; an error of another
 * names it. One that is only a warning about copies is left to `warning`.
 */
export function overallStatus(spaces: readonly { id: string; label: string; status: VaultStatus }[], shown: string): VaultStatus {
  const own = spaces.find((s) => s.id === shown)!;
  const failing = spaces.find((s) => s !== own && s.status.lastError && s.status.lastError.code !== s.status.warning?.code);
  const sum = (of: "pending" | "rejected") => spaces.reduce((n, s) => n + s.status[of], 0);
  const error = failing?.status.lastError;
  return {
    ...own.status,
    pending: sum("pending"),
    rejected: sum("rejected"),
    syncing: spaces.some((s) => s.status.syncing),
    lastError: own.status.lastError ?? (error ? { ...error, message: `${failing.label}: ${error.message}` } : null),
  };
}

/** What the sync pill says for a vault status. */
export function pillState(s: VaultStatus, online: boolean, listError: SyncError | null = null, warning: SyncError | null = null): PillState {
  if (s.rejected > 0) return { tone: "danger", text: `${plural(s.rejected, "change", "changes")} rejected` };
  if (s.syncing) return { tone: "busy", text: "Syncing" };
  if (!online || s.lastError?.code === "network") {
    return { tone: "warn", text: s.pending > 0 ? `Offline (${s.pending} pending)` : "Offline" };
  }
  if (s.lastError) {
    const detail =
      s.lastError.code === "stuck"
        ? "Sync keeps failing. Your changes are kept on this device. If this lasts, contact support."
        : s.lastError.message;
    return { tone: "danger", text: `Sync problem (${s.lastError.code})`, detail };
  }
  // The server sent an older (or unreadable) list of the user's teams, or their devices disagree about a team's key.
  if (listError && listError.code !== "network") return { tone: "danger", text: "Problem with your teams", detail: listError.message };
  // Another vault than the one shown got an older copy of something (the page says what).
  if (warning) return { tone: "danger", text: "Check your vaults", detail: warning.message };
  if (s.pending > 0) return { tone: "busy", text: `${s.pending} pending` };
  return { tone: "ok", text: "Synced" };
}

export function StatusPill({
  status,
  listError = null,
  warning = null,
  online,
  onOpenRejected,
}: {
  status: VaultStatus;
  listError?: SyncError | null;
  warning?: SyncError | null;
  online: boolean;
  onOpenRejected: () => void;
}) {
  const p = pillState(status, online, listError, warning);
  const body = (
    <>
      <span className="pill-dot" aria-hidden="true" />
      {p.text}
    </>
  );
  if (status.rejected > 0) {
    return (
      <button type="button" className={`pill pill-${p.tone}`} onClick={onOpenRejected}>
        {body}
      </button>
    );
  }
  return (
    <span className={`pill pill-${p.tone}`} role="status" title={p.detail}>
      {body}
    </span>
  );
}
