import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload } from "@vault/core";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

// Security audit 2026-12-28, fourteenth round, finding 4: a team whose name only looks like that of another one.
beforeEach(() => {
  installFastArgon2();
});

const day = new Date().toISOString().slice(0, 10);
const dated = (name: string) => expect.stringMatching(new RegExp(`${name} \\(since ${day}, [0-9a-f]{4}\\)$`, "u"));

describe("teams whose names look the same", () => {
  it.each([
    ["a Cyrillic letter", "F\u0430mily", "F\u0430mily"],
    ["a blank braille sign", "Family\u2800", "Family"],
    ["a sign that turns it around", "\u202eylimaF", "ylimaF"],
  ])("with %s: both say since when the user has them where an item is moved to", async (_, name, seen) => {
    const w = await teamWorld();
    await sharedTeam(w, "Family");
    await sharedTeam(w, name);
    const id = await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);
    await w.session.syncAndWait();
    renderAt(w.session, `/vault/item/${id}`);
    await screen.findByDisplayValue("Bank");
    await userEvent.click(screen.getByRole("button", { name: "Move to team…" }));
    const form = (await screen.findByRole("heading", { name: /^Move to a/ })).closest("form")!;
    const labels = [...within(form).getByLabelText<HTMLSelectElement>("Team").options].slice(1).map((o) => o.text);
    expect(labels.sort()).toEqual([dated("^Team: Family"), dated(`^Team: ${seen}`)].sort((a, b) => String(a).localeCompare(String(b))));
    expect(new Set(labels).size).toBe(2);
    w.session.dispose();
  });

  it("the list of teams and a team's own page say it too, and a rename starts from the name alone", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Family");
    const other = await sharedTeam(w, "F\u0430mily", "admin");
    const view = renderAt(w.session, "/teams");
    const list = (await screen.findByRole("heading", { name: "Your teams" })).parentElement!;
    const names = within(list).getAllByRole("listitem").map((li) => li.querySelector("strong")!.textContent);
    expect(names).toHaveLength(2);
    for (const n of names) expect(n).toEqual(dated("^F.mily"));
    view.unmount();
    renderAt(w.session, `/teams/${other}/settings`);
    const title = await screen.findByRole("heading", { level: 1 });
    expect(title.textContent).toEqual(dated("^F\u0430mily"));
    expect(screen.getByDisplayValue("F\u0430mily")).toBeTruthy();
    const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
    await userEvent.click(screen.getByRole("button", { name: /^Leave/ }));
    expect(asked.mock.calls[0]![0]).toMatch(/^Leave F\u0430mily \(since /);
    w.session.dispose();
  });
});
