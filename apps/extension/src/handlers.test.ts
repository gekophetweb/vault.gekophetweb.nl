import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { newItemPayload } from "@vault/core";
import { CONFLICT_FIELD, type Vault } from "@vault/vault-client";
import { handle, serverMessage } from "./handlers";
import type { BuiltOn, ItemRow, ItemsView, PopupState, Request } from "./messages";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { local } from "./storage/stores";
import { fakeServer, installFastArgon2 } from "./test/fake-server";
import { CLIPBOARD_ALARM } from "./alarm-names";
import { APP_VERSION } from "./version";

let db = 0;
const EMAIL = "a@example.com";
const own = () => ({ id: browser.runtime.id });
const MISMATCH_MESSAGE =
  "A team's key doesn't match the one your account trusts, so it stays closed here. Signing out of the extension and in again drops this browser's copy of the team; resetting the team's trusted key is done in the web app.";
const HELD_KEY_MISMATCH_MESSAGE =
  "Another of your devices trusts a different key for a team, so it stays closed here. If this browser has the right key, reset the team's trusted key in the web app or on your phone, on a device that has the right key too. The extension can't make its own key the trusted one, so if only this browser has the right key, it can't become the trusted key.";
type Server = Awaited<ReturnType<typeof fakeServer>>;

async function signedIn(server: Server) {
  const s = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch, deviceName: "Chrome extension" });
  await s.ready;
  await s.signIn(EMAIL, server.password);
  await s.account()!.personal.idle();
  return s;
}
const ask = async <T>(s: ExtensionSession, req: Request): Promise<T> => {
  const res = await handle(s, req, own());
  if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
  return res.value as T;
};

/** A fake team over the real account: only what the handlers read. */
function addTeam(s: ExtensionSession, opts: { id: string; name: string; unverified: boolean; rejoined?: string[]; kind?: "team" | "personal" }) {
  const vault = s.account()!.personal; // stand-in; replaced below by a distinct object
  const teamVault = Object.create(vault) as typeof vault;
  const view = { id: opts.id, name: opts.name, unverified: opts.unverified, kind: opts.kind ?? "team", vault: teamVault };
  return addSpaces(s, [view], teamVault, opts.rejoined);
}

function addSpaces(s: ExtensionSession, initial: { id: string; name: string; unverified: boolean; kind: "team" | "personal"; vault: unknown }[], teamVault: Vault, rejoinedIds?: string[]) {
  const acct = s.account()!;
  let teams = initial;
  let rejoined = [...(rejoinedIds ?? [])];
  const spaces = () => teams;
  vi.spyOn(acct, "personalVaults").mockImplementation(() => spaces().filter((t) => t.kind === "personal") as never);
  vi.spyOn(acct, "realTeams").mockImplementation(() => spaces().filter((t) => t.kind === "team") as never);
  vi.spyOn(acct, "teams").mockImplementation(() => teams as never);
  vi.spyOn(acct, "team").mockImplementation((id) => teams.find((t) => t.id === id) as never);
  vi.spyOn(acct, "rejoinedTeams").mockImplementation(() => rejoined);
  vi.spyOn(acct, "acknowledgeTeam").mockImplementation(async (id) => {
    if (!teams.some((t) => t.id === id) && !rejoined.includes(id)) throw new Error("unknown space");
    rejoined = rejoined.filter((r) => r !== id);
    teams = teams.map((t) => (t.id === id ? { ...t, unverified: false } : t));
  });
  return teamVault;
}

