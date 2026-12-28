import { browser } from "wxt/browser";
import { vi } from "vitest";
import { newItemPayload } from "@vault/core";
import type { ItemRow, PopupState, Request } from "../../../src/messages";
import { listView } from "../../../src/views";
import { APP_VERSION } from "../../../src/version";

export const DEFAULT_SERVER = "https://vault.gekophetweb.nl";

export function popupState(over: Partial<PopupState> = {}): PopupState {
  return {
    version: APP_VERSION,
    phase: "anon",
    userId: null,
    email: null,
    server: DEFAULT_SERVER,
    totpRequired: false,
    notice: null,
    autoLockMinutes: 15,
    vaultChoice: "all",
    vaults: [],
    teamsToConfirm: [],
    teamsToCheck: [],
    teamsAwaitingCheck: [],
    teamsAwaitingReconfirm: [],
    deviceUnvouched: false,
    refused: { changes: [], more: 0 },
    status: { pending: 0, rejected: 0, lastError: null, warnings: [] },
    ...over,
  };
}

type Perms = { contains: (o: unknown) => Promise<boolean>; request: (o: unknown) => Promise<boolean> };

/** Spies on the promise form of `permissions.contains` / `request` (the fake's types only know callbacks). */
export function stubPermissions(contains = true, request = true) {
  const perms = browser.permissions as unknown as Perms;
  return {
    contains: vi.spyOn(perms, "contains").mockResolvedValue(contains),
    request: vi.spyOn(perms, "request").mockResolvedValue(request),
  };
}

/** An `ItemRow` for the list and detail tests. */
export function itemRow(id: string, over: Omit<Partial<ItemRow>, "payload"> & { payload?: Parameters<typeof newItemPayload>[0] } = {}): ItemRow {
  const { payload, ...rest } = over;
  return {
    id,
    vault: "personal",
    vaultName: "My vault",
    team: false,
    revision: 1,
    version: `v-${id}`,
    updatedAt: "2026-01-01T00:00:00.000Z",
    folderId: null,
    match: null,
    ...rest,
    payload: newItemPayload({ name: `Item ${id}`, ...payload }),
  };
}

/** What the background answers with these rows: "items" with what the list shows of them, "item" with one in full. */
export function answerRows(view: { suggested: ItemRow[]; items: ItemRow[] }, req: { type: string }): unknown {
  const r = req as Request;
  if (r.type === "items") return listView(view);
  if (r.type === "item") return [...view.items, ...view.suggested].find((i) => i.vault === r.vault && i.id === r.id) ?? null;
  return undefined;
}

/** Makes `tabs.query` answer with one active tab. */
export function stubTab(url: string | undefined, id = 5) {
  return vi.spyOn(browser.tabs, "query").mockResolvedValue([{ id, url }] as never);
}
