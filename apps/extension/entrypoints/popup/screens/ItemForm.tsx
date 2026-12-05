import type { ItemRow } from "../../../src/messages";

/** Placeholder: Task 10 replaces this with the add/edit form. `item` is null when adding. */
export function ItemForm({ item, onBack }: { item: ItemRow | null; tabUrl: string | null; onBack: () => void }) {
  return (
    <main className="screen">
      <button type="button" className="link" onClick={onBack}>
        Back
      </button>
      <h1>{item ? "Edit item" : "Add item"}</h1>
    </main>
  );
}
