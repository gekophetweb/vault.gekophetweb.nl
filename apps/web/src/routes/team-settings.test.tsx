import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@vault/api-client";
import { encryptTeamItem, generateKey, newItemPayload } from "@vault/core";
import { MemoryStorage, VaultAccount } from "@vault/vault-client";
import { USER_ID, installFastArgon2 } from "../test/fake-server";
import { renderAt } from "../test/render";
import { B_EMAIL, B_ID, sharedTeam, teamItem, teamWorld, type TeamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

const C_ID = "0190a000-0000-7000-8000-0000000000c3";
const C_EMAIL = "c@example.com";

/** A third user C with their own account, who accepted an invite to `teamId` (not confirmed). */
async function acceptedC(w: TeamWorld, teamId: string, inviter: VaultAccount) {
  w.world.addUser(C_ID, C_EMAIL);
  const c = await VaultAccount.open({
    signedRosters: false,
    api: w.world.client(C_ID),
    storage: new MemoryStorage(),
    userId: C_ID,
    accountKey: generateKey(),
    userKeys: null,
  });
  await inviter.invite(teamId, C_EMAIL);
  const inv = (await c.invites()).find((i) => i.teamId === teamId)!;
  await c.acceptInvite(inv.id);
  return c;
}

const region = (name: string) => within(screen.getByRole("region", { name }));

describe("team settings as an admin", () => {
  it("lists members and invites; Confirm asks for typed fingerprint groups (never shown), then confirms", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const c = await acceptedC(w, teamId, w.session.account!);
    await w.session.account!.invite(teamId, "pending@example.com");
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);

    expect(await screen.findByRole("heading", { level: 1, name: "Ops" })).toBeTruthy();
    const members = region("Members");
    expect(await members.findByText(C_EMAIL)).toBeTruthy();
    expect(members.getByText("a@example.com")).toBeTruthy();
    expect(region("Invites").getByText("pending@example.com")).toBeTruthy();

    await user.click(members.getByRole("button", { name: `Confirm ${C_EMAIL}` }));
    const dialog = within(await screen.findByRole("dialog"));
    // Release A: the fingerprint is never shown here; the admin types the groups C reads out, Confirm waits for them.
    const fp = (await c.myFingerprint()).split(" ");
    expect(dialog.queryByText(fp.join(" "))).toBeNull();
    const confirmButton = dialog.getByRole("button", { name: /^Confirm$/ });
    const inputs = dialog.getAllByLabelText(/^Group \d$/) as HTMLInputElement[];
    expect(inputs).toHaveLength(4);
    for (const input of inputs) await user.type(input, "0000");
    expect(await dialog.findByText(/Those groups don't match/)).toBeTruthy();
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true);
    for (const input of inputs) {
      const n = Number(/^Group (\d)$/.exec(input.labels![0]!.textContent!)![1]);
      await user.clear(input);
      await user.type(input, fp[n - 1]!.toUpperCase());
    }
    await waitFor(() => expect((confirmButton as HTMLButtonElement).disabled).toBe(false));
    await user.click(confirmButton);
    await waitFor(() => expect(w.world.team(teamId).members.get(C_ID)?.status).toBe("confirmed"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await c.sync();
    expect(c.teams().map((t) => t.name)).toEqual(["Ops"]);
    w.session.dispose();
  });

  it("invites by email", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.type(await screen.findByLabelText("Email address"), "new@example.com");
    await user.click(screen.getByRole("button", { name: "Send invite" }));
    expect(await region("Invites").findByText("new@example.com")).toBeTruthy();
    expect(w.world.invites.map((i) => i.email)).toEqual(["new@example.com"]);
    w.session.dispose();
  });

  it("removing a member shows the passwords to change, with the exact notice", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops", "admin");
    await w.session.account!.team(teamId)!.vault.saveItem(null, newItemPayload({ name: "Router" }), null);
    await w.session.syncAndWait();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    // The rotation is held until the notice while it runs has been seen.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.world.rotateGate = () => held;
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const members = region("Members");
    await user.click(await members.findByRole("button", { name: `Remove ${B_EMAIL}` }));
    await waitFor(() => expect(w.world.team(teamId).members.has(B_ID)).toBe(false));
    const notice = `${B_EMAIL} no longer has access. They may have seen or copied these passwords before. Change them to be safe.`;
    // The block is unmounted and mounted again as the members and notes reload after the rotation,
    // so it is looked up afresh each time, never held on to.
    const passwords = () => within(screen.getByRole("region", { name: "Passwords to change" }));
    // While the key is being changed: the notice, without the items (the notes don't list them yet).
    await waitFor(() => expect(w.session.account!.team(teamId)!.rotationPending).toBe(true));
    await waitFor(() => expect(passwords().getByText(notice)).toBeTruthy());
    expect(passwords().queryByText("Router")).toBeNull();
    release();
    await waitFor(() => expect(w.session.account!.team(teamId)!.keyVersion).toBe(2));
    expect(w.session.account!.team(teamId)!.rotationPending).toBe(false);
    // The team's pull of the re-keyed rows settles first (the block re-renders with them).
    await w.session.syncAndWait();
    // Once it is changed: the same notice, with the items to change.
    await waitFor(() => {
      expect(passwords().getByText(notice)).toBeTruthy();
      expect(passwords().getByText("Router")).toBeTruthy();
    });
    await user.click(passwords().getByRole("button", { name: "Mark Router as changed" }));
    await waitFor(() => expect(screen.queryByText("Router")).toBeNull());
    const notes = await w.session.account!.notes(teamId);
    expect(notes.removals[0]!.done).toHaveLength(1);
    w.session.dispose();
  });

  it("two quick Changed clicks both reach the server (saves are serialised)", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops", "admin");
    const vault = w.session.account!.team(teamId)!.vault;
    await vault.saveItem(null, newItemPayload({ name: "Router" }), null);
    await vault.saveItem(null, newItemPayload({ name: "Wifi" }), null);
    await w.session.syncAndWait();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await region("Members").findByRole("button", { name: `Remove ${B_EMAIL}` }));
    await waitFor(() => expect(w.session.account!.team(teamId)!.rotationPending).toBe(false));
    await w.session.syncAndWait();
    const router = await screen.findByRole("button", { name: "Mark Router as changed" });
    const wifi = await screen.findByRole("button", { name: "Mark Wifi as changed" });
    fireEvent.click(router);
    fireEvent.click(wifi);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Passwords to change" })).toBeNull());
    const notes = await w.session.account!.notes(teamId);
    expect(notes.removals[0]!.done).toHaveLength(2);
    w.session.dispose();
  });

  it("a removal that isn't finished shows so, and can be finished or called off", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops", "admin");
    await w.world.client(USER_ID).suspendMember(teamId, B_ID);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const members = region("Members");
    expect(await members.findByText(/Can't open this team any more/)).toBeTruthy();
    expect(members.queryByLabelText(`Role of ${B_EMAIL}`)).toBeNull();
    await user.click(members.getByRole("button", { name: `Give ${B_EMAIL} access back` }));
    await waitFor(() => expect(w.world.team(teamId).members.get(B_ID)!.suspended).toBe(false));
    expect(await members.findByLabelText(`Role of ${B_EMAIL}`)).toBeTruthy();
    w.session.dispose();
  });

  it("finishing one removal says it also finishes the others, and passes them along", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops", "admin");
    await w.world.client(USER_ID).suspendMember(teamId, B_ID);
    const account = w.session.account!;
    // A second member whose removal isn't finished either (only in the list the page shows).
    const C_ID = "0190a000-0000-7000-8000-0000000000c3";
    const members = account.members.bind(account);
    vi.spyOn(account, "members").mockImplementation(async (id) => {
      const list = await members(id);
      const b = list.members.find((m) => m.userId === B_ID)!;
      return { ...list, members: [...list.members, { ...b, userId: C_ID, email: "c@example.com" }] };
    });
    const remove = vi.spyOn(account, "remove").mockResolvedValue(undefined as never);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    await user.click(await region("Members").findByRole("button", { name: `Finish removing ${B_EMAIL}` }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("This also finishes removing c@example.com."));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(teamId, B_ID, expect.objectContaining({ alongWith: [C_ID], emails: new Map([[B_ID, "b@example.com"], [C_ID, "c@example.com"]]) })));
    w.session.dispose();
  });

  it("empties the trash after asking", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const vault = w.session.account!.team(teamId)!.vault;
    const id = await vault.saveItem(null, newItemPayload({ name: "Old" }), null);
    await vault.deleteItem(id);
    await w.session.syncAndWait();
    const asked = vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const trash = within(await screen.findByRole("region", { name: "Trash" }));
    await user.click(trash.getByRole("button", { name: "Empty trash" }));
    expect(asked).toHaveBeenCalledWith(expect.stringContaining("1 item"));
    expect(await trash.findByText("The trash is empty.")).toBeTruthy();
    expect(w.world.team(teamId).space.itemRows.size).toBe(0);
    w.session.dispose();
  });

  it("deletes what no key opens only when asked, with the password (security review 2026-12-25, eighth round)", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops", "admin");
    const keep = await teamItem(w, teamId, "Keep");
    const junkId = "0190a0a0-0000-7000-8000-000000000001";
    const sealed = await encryptTeamItem(generateKey(), { teamId, keyVersion: 1 }, junkId, newItemPayload({ name: "x" }));
    await w.world.client(B_ID).putItem(junkId, { teamId, keyVersion: 1, folderId: null, baseRevision: null, ...sealed });
    await w.session.syncAndWait();
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const trash = within(await screen.findByRole("region", { name: "Trash" }));
    const box = await trash.findByRole("checkbox", { name: "Also delete 1 item that can't be opened" });
    expect(trash.queryByLabelText("Master password")).toBeNull();
    await user.click(box);
    await user.type(trash.getByLabelText("Master password"), w.server.password);
    await user.click(trash.getByRole("button", { name: "Delete for good" }));
    await waitFor(() => expect([...w.world.team(teamId).space.itemRows.keys()]).toEqual([keep]));
    await waitFor(() => expect(trash.queryByRole("checkbox")).toBeNull());
    w.session.dispose();
  });

  it("renames the team and shows the activity log", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    w.server.state.teamAudit = [{ event: "team_created", actorEmail: "a@example.com", createdAt: "2026-11-27T10:00:00.000Z" }];
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await within(await screen.findByRole("region", { name: "Activity" })).findByText(/team_created|Team created/)).toBeTruthy();
    const name = region("Team name").getByLabelText("Name");
    await user.clear(name);
    await user.type(name, "Platform");
    await user.click(screen.getByRole("button", { name: "Rename" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Platform" })).toBeTruthy();
    expect(w.session.account!.team(teamId)!.name).toBe("Platform");
    w.session.dispose();
  });

  it("shows older activity a page at a time", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    w.server.state.teamAuditPage = 2;
    w.server.state.teamAudit = [3, 2, 1].map((n) => ({
      id: `0190a0a0-0000-7000-8000-00000000000${n}`,
      event: "team_invited",
      actorEmail: "a@example.com",
      detail: `m${n}@example.com`,
      createdAt: `2026-11-2${n}T10:00:00.000Z`,
    }));
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText(/m2@example.com/)).toBeTruthy();
    expect(screen.queryByText(/m1@example.com/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show older" }));
    expect(await screen.findByText(/m1@example.com/)).toBeTruthy();
    expect(screen.getByText(/m3@example.com/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show older" })).toBeNull();
    w.session.dispose();
  });

  it("deletes the team after the master password", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const del = within(await screen.findByRole("region", { name: "Delete team" }));
    await user.type(del.getByLabelText("Master password"), w.server.password);
    await user.click(del.getByRole("button", { name: "Delete team" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Teams" })).toBeTruthy();
    expect(w.world.teams.has(teamId)).toBe(false);
    expect(w.session.account!.teams()).toEqual([]);
    expect(JSON.stringify(w.world.calls)).not.toContain(w.server.password);
    w.session.dispose();
  });
});

describe("team settings as a member", () => {
  it("shows members (emails, roles) and Leave team, and no admin controls", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const members = region("Members");
    const bRow = within((await members.findByText(B_EMAIL)).closest("li")!);
    expect(bRow.getByText("Admin")).toBeTruthy();
    const aRow = within(members.getByText("a@example.com").closest("li")!);
    expect(aRow.getByText("Member")).toBeTruthy();

    for (const name of [/^Confirm/, /^Remove/, "Send invite", "Rename", "Delete team"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    // No role selects (the space switcher in the sidebar is the only one on the page).
    expect(within(screen.getByRole("main")).queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("region", { name: "Invites" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Activity" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Leave team" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Teams" })).toBeTruthy();
    expect(w.world.team(teamId).members.has(USER_ID)).toBe(false);
    expect(w.session.account!.teams()).toEqual([]);
    w.session.dispose();
  });
});

describe("team settings: a warning about the key this device holds", () => {
  /** `account.teams()` with `lastError` set on `teamId` (stable until the account's own view changes). */
  function withError(account: VaultAccount, teamId: string, lastError: { code: string; message: string; at: string }) {
    const teams = account.teams.bind(account);
    let seen: ReturnType<typeof teams> | null = null;
    let shown: ReturnType<typeof teams> = [];
    vi.spyOn(account, "teams").mockImplementation(() => {
      const now = teams();
      if (now !== seen) {
        seen = now;
        shown = now.map((t) => (t.id === teamId ? { ...t, lastError } : t));
      }
      return shown;
    });
  }

  it("team_key_untrusted shows its message as a warning, not as a failed key change", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    const message = "Another of your devices trusts a different key for this team. Check that device.";
    withError(w.session.account!, teamId, { code: "team_key_untrusted", message, at: "2026-12-10T00:00:00.000Z" });
    renderAt(w.session, `/teams/${teamId}/settings`);
    const warning = await screen.findByText(message);
    expect(warning.className).toContain("notice-warn");
    expect(screen.queryByText(/The team key could not be changed/)).toBeNull();
    w.session.dispose();
  });

  it("any other error is a failed key change", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    withError(w.session.account!, teamId, { code: "network", message: "offline", at: "2026-12-10T00:00:00.000Z" });
    renderAt(w.session, `/teams/${teamId}/settings`);
    const failed = await screen.findByText("The team key could not be changed: offline");
    expect(failed.className).toContain("notice-danger");
    w.session.dispose();
  });
});

describe("team settings: allowed networks", () => {
  it("an admin sees the list and their current IP, and saves one entry per line", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    w.server.state.ipAllowlist = ["10.0.0.0/8"];
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const block = within(await screen.findByRole("region", { name: "Allowed networks" }));
    expect(await block.findByText(/Your current IP: 203\.0\.113\.9/)).toBeTruthy();
    // Locked out admins can't undo it: the block says how that happens.
    expect(block.getByText(/Add both your IPv4 and IPv6 address/)).toBeTruthy();
    expect(block.getByText(/an address that changes \(most home connections\)/)).toBeTruthy();
    const box = block.getByLabelText("IP addresses, ranges and host names, one per line") as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe("10.0.0.0/8"));
    await user.clear(box);
    await user.type(box, " 203.0.113.9 {enter}{enter}10.0.0.0/8");
    await user.click(block.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(w.server.state.requests.some((r) => r.path.endsWith("/ip-allowlist") && JSON.stringify(r.body) === JSON.stringify({ entries: ["203.0.113.9", "10.0.0.0/8"], previous: ["10.0.0.0/8"] }))).toBe(true));
    await waitFor(() => expect(box.value).toBe("203.0.113.9/32\n10.0.0.0/8"));
    w.session.dispose();
  });

  it("saves host names and comments as typed, one entry per line", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const block = within(await screen.findByRole("region", { name: "Allowed networks" }));
    await block.findByText(/Your current IP: 203\.0\.113\.9/);
    expect(block.getByText(/Comments aren't encrypted/)).toBeTruthy();
    expect(block.getByText(/whoever manages its DNS decides who gets in/)).toBeTruthy();
    const box = block.getByLabelText("IP addresses, ranges and host names, one per line") as HTMLTextAreaElement;
    await user.type(box, "203.0.113.9 # Home, upstairs{enter}remote.example.com # RDP");
    await user.click(block.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(box.value).toBe("203.0.113.9/32 # Home, upstairs\nremote.example.com # RDP"));
    expect(w.server.state.ipAllowlist).toEqual(["203.0.113.9/32 # Home, upstairs", "remote.example.com # RDP"]);
    w.session.dispose();
  });

  it("nothing can be typed or saved before the list was read; a failed read can be tried again", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    w.server.state.ipAllowlist = ["10.0.0.0/8"];
    vi.spyOn(w.session.api, "teamIpAllowlist").mockRejectedValueOnce(new ApiError("network", "offline"));
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const block = within(await screen.findByRole("region", { name: "Allowed networks" }));
    const again = await block.findByRole("button", { name: "Try again" });
    const box = block.getByLabelText("IP addresses, ranges and host names, one per line") as HTMLTextAreaElement;
    const save = block.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect([box.disabled, save.disabled]).toEqual([true, true]);
    await user.click(again);
    await waitFor(() => expect(box.value).toBe("10.0.0.0/8"));
    expect([box.disabled, save.disabled]).toEqual([false, false]);
    w.session.dispose();
  });

  it("shows why a list that would lock the admin out was refused", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    w.server.state.ipLockOut = true;
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const block = within(await screen.findByRole("region", { name: "Allowed networks" }));
    await block.findByText(/Your current IP: 203\.0\.113\.9/);
    await user.type(block.getByLabelText("IP addresses, ranges and host names, one per line"), "10.0.0.0/8");
    await user.click(block.getByRole("button", { name: "Save" }));
    expect((await block.findByRole("alert")).textContent).toMatch(/must include the network you are on now/);
    w.session.dispose();
  });

  it("names the host name that was refused, but no link of the server's (security review 2026-12-23)", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const message = "No IP address found for a.example.com. See https://evil.example/help";
    vi.spyOn(w.session.api, "setTeamIpAllowlist").mockRejectedValue(new ApiError("validation", message, 400, { code: "validation", message }, true));
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const block = within(await screen.findByRole("region", { name: "Allowed networks" }));
    await block.findByText(/Your current IP: 203\.0\.113\.9/);
    await user.type(block.getByLabelText("IP addresses, ranges and host names, one per line"), "A.example.com # Office");
    await user.click(block.getByRole("button", { name: "Save" }));
    const text = (await block.findByRole("alert")).textContent;
    expect(text).toContain("No IP address found for a.example.com.");
    expect(text).not.toContain("evil.example");
    w.session.dispose();
  });

  it("shows the list as it is now when another admin saved first", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    const user = userEvent.setup();
    renderAt(w.session, `/teams/${teamId}/settings`);
    const block = within(await screen.findByRole("region", { name: "Allowed networks" }));
    const box = block.getByLabelText("IP addresses, ranges and host names, one per line") as HTMLTextAreaElement;
    await block.findByText(/Your current IP: 203\.0\.113\.9/);
    w.server.state.ipAllowlist = ["198.51.100.0/24", "203.0.113.9/32"];
    await user.type(box, "10.0.0.0/8");
    await user.click(block.getByRole("button", { name: "Save" }));
    expect((await block.findByRole("alert")).textContent).toMatch(/Another admin changed the allowed networks/);
    await waitFor(() => expect(box.value).toBe("198.51.100.0/24\n203.0.113.9/32"));
    // Saving again is over the list now shown.
    await user.click(block.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(block.queryByRole("alert")).toBeNull());
    expect(w.server.state.ipAllowlist).toEqual(["198.51.100.0/24", "203.0.113.9/32"]);
    w.session.dispose();
  });

  it("a member doesn't see it", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByRole("heading", { level: 1, name: "Ops" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Allowed networks" })).toBeNull();
    w.session.dispose();
  });

  it("a team used from outside its networks says so", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    w.world.team(teamId).ipRestricted = true;
    await w.session.syncAndWait();
    renderAt(w.session, `/teams/${teamId}/settings`);
    expect(await screen.findByText("This team can only be used from approved networks. You're not on one right now.")).toBeTruthy();
    w.session.dispose();
  });
});
