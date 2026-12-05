import type { PopupState } from "../../../src/messages";

/** Placeholder: Task 9 replaces this with the list, search, vault switcher and the menu button. */
export function Main({ onSettings }: { state: PopupState; onSettings: () => void }) {
  return (
    <main className="screen">
      <button type="button" className="link" onClick={onSettings}>
        Settings
      </button>
    </main>
  );
}
