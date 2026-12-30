import { beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { newItemPayload } from "@vault/core";
import { installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { sharedTeam, teamItem, teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

const list = () => within(screen.getByRole("main"));

describe("space switcher", () => {
  it("lists My vault and each confirmed team, and selecting a team shows only its items", async () => {
    const w = await teamWorld();
    const ops = await sharedTeam(w, "Ops");
    await teamItem(w, ops, "Router admin");
    // A team the user accepted but nobody confirmed yet does not show.
    const other = await w.b.createTeam("Secret");
    await w.b.invite(other, "a@example.com");
    const inv = (await w.session.account!.invites()).find((i) => i.teamId === other)!;
    await w.session.account!.acceptInvite(inv.id);
    await w.session.account!.personal.saveItem(null, newItemPayload({ name: "My bank" }), null);

    const user = userEvent.setup();
    renderAt(w.session, "/vault");
    const switcher = (await screen.findByLabelText("Space")) as HTMLSelectElement;
    expect([...switcher.options].map((o) => o.textContent)).toEqual(["My vault", "Team: Ops", "All items"]);
    expect(await list().findByText("My bank")).toBeTruthy();
    expect(list().queryByText("Router admin")).toBeNull();

    await user.selectOptions(switcher, "Team: Ops");
    expect(await list().findByText("Router admin")).toBeTruthy();
    expect(list().queryByText("My bank")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Team: Ops" })).toBeTruthy();
    w.session.dispose();
  });

  it("orders My vault, then vaults by name, then teams by name (as the extension and phone do)", async () => {
    const w = await teamWorld();
    await w.session.account!.createTeam("Zulu");
    await w.session.account!.createVault("Yard");
    await w.session.account!.createTeam("Alpha");
    await w.session.account!.createVault("Boat");
    renderAt(w.session, "/vault");
    const switcher = (await screen.findByLabelText("Space")) as HTMLSelectElement;
    await waitFor(() =>
      expect([...switcher.options].map((o) => o.textContent)).toEqual(["My vault", "Boat", "Yard", expect.stringMatching(/^Team: \(since .*\) Alpha$/), expect.stringMatching(/^Team: \(since .*\) Zulu$/), "All items"]),
    );
    w.session.dispose();
  });

  it("All items search shows results from every space, each labelled with its space", async () => {
    const w = await teamWorld();
    const ops = await sharedTeam(w, "Ops");
    await teamItem(w, ops, "Mail server", "root");
    await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Mail", username: "me" }), null);
    await w.session.account!.personal.saveItem(null, newItemPayload({ name: "Bank" }), null);

    const user = userEvent.setup();
    renderAt(w.session, "/vault?space=all");
    await list().findByText("Bank");
    await user.type(screen.getByLabelText("Search the vault"), "mail");
    await waitFor(() => expect(list().queryByText("Bank")).toBeNull());
    const rows = list().getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const mine = rows.find((r) => r.textContent?.includes("Mail") && !r.textContent.includes("server"))!;
    const theirs = rows.find((r) => r.textContent?.includes("Mail server"))!;
    expect(within(mine).getByText("My vault")).toBeTruthy();
    expect(within(theirs).getByText("Team: Ops")).toBeTruthy();
    w.session.dispose();
  });
});
