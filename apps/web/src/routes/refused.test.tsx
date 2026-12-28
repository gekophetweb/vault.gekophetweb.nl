import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload } from "@vault/core";
import { ApiError } from "@vault/api-client";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { teamWorld } from "../test/teams";

// Security audit 2026-12-27, twelfth round, finding 8: what the server refused may be the last good copy of an item.
beforeEach(() => {
  installFastArgon2();
});

async function refusedItem(trashed: boolean) {
  const { session } = await teamWorld();
  const vault = session.vault!;
  const save = (password: string, id: string | null = null) => vault.saveItem(id, newItemPayload({ name: "Bank", password }), null);
  const id = await save("old");
  await session.syncAndWait();
  const api = (vault as unknown as { api: { putItem: unknown } }).api;
  const real = api.putItem;
  api.putItem = async () => {
    throw new ApiError("validation", "Storage is full", 400, {}, true);
  };
  await save("new", id);
  await session.syncAndWait();
  api.putItem = real;
  if (trashed) {
    await vault.deleteItem(id);
    await session.syncAndWait();
  }
  expect(vault.status()).toMatchObject({ pending: 0, rejected: 1 });
  renderAt(session, "/vault?rejected=1");
  const panel = within(await screen.findByRole("dialog", { name: "Changes the server refused" }));
  return { session, vault, id, panel };
}

describe("the changes the server refused", () => {
  it("Discard asks first, and keeps the change on Cancel", async () => {
    const { session, vault, id, panel } = await refusedItem(false);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(panel.getByRole("button", { name: "Discard" }));
    expect(confirm.mock.calls[0]![0]).toMatch(/Bank.*only good copy.*can't be undone/s);
    expect(vault.rejected()).toHaveLength(1);
    confirm.mockReturnValue(true);
    await userEvent.click(panel.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(vault.rejected()).toHaveLength(0));
    await waitFor(() => expect(vault.items().find((i) => i.id === id)?.payload.password).toBe("old"));
    confirm.mockRestore();
    session.dispose();
  });

  it("one in the trash says so, and is saved again there", async () => {
    const { session, vault, id, panel } = await refusedItem(true);
    expect(panel.getByText("Bank")).toBeTruthy();
    expect(panel.getByText(/In the trash/)).toBeTruthy();
    await userEvent.click(panel.getByRole("button", { name: "Save again" }));
    await waitFor(() => expect(vault.rejected()).toHaveLength(0));
    await session.syncAndWait();
    expect(vault.status()).toMatchObject({ pending: 0, rejected: 0 });
    expect(vault.items().map((i) => [i.id, i.payload.password, i.deletedAt !== null])).toEqual([[id, "new", true]]);
    session.dispose();
  });
});
