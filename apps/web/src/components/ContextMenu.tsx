import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

export type MenuEntry =
  | { kind: "item"; label: string; onSelect: () => void; danger?: boolean; disabled?: boolean }
  | { kind: "separator" }
  | { kind: "heading"; label: string };

/**
 * A menu at a point on screen (where the right click was). It closes on Escape, a click outside,
 * scrolling, resizing or losing focus; arrow keys, Home and End move between its entries.
 */
export function ContextMenu({
  x,
  y,
  entries,
  label,
  onClose,
}: {
  x: number;
  y: number;
  entries: readonly MenuEntry[];
  label: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // Keep the menu on screen: flip it left/up when it would overflow. Runs on mount (give the menu a
  // new key when its entries change shape), not on every render, so it doesn't steal focus back.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const left = x + width > window.innerWidth ? Math.max(0, x - width) : x;
    const top = y + height > window.innerHeight ? Math.max(0, y - height) : y;
    setPos({ left, top });
    el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y]);

  useEffect(() => {
    const away = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const close = () => onClose();
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("contextmenu", away, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("contextmenu", away, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [onClose]);

  const onKeyDown = (e: KeyboardEvent) => {
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => buttons[(i + buttons.length) % buttons.length]?.focus();
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      // Escape here only closes the menu (it would also clear the list's selection otherwise).
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      go(at + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      go(at - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      go(0);
    } else if (e.key === "End") {
      e.preventDefault();
      go(-1);
    }
  };

  return (
    <div
      ref={ref}
      className="context-menu"
      role="menu"
      aria-label={label}
      style={{ left: pos.left, top: pos.top }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
    >
      {entries.map((entry, i) =>
        entry.kind === "separator" ? (
          <hr key={i} role="separator" />
        ) : entry.kind === "heading" ? (
          <div key={i} className="context-menu-heading" role="presentation">
            {entry.label}
          </div>
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            className={entry.danger ? "danger" : undefined}
            disabled={entry.disabled}
            onClick={() => {
              entry.onSelect();
            }}
          >
            {entry.label}
          </button>
        ),
      )}
    </div>
  );
}
