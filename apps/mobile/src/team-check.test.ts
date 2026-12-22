import { describe, expect, it, vi } from "vitest";
import { VaultData, type AccountLike } from "./vault-data";
import { CONFLICT_COPY, UNVERIFIABLE_COPY, WRONG_ENTRY, awaitingCheckRows, checkAdminLabel } from "./views";

describe("team check copy", () => {
  it("uses the web app's wording", () => {
    expect(WRONG_ENTRY).toBe("Those digits don't match. Ask again — you'll be asked for more groups.");
    expect(CONFLICT_COPY).toBe("This team's member list doesn't match on your devices — check again with an admin");
    expect(UNVERIFIABLE_COPY).toBe("This team's key or member list can't be verified on this device.");
  });

  it("names the admin: their email, or an admin of the team when the email is empty", () => {
    expect(checkAdminLabel("ann@example.com", "Crew")).toBe("ann@example.com");
    expect(checkAdminLabel("", "Crew")).toBe("an admin of Crew");
    expect(checkAdminLabel("", null)).toBe("an admin of this team");
  });
});

describe("awaitingCheckRows", () => {
  const names = new Map([["t1", "Crew"]]);
  it("lists each team once, named when known", () => {
    expect(
      awaitingCheckRows([{ id: "t2", trustState: "conflict" }, { id: "t1", trustState: "waiting_check" }, { id: "t2", trustState: "waiting_check" }], names),
    ).toEqual([
      { id: "t2", name: "A team", trustState: "conflict", admin: "an admin of this team" },
      { id: "t1", name: "Crew", trustState: "waiting_check", admin: "an admin of Crew" },
    ]);
  });
});

function session(over: { onPass?: () => void } = {}) {
  const s = {
    groups: Array.from({ length: 12 }, (_, i) => String(10000 + i)),
    ask: [2, 7] as readonly number[],
    qr: "qr-payload",
    submit: vi.fn(async (typed: readonly string[]) => {
      if (typed[0] === "ok") {
        over.onPass?.();
        return true;
      }
      s.ask = [1, 3, 5, 9];
      return false;
    }),
    submitQr: vi.fn(async (p: string) => p === "theirs"),
  };
  return s;
}

function data(opts: {
  signed: boolean;
  open?: { id: string; name: string; trustState: string; checkAdminEmail?: string }[];
  closed?: { id: string; trustState: "waiting_check" | "conflict" | "unverifiable"; adminEmail?: string }[];
  email?: string;
  warning?: "not_admin_before" | "other_admin";
}) {
  const checkSession = session();
  const checkWithAdmin = vi.fn(async () => Object.assign(checkSession, { admin: { userId: "u1", email: opts.email ?? "" }, warning: opts.warning ?? null }));
  const account = {
    personal: {},
    signedRosters: opts.signed,
    teams: () => (opts.open ?? []).map((t) => ({ ...t, unverified: false, kind: "team", vault: {} })),
    teamsAwaitingCheck: () => opts.closed ?? [],
    deviceUnvouched: () => false,
    checkWithAdmin,
  } as unknown as AccountLike;
  return { d: new VaultData(() => account), checkWithAdmin, checkSession };
}

