import type { VaultStatus } from "@vault/vault-client";

export type PillState = { tone: "ok" | "busy" | "warn" | "danger"; text: string; detail?: string };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the sync pill says for a vault status. */
export function pillState(s: VaultStatus, online: boolean): PillState {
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
  if (s.pending > 0) return { tone: "busy", text: `${s.pending} pending` };
  return { tone: "ok", text: "Synced" };
}

export function StatusPill({
  status,
  online,
  onOpenRejected,
}: {
  status: VaultStatus;
  online: boolean;
  onOpenRejected: () => void;
}) {
  const p = pillState(status, online);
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
