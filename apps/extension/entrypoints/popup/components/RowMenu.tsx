import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

export type MenuAction = { label: string; run: () => void };

/**
 * A "⋯" button that opens a small menu of actions. Built without the Popover API so it also works
 * in Firefox 115: arrow keys, Home / End move between items, Escape closes and returns focus to the
 * button, a click outside or Tab away closes it. It opens upwards when there is no room below.
 */
export function RowMenu({ label, actions }: { label: string; actions: MenuAction[] }) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const enterOnOpen = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();

  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]") ?? [])];
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };

  // Place it, and focus the first item when the keyboard opened it.
  useLayoutEffect(() => {
    if (!open || !menu.current || !trigger.current) return;
    const below = window.innerHeight - trigger.current.getBoundingClientRect().bottom;
    setUp(below < menu.current.offsetHeight + 8 && trigger.current.getBoundingClientRect().top > below);
    if (enterOnOpen.current) items()[0]?.focus();
    enterOnOpen.current = false;
  }, [open]);

  // Light dismiss: a press or focus outside closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || ((e.key === "Enter" || e.key === " ") && !open)) {
      e.preventDefault();
      if (open) items()[0]?.focus();
      else {
        enterOnOpen.current = true;
        setOpen(true);
      }
    }
  };
  const onMenuKey = (e: KeyboardEvent) => {
    const list = items();
    const current = list.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (e.key === "ArrowDown") next = (current + 1) % list.length;
    else if (e.key === "ArrowUp") next = (current - 1 + list.length) % list.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = list.length - 1;
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    } else if (e.key === "Tab") {
      close(false);
      return;
    }
    if (next !== null) {
      e.preventDefault();
      list[next]?.focus();
    }
  };

  if (actions.length === 0) return null;
  return (
    <div className="row-menu" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="btn btn-small row-menu-trigger"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onTriggerKey}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div ref={menu} id={id} role="menu" aria-label={label} className={up ? "menu menu-up" : "menu"} onKeyDown={onMenuKey}>
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onPointerMove={(e) => e.currentTarget.focus({ preventScroll: true })}
              onClick={() => {
                close(true);
                a.run();
              }}
            >
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
