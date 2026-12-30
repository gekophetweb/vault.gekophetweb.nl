import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { encrypt, generateKey, newItemPayload, utf8, wrapKey, type TeamRef } from "@vault/core";
import { itemAad } from "../../../../packages/core/src/item";
import { teamItemKeyAad } from "../../../../packages/core/src/team";
import { REMOVED_BACK_MESSAGE } from "../../../../packages/vault-client/src/rotation";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { B_ID, sharedTeam, teamWorld, type TeamWorld } from "../test/teams";

// Security audit 2026-12-28, thirteenth round: findings 6, 16 and 19 in the web app.
beforeEach(() => {
  installFastArgon2();
});

const moveForm = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Move to team…" }));
  return (await screen.findByRole("heading", { name: /^Move to a/ })).closest("form")!;
};
const ownItem = async (w: TeamWorld) => {
  const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Bank", password: "secret" }), null);
  await w.session.syncAndWait();
  return id;
};

describe("moving an item to a team (findings 6 and 19)", () => {
  it("two teams of the same name are told apart, none is chosen beforehand, and the new name is said", async () => {
    const w = await teamWorld();
    const contractors = await sharedTeam(w, "Contractors");
    const family = await sharedTeam(w, "Family");
    const id = await ownItem(w);
    renderAt(w.session, `/vault/item/${id}`);
    await screen.findByDisplayValue("Bank");
    await w.b.rename(contractors, "Family");
    await act(() => w.session.syncAndWait());
    const form = await moveForm();
    const select = within(form).getByLabelText<HTMLSelectElement>("Team");
    const labels = [...select.options].map((o) => o.text);
    expect(labels).toEqual(["Choose a team…", expect.stringMatching(/^Team: \(since .*\) Family$/), expect.stringMatching(/^Team: \(since .*\) Family$/)]);
    expect(labels[1]).not.toBe(labels[2]);
    expect(select.value).toBe("");
    const move = within(form).getByRole<HTMLButtonElement>("button", { name: "Move to team" });
    expect(move.disabled).toBe(true);
    await userEvent.selectOptions(select, contractors);
    expect(within(form).getByRole("alert").textContent).toContain("“Contractors”");
    await userEvent.selectOptions(select, family);
    expect(within(form).queryByRole("alert")).toBeNull();
    await userEvent.click(move);
    await waitFor(() => expect(w.session.account!.team(family)!.vault.items().map((i) => i.id)).toEqual([id]));
    w.session.dispose();
  });

  it("the only team there is needs no choice", async () => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Ops");
    renderAt(w.session, `/vault/item/${await ownItem(w)}`);
    await screen.findByDisplayValue("Bank");
    expect(within(await moveForm()).getByLabelText<HTMLSelectElement>("Team").value).toBe(team);
    w.session.dispose();
  });

  it("a removed person who is a member again is said there, also when the team has another error", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops", "admin");
    const account = w.session.account!;
    const item = await ownItem(w);
    const views = account.teams().map((t) => ({ ...t, removedBack: ["b"], lastError: { code: "departure_unconfirmed", message: "Something else", at: "2026-12-27T00:00:00.000Z" } }));
    vi.spyOn(account, "teams").mockImplementation(() => views);
    renderAt(w.session, `/vault/item/${item}`);
    await screen.findByDisplayValue("Bank");
    expect(within(await moveForm()).getByRole("alert").textContent).toContain(REMOVED_BACK_MESSAGE);
    w.session.dispose();
  });
});

describe("an item written over by a row this app can't open (finding 16)", () => {
  /** B, with a changed app, writes a payload that says it is of a newer app over the item. */
  async function writtenOver() {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Alpha", "admin");
    const vault = () => w.session.account!.team(team)!.vault;
    const id = await vault().saveItem(null, newItemPayload({ name: "Bank", password: "good" }), null);
    await w.session.syncAndWait();
    await w.b.sync();
    const { key, ref } = (w.b as unknown as { currentKey(id: string): { key: Uint8Array; ref: TeamRef } }).currentKey(team);
    const itemKey = generateKey();
    const row = () => w.world.team(team).space.itemRows.get(id)!;
    await w.world.client(B_ID).putItem(id, {
      teamId: team, keyVersion: ref.keyVersion, folderId: null, wrappedItemKey: await wrapKey(key, itemKey, teamItemKeyAad(ref, id)),
      payloadEnc: await encrypt(itemKey, utf8('{"v":2}'), itemAad(id)), baseRevision: row().revision,
    } as never);
    await w.session.syncAndWait();
    expect(vault().unsupported()).toEqual([{ id, reason: "unsupported_payload", deletedAt: null }]);
    return { w, team, id, row };
  }

  it.each(["the list", "its own page"])("can be moved to the trash from %s, and taken back from there", async (where) => {
    const { w, team, id, row } = await writtenOver();
    renderAt(w.session, where === "the list" ? `/vault?space=${team}` : `/vault/item/${id}?space=${team}`);
    await userEvent.click((await screen.findAllByRole("button", { name: "Move to trash" })).at(-1)!);
    await act(() => w.session.syncAndWait());
    expect(row().deletedAt).not.toBeNull();
    cleanup();
    renderAt(w.session, `/vault?space=${team}`);
    await screen.findByRole("heading", { level: 1, name: "Team: Alpha" });
    expect(screen.queryByText(/Created by a newer version/)).toBeNull();
    cleanup();
    renderAt(w.session, `/vault/trash?space=${team}`);
    const li = (await screen.findByText("An item that can't be opened here")).closest("li")!;
    await userEvent.click(within(li).getByRole("button", { name: "Restore" }));
    await act(() => w.session.syncAndWait());
    expect(row().deletedAt).toBeNull();
    w.session.dispose();
  });
});
