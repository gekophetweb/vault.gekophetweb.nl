import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateKey, newItemPayload } from "@vault/core";
import { ApiError } from "@vault/api-client";
import { MemoryStorage, VaultAccount, shownName, type DecryptedFolder } from "@vault/vault-client";
import { FakeServer } from "../../../../packages/vault-client/test/fake-api";
import { FolderTree } from "../components/FolderTree";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

/*
 * Security audit 2026-12-31, sixteenth round, finding 11: names of items, folders and vaults stood as they are in questions and next to
 * buttons. A colleague can name an item or a folder, and someone with a stolen session a vault.
 */
beforeEach(() => {
  installFastArgon2();
});

const GAP = "\u2003".repeat(30);
/** Only the quotes of the app itself, around a short name that starts with "Bank". */
const expectClean = (question: string) => {
  expect(question.split('"')).toHaveLength(3);
  expect(question.split('"')[1]).toMatch(/^Bank[^\u202e\u2003\n]{0,40}$/);
};
const names: [string, string][] = [
  ["nothing odd", "Bank"],
  ["a closing quote", `Bank${GAP}"? The server has this version too, so nothing is lost. (Old name: "Bank`],
  ["a direction sign", "Bank\u202e"],
  ["line breaks", `Bank${"\n".repeat(140)}`],
];

it.each(names)("the question at Discard, for a name with %s", async (_, name) => {
  const w = await teamWorld();
  const team = await sharedTeam(w, "Ops");
  const { vault: theirs } = w.b.team(team)!;
  const id = await theirs.saveItem(null, newItemPayload({ name, password: "old" }), null);
  await w.b.sync();
  await w.session.syncAndWait();
  const { vault } = w.session.account!.team(team)!;
  const mine = vault.items().find((i) => i.id === id)!;
  const { api } = vault as unknown as { api: { putItem: unknown } };
  const real = api.putItem;
  api.putItem = async () => {
    throw new ApiError("validation", "Quota exceeded", 400, {}, true);
  };
  await vault.saveItem(id, { ...mine.payload, password: "new" }, null);
  await w.session.syncAndWait();
  api.putItem = real;
  renderAt(w.session, `/vault?space=${team}&rejected=1`);
  const panel = within(await screen.findByRole("dialog", { name: "Changes the server refused" }));
  const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
  await userEvent.click(panel.getByRole("button", { name: "Discard" }));
  expectClean(String(asked.mock.calls[0]![0]));
  asked.mockRestore();
  w.session.dispose();
});

it.each(names)("the question that deletes a folder, for a name with %s", (_, name) => {
  const folder: DecryptedFolder = { id: "a", name, parentId: null, revision: 1, version: "v", updatedAt: "2026-12-31T00:00:00Z", deletedAt: null };
  render(<FolderTree folders={[folder]} selected={null} onSelect={vi.fn()} onCreate={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} />);
  const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
  fireEvent.click(screen.getAllByRole("button", { name: /^Actions for/ })[0]!);
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  expectClean(String(asked.mock.calls[0]![0]));
});

const LONG = "a".repeat(2_700);
it.each([["nothing odd", "Mine"], ["a direction sign", "Mine\u202e"], ["2,700 letters", LONG]])("a vault to confirm with a name with %s", async (_, name) => {
  // What the real client gives for a vault that the account's list lost.
  const server = new FakeServer();
  server.addUser("0190a000-0000-7000-8000-0000000000a1", "a@example.com");
  const accountKey = generateKey();
  const open = async () => {
    const u = server.user("0190a000-0000-7000-8000-0000000000a1");
    return VaultAccount.open({ signedRosters: true, api: server.client("0190a000-0000-7000-8000-0000000000a1"), storage: new MemoryStorage(), userId: "0190a000-0000-7000-8000-0000000000a1", accountKey, userKeys: u.keys });
  };
  const first = await open();
  await first.createVault(name);
  await first.sync();
  first.close();
  await server.client("0190a000-0000-7000-8000-0000000000a1").putSpaceList({ enc: `v1.${"A".repeat(16)}.${"A".repeat(40)}`, baseRevision: server.user("0190a000-0000-7000-8000-0000000000a1").spaceList!.revision });
  server.earlierLists = "none";
  const again = await open();
  await again.sync();
  await again.sync();
  const vaults = await again.ownVaultsToAccept();
  expect(vaults).toHaveLength(1);

  // The screen, with that answer.
  const w = await teamWorld();
  vi.spyOn(w.session.account!, "ownVaultsToAccept").mockImplementation(async () => vaults);
  renderAt(w.session, "/teams");
  const r = within(await screen.findByRole("region", { name: "Vaults to confirm" }));
  const strong = r.getByRole("listitem").querySelector("strong")!;
  expect(strong.textContent).toBe(shownName({ name }));
  expect(strong.textContent!.length).toBeLessThan(160);
  expect(r.getByRole("listitem").innerHTML).not.toContain("\u202e");
  again.close();
  w.session.dispose();
});
