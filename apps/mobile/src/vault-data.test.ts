import { describe, expect, it, vi } from "vitest";
import { newItemPayload } from "@vault/core";
import { newItemDefaults } from "./item-form";
import { VaultData, totpNow, type AccountLike, type VaultLike } from "./vault-data";

type Item = { id: string; folderId: string | null; revision: number; updatedAt: string; deletedAt: string | null; version: string; payload: ReturnType<typeof newItemPayload> };
const item = (id: string, name: string, over: Partial<Item> = {}): Item => ({
  id,
  folderId: null,
  revision: 1,
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  version: `v-${id}`,
  payload: newItemPayload({ name }),
  ...over,
});

class FakeVault implements VaultLike {
  listeners = new Set<() => void>();
  constructor(
    public itemsList: Item[],
    public folderList: { id: string; name: string; parentId: string | null; deletedAt: string | null }[] = [],
    public st: ReturnType<VaultLike["status"]> = { pending: 0, rejected: 0, syncing: false, lastError: null },
  ) {}
  items = () => this.itemsList;
  folders = () => this.folderList;
  status = () => this.st;
  deleteItem = vi.fn(async (id: string) => {
    this.itemsList = this.itemsList.map((i) => (i.id === id ? { ...i, deletedAt: "now" } : i));
    this.emit();
  });
  saveItem = vi.fn<VaultLike["saveItem"]>(async (id) => id ?? "new-id");
  refusedList: ReturnType<VaultLike["refused"]> = [];
  refused = () => this.refusedList;
  saveRefused = vi.fn(async () => {});
  discardRejected = vi.fn(async () => {});
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  emit = () => this.listeners.forEach((f) => f());
}

class FakeAccount implements AccountLike {
  listeners = new Set<() => void>();
  constructor(
    public personal: FakeVault,
    public teamList: { id: string; name: string; since?: string; unverified: boolean; kind?: "team" | "personal"; vault: FakeVault; lastError?: { code: string; message: string } | null; removedBack?: string[] }[] = [],
    public rejoined: string[] = [],
    public mismatched: { id: string; name: string | null; role: "admin" | "member"; memberCount: number | null; canCheckAgain: boolean; heldKeyMismatch: boolean }[] = [],
  ) {}
  signedRosters = false;
  foreignSignKey = false;
  signKeyNotOurs = () => this.foreignSignKey;
  closed: { id: string; message: string }[] = [];
  closedWarnings = () => this.closed;
  teamsAwaitingCheck: AccountLike["teamsAwaitingCheck"] = () => [];
  teamsAwaitingReconfirm: AccountLike["teamsAwaitingReconfirm"] = () => [];
  reconfirmAdmins: AccountLike["reconfirmAdmins"] = async () => [];
  showCodeForReconfirm: AccountLike["showCodeForReconfirm"] = async () => {
    throw new Error("not used");
  };
  unvouched = false;
  deviceUnvouched = () => this.unvouched;
  vouchThisDevice = vi.fn(async () => {
    this.unvouched = false;
  });
  checkWithAdmin = vi.fn(async () => {
    throw new Error("not used");
  });
  teams = () => this.teamList.map((t) => ({ ...t, kind: t.kind ?? ("team" as const) }));
  personalVaults = () => this.teams().filter((t) => t.kind === "personal");
  realTeams = () => this.teams().filter((t) => t.kind === "team");
  createVault = vi.fn(async (name: string) => this.add(name, "personal"));
  createTeam = vi.fn(async (name: string) => this.add(name, "team"));
  rename = vi.fn(async (id: string, name: string) => {
    this.teamList = this.teamList.map((t) => (t.id === id ? { ...t, name } : t));
  });
  deleteTeam = vi.fn(async (id: string) => {
    this.teamList = this.teamList.filter((t) => t.id !== id);
  });
  private add(name: string, kind: "team" | "personal") {
    const id = `new-${name}`;
    this.teamList = [...this.teamList, { id, name, unverified: false, kind, vault: new FakeVault([]) }];
    return id;
  }
  rejoinedTeams = () => this.rejoined;
  acknowledgeTeam = vi.fn(async (id: string) => {
    this.teamList = this.teamList.map((t) => (t.id === id ? { ...t, unverified: false } : t));
    this.rejoined = this.rejoined.filter((r) => r !== id);
    this.listeners.forEach((f) => f());
  });
  mismatchedTeams = () => this.mismatched.map((m) => m.id);
  mismatchedTeamDetails = () => this.mismatched;
  checkTeamAgain = vi.fn(async (id: string) => {
    this.mismatched = this.mismatched.filter((m) => m.id !== id);
    this.listeners.forEach((f) => f());
  });
  resetTeamAnchor = vi.fn(async (id: string) => {
    this.mismatched = this.mismatched.filter((m) => m.id !== id);
    this.listeners.forEach((f) => f());
  });
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
}

