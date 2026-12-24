import { describe, expect, it } from "vitest";
import { syncPill } from "./sync-pill";
import type { SyncStatus } from "./vault-data";

const status = (over: Partial<SyncStatus> = {}): SyncStatus => ({ pending: 0, error: null, rejected: 0, warnings: [], syncing: false, offline: false, ...over });

describe("syncPill", () => {
  it.each<[string, Partial<SyncStatus>, string, string]>([
    ["nothing to tell", {}, "ok", "Synced"],
    ["changes waiting", { pending: 2 }, "ok", "2 pending"],
    ["a sync running", { syncing: true, pending: 2 }, "ok", "Syncing"],
    ["offline", { offline: true, error: "Can't reach the server" }, "warn", "Offline"],
    ["offline with changes", { offline: true, pending: 3, error: "Can't reach the server" }, "warn", "Offline (3 pending)"],
    ["another error", { error: "Server error", pending: 1 }, "danger", "Sync problem"],
    ["a warning", { warnings: ["Ops: older"], pending: 1 }, "danger", "Check your vaults"],
    ["one refused change", { rejected: 1, syncing: true, offline: true }, "danger", "1 change rejected"],
    ["more refused changes", { rejected: 2 }, "danger", "2 changes rejected"],
  ])("%s", (_name, over, tone, text) => {
    expect(syncPill(status(over))).toEqual({ tone, text });
  });
});
