import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { newItemPayload } from "@vault/core";
import type { DecryptedItem } from "@vault/vault-client";
import { ItemList, sortItems } from "./ItemList";

const ORIG = "0190a000-0000-7000-8000-00000000000a";
const COPY = "0190a000-0000-7000-8000-00000000000b";
const LOCAL = "0190a000-0000-7000-8000-00000000000c";

function item(id: string, name: string, extra: Partial<DecryptedItem> = {}, favorite = false): DecryptedItem {
  return {
    id,
    folderId: null,
    revision: 1,
    version: id,
    updatedAt: "2026-11-27T10:00:00Z",
    deletedAt: null,
    payload: newItemPayload({ name, username: "me", favorite }),
    ...extra,
  };
}

const renderList = (items: DecryptedItem[], unsupported = [] as { id: string; reason: string }[]) =>
  render(
    <MemoryRouter>
      <ItemList items={items} unsupported={unsupported} selectedId={null} />
    </MemoryRouter>,
  );

describe("ItemList", () => {
  it("marks a conflict copy with a badge linking to the original", () => {
    renderList([item(ORIG, "Mail"), item(COPY, "Mail (conflict)", { conflictOf: ORIG })]);
    const row = screen.getByText("Mail (conflict)").closest("li")!;
    const badge = within(row).getByRole("link", { name: /^conflict$/i });
    expect(badge.getAttribute("href")).toBe(`/vault/item/${ORIG}`);
    const plain = screen.getByText("Mail").closest("li")!;
    expect(within(plain).queryByText(/conflict/i)).toBeNull();
  });

  it("marks rejected (local only) rows as not synced", () => {
    renderList([item(LOCAL, "Bank", { localOnly: true })]);
    expect(screen.getByText("Not synced")).toBeTruthy();
  });

  it("lists unsupported items read-only with an update hint", () => {
    renderList([], [{ id: ORIG, reason: "unsupported_payload" }]);
    expect(screen.getByText(/created by a newer version/i)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /created by a newer version/i })).toBeNull();
  });

  it("puts favourites first, then sorts by name", () => {
    const sorted = sortItems([item("1", "b"), item("2", "a"), item("3", "z", {}, true)]);
    expect(sorted.map((i) => i.payload.name)).toEqual(["z", "a", "b"]);
  });
});
