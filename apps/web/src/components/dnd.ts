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
  startAutoScroll();
}

export function endDrag(): void {
  current = null;
  stopAutoScroll();
}

/** How close to a scroll area's top or bottom edge (px) a drag starts scrolling it, and its top speed (px a frame). */
const EDGE = 48;
const MAX_STEP = 18;

/**
 * Pixels to scroll a frame with the pointer at `y` in a box from `top` to `bottom`: negative near
 * the top, positive near the bottom, faster closer to the edge, 0 elsewhere.
 */
export function scrollStep(y: number, top: number, bottom: number, edge = EDGE, max = MAX_STEP): number {
  const zone = Math.min(edge, (bottom - top) / 3);
  if (zone <= 0 || y < top || y > bottom) return 0;
  if (y < top + zone) return -Math.ceil(((top + zone - y) / zone) * max);
  if (y > bottom - zone) return Math.ceil(((y - (bottom - zone)) / zone) * max);
  return 0;
}

/** The scroll areas around `el`, innermost first, ending with the page. */
function scrollAreas(el: Element | null): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
    if (!(e instanceof HTMLElement) || e.scrollHeight <= e.clientHeight) continue;
    const y = getComputedStyle(e).overflowY;
    if (y === "auto" || y === "scroll") out.push(e);
  }
  if (document.scrollingElement instanceof HTMLElement) out.push(document.scrollingElement);
  return out;
}

/**
 * While a vault drag is on, holding the pointer near the top or bottom of a scrollable list (the
 * items, the folders) scrolls it, so a drop target out of view can be reached. Browsers don't do
 * this for inner scroll areas, and the wheel doesn't scroll during a drag.
 */
let pointer: { x: number; y: number } | null = null;
let frame = 0;

const onDragOver = (e: globalThis.DragEvent) => {
  pointer = { x: e.clientX, y: e.clientY };
};

function tick() {
  frame = requestAnimationFrame(tick);
  if (!pointer) return;
  for (const el of scrollAreas(document.elementFromPoint(pointer.x, pointer.y))) {
    const page = el === document.scrollingElement;
    const r = page ? { top: 0, bottom: window.innerHeight } : el.getBoundingClientRect();
    const step = scrollStep(pointer.y, r.top, r.bottom);
    if (step === 0) continue;
    const before = el.scrollTop;
    el.scrollTop += step;
    // At its end already: let an outer area scroll instead.
    if (el.scrollTop !== before) return;
  }
}

function startAutoScroll() {
  if (typeof window === "undefined" || frame) return;
  pointer = null;
  document.addEventListener("dragover", onDragOver, true);
  // The drag may end where no handler of ours calls endDrag (a drop outside, Escape).
  document.addEventListener("drop", stopAutoScroll, true);
  document.addEventListener("dragend", stopAutoScroll, true);
  frame = requestAnimationFrame(tick);
}

function stopAutoScroll() {
  if (typeof window === "undefined" || !frame) return;
  cancelAnimationFrame(frame);
  frame = 0;
  pointer = null;
  document.removeEventListener("dragover", onDragOver, true);
  document.removeEventListener("drop", stopAutoScroll, true);
  document.removeEventListener("dragend", stopAutoScroll, true);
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