describe("VaultData team check", () => {
  it("lists nothing while signed member lists are off (release A)", () => {
    const { d } = data({ signed: false, open: [{ id: "t1", name: "Crew", trustState: "waiting_check" }], closed: [{ id: "t2", trustState: "conflict" }] });
    expect(d.teamsToCheck()).toEqual([]);
  });

  it("lists closed teams and open teams that wait for the check, once each", () => {
    const { d } = data({
      signed: true,
      open: [{ id: "t1", name: "Crew", trustState: "waiting_check" }, { id: "t3", name: "Fine", trustState: "trusted" }],
      closed: [{ id: "t2", trustState: "conflict" }, { id: "t1", trustState: "waiting_check" }],
    });
    expect(d.teamsToCheck()).toEqual([
      { id: "t2", name: "A team", trustState: "conflict", admin: "an admin of this team" },
      { id: "t1", name: "Crew", trustState: "waiting_check", admin: "an admin of Crew" },
    ]);
  });

  it("names the admin by email when the account knows it, closed or open (R38)", () => {
    const { d } = data({
      signed: true,
      open: [{ id: "t1", name: "Crew", trustState: "waiting_check", checkAdminEmail: "bo@example.com" }],
      closed: [{ id: "t2", trustState: "waiting_check", adminEmail: "ann@example.com" }],
    });
    expect(d.teamsToCheck()).toEqual([
      { id: "t2", name: "A team", trustState: "waiting_check", admin: "ann@example.com" },
      { id: "t1", name: "Crew", trustState: "waiting_check", admin: "bo@example.com" },
    ]);
  });

  it("lists unverifiable teams, closed or open, with nobody to check with; no check starts for them (R37)", async () => {
    const { d, checkWithAdmin } = data({
      signed: true,
      open: [{ id: "t1", name: "Crew", trustState: "unverifiable" }],
      closed: [{ id: "t2", trustState: "unverifiable" }],
    });
    expect(d.teamsToCheck()).toEqual([
      { id: "t2", name: "A team", trustState: "unverifiable", admin: "" },
      { id: "t1", name: "Crew", trustState: "unverifiable", admin: "" },
    ]);
    await expect(d.startTeamCheck("t2")).rejects.toMatchObject({ code: "unknown_team" });
    expect(checkWithAdmin).not.toHaveBeenCalled();
  });

  it("has nothing while locked", () => {
    expect(new VaultData(() => null).teamsToCheck()).toEqual([]);
  });

  it("starts the check with an admin only for a team that waits for it", async () => {
    const { d, checkWithAdmin } = data({ signed: true, open: [{ id: "t1", name: "Crew", trustState: "waiting_check" }, { id: "t3", name: "Fine", trustState: "trusted" }] });
    await expect(d.startTeamCheck("t3")).rejects.toMatchObject({ code: "unknown_team" });
    expect(checkWithAdmin).not.toHaveBeenCalled();
    const check = await d.startTeamCheck("t1");
    expect(checkWithAdmin).toHaveBeenCalledWith("t1");
    expect(check.adminLabel).toBe("an admin of Crew");
    expect(check.groups).toHaveLength(12);
    expect(check.ask).toEqual([2, 7]);
    expect(check.qr).toBe("qr-payload");
  });

  it("names the admin by email when the server gave one", async () => {
    const { d } = data({ signed: true, open: [{ id: "t1", name: "Crew", trustState: "waiting_check" }], email: "ann@example.com" });
    expect((await d.startTeamCheck("t1")).adminLabel).toBe("ann@example.com");
  });

  it("warns when the admin isn't the one trusted before", async () => {
    const open = [{ id: "t1", name: "Crew", trustState: "waiting_check" }];
    expect((await data({ signed: true, open }).d.startTeamCheck("t1")).warning).toBeNull();
    const w = async (warning: "not_admin_before" | "other_admin") =>
      (await data({ signed: true, open, email: "ann@example.com", warning }).d.startTeamCheck("t1")).warning;
    expect(await w("not_admin_before")).toMatch(/^ann@example.com wasn't an admin of this team/);
    expect(await w("other_admin")).toMatch(/^ann@example.com isn't the admin you checked with before/);
  });

  it("follows the session: a miss gives a longer ask, typed digits and a scanned QR are the only ways through", async () => {
    const { d, checkSession } = data({ signed: true, open: [{ id: "t1", name: "Crew", trustState: "waiting_check" }] });
    const check = await d.startTeamCheck("t1");
    expect(await check.submit(["x", "y"])).toBe(false);
    expect(check.ask).toEqual([1, 3, 5, 9]);
    expect(await check.submitQr("other")).toBe(false);
    expect(await check.submitQr("theirs")).toBe(true);
    expect(checkSession.submitQr).toHaveBeenCalledWith("theirs");
  });

  it("refuses to start a check while locked or with signed lists off", async () => {
    await expect(new VaultData(() => null).startTeamCheck("t1")).rejects.toMatchObject({ code: "locked" });
    const { d } = data({ signed: false, open: [{ id: "t1", name: "Crew", trustState: "waiting_check" }] });
    await expect(d.startTeamCheck("t1")).rejects.toMatchObject({ code: "unknown_team" });
  });
});

describe("VaultData re-confirm (signing-key rotation): the member shows their code to an admin", () => {
  function reconfirmData(opts: { signed?: boolean; waiting?: string[]; email?: string } = {}) {
    const checkSession = session();
    const showCodeForReconfirm = vi.fn(async (_teamId: string, userId: string) => Object.assign(checkSession, { admin: { userId, email: opts.email ?? "" } }));
    const reconfirmAdmins = vi.fn(async () => [
      { userId: "u1", email: "ann@example.com" },
      { userId: "u2", email: "" },
    ]);
    const account = {
      signedRosters: opts.signed ?? true,
      teams: () => [{ id: "t1", name: "Crew", trustState: "trusted", unverified: false, kind: "team", vault: {} }],
      teamsAwaitingReconfirm: () => opts.waiting ?? ["t1"],
      reconfirmAdmins,
      showCodeForReconfirm,
    } as unknown as AccountLike;
    return { d: new VaultData(() => account), showCodeForReconfirm, reconfirmAdmins };
  }

  it("lists the team's admins to show the code to, by email or as an admin of the team", async () => {
    const { d } = reconfirmData();
    expect(await d.reconfirmAdmins("t1")).toEqual([
      { userId: "u1", label: "ann@example.com" },
      { userId: "u2", label: "an admin of Crew" },
    ]);
  });

  it("starts the member's side with the admin picked, for a team that waits for a re-confirm only", async () => {
    const { d, showCodeForReconfirm } = reconfirmData({ email: "ann@example.com" });
    const check = await d.startReconfirmCheck("t1", "u1");
    expect(showCodeForReconfirm).toHaveBeenCalledWith("t1", "u1");
    expect(check.adminLabel).toBe("ann@example.com");
    expect(check.reconfirm).toBe(true);
    expect(check.warning).toBeNull();
    expect(check.groups).toHaveLength(12);
    expect(await check.submit(["x"])).toBe(false);
    expect(check.ask).toEqual([1, 3, 5, 9]);
    await expect(d.startReconfirmCheck("t2", "u1")).rejects.toMatchObject({ code: "unknown_team" });
    expect(showCodeForReconfirm).toHaveBeenCalledTimes(1);
  });

  it("starts it for a team closed here (another admin's hand-over) that the account lists as waiting for a re-confirm", async () => {
    // Closed teams aren't in `teams()`: the account's list alone says the team waits.
    const checkSession = session();
    const showCodeForReconfirm = vi.fn(async (_teamId: string, userId: string) => Object.assign(checkSession, { admin: { userId, email: "b@example.com" } }));
    const account = {
      signedRosters: true,
      teams: () => [],
      teamsAwaitingReconfirm: () => ["t9"],
      showCodeForReconfirm,
    } as unknown as AccountLike;
    const d = new VaultData(() => account);
    expect(d.teamsAwaitingReconfirm()).toEqual([{ id: "t9", name: "A team" }]);
    const check = await d.startReconfirmCheck("t9", "u2");
    expect(showCodeForReconfirm).toHaveBeenCalledWith("t9", "u2");
    expect(check.reconfirm).toBe(true);
    expect(check.adminLabel).toBe("b@example.com");
  });

  it("nothing while locked or with signed lists off", async () => {
    await expect(new VaultData(() => null).startReconfirmCheck("t1", "u1")).rejects.toMatchObject({ code: "locked" });
    expect(await new VaultData(() => null).reconfirmAdmins("t1")).toEqual([]);
    const { d, showCodeForReconfirm, reconfirmAdmins } = reconfirmData({ signed: false });
    expect(await d.reconfirmAdmins("t1")).toEqual([]);
    await expect(d.startReconfirmCheck("t1", "u1")).rejects.toMatchObject({ code: "unknown_team" });
    expect(showCodeForReconfirm).not.toHaveBeenCalled();
    expect(reconfirmAdmins).not.toHaveBeenCalled();
  });
});