describe("handle", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("refuses requests from a tab or another extension", async () => {
    const server = await fakeServer();
    const s = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch });
    const fromTab = await handle(s, { type: "state" }, { id: browser.runtime.id, tab: { id: 1 } } as never);
    expect(fromTab).toMatchObject({ ok: false, code: "forbidden" });
    const other = await handle(s, { type: "state" }, { id: "someone-else" });
    expect(other).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("reports the anon state", async () => {
    const server = await fakeServer();
    const s = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch });
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st).toMatchObject({ version: APP_VERSION, phase: "anon", autoLockMinutes: 15, vaultChoice: "all", teamsToConfirm: [] });
    expect(st.vaults).toEqual([]);
  });

  it("signs in, lists and saves personal items", async () => {
    const server = await fakeServer();
    const s = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch, deviceName: "Chrome extension" });
    await ask(s, { type: "signIn", email: EMAIL, password: server.password });
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.phase).toBe("unlocked");
    expect(st.vaults).toEqual([{ id: "personal", name: "My vault", kind: "main" }]);
    const id = await ask<string>(s, {
      type: "saveItem", id: null, vault: "personal", folderId: null,
      payload: newItemPayload({ name: "Example", urls: [{ url: "https://example.com/" }] }),
    });
    const view = await ask<ItemsView>(s, { type: "items", query: "", tabUrl: "https://example.com/x" });
    expect(view.items.map((r) => r.id)).toEqual([id]);
    expect(view.suggested[0]).toMatchObject({ id, vault: "personal", vaultName: "My vault", match: "domain" });
    expect(await ask<ItemRow>(s, { type: "item", vault: "personal", id })).toMatchObject({ id, vaultName: "My vault", payload: { name: "Example" } });
    await ask(s, { type: "deleteItem", id, vault: "personal" });
    expect(await ask(s, { type: "item", vault: "personal", id })).toBeNull();
    expect(await ask(s, { type: "item", vault: "gone", id })).toBeNull();
    expect((await ask<ItemsView>(s, { type: "items", query: "", tabUrl: null })).items).toEqual([]);
    const folders = await ask<unknown[]>(s, { type: "folders", vault: "personal" });
    expect(folders).toEqual([]);
  });

  it("reports the pending count", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    expect(await ask<number>(s, { type: "pendingCount" })).toBe(0);
    server.state.offline = true;
    await ask(s, { type: "saveItem", id: null, vault: "personal", folderId: null, payload: newItemPayload({ name: "Offline" }) });
    expect(await ask<number>(s, { type: "pendingCount" })).toBeGreaterThan(0);
  });

  it("keeps an unverified team out of the vaults until acknowledged", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const teamVault = addTeam(s, { id: "t1", name: "Team One", unverified: true });
    vi.spyOn(teamVault, "items").mockReturnValue([
      { id: "ti", folderId: null, revision: 1, updatedAt: "", deletedAt: null, version: "v", payload: newItemPayload({ name: "Team item" }) },
    ]);
    let st = await ask<PopupState>(s, { type: "state" });
    expect(st.vaults.map((v) => v.id)).toEqual(["personal"]);
    expect(st.teamsToConfirm).toEqual([{ id: "t1", name: "Team One" }]);
    let view = await ask<ItemsView>(s, { type: "items", query: "", tabUrl: null });
    expect(view.items).toEqual([]);

    await ask(s, { type: "acknowledgeTeam", teamId: "t1" });
    st = await ask<PopupState>(s, { type: "state" });
    expect(st.vaults).toEqual([{ id: "personal", name: "My vault", kind: "main" }, { id: "t1", name: "Team One", kind: "team" }]);
    expect(st.teamsToConfirm).toEqual([]);
    view = await ask<ItemsView>(s, { type: "items", query: "", tabUrl: null });
    expect(view.items).toMatchObject([{ id: "ti", vault: "t1", vaultName: "Team: Team One", team: true }]);
  });

  it("spaces carry kind and are ordered: My vault, personal vaults by name, teams", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const v = s.account()!.personal;
    addSpaces(
      s,
      [
        { id: "t1", name: "Alpha team", unverified: false, kind: "team", vault: Object.create(v) },
        { id: "p2", name: "Zed", unverified: false, kind: "personal", vault: Object.create(v) },
        { id: "p1", name: "Archive", unverified: false, kind: "personal", vault: Object.create(v) },
        { id: "t0", name: "Beta team", unverified: true, kind: "team", vault: Object.create(v) },
      ],
      v,
    );
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.vaults).toEqual([
      { id: "personal", name: "My vault", kind: "main" },
      { id: "p1", name: "Archive", kind: "personal" },
      { id: "p2", name: "Zed", kind: "personal" },
      { id: "t1", name: "Alpha team", kind: "team" },
    ]);
    expect(st.teamsToConfirm).toEqual([{ id: "t0", name: "Beta team" }]);
  });

  it("renames and deletes an extra personal vault, and nothing else", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const acct = s.account()!;
    const v = acct.personal;
    addSpaces(
      s,
      [
        { id: "p1", name: "Archive", unverified: false, kind: "personal", vault: Object.create(v) },
        { id: "p0", name: "New", unverified: true, kind: "personal", vault: Object.create(v) },
        { id: "t1", name: "Team", unverified: false, kind: "team", vault: Object.create(v) },
      ],
      v,
    );
    const rename = vi.spyOn(acct, "rename").mockResolvedValue();
    const del = vi.spyOn(acct, "deleteTeam").mockResolvedValue();

    await ask(s, { type: "renameVault", id: "p1", name: "  Old stuff " });
    expect(rename).toHaveBeenCalledWith("p1", "Old stuff");
    for (const id of ["personal", "t1", "p0", "nope"]) {
      expect(await handle(s, { type: "renameVault", id, name: "X" }, own())).toMatchObject({ ok: false, code: "unknown_vault" });
      expect(await handle(s, { type: "deleteVault", id, password: server.password }, own())).toMatchObject({ ok: false, code: "unknown_vault" });
    }
    expect(await handle(s, { type: "renameVault", id: "p1", name: "  " }, own())).toMatchObject({ ok: false, code: "invalid_argument" });
    expect(rename).toHaveBeenCalledTimes(1);

    expect(await handle(s, { type: "deleteVault", id: "p1", password: "wrong" }, own())).toMatchObject({ ok: false, code: "wrong_password" });
    expect(del).not.toHaveBeenCalled();

    await local.setVaultChoice("p1");
    await ask(s, { type: "deleteVault", id: "p1", password: server.password, totpCode: "123456" });
    expect(del).toHaveBeenCalledWith("p1", expect.any(String), "123456");
    expect(del.mock.calls[0]![1]).not.toBe(server.password);
    expect(await local.getVaultChoice()).toBe("all");
  });

  it("counts an unverified personal vault to confirm once, even if also rejoined", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const v = s.account()!.personal;
    addSpaces(s, [{ id: "p1", name: "Archive", unverified: true, kind: "personal", vault: Object.create(v) }], v, ["p1", "t9"]);
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.teamsToConfirm).toEqual([{ id: "p1", name: "Archive" }, { id: "t9", name: null }]);
  });

  it("lists a rejoined team to confirm without a name", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    vi.spyOn(s.account()!, "rejoinedTeams").mockReturnValue(["t9"]);
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.teamsToConfirm).toEqual([{ id: "t9", name: null }]);
  });

  it("warns while the account's signing key isn't the user's", async () => {
    const s = await signedIn(await fakeServer());
    expect((await ask<PopupState>(s, { type: "state" })).status.warnings).toEqual([]);
    vi.spyOn(s.account()!, "signKeyNotOurs").mockReturnValue(true);
    expect((await ask<PopupState>(s, { type: "state" })).status.warnings).toEqual([expect.stringMatching(/signing key on your account isn't yours.*don't save anything in a team/i)]);
  });

  it("says when this browser waits to be confirmed, hides its closed teams from the check list, and vouches only then", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const acct = s.account()!;
    expect((await ask<PopupState>(s, { type: "state" })).deviceUnvouched).toBe(false);
    // Not waiting: nothing to vouch for.
    const refused = await handle(s, { type: "vouchDevice" }, own());
    expect(refused).toMatchObject({ ok: false, code: "not_waiting" });

    let unvouched = true;
    vi.spyOn(acct, "deviceUnvouched").mockImplementation(() => unvouched);
    vi.spyOn(acct, "teamsAwaitingCheck").mockReturnValue([{ id: "t3", trustState: "unverifiable" }]);
    Object.defineProperty(acct, "signedRosters", { value: true });
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.deviceUnvouched).toBe(true);
    expect(st.teamsAwaitingCheck).toEqual([]);
    const vouch = vi.spyOn(acct, "vouchThisDevice").mockImplementation(async () => {
      unvouched = false;
    });
    await ask(s, { type: "vouchDevice" });
    expect(vouch).toHaveBeenCalledTimes(1);
    expect((await ask<PopupState>(s, { type: "state" })).deviceUnvouched).toBe(false);
  });

  it("lists teams waiting for a check or in conflict only when signed member lists are on", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const acct = s.account()!;
    const teamVault = addTeam(s, { id: "t1", name: "Team Blue", unverified: false });
    const open = { id: "t1", name: "Team Blue", unverified: false, kind: "team", vault: teamVault, trustState: "waiting_check" };
    vi.spyOn(acct, "teams").mockImplementation(() => [open] as never);
    vi.spyOn(acct, "realTeams").mockImplementation(() => [open] as never);
    vi.spyOn(acct, "teamsAwaitingCheck").mockReturnValue([{ id: "t2", trustState: "conflict" }]);
    // Release A (signed lists off): nothing new.
    Object.defineProperty(acct, "signedRosters", { value: false });
    expect((await ask<PopupState>(s, { type: "state" })).teamsAwaitingCheck).toEqual([]);
    Object.defineProperty(acct, "signedRosters", { value: true });
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.teamsAwaitingCheck).toEqual([
      { id: "t2", name: null, trustState: "conflict", admin: "an admin of this team" },
      { id: "t1", name: "Team Blue", trustState: "waiting_check", admin: "an admin of Team Blue" },
    ]);
  });

  it("a team to confirm or to check says since when the user has it, like everywhere (security audit 2026-12-28, fourteenth round)", async () => {
    const s = await signedIn(await fakeServer());
    const a = s.account()!;
    const team = (id: string, more: object) => ({ id, name: "Family", since: `2026-12-1${id}`, unverified: false, kind: "team", role: "admin", vault: a.personal, ...more });
    vi.spyOn(a, "teams").mockReturnValue([team("1", { unverified: true }), team("2", { trustState: "waiting_check" }), team("3", { rotationPending: true })] as never);
    Object.defineProperty(a, "signedRosters", { value: true });
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.teamsToConfirm).toEqual([{ id: "1", name: "(since 2026-12-11) Family" }]);
    expect(st.teamsAwaitingCheck).toEqual([{ id: "2", name: "(since 2026-12-12) Family", trustState: "waiting_check", admin: "an admin of (since 2026-12-12) Family" }]);
    expect(st.status.lastError).toContain("Removing someone from (since 2026-12-13) Family isn't finished");
  });

  it("a failing sync doesn't hide what is wrong with a team or the list of teams (security review 2026-12-23)", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const a = s.account()!;
    const at = "2026-12-23T00:00:00.000Z";
    const team = (id: string, code: string) => ({ id, name: id, unverified: false, kind: "team", role: "member", vault: a.personal, lastError: { code, message: `about ${code}`, at } });
    vi.spyOn(a, "teams").mockReturnValue([team("Ops", "roster_untrusted"), team("Dev", "team_trust_conflict"), team("Web", "conflict")] as never);
    const list = vi.spyOn(a, "spaceListError").mockReturnValue({ code: "space_list_rollback", message: "An older list came back", at });
    vi.spyOn(a.personal, "status").mockReturnValue({ ...a.personal.status(), lastError: { code: "internal", message: "Server error", at }, warning: null });
    const ask1 = async () => (await ask<PopupState>(s, { type: "state" })).status;
    expect(await ask1()).toMatchObject({ lastError: "Server error", warnings: ["Team: Ops: about roster_untrusted", "Team: Dev: about team_trust_conflict", "An older list came back"] });
    // Not reaching the server is no warning.
    list.mockReturnValue({ code: "network", message: "Network error", at });
    expect((await ask1()).warnings).toHaveLength(2);
    // Someone who was removed is back: also when the team reports something else (security audit 2026-12-27, finding 15).
    const back = [{ ...team("Ops", "roster_untrusted"), removedBack: ["b"] }, { ...team("Web", "conflict"), removedBack: ["b"] }];
    vi.spyOn(a, "teams").mockReturnValue(back as never);
    const said = expect.stringMatching(/^Team: (Ops|Web): Someone you removed from this team is a member now/) as string;
    expect(await ask1()).toMatchObject({ lastError: "Server error", warnings: ["Team: Ops: about roster_untrusted", said, said] });
  });

  it("says that a team is closed here because its list has another key for the user (security review 2026-12-26, finding 10)", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    vi.spyOn(s.account()!, "closedWarnings").mockReturnValue([{ id: "t9", message: "About your key." }]);
    expect((await ask<PopupState>(s, { type: "state" })).status.warnings).toEqual(["A team that isn't shown here: About your key."]);
  });

  it("status says what a mismatched team that can't be checked again here needs, without hiding a sync error", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    expect((await ask<PopupState>(s, { type: "state" })).status.lastError).toBeNull();
    // No key held here (a first-key or reset-anchor mismatch): signing out and in again is the way out.
    const details = vi
      .spyOn(s.account()!, "mismatchedTeamDetails")
      .mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 2, canCheckAgain: false, heldKeyMismatch: false }]);
    const st = await ask<PopupState>(s, { type: "state" });
    expect(st.status).toMatchObject({ lastError: null, warnings: [MISMATCH_MESSAGE] });
    expect(st.teamsToCheck).toEqual([]);
    expect(st.vaults.map((v) => v.id)).toEqual(["personal"]);
    // A key held here from before the anchor: signing in again would take the server's offer, so no
    // sign-out advice; the reset (on a device that has the right key) keeps that device's key.
    details.mockReturnValue([{ id: "t9", name: null, role: "member", memberCount: 2, canCheckAgain: false, heldKeyMismatch: true }]);
    const held = await ask<PopupState>(s, { type: "state" });
    expect(held.status).toMatchObject({ lastError: null, warnings: [HELD_KEY_MISMATCH_MESSAGE] });
    expect(held.status.warnings.join()).not.toMatch(/sign/i);
    expect(held.teamsToCheck).toEqual([]);
    // One that can be checked again is offered in the popup instead.
    details.mockReturnValue([{ id: "t9", name: "Ops", role: "member", memberCount: 2, canCheckAgain: true, heldKeyMismatch: true }]);
    const st2 = await ask<PopupState>(s, { type: "state" });
    expect(st2.status).toMatchObject({ lastError: null, warnings: [] });
    expect(st2.teamsToCheck).toEqual([{ id: "t9", name: "Ops" }]);
    details.mockReturnValue([]);
    expect((await ask<PopupState>(s, { type: "state" })).status.lastError).toBeNull();
  });

  it("status shows a team's warning about its key (team_key_untrusted)", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const message = "Another of your devices trusts a different key for this team. Check that device.";
    const acct = s.account()!;
    const view = { id: "t1", name: "Ops", unverified: false, kind: "team", vault: acct.personal, lastError: { code: "team_key_untrusted", message, at: "2026-12-10T00:00:00.000Z" } };
    vi.spyOn(acct, "teams").mockReturnValue([view] as never);
    expect((await ask<PopupState>(s, { type: "state" })).status).toEqual({ pending: 0, rejected: 0, lastError: null, warnings: [`Team: Ops: ${message}`] });
  });

  it("status lists what every vault warns about, next to another vault's sync error", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const teamVault = addTeam(s, { id: "t1", name: "Ops", unverified: false });
    const at = "2026-12-23T00:00:00.000Z";
    const older = { code: "older_copy_returned", message: "The server brought back an older version.", at };
    const status = { ...teamVault.status(), pending: 0 };
    vi.spyOn(teamVault, "status").mockReturnValue({ ...status, lastError: older, warning: older });
    vi.spyOn(s.account()!.personal, "status").mockReturnValue({ ...status, lastError: { code: "internal", message: "Server error", at }, warning: null });
    expect((await ask<PopupState>(s, { type: "state" })).status).toEqual({
      pending: 0,
      rejected: 0,
      lastError: "Server error",
      warnings: ["Team: Ops: The server brought back an older version."],
    });
  });

  it("status shows a failed key change, and a removal this admin started that isn't finished", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const acct = s.account()!;
    const base = { id: "t1", name: "Ops", unverified: false, kind: "team", vault: acct.personal, role: "admin", rotationPending: false, lastError: null };
    const teams = vi.spyOn(acct, "teams");
    teams.mockReturnValue([{ ...base, lastError: { code: "conflict", message: "Rotation failed", at: "2026-12-14T00:00:00.000Z" } }] as never);
    expect((await ask<PopupState>(s, { type: "state" })).status.lastError).toBe("Rotation failed");
    teams.mockReturnValue([{ ...base, rotationPending: true }] as never);
    expect((await ask<PopupState>(s, { type: "state" })).status.lastError).toContain("Removing someone from Ops isn't finished");
    teams.mockReturnValue([{ ...base, role: "member", rotationPending: true }] as never);
    expect((await ask<PopupState>(s, { type: "state" })).status.lastError).toBeNull();
  });

  it("saves into a team's vault", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const teamVault = addTeam(s, { id: "t1", name: "Team One", unverified: false });
    const save = vi.spyOn(teamVault, "saveItem").mockResolvedValue("new-id");
    const payload = newItemPayload({ name: "X" });
    const id = await ask<string>(s, { type: "saveItem", id: null, vault: "t1", folderId: null, payload });
    expect(id).toBe("new-id");
    expect(save).toHaveBeenCalledWith(null, payload, null);
    const del = vi.spyOn(teamVault, "deleteItem").mockResolvedValue();
    await ask(s, { type: "deleteItem", id: "new-id", vault: "t1" });
    expect(del).toHaveBeenCalledWith("new-id");
  });

  it("an edit carries the version it started from: a remote change in between becomes a conflict copy", async () => {
    const server = await fakeServer();
    const a = await signedIn(server);
    const b = await signedIn(server);
    const id = await ask<string>(a, { type: "saveItem", id: null, vault: "personal", folderId: null, payload: newItemPayload({ name: "Bank", password: "base" }) });
    await a.account()!.personal.sync();
    await b.account()!.personal.sync();
    // The popup opens the item on A ...
    const row = await ask<ItemRow>(a, { type: "item", vault: "personal", id });
    const builtOn: BuiltOn = { id, revision: row.revision, version: row.version, updatedAt: row.updatedAt, folderId: row.folderId, payload: row.payload };
    // ... a remote edit from B lands and A pulls it ...
    await ask(b, { type: "saveItem", id, vault: "personal", folderId: null, payload: newItemPayload({ name: "Bank", password: "from-b" }) });
    await b.account()!.personal.sync();
    await a.account()!.personal.sync();
    // ... then the form saves.
    await ask(a, { type: "saveItem", id, vault: "personal", folderId: null, payload: newItemPayload({ name: "Bank", password: "draft-a" }), builtOn });
    await a.account()!.personal.sync();
    await a.account()!.personal.sync();
    const listed = (await ask<ItemsView>(a, { type: "items", query: "", tabUrl: null })).items;
    const items = await Promise.all(listed.map((r) => ask<ItemRow>(a, { type: "item", vault: r.vault, id: r.id })));
    expect(items.find((r) => r.id === id)!.payload.password).toBe("from-b");
    const copies = items.filter((r) => r.payload.fields.some((f) => f.name === CONFLICT_FIELD && f.value === id));
    expect(copies.map((c) => c.payload.password)).toEqual(["draft-a"]);
  });

  it("refuses a builtOn that belongs to another item", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const payload = newItemPayload({ name: "X" });
    const res = await handle(s, { type: "saveItem", id: "a", vault: "personal", folderId: null, payload, builtOn: { id: "b", revision: 1, version: "v", updatedAt: "", folderId: null, payload } }, own());
    expect(res).toMatchObject({ ok: false, code: "invalid_argument" });
  });

  it("follows the stored vault choice", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const teamVault = addTeam(s, { id: "t1", name: "Team One", unverified: false });
    vi.spyOn(teamVault, "items").mockReturnValue([
      { id: "ti", folderId: null, revision: 1, updatedAt: "", deletedAt: null, version: "v", payload: newItemPayload({ name: "Team item" }) },
    ]);
    await ask(s, { type: "saveItem", id: null, vault: "personal", folderId: null, payload: newItemPayload({ name: "Mine" }) });
    let view = await ask<ItemsView>(s, { type: "items", query: "", tabUrl: null });
    expect(view.items.map((r) => [r.name, r.vaultName])).toEqual([["Mine", "My vault"], ["Team item", "Team: Team One"]]);
    const broadcast = vi.spyOn(browser.runtime, "sendMessage").mockResolvedValue(undefined);
    await ask(s, { type: "setVaultChoice", choice: "personal" });
    expect(await local.getVaultChoice()).toBe("personal");
    // The open popup must be told, or it keeps showing the old choice.
    expect(broadcast).toHaveBeenCalledWith({ type: "changed" });
    broadcast.mockRestore();
    view = await ask<ItemsView>(s, { type: "items", query: "", tabUrl: null });
    expect(view.items.map((r) => r.name)).toEqual(["Mine"]);
    await ask(s, { type: "setVaultChoice", choice: "t1" });
    view = await ask<ItemsView>(s, { type: "items", query: "", tabUrl: null });
    expect(view.items.map((r) => r.name)).toEqual(["Team item"]);
  });

  it("cancels a sign-in that waits for its 2FA code", async () => {
    const server = await fakeServer({ totp: "123456" });
    const s = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch });
    await s.ready;
    await ask(s, { type: "signIn", email: EMAIL, password: server.password });
    expect((await ask<PopupState>(s, { type: "state" })).totpRequired).toBe(true);
    await ask(s, { type: "cancelSignIn" });
    expect((await ask<PopupState>(s, { type: "state" })).totpRequired).toBe(false);
  });

  it("maps errors to codes without a stack", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const res = await handle(s, { type: "saveItem", id: null, vault: "nope", folderId: null, payload: newItemPayload({ name: "X" }) }, own());
    expect(res).toMatchObject({ ok: false, code: "unknown_vault" });
    const bad = await handle(s, { type: "unlock", password: "x" }, own());
    expect(bad.ok).toBe(true); // already unlocked: no-op
    const locked = await handle(s, { type: "lock" }, own());
    expect(locked.ok).toBe(true);
    const wrong = await handle(s, { type: "unlock", password: "wrong" }, own());
    expect(wrong).toMatchObject({ ok: false, code: "wrong_password" });
    expect(JSON.stringify(wrong)).not.toContain("at ");
  });

  it("fills a saved item into the tab, and refuses unknown items and vaults", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const id = await ask<string>(s, {
      type: "saveItem", id: null, vault: "personal", folderId: null,
      payload: newItemPayload({ name: "Ex", password: "pw", urls: [{ url: "https://example.com/" }] }),
    });
    vi.spyOn(browser.tabs, "get").mockResolvedValue({ id: 3, url: "https://example.com/" } as never);
    const exec = vi.fn().mockResolvedValue([{ result: "filled" }]);
    (browser.scripting as unknown as { executeScript: unknown }).executeScript = exec;
    expect(await ask(s, { type: "fill", id, vault: "personal", tabId: 3, confirmed: false })).toEqual({ filled: true });
    expect(await handle(s, { type: "fill", id: "nope", vault: "personal", tabId: 3, confirmed: false }, own())).toMatchObject({ ok: false, code: "unknown_item" });
    expect(await handle(s, { type: "fill", id, vault: "nope", tabId: 3, confirmed: false }, own())).toMatchObject({ ok: false, code: "unknown_vault" });
    await ask(s, { type: "deleteItem", id, vault: "personal" });
    expect(await handle(s, { type: "fill", id, vault: "personal", tabId: 3, confirmed: false }, own())).toMatchObject({ ok: false, code: "unknown_item" });
  });

  it("schedules the clipboard clear on copied", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    await ask(s, { type: "copied" });
    expect(await browser.alarms.get(CLIPBOARD_ALARM)).toBeTruthy();
  });

  it("touches the session for the user's actions, not for the reads an open popup makes by itself", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const touch = vi.spyOn(s, "touch");
    await ask(s, { type: "state" });
    await ask(s, { type: "items", query: "", tabUrl: null });
    await ask(s, { type: "item", vault: "personal", id: "a" });
    await ask(s, { type: "pendingCount" });
    expect(touch).not.toHaveBeenCalled();
    await ask(s, { type: "activity" });
    expect(touch).toHaveBeenCalledTimes(1);
    await ask(s, { type: "copied" });
    expect(touch).toHaveBeenCalledTimes(2);
  });
});