function setup(account: FakeAccount | null) {
  return new VaultData(() => account);
}

describe("VaultData", () => {
  const personal = new FakeVault([item("a", "Alpha"), item("gone", "Gone", { deletedAt: "x" })], [
    { id: "f1", name: "Work", parentId: null, deletedAt: null },
    { id: "f2", name: "Old", parentId: null, deletedAt: "x" },
  ]);
  const team = new FakeVault([item("t1", "Team item", { folderId: "tf" })], [{ id: "tf", name: "Ops", parentId: null, deletedAt: null }]);
  const hidden = new FakeVault([item("h1", "Hidden")]);
  const account = new FakeAccount(personal, [
    { id: "team1", name: "Crew", unverified: false, vault: team },
    { id: "team2", name: "Unknown", unverified: true, vault: hidden },
  ], ["team3"]);
  const data = setup(account);

  it("lists the vaults the user can use: personal and teams that are not unverified", () => {
    expect(data.vaultOptions()).toEqual([
      { id: "personal", name: "My vault", kind: "mine" },
      { id: "team1", name: "Crew", kind: "team" },
    ]);
  });

  it("tells two of the same name apart, and keeps the vault's own name for a rename", () => {
    const d = setup(new FakeAccount(new FakeVault([]), [{ id: "p", name: "Hobby", since: "2026-12-12", unverified: false, kind: "personal", vault: new FakeVault([]) }]));
    expect(d.vaultOptions()[1]).toEqual({ id: "p", name: "(since 2026-12-12) Hobby", ownName: "Hobby", kind: "vault" });
  });

  it("a team to confirm or to check says since when the user has it, like everywhere (security audit 2026-12-28, fourteenth round)", () => {
    const team = (id: string, more: object) => ({ id, name: "Family", since: `2026-12-1${id}`, unverified: false, kind: "team" as const, vault: new FakeVault([]), ...more });
    const acc = new FakeAccount(new FakeVault([]), [team("1", { unverified: true }), team("2", { trustState: "waiting_check" }), team("3", { role: "admin", rotationPending: true })] as never);
    acc.signedRosters = true;
    acc.teamsAwaitingReconfirm = () => ["2"];
    const d = setup(acc);
    expect(d.teamsToConfirm()).toEqual([{ id: "1", name: "(since 2026-12-11) Family", rejoined: false }]);
    expect(d.teamsToCheck().map((t) => t.name)).toEqual(["(since 2026-12-12) Family"]);
    expect(d.teamsAwaitingReconfirm()).toEqual([{ id: "2", name: "(since 2026-12-12) Family" }]);
    expect(d.syncStatus().error).toContain("Removing someone from (since 2026-12-13) Family isn't finished");
  });

  it("orders My vault, personal vaults by name, then teams by name", () => {
    const v = () => new FakeVault([]);
    const d = setup(
      new FakeAccount(v(), [
        { id: "t-b", name: "Zebra", unverified: false, vault: v() },
        { id: "t-a", name: "Crew", unverified: false, vault: v() },
        { id: "p-b", name: "Work", unverified: false, kind: "personal", vault: v() },
        { id: "p-a", name: "Hobby", unverified: false, kind: "personal", vault: v() },
        { id: "p-u", name: "Unverified", unverified: true, kind: "personal", vault: v() },
      ]),
    );
    expect(d.vaultOptions()).toEqual([
      { id: "personal", name: "My vault", kind: "mine" },
      { id: "p-a", name: "Hobby", kind: "vault" },
      { id: "p-b", name: "Work", kind: "vault" },
      { id: "t-a", name: "Crew", kind: "team" },
      { id: "t-b", name: "Zebra", kind: "team" },
    ]);
  });

  it("teams to confirm counts unverified spaces of any kind once, rejoined ones included", () => {
    const v = () => new FakeVault([]);
    const d = setup(new FakeAccount(v(), [{ id: "p-u", name: "Hobby", unverified: true, kind: "personal", vault: v() }, { id: "t-u", name: "Crew", unverified: true, vault: v() }], ["t-u", "gone"]));
    expect(d.teamsToConfirm().map((t) => t.id)).toEqual(["p-u", "t-u", "gone"]);
  });

  it("creates a vault or a team and returns the new id", async () => {
    const acc = new FakeAccount(new FakeVault([]));
    const d = setup(acc);
    expect(await d.createVault("Hobby")).toBe("new-Hobby");
    expect(await d.createTeam("Crew")).toBe("new-Crew");
    expect(d.vaultOptions().map((o) => [o.id, o.kind])).toEqual([["personal", "mine"], ["new-Hobby", "vault"], ["new-Crew", "team"]]);
    await expect(setup(null).createVault("x")).rejects.toMatchObject({ code: "locked" });
  });

  it("renames and deletes a space", async () => {
    const acc = new FakeAccount(new FakeVault([]), [{ id: "p", name: "Hobby", unverified: false, kind: "personal", vault: new FakeVault([]) }]);
    const d = setup(acc);
    await d.renameSpace("p", "Garden");
    expect(acc.rename).toHaveBeenCalledWith("p", "Garden");
    await d.deleteSpace("p", "auth", "123456");
    expect(acc.deleteTeam).toHaveBeenCalledWith("p", "auth", "123456");
    expect(d.vaultOptions().map((o) => o.id)).toEqual(["personal"]);
  });

  it("rows of all vaults: live items with their vault and its name", () => {
    const rows = data.rows("all");
    expect(rows.map((r) => [r.id, r.vault, r.vaultName])).toEqual([
      ["a", "personal", "My vault"],
      ["t1", "team1", "Team: Crew"],
    ]);
    expect(rows[0]).toMatchObject({ folderId: null, revision: 1, version: "v-a", updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(rows[0]!.payload.name).toBe("Alpha");
    expect(rows.map((r) => r.team)).toEqual([false, true]);
    expect(data.item("team1", "t1")).toMatchObject({ vaultName: "Team: Crew", team: true });
  });

  it("rows of one vault; a choice that is gone falls back to everything", () => {
    expect(data.rows("team1").map((r) => r.id)).toEqual(["t1"]);
    expect(data.rows("personal").map((r) => r.id)).toEqual(["a"]);
    expect(data.rows("team-left").map((r) => r.id)).toEqual(["a", "t1"]);
    // An unverified team is not used until acknowledged.
    expect(data.rows("team2").map((r) => r.id)).toEqual(["a", "t1"]);
  });

  it("folders of the choice, without deleted ones, each with its vault", () => {
    expect(data.folders("personal")).toEqual([{ id: "f1", name: "Work", parentId: null, vault: "personal" }]);
    expect(data.folders("all").map((f) => f.id)).toEqual(["f1", "tf"]);
  });

  // Security audit 2026-12-29, fifteenth round, finding 4.
  it("folders have no more of their name than a list draws", () => {
    const vault = new FakeVault([], [{ id: "f", name: "x".repeat(40_000), parentId: null, deletedAt: null }]);
    expect(setup(new FakeAccount(vault)).folders("personal").map((x) => x.name)).toEqual([`${"x".repeat(150)}…`]);
  });

  it("item looks one up by vault and id", () => {
    expect(data.item("team1", "t1")?.payload.name).toBe("Team item");
    expect(data.item("personal", "gone")).toBeNull();
    expect(data.item("nope", "a")).toBeNull();
  });

  it("teams to confirm: unverified teams by name, rejoined ones without", () => {
    expect(data.teamsToConfirm()).toEqual([
      { id: "team2", name: "Unknown", rejoined: false },
      { id: "team3", name: "A team you were in before", rejoined: true },
    ]);
  });

  it("acknowledgeTeam only for a team that is waiting", async () => {
    const acc = new FakeAccount(personal, [{ id: "u", name: "U", unverified: true, vault: hidden }, { id: "ok", name: "Ok", unverified: false, vault: team }], ["rj"]);
    const d = setup(acc);
    await expect(d.acknowledgeTeam("ok")).rejects.toMatchObject({ code: "unknown_team" });
    await d.acknowledgeTeam("u");
    await d.acknowledgeTeam("rj");
    expect(acc.acknowledgeTeam.mock.calls.map((c) => c[0])).toEqual(["u", "rj"]);
    expect(d.teamsToConfirm()).toEqual([]);
  });

  it("mismatchedTeams lists the teams whose key failed the anchor check, apart from the teams to confirm", () => {
    const d = setup(new FakeAccount(new FakeVault([]), [], [], [{ id: "m1", name: null, role: "member", memberCount: 3, canCheckAgain: false, heldKeyMismatch: false }]));
    expect(d.mismatchedTeams()).toEqual([{ id: "m1", name: "A team (name hidden until its key is trusted)", hint: "Member · 3 members", canCheckAgain: false, heldKeyMismatch: false }]);
    expect(d.teamsToConfirm()).toEqual([]);
  });

  it("mismatchedTeams names a team whose key this phone still holds, and gives nameless ones a hint", () => {
    const d = setup(
      new FakeAccount(new FakeVault([]), [], [], [
        { id: "m1", name: "Ops", role: "admin", memberCount: 4, canCheckAgain: false, heldKeyMismatch: false },
        { id: "m2", name: null, role: "admin", memberCount: 1, canCheckAgain: false, heldKeyMismatch: false },
        { id: "m3", name: null, role: "member", memberCount: null, canCheckAgain: false, heldKeyMismatch: false },
      ]),
    );
    expect(d.mismatchedTeams()).toEqual([
      { id: "m1", name: "Ops", hint: null, canCheckAgain: false, heldKeyMismatch: false },
      { id: "m2", name: "A team (name hidden until its key is trusted)", hint: "Admin · 1 member", canCheckAgain: false, heldKeyMismatch: false },
      { id: "m3", name: "A team (name hidden until its key is trusted)", hint: "Member", canCheckAgain: false, heldKeyMismatch: false },
    ]);
  });

  it("resetTeamAnchor only for a mismatched team", async () => {
    const acc = new FakeAccount(personal, [{ id: "ok", name: "Ok", unverified: false, vault: team }], [], [{ id: "m1", name: null, role: "member", memberCount: 2, canCheckAgain: false, heldKeyMismatch: false }]);
    const d = setup(acc);
    await expect(d.resetTeamAnchor("ok")).rejects.toMatchObject({ code: "unknown_team" });
    expect(acc.resetTeamAnchor).not.toHaveBeenCalled();
    await d.resetTeamAnchor("m1");
    expect(acc.resetTeamAnchor).toHaveBeenCalledWith("m1");
    expect(d.mismatchedTeams()).toEqual([]);
  });

  it("mismatchedTeams carries canCheckAgain", () => {
    const d = setup(new FakeAccount(new FakeVault([]), [], [], [{ id: "m1", name: null, role: "member", memberCount: 2, canCheckAgain: true, heldKeyMismatch: false }]));
    expect(d.mismatchedTeams()).toEqual([{ id: "m1", name: "A team (name hidden until its key is trusted)", hint: "Member · 2 members", canCheckAgain: true, heldKeyMismatch: false }]);
  });

  it("checkTeamAgain only for a mismatched team that can be checked again", async () => {
    const acc = new FakeAccount(
      personal,
      [{ id: "ok", name: "Ok", unverified: false, vault: team }],
      [],
      [
        { id: "m1", name: null, role: "member", memberCount: 2, canCheckAgain: true, heldKeyMismatch: false },
        { id: "m2", name: null, role: "member", memberCount: 2, canCheckAgain: false, heldKeyMismatch: false },
      ],
    );
    const d = setup(acc);
    await expect(d.checkTeamAgain("ok")).rejects.toMatchObject({ code: "unknown_team" });
    await expect(d.checkTeamAgain("m2")).rejects.toMatchObject({ code: "unknown_team" });
    expect(acc.checkTeamAgain).not.toHaveBeenCalled();
    await d.checkTeamAgain("m1");
    expect(acc.checkTeamAgain).toHaveBeenCalledWith("m1");
    expect(d.mismatchedTeams().map((m) => m.id)).toEqual(["m2"]);
  });

  it("deleteItem goes to that vault only", async () => {
    const p = new FakeVault([item("a", "A")]);
    const t = new FakeVault([item("t", "T")]);
    const d = setup(new FakeAccount(p, [{ id: "team1", name: "Crew", unverified: false, vault: t }]));
    await d.deleteItem("team1", "t");
    expect(t.deleteItem).toHaveBeenCalledWith("t");
    expect(p.deleteItem).not.toHaveBeenCalled();
    await expect(d.deleteItem("nope", "t")).rejects.toMatchObject({ code: "unknown_vault" });
  });

  it("writableVaults are the vaults a new item can go into", () => {
    expect(data.writableVaults()).toEqual(data.vaultOptions());
  });

  it("saveItem creates a new item in the chosen vault only", async () => {
    const p = new FakeVault([]);
    const t = new FakeVault([]);
    const d = setup(new FakeAccount(p, [{ id: "team1", name: "Crew", unverified: false, vault: t }]));
    const id = await d.saveItem({ ...newItemDefaults("team1"), name: "Wifi", folderId: "tf" });
    expect(id).toBe("new-id");
    expect(t.saveItem).toHaveBeenCalledWith(null, expect.objectContaining({ name: "Wifi" }), "tf");
    expect(p.saveItem).not.toHaveBeenCalled();
    await expect(d.saveItem({ ...newItemDefaults("all"), name: "X", vault: "nope" })).rejects.toMatchObject({ code: "unknown_vault" });
  });

  it("saveItem of an edit is built on the snapshot the form opened on, not on what a sync brought meanwhile", async () => {
    const opened = newItemPayload({ name: "Old", password: "p", fields: [{ name: "PIN", value: "1", hidden: true }], passwordHistory: [{ password: "p0", changedAt: "2026-01-01T00:00:00.000Z" }] });
    const t = new FakeVault([item("t1", "Old", { revision: 4, version: "v-then", payload: opened, folderId: "tf" })]);
    const d = setup(new FakeAccount(new FakeVault([]), [{ id: "team1", name: "Crew", unverified: false, vault: t }]));
    const start = d.item("team1", "t1")!;
    // A remote change lands while the form is open: another custom field, a new revision, a new version.
    const remote = newItemPayload({ name: "Old", password: "p", fields: [{ name: "PIN", value: "2", hidden: true }, { name: "Extra", value: "x", hidden: false }] });
    t.itemsList = [item("t1", "Old", { revision: 5, version: "v-now", payload: remote, folderId: "other" })];
    await d.saveItem({ ...newItemDefaults("team1"), name: "New", folderId: "tf" }, start);
    const [id, payload, folderId, opts] = t.saveItem.mock.calls[0]!;
    expect(id).toBe("t1");
    // The kept fields are the opened ones, not the remote ones.
    expect(payload).toMatchObject({ name: "New", fields: opened.fields, passwordHistory: opened.passwordHistory });
    expect(folderId).toBe("tf");
    expect(opts).toEqual({ builtOn: { id: "t1", folderId: "tf", revision: 4, updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null, version: "v-then", payload: opened } });
  });

  it("saveItem of an edit refuses an item that was removed or trashed since the form opened", async () => {
    const t = new FakeVault([item("t1", "Old")]);
    const d = setup(new FakeAccount(new FakeVault([]), [{ id: "team1", name: "Crew", unverified: false, vault: t }]));
    const start = d.item("team1", "t1")!;
    t.itemsList = [item("t1", "Old", { deletedAt: "now" })];
    await expect(d.saveItem({ ...newItemDefaults("team1"), name: "New" }, start)).rejects.toMatchObject({ code: "unknown_item" });
    t.itemsList = [];
    await expect(d.saveItem({ ...newItemDefaults("team1"), name: "New" }, start)).rejects.toMatchObject({ code: "unknown_item" });
    expect(t.saveItem).not.toHaveBeenCalled();
  });

  it("syncStatus adds pending and rejected over the usable vaults and shows the first error", () => {
    const p = new FakeVault([], [], { pending: 2, rejected: 1, syncing: false, lastError: null });
    const t = new FakeVault([], [], { pending: 1, rejected: 0, syncing: false, lastError: { message: "Can't reach the server" } });
    const d = setup(new FakeAccount(p, [{ id: "t", name: "T", unverified: false, vault: t }]));
    expect(d.syncStatus()).toEqual({ pending: 3, error: "Can't reach the server", rejected: 1, warnings: [], syncing: false, offline: false });
  });

  it("refusedChanges names what the server refused in every usable vault, and saving or discarding goes to that vault", async () => {
    const p = new FakeVault([]);
    const t = new FakeVault([]);
    const row = { id: "a", kind: "item" as const, name: "Bank", trashed: true, canSave: true, message: "Storage is full", at: "2026-12-27T10:00:00.000Z" };
    t.refusedList = [row];
    const d = setup(new FakeAccount(p, [{ id: "t", name: "T", unverified: false, vault: t }]));
    expect(d.refusedChanges()).toEqual([{ ...row, vault: "t", vaultName: "Team: T" }]);
    await d.saveRefused("t", "a");
    await d.discardRefused("t", "a");
    expect(t.saveRefused).toHaveBeenCalledWith("a");
    expect(t.discardRejected).toHaveBeenCalledWith("a");
    await expect(d.saveRefused("nope", "a")).rejects.toMatchObject({ code: "unknown_vault" });
  });

  it("syncStatus warns while the account's signing key isn't the user's", () => {
    const acc = new FakeAccount(new FakeVault([], []));
    const d = setup(acc);
    expect(d.syncStatus().warnings).toEqual([]);
    acc.foreignSignKey = true;
    expect(d.syncStatus().warnings).toEqual([expect.stringMatching(/signing key on your account isn't yours.*don't save anything in a team/i)]);
  });

  it("syncStatus says that someone who was removed is back, whatever else the team reports (security audit 2026-12-27, finding 15)", () => {
    const team = { id: "t", name: "T", unverified: false, vault: new FakeVault([], []), lastError: { code: "conflict", message: "Something else" }, removedBack: ["b"] };
    const d = setup(new FakeAccount(new FakeVault([], []), [team]));
    expect(d.syncStatus()).toMatchObject({ error: "Something else", warnings: [expect.stringMatching(/^Team: T: Someone you removed from this team is a member now/)] });
  });

  it("syncStatus says that a team is closed here because its list has another key for the user (security review 2026-12-26, finding 10)", () => {
    const acc = new FakeAccount(new FakeVault([], []));
    acc.closed = [{ id: "t9", message: "About your key." }];
    expect(setup(acc).syncStatus().warnings).toEqual(["A team that isn't shown here: About your key."]);
  });

  it("syncStatus lists what every vault warns about, next to another vault's sync error", () => {
    const older = { code: "older_copy_returned", message: "The server brought back an older version." };
    const p = new FakeVault([], [], { pending: 0, rejected: 0, syncing: false, lastError: { code: "internal", message: "Server error" } });
    const t = new FakeVault([], [], { pending: 0, rejected: 0, syncing: false, lastError: older, warning: older });
    const d = setup(new FakeAccount(p, [{ id: "t", name: "T", unverified: false, vault: t }]));
    expect(d.syncStatus()).toEqual({ pending: 0, error: "Server error", rejected: 0, warnings: ["Team: T: The server brought back an older version."], syncing: false, offline: false });
  });

  it("syncStatus says when any vault is syncing, and when the server can't be reached", () => {
    const p = new FakeVault([]);
    const t = new FakeVault([]);
    const acc = new FakeAccount(p, [{ id: "t", name: "T", unverified: false, vault: t }]);
    const d = setup(acc);
    expect(d.syncStatus()).toMatchObject({ syncing: false, offline: false });
    t.st = { ...t.st, syncing: true };
    expect(d.syncStatus()).toMatchObject({ syncing: true, offline: false });
    t.st = { ...t.st, syncing: false, lastError: { code: "internal", message: "Server error" } };
    expect(d.syncStatus().offline).toBe(false);
    // Also behind another vault's error, which is the one shown.
    p.st = { ...p.st, lastError: { code: "internal", message: "Server error" } };
    t.st = { ...t.st, lastError: { code: "network", message: "Can't reach the server" } };
    expect(d.syncStatus()).toMatchObject({ offline: true, error: "Server error" });
    p.st = t.st = { ...p.st, lastError: null };
    Object.assign(acc, { spaceListError: () => ({ code: "network", message: "Network error", at: "" }) });
    expect(d.syncStatus().offline).toBe(true);
  });

  it("mismatchedTeams carries heldKeyMismatch", () => {
    const d = setup(new FakeAccount(new FakeVault([]), [], [], [{ id: "m1", name: "Ops", role: "member", memberCount: 2, canCheckAgain: false, heldKeyMismatch: true }]));
    expect(d.mismatchedTeams()).toEqual([{ id: "m1", name: "Ops", hint: null, canCheckAgain: false, heldKeyMismatch: true }]);
  });

  it("syncStatus shows a warning about a team's key (team_key_untrusted), also when a vault has an error", () => {
    const message = "Another of your devices trusts a different key for this team. Check that device.";
    const t = new FakeVault([]);
    const acc = new FakeAccount(new FakeVault([]), [{ id: "t", name: "T", unverified: false, vault: t, lastError: { code: "team_key_untrusted", message } }]);
    const d = setup(acc);
    expect(d.syncStatus()).toEqual({ pending: 0, error: null, rejected: 0, warnings: [`Team: T: ${message}`], syncing: false, offline: false });
    // A vault's own error comes next to it, before other team errors (a failed rotation).
    t.st = { pending: 0, rejected: 0, syncing: false, lastError: { message: "Can't reach the server" } };
    expect(d.syncStatus()).toMatchObject({ error: "Can't reach the server", warnings: [`Team: T: ${message}`] });
    t.st = { pending: 0, rejected: 0, syncing: false, lastError: null };
    acc.teamList = acc.teamList.map((x) => ({ ...x, lastError: { code: "conflict", message: "Rotation failed" } }));
    expect(d.syncStatus().error).toBe("Rotation failed");
    // A removal the admin started that isn't finished is said too.
    acc.teamList = acc.teamList.map((x) => ({ ...x, lastError: null, role: "admin" as const, rotationPending: true }));
    expect(d.syncStatus().error).toContain("Removing someone from T isn't finished");
    acc.teamList = acc.teamList.map((x) => ({ ...x, role: "member" as const }));
    expect(d.syncStatus().error).toBeNull();
  });

  it("syncStatus: a failing sync doesn't hide what is wrong with a team or the list of teams (security review 2026-12-23)", () => {
    const p = new FakeVault([], [], { pending: 0, rejected: 0, syncing: false, lastError: { code: "internal", message: "Server error" } });
    const team = (id: string, code: string) => ({ id, name: id, unverified: false, vault: new FakeVault([]), lastError: { code, message: `about ${code}` } });
    const acc = new FakeAccount(p, [team("Ops", "roster_untrusted"), team("Dev", "team_trust_conflict"), team("Web", "conflict")]);
    const listError = (code: string, message: string) => Object.assign(acc, { spaceListError: () => ({ code, message, at: "" }) });
    listError("space_list_rollback", "An older list came back");
    const d = setup(acc);
    expect(d.syncStatus()).toMatchObject({ error: "Server error", warnings: ["Team: Ops: about roster_untrusted", "Team: Dev: about team_trust_conflict", "An older list came back"] });
    // Not reaching the server is no warning.
    listError("network", "Network error");
    expect(d.syncStatus().warnings).toHaveLength(2);
  });

  it("everything is empty while locked", async () => {
    const d = setup(null);
    expect(d.rows("all")).toEqual([]);
    expect(d.folders("all")).toEqual([]);
    expect(d.teamsToConfirm()).toEqual([]);
    expect(d.mismatchedTeams()).toEqual([]);
    expect(d.vaultOptions()).toEqual([]);
    expect(d.syncStatus()).toEqual({ pending: 0, error: null, rejected: 0, warnings: [], syncing: false, offline: false });
    expect(d.item("personal", "a")).toBeNull();
    await expect(d.deleteItem("personal", "a")).rejects.toMatchObject({ code: "locked" });
    await expect(d.saveItem({ ...newItemDefaults("all"), name: "X" })).rejects.toMatchObject({ code: "locked" });
    expect(d.writableVaults()).toEqual([]);
    await expect(d.acknowledgeTeam("x")).rejects.toMatchObject({ code: "locked" });
    await expect(d.resetTeamAnchor("x")).rejects.toMatchObject({ code: "locked" });
    await expect(d.checkTeamAgain("x")).rejects.toMatchObject({ code: "locked" });
  });

  it("subscribe hears changes in any vault and in the team list, and follows new teams", () => {
    const p = new FakeVault([]);
    const t = new FakeVault([]);
    const acc = new FakeAccount(p);
    const d = setup(acc);
    const fn = vi.fn();
    const off = d.subscribe(fn);
    p.emit();
    expect(fn).toHaveBeenCalledTimes(1);
    acc.teamList = [{ id: "t", name: "T", unverified: false, vault: t }];
    acc.listeners.forEach((f) => f());
    expect(fn).toHaveBeenCalledTimes(2);
    t.emit();
    expect(fn).toHaveBeenCalledTimes(3);
    off();
    p.emit();
    t.emit();
    expect(fn).toHaveBeenCalledTimes(3);
    expect(p.listeners.size).toBe(0);
    expect(t.listeners.size).toBe(0);
    expect(acc.listeners.size).toBe(0);
  });
  it("a phone waiting to be confirmed: says so, hides its closed teams from the checks, and vouches only then", async () => {
    const acc = new FakeAccount(new FakeVault([]));
    const data = setup(acc);
    expect(data.deviceUnvouched()).toBe(false);
    await expect(data.vouchDevice()).rejects.toMatchObject({ code: "not_waiting" });
    expect(acc.vouchThisDevice).not.toHaveBeenCalled();
    acc.signedRosters = true;
    acc.teamsAwaitingCheck = () => [{ id: "t3", trustState: "unverifiable" as const }];
    acc.unvouched = true;
    expect(data.deviceUnvouched()).toBe(true);
    expect(data.teamsToCheck()).toEqual([]);
    await data.vouchDevice();
    expect(acc.vouchThisDevice).toHaveBeenCalledTimes(1);
    expect(data.deviceUnvouched()).toBe(false);
    expect(data.teamsToCheck().map((t) => t.id)).toEqual(["t3"]);
    await expect(setup(null).vouchDevice()).rejects.toMatchObject({ code: "locked" });
  });
});

describe("totpNow", () => {
  it("gives the code and the seconds left (RFC 6238 vector, SHA1, 8 digits)", async () => {
    const cfg = { secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", algorithm: "SHA1" as const, digits: 8 as const, period: 30 };
    const r = await totpNow(cfg, 59_000);
    expect(r.code).toBe("94287082");
    expect(r.remaining).toBe(1);
  });
});
