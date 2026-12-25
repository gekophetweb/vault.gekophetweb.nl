import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { encryptItem, exportEncrypted, exportPlainJson, generateKey, newItemPayload, type ItemPayload } from "@vault/core";
import { collectExport } from "../export-flow";
import { fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

// Security review 2026-12-25, seventh round.
beforeEach(() => {
  installFastArgon2();
});

describe("signing out a device that signed in after this one", () => {
  async function devices() {
    const server = await fakeServer();
    server.state.sessions[1]!.createdAt = "2026-12-01T10:00:00.000Z"; // after "This browser"
    const { session } = await signedIn(server);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Devices" }));
    await user.click(await r.findByRole("button", { name: "Revoke Old phone" }));
    return { server, session, user, r };
  }

  it("asks for the master password, and does it with that", async () => {
    const { server, session, user, r } = await devices();
    const pw = await r.findByLabelText("Master password");
    expect(server.state.sessions).toHaveLength(2);
    await user.type(pw, "not my password");
    await user.click(r.getByRole("button", { name: "Sign out Old phone" }));
    expect((await r.findByRole("alert")).textContent).toContain("password");
    await user.clear(pw);
    await user.type(pw, server.password);
    await user.click(r.getByRole("button", { name: "Sign out Old phone" }));
    await waitFor(() => expect(r.queryByText("Old phone")).toBeNull());
    expect(r.queryByLabelText("Master password")).toBeNull();
    expect(server.state.sessions).toHaveLength(1);
    session.dispose();
  });

  it("asks for the two-factor code too when the server wants one", async () => {
    const { server, session, user, r } = await devices();
    server.state.twoFactorEnabled = true;
    await user.type(await r.findByLabelText("Master password"), server.password);
    await user.click(r.getByRole("button", { name: "Sign out Old phone" }));
    await user.type(await r.findByLabelText("Code from your authenticator app"), server.state.setupCode);
    await user.click(r.getByRole("button", { name: "Sign out Old phone" }));
    await waitFor(() => expect(r.queryByText("Old phone")).toBeNull());
    session.dispose();
  });
});

describe("emptying the trash of My vault", () => {
  it("takes the password, and takes along what can't be opened only when asked", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.account!.personal;
    const [keep, gone] = [await vault.saveItem(null, newItemPayload({ name: "Keep" }), null), await vault.saveItem(null, newItemPayload({ name: "Gone" }), null)];
    await session.syncAndWait();
    const st = server.state;
    st.items.set(gone, { ...st.items.get(gone)!, deletedAt: new Date().toISOString(), revision: ++st.revision });
    const junk = "0190a000-0000-7000-8000-0000000000f1";
    st.items.set(junk, { id: junk, folderId: null, ...(await encryptItem(generateKey(), junk, newItemPayload({ name: "x" }))), revision: ++st.revision, updatedAt: new Date().toISOString(), deletedAt: null });
    await session.syncAndWait();
    const user = userEvent.setup();
    renderAt(session, "/vault/trash");
    const r = within(await screen.findByRole("region", { name: "Empty trash" }));
    const button = r.getByRole("button", { name: "Empty trash" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.click(button);
    await waitFor(() => expect([...st.items.keys()].sort()).toEqual([keep, junk].sort()));

    const again = within(await screen.findByRole("region", { name: "Empty trash" }));
    await user.click(await again.findByRole("checkbox", { name: /1 item that can't be opened/ }));
    await user.type(again.getByLabelText("Master password"), server.password);
    await user.click(again.getByRole("button", { name: "Empty trash" }));
    await waitFor(() => expect([...st.items.keys()]).toEqual([keep]));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Empty trash" })).toBeNull());
    session.dispose();
  });
});

describe("an item a team member nested thousands of levels deep", () => {
  const deep = '{"0":'.repeat(2600) + "1" + "}".repeat(2600);
  const ID = "0190a000-0000-7000-8000-00000000dead";
  type Encrypts = { key: { encryptItem(id: string, p: ItemPayload): Promise<object> } };

  it.each([
    ["in the item", `{"name":"P","x":${deep}}`],
    ["in a web address", `{"name":"P","urls":[{"url":"https://a.example","x":${deep}}]}`],
  ])("%s: its page says it can't be opened, and the exports have the rest", async (_n, raw) => {
    const w = await teamWorld();
    const team = await sharedTeam(w, "Alpha", "admin");
    await w.b.team(team)!.vault.saveItem(null, newItemPayload({ name: "Honest" }), null);
    await w.b.sync();
    // What a modified app sends: any text at all, under the team's key.
    const spy = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => raw);
    const enc = await (w.b.team(team)!.vault as unknown as Encrypts).key.encryptItem(ID, newItemPayload({ name: "x" }));
    spy.mockRestore();
    w.world.team(team).space.seedItem({ id: ID, folderId: null, deletedAt: null, ...enc } as never);
    await w.session.syncAndWait();
    const page = renderAt(w.session, `/vault/item/${ID}?space=${team}`);
    expect(await screen.findByText("This item can't be opened here")).toBeTruthy();
    page.unmount();
    const data = collectExport(w.session.account!.team(team)!.vault);
    expect(data.items.map((i) => i.payload.name)).toEqual(["Honest"]);
    expect(exportPlainJson(data)).toContain("Honest");
    expect(await exportEncrypted(data, "violet tractor moonlit harbor 42")).toContain("vault-export");
    w.session.dispose();
  });
});

describe("a team closed at an admin's list with another signing key for themselves", () => {
  it("another admin can remove them from the Teams page instead of checking with them", async () => {
    const w = await teamWorld();
    const account = w.session.account!;
    Object.defineProperty(account, "signedRosters", { value: true });
    const row = { id: "closed-team", trustState: "waiting_check" as const, admin: "0190a000-0000-7000-8000-0000000000b2", adminEmail: "b@example.com" };
    const waiting = vi.spyOn(account, "teamsAwaitingCheck").mockReturnValue([row]);
    const remove = vi.spyOn(account, "remove").mockResolvedValue();
    const asked = vi.spyOn(window, "confirm").mockReturnValue(false);
    const page = renderAt(w.session, "/teams");
    expect(await screen.findByText("Waiting for your check with b@example.com")).toBeTruthy();
    // Only where it can be done: a member, or a team that went on since, has just the check.
    expect(screen.queryByRole("button", { name: "Remove b@example.com" })).toBeNull();
    page.unmount();

    waiting.mockReturnValue([{ ...row, canRemove: true, handoverAdmin: row.admin, handoverAdminEmail: row.adminEmail }]);
    renderAt(w.session, "/teams");
    fireEvent.click(await screen.findByRole("button", { name: "Remove b@example.com" }));
    expect(remove).not.toHaveBeenCalled();
    asked.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove b@example.com" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("closed-team", row.admin, { emails: new Map([[row.admin, "b@example.com"]]) }));
    w.session.dispose();
  });
});