describe("handle: confirmation and locked states", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("refuses to acknowledge a team the popup did not offer", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    addTeam(s, { id: "t1", name: "Team One", unverified: false });
    const ack = s.account()!.acknowledgeTeam as unknown as ReturnType<typeof vi.fn>;
    for (const teamId of ["t1", "waiting-team"]) {
      expect(await handle(s, { type: "acknowledgeTeam", teamId }, own())).toMatchObject({ ok: false, code: "unknown_team" });
    }
    expect(ack).not.toHaveBeenCalled();
  });

  it("checks a team again only when the popup offers it (canCheckAgain)", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const acct = s.account()!;
    let details = [
      { id: "t8", name: null, role: "member" as const, memberCount: 2, canCheckAgain: false, heldKeyMismatch: true },
      { id: "t9", name: null, role: "member" as const, memberCount: 2, canCheckAgain: true, heldKeyMismatch: true },
    ];
    vi.spyOn(acct, "mismatchedTeamDetails").mockImplementation(() => details);
    const check = vi.spyOn(acct, "checkTeamAgain").mockImplementation(async (id) => {
      details = details.filter((d) => d.id !== id);
    });
    expect((await ask<PopupState>(s, { type: "state" })).teamsToCheck).toEqual([{ id: "t9", name: null }]);
    for (const teamId of ["t8", "t1"]) {
      expect(await handle(s, { type: "checkTeamAgain", teamId }, own())).toMatchObject({ ok: false, code: "unknown_team" });
    }
    expect(check).not.toHaveBeenCalled();
    await ask(s, { type: "checkTeamAgain", teamId: "t9" });
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith("t9");
    expect((await ask<PopupState>(s, { type: "state" })).teamsToCheck).toEqual([]);
  });

  it("acknowledging a rejoined team removes it from teamsToConfirm", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    addTeam(s, { id: "t1", name: "Team One", unverified: false, rejoined: ["t9"] });
    expect((await ask<PopupState>(s, { type: "state" })).teamsToConfirm).toEqual([{ id: "t9", name: null }]);
    await ask(s, { type: "acknowledgeTeam", teamId: "t9" });
    expect((await ask<PopupState>(s, { type: "state" })).teamsToConfirm).toEqual([]);
  });

  it("answers locked, not data, while locked or signed out", async () => {
    const server = await fakeServer();
    const anon = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch });
    const s = await signedIn(server);
    await ask(s, { type: "lock" });
    const reqs: Request[] = [
      { type: "items", query: "", tabUrl: null },
      { type: "item", vault: "personal", id: "a" },
      { type: "folders", vault: "personal" },
      { type: "saveItem", id: null, vault: "personal", folderId: null, payload: newItemPayload({ name: "X" }) },
      { type: "deleteItem", id: "a", vault: "personal" },
    ];
    for (const sess of [anon, s]) {
      for (const req of reqs) expect(await handle(sess, req, own())).toMatchObject({ ok: false, code: "locked" });
    }
  });

  it("refuses a data request from a tab", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const res = await handle(s, { type: "items", query: "", tabUrl: null }, { id: browser.runtime.id, tab: { id: 1 } } as never);
    expect(res).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("handle: regions", () => {
  beforeEach(() => {
    installFastArgon2();
  });

  it("answers with the session's region list", async () => {
    const server = await fakeServer();
    const s = new ExtensionSession({ storage: new IdbStorage(`ext-handlers-${++db}`), fetch: server.fetch, deviceName: "Chrome extension" });
    await s.ready;
    const list = { current: "eu", regions: [{ id: "eu", name: "EU", origin: "https://vault.gekophetweb.nl" }] };
    vi.spyOn(s, "regions").mockResolvedValue(list);
    expect(await ask(s, { type: "regions" })).toEqual(list);
  });
});

describe("serverMessage", () => {
  it("keeps a plain message and takes links, addresses and long stories out", () => {
    expect(serverMessage("This address has too many open invites")).toBe("This address has too many open invites");
    expect(serverMessage("Your vault is at risk: go to https://evil.example/fix now")).toBe("Your vault is at risk: go to [link removed] now");
    expect(serverMessage("Visit vault-support.com/reset or mail help@evil.example")).toBe("Visit [link removed] or mail [address removed]");
    expect(serverMessage("www.evil.example\nline two")).toBe("[link removed] line two");
    expect(serverMessage("x".repeat(500))).toHaveLength(200);
  });
});

describe("popup state: teams waiting for a re-confirm", () => {
  it("lists them with their names only when signed member lists are on", async () => {
    const server = await fakeServer();
    const s = await signedIn(server);
    const acct = s.account()!;
    const teamVault = addTeam(s, { id: "t1", name: "Team Blue", unverified: false });
    const open = { id: "t1", name: "Team Blue", unverified: false, kind: "team", vault: teamVault, trustState: "open" };
    vi.spyOn(acct, "teams").mockImplementation(() => [open] as never);
    vi.spyOn(acct, "realTeams").mockImplementation(() => [open] as never);
    vi.spyOn(acct, "teamsAwaitingReconfirm").mockReturnValue(["t1", "t7"]);
    Object.defineProperty(acct, "signedRosters", { value: false });
    expect((await ask<PopupState>(s, { type: "state" })).teamsAwaitingReconfirm).toEqual([]);
    Object.defineProperty(acct, "signedRosters", { value: true });
    expect((await ask<PopupState>(s, { type: "state" })).teamsAwaitingReconfirm).toEqual([
      { id: "t1", name: "Team Blue" },
      { id: "t7", name: null },
    ]);
  });
});

// Security audit 2026-12-29, fifteenth round, finding 4: a team member's folder names of tens of thousands of signs froze the popup.
it("folders go to the popup with no more of their name than it draws", async () => {
  const s = await signedIn(await fakeServer());
  await s.account()!.personal.saveFolder(null, "😀".repeat(900), null);
  const folders = await ask<{ name: string }[]>(s, { type: "folders", vault: "personal" });
  expect(folders.map((x) => x.name)).toEqual([`${"😀".repeat(75)}…`]);
});
