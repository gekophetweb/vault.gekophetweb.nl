export const CLIPBOARD_CLEAR_MS = 30_000;

type ClipboardLike = Pick<Clipboard, "writeText">;
type DocLike = EventTarget & { hasFocus(): boolean; visibilityState: DocumentVisibilityState };

export type ClipboardGuardOptions = {
  clipboard?: () => ClipboardLike | undefined;
  doc?: DocLike;
  /** Where `focus` fires (window). */
  win?: EventTarget;
  delayMs?: number;
  now?: () => number;
};

/**
 * Copies secrets and clears them again.
 *
 * - 30 s after a copy the clipboard is overwritten with "" (unless something newer was copied
 *   through this guard since; then that newer copy owns the clear).
 * - Browsers refuse clipboard writes from an unfocused page, and background timers may not run on
 *   time, so a clear that is due but can't happen now is retried on the next `focus` or
 *   `visibilitychange` to visible.
 * - `clearNow()` (on lock and sign-out) clears at once.
 *
 * We don't read the clipboard back first: reading needs a permission prompt in most browsers.
 * The cost is that a value the user copied in another app after our copy is also cleared once
 * the 30 s are up. For a password manager that is the safer mistake.
 */
export class ClipboardGuard {
  private token = 0;
  private pending: { token: number; deadline: number; due: boolean } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly delayMs: number;
  private readonly now: () => number;
  private readonly getClipboard: () => ClipboardLike | undefined;

  constructor(private readonly o: ClipboardGuardOptions = {}) {
    this.delayMs = o.delayMs ?? CLIPBOARD_CLEAR_MS;
    this.now = o.now ?? (() => Date.now());
    this.getClipboard = o.clipboard ?? (() => globalThis.navigator?.clipboard);
    const retry = () => void this.tryClear(false);
    o.win?.addEventListener("focus", retry);
    o.doc?.addEventListener("visibilitychange", () => {
      if (o.doc?.visibilityState === "visible") retry();
    });
  }

  async copy(text: string): Promise<void> {
    const cb = this.getClipboard();
    if (!cb) throw new Error("Clipboard is not available");
    const token = ++this.token;
    await cb.writeText(text);
    if (token !== this.token) return; // a newer copy already took over
    this.pending = { token, deadline: this.now() + this.delayMs, due: false };
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      // The time is up, whatever the clock says: it may have been set back (security review 2026-12-23).
      if (this.pending?.token === token) this.pending.due = true;
      void this.tryClear(false);
    }, this.delayMs);
  }

  /** Clears a pending copy now (lock, sign-out). Retried on focus if the browser refuses. */
  clearNow(): Promise<void> {
    return this.tryClear(true);
  }

  /** True while a copied secret still waits to be cleared. */
  hasPending(): boolean {
    return this.pending !== null;
  }

  private async tryClear(force: boolean): Promise<void> {
    const p = this.pending;
    if (!p) return;
    if (force) p.due = true;
    if (!p.due && this.now() < p.deadline) return;
    const doc = this.o.doc;
    if (doc && (!doc.hasFocus() || doc.visibilityState !== "visible")) return; // retried on focus
    const cb = this.getClipboard();
    if (!cb) return;
    try {
      await cb.writeText("");
      if (this.pending === p) this.pending = null;
    } catch {
      // Not allowed right now (e.g. focus moved away meanwhile): the next focus retries.
    }
  }
}

/** The app-wide guard (main.tsx wires it to window/document). */
export let clipboardGuard = new ClipboardGuard();

export function setClipboardGuard(g: ClipboardGuard): void {
  clipboardGuard = g;
}

/** Copies `text` and clears it 30 s later (see ClipboardGuard). */
export function copyWithAutoClear(text: string): Promise<void> {
  return clipboardGuard.copy(text);
}
