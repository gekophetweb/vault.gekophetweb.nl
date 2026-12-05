import type { DragEvent } from "react";
import type { DecryptedFolder } from "@vault/vault-client";

/**
 * Drag and drop inside the vault: item rows onto folders, folders onto folders.
 *
 * Only ids travel, under private MIME types (no text/plain: a drop into another app gets nothing).
 * `dragover` can't read the data, so the drag in progress is also kept here for drop-target checks.
 */
export const ITEMS_MIME = "application/x-vault-items";
export const FOLDER_MIME = "application/x-vault-folder";

export type Drag = { kind: "items"; ids: string[] } | { kind: "folders"; ids: string[] };

let current: Drag | null = null;

export function startDrag(e: DragEvent, drag: Drag): void {
  current = drag;
  e.dataTransfer.clearData();
  if (drag.kind === "items") e.dataTransfer.setData(ITEMS_MIME, JSON.stringify(drag.ids));
  else e.dataTransfer.setData(FOLDER_MIME, JSON.stringify(drag.ids));
  e.dataTransfer.effectAllowed = "move";
}

export function endDrag(): void {
  current = null;
}

/** The vault drag in progress, or null (a file, a link, text from another app ...). */
export function currentDrag(e: DragEvent): Drag | null {
  const types = Array.from(e.dataTransfer.types);
  if (!types.includes(ITEMS_MIME) && !types.includes(FOLDER_MIME)) return null;
  return current;
}

/** True when `id` is `ancestor` or sits somewhere below it. */
export function isWithin(folders: readonly DecryptedFolder[], id: string | null, ancestor: string): boolean {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const seen = new Set<string>();
  for (let p = id; p !== null && !seen.has(p); p = byId.get(p)?.parentId ?? null) {
    if (p === ancestor) return true;
    seen.add(p);
  }
  return false;
}

/** Whether folder `id` may move under `parentId` (null: the top level): not into itself or below, not where it is. */
export function canMoveFolder(folders: readonly DecryptedFolder[], id: string, parentId: string | null): boolean {
  const f = folders.find((x) => x.id === id);
  if (!f || f.parentId === parentId) return false;
  return parentId === null || !isWithin(folders, parentId, id);
}

/**
 * The folders of `ids` that move themselves: a folder whose ancestor is also in `ids` travels
 * along with that ancestor, so it is left out (as are ids that aren't folders here).
 */
export function topFolders(folders: readonly DecryptedFolder[], ids: readonly string[]): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const set = new Set(ids);
  return ids.filter((id) => {
    if (!byId.has(id)) return false;
    const seen = new Set<string>([id]);
    for (let p = byId.get(id)?.parentId ?? null; p !== null && !seen.has(p); p = byId.get(p)?.parentId ?? null) {
      if (set.has(p)) return false;
      seen.add(p);
    }
    return true;
  });
}

/**
 * Whether folders `ids` may move under `parentId` (null: the top level) together: none into
 * itself or below, and at least one not already there.
 */
export function canMoveFolders(folders: readonly DecryptedFolder[], ids: readonly string[], parentId: string | null): boolean {
  const top = topFolders(folders, ids);
  if (top.length === 0) return false;
  if (parentId !== null && top.some((id) => isWithin(folders, parentId, id))) return false;
  return top.some((id) => folders.find((f) => f.id === id)?.parentId !== parentId);
}

/** Whether `drag` may land on folder `target` (null: the top level / no folder). */
export function canDrop(folders: readonly DecryptedFolder[], drag: Drag | null, target: string | null): boolean {
  if (!drag) return false;
  if (drag.kind === "items") return drag.ids.length > 0;
  return canMoveFolders(folders, drag.ids, target);
}
