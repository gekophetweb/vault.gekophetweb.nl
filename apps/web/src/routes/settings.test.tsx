import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { deriveRecoveryAuth } from "@vault/core";
import { AUTO_LOCK_KEY } from "../session";
import { USER_ID, fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";
import { B_EMAIL, B_ID, teamWorld } from "../test/teams";

beforeEach(() => {
  installFastArgon2();
});

const NEW_PW = "violet tractor moonlit harbor 42";

async function setup(opts: { twoFactor?: boolean } = {}) {
  const server = await fakeServer();
  if (opts.twoFactor) server.state.twoFactorEnabled = true;
  const { session, storage } = await signedIn(server);
  renderAt(session, "/vault/settings");
  await screen.findByRole("heading", { name: "Settings" });
  await screen.findByText("Old phone"); // the sessions list has loaded
  const region = (name: string) => within(screen.getByRole("region", { name }));
  return { server, session, storage, region, user: userEvent.setup() };
}
const calls = (s: Awaited<ReturnType<typeof fakeServer>>, path: string) => s.state.requests.filter((r) => r.path === path);

describe("settings: change password", () => {
  it("re-wraps the account key, sends no password, and updates the cached account record", async () => {
    const { server, session, storage, region, user } = await setup();
    const before = (await storage.getAccount(USER_ID))!;
    const r = region("Master password");
    await user.type(r.getByLabelText("Current master password"), server.password);
    await user.type(r.getByLabelText("New master password"), NEW_PW);
    await user.type(r.getByLabelText("Repeat new master password"), NEW_PW);
    await user.click(r.getByRole("button", { name: "Change master password" }));
    expect(await r.findByText(/other devices were signed out/i)).toBeTruthy();

    const [req] = calls(server, "/api/account/password");
    expect(Object.keys(req!.body).sort()).toEqual(["authKey", "currentAuthKey", "kdf", "salt", "wrappedAccountKey"]);
    expect(req!.body.currentAuthKey).toBe(server.state.acct.registration.authKey);
    const wire = JSON.stringify(server.state.requests);
    expect(wire).not.toContain(NEW_PW);
    expect(wire).not.toContain(server.password);

    const after = (await storage.getAccount(USER_ID))!;
    expect(after.salt).toBe(req!.body.salt);
    expect(after.wrappedAccountKey).toBe(req!.body.wrappedAccountKey);
    expect(after.salt).not.toBe(before.salt);
    expect(after.wrappedAccountKey).not.toBe(before.wrappedAccountKey);
    // The new password now opens the cache offline; the old one no longer does.
    const ok = await session.confirmPassword(NEW_PW);
    expect(ok.accountKey.length).toBe(32);
    await expect(session.confirmPassword(server.password)).rejects.toThrow(/wrong master password/i);
    // The form is cleared.
    expect((r.getByLabelText("Current master password") as HTMLInputElement).value).toBe("");
    session.dispose();
  });

  it("a lost answer: when the server already holds the new salt, the change counts and the cache is updated", async () => {
    const { server, session, storage, region, user } = await setup();
    const before = (await storage.getAccount(USER_ID))!;
    server.state.loseResponse = true;
    const r = region("Master password");
    await user.type(r.getByLabelText("Current master password"), server.password);
    await user.type(r.getByLabelText("New master password"), NEW_PW);
    await user.type(r.getByLabelText("Repeat new master password"), NEW_PW);
    await user.click(r.getByRole("button", { name: "Change master password" }));
    expect(await r.findByText(/other devices were signed out/i)).toBeTruthy();
    expect(calls(server, "/api/auth/prelogin").length).toBeGreaterThan(0);
    const after = (await storage.getAccount(USER_ID))!;
    expect(after.salt).not.toBe(before.salt);
    expect(after.salt).toBe(server.state.newSalt);
    session.dispose();
  });

  it("a failure before the server committed shows the error and keeps the old cache", async () => {
    const { server, session, storage, region, user } = await setup();
    const before = (await storage.getAccount(USER_ID))!;
    server.state.failOnce.add("/api/account/password");
    const r = region("Master password");
    await user.type(r.getByLabelText("Current master password"), server.password);
    await user.type(r.getByLabelText("New master password"), NEW_PW);
    await user.type(r.getByLabelText("Repeat new master password"), NEW_PW);
    await user.click(r.getByRole("button", { name: "Change master password" }));
    // The server is asked a few times: the request may still be on its way.
    expect((await r.findByRole("alert", {}, { timeout: 8000 })).textContent).toMatch(/reach the server/i);
    expect((await storage.getAccount(USER_ID))!.salt).toBe(before.salt);
    session.dispose();
  }, 15_000);

  it("a wrong current password shows an error and makes no network call", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Master password");
    const before = server.state.requests.length;
    await user.type(r.getByLabelText("Current master password"), "nope nope nope");
    await user.type(r.getByLabelText("New master password"), NEW_PW);
    await user.type(r.getByLabelText("Repeat new master password"), NEW_PW);
    await user.click(r.getByRole("button", { name: "Change master password" }));
    expect((await r.findByRole("alert")).textContent).toMatch(/wrong master password/i);
    expect(server.state.requests.length).toBe(before);
    session.dispose();
  });

  it("needs a new password that is at least fair and typed twice the same", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Master password");
    const btn = r.getByRole("button", { name: "Change master password" }) as HTMLButtonElement;
    await user.type(r.getByLabelText("Current master password"), server.password);
    await user.type(r.getByLabelText("New master password"), "hunter2");
    await user.type(r.getByLabelText("Repeat new master password"), "hunter2");
    expect(btn.disabled).toBe(true);
    await user.clear(r.getByLabelText("New master password"));
    await user.type(r.getByLabelText("New master password"), NEW_PW);
    expect(btn.disabled).toBe(true); // repeat does not match
    session.dispose();
  });
});

describe("settings: two-step verification", () => {
  it("setup re-authenticates, shows a QR and the secret, and turns on with a code", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Two-step verification");
    expect(r.getByText(/verification is off/i)).toBeTruthy();
    expect(r.getByText(/losing the authenticator alone blocks new sign-ins and recovery/i)).toBeTruthy();
    await user.click(r.getByRole("button", { name: "Set up two-step verification" }));
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.click(r.getByRole("button", { name: "Continue" }));

    const img = (await r.findByRole("img", { name: /qr code/i })) as HTMLImageElement;
    expect(img.src.startsWith("data:image/svg+xml")).toBe(true);
    expect(r.getByText("JBSWY3DPEHPK3PXP")).toBeTruthy();
    const [setupReq] = calls(server, "/api/account/2fa/setup");
    expect(setupReq!.body).toEqual({ authKey: server.state.acct.registration.authKey });

    await user.type(r.getByLabelText("Code from your authenticator app"), "000000");
    // Enable needs the confirmation that the manual key is kept somewhere safe.
    const turnOn = r.getByRole("button", { name: "Turn on" }) as HTMLButtonElement;
    expect(turnOn.disabled).toBe(true);
    await user.click(r.getByRole("checkbox", { name: "I saved the manual key in a safe place" }));
    expect(turnOn.disabled).toBe(false);
    await user.click(turnOn);
    expect((await r.findByRole("alert")).textContent).toMatch(/code didn't work/i);
    const code = r.getByLabelText("Code from your authenticator app");
    await user.clear(code);
    await user.type(code, "123456");
    await user.click(r.getByRole("button", { name: "Turn on" }));
    expect(await r.findByText(/verification is on/i)).toBeTruthy();
    expect(r.queryByText("JBSWY3DPEHPK3PXP")).toBeNull();
    expect(server.state.twoFactorEnabled).toBe(true);
    expect(calls(server, "/api/account/2fa/enable").map((c) => c.body)).toEqual([{ code: "000000" }, { code: "123456" }]);
    session.dispose();
  });

  it("cancelling the setup removes the secret and the QR from the page", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Two-step verification");
    await user.click(r.getByRole("button", { name: "Set up two-step verification" }));
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.click(r.getByRole("button", { name: "Continue" }));
    await r.findByRole("img", { name: /qr code/i });
    await user.click(r.getByRole("button", { name: "Cancel" }));
    expect(r.queryByRole("img")).toBeNull();
    expect(document.body.innerHTML).not.toContain("JBSWY3DPEHPK3PXP");
    session.dispose();
  });

  it("a wrong master password stops setup before the server is asked", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Two-step verification");
    await user.click(r.getByRole("button", { name: "Set up two-step verification" }));
    await user.type(r.getByLabelText("Master password"), "wrong wrong");
    await user.click(r.getByRole("button", { name: "Continue" }));
    expect((await r.findByRole("alert")).textContent).toMatch(/wrong master password/i);
    expect(calls(server, "/api/account/2fa/setup")).toHaveLength(0);
    session.dispose();
  });

  it("turns off with the master password and a code", async () => {
    const { server, session, region, user } = await setup({ twoFactor: true });
    const r = region("Two-step verification");
    expect(await r.findByText(/verification is on/i)).toBeTruthy();
    await user.click(r.getByRole("button", { name: "Turn off two-step verification" }));
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.type(r.getByLabelText("Code from your authenticator app"), "123456");
    await user.click(r.getByRole("button", { name: "Turn off" }));
    expect(await r.findByText(/verification is off/i)).toBeTruthy();
    expect(server.state.twoFactorEnabled).toBe(false);
    expect(calls(server, "/api/account/2fa/disable")[0]!.body).toEqual({
      authKey: server.state.acct.registration.authKey,
      code: "123456",
    });
    session.dispose();
  });
});

describe("settings: devices", () => {
  it("lists devices with 'This device', and revokes another one after a confirmation", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Devices");
    expect(r.getByText("This device")).toBeTruthy();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    await user.click(r.getByRole("button", { name: "Revoke Old phone" }));
    expect(calls(server, "/api/account/sessions/0190a000-0000-7000-8000-0000000000a2")).toHaveLength(0);
    await user.click(r.getByRole("button", { name: "Revoke Old phone" }));
    await waitFor(() => expect(r.queryByText("Old phone")).toBeNull());
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(session.state().phase).toBe("unlocked");
    session.dispose();
  });

  it("shows the older devices on request (security review 2026-12-26, tenth round)", async () => {
    const server = await fakeServer();
    const device = (n: number) => ({ ...server.state.sessions[1]!, id: `0190a000-0000-7000-8000-0000000001${n}0`, deviceName: `Device ${n}` });
    server.state.sessions.push(device(1), device(2), device(3));
    server.state.sessionsPerPage = 2;
    const { session } = await signedIn(server);
    renderAt(session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Devices" }));
    await r.findByText("Old phone");
    expect(r.queryByText("Device 1")).toBeNull();
    const user = userEvent.setup();
    await user.click(r.getByRole("button", { name: "Show more devices" }));
    expect(await r.findByText("Device 2")).toBeTruthy();
    await user.click(r.getByRole("button", { name: "Show more devices" }));
    expect(await r.findByText("Device 3")).toBeTruthy();
    expect(r.queryByRole("button", { name: "Show more devices" })).toBeNull();
    expect(r.getAllByRole("listitem")).toHaveLength(5);
    session.dispose();
  });

  it("revoking this device signs out locally", async () => {
    const { server, session, region, user } = await setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await user.click(region("Devices").getByRole("button", { name: "Revoke This browser" }));
    await waitFor(() => expect(session.state().phase).toBe("anon"));
    expect(calls(server, "/api/account/sessions/0190a000-0000-7000-8000-0000000000a1")).toHaveLength(1);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    session.dispose();
  });
});

describe("settings: auto-lock", () => {
  it("stores the chosen minutes under the existing setting key", async () => {
    const { session, region, user } = await setup();
    await user.selectOptions(region("Auto-lock").getByLabelText("Lock the vault when idle"), "5");
    expect(localStorage.getItem(AUTO_LOCK_KEY)).toBe("5");
    session.dispose();
  });
});

describe("settings: delete account", () => {
  it("needs the exact email, then the master password, then wipes this device", async () => {
    const { server, session, storage, region, user } = await setup();
    const r = region("Delete account");
    const btn = r.getByRole("button", { name: "Delete account permanently" }) as HTMLButtonElement;
    await user.type(r.getByLabelText("Master password"), server.password);
    expect(btn.disabled).toBe(true);
    await user.type(r.getByLabelText("Type your email address to confirm"), "A@example.com");
    expect(btn.disabled).toBe(true); // not the exact email
    await user.clear(r.getByLabelText("Type your email address to confirm"));
    await user.type(r.getByLabelText("Type your email address to confirm"), "a@example.com");
    expect(btn.disabled).toBe(false);
    await user.click(btn);

    await waitFor(() => expect(session.state().phase).toBe("anon"));
    const [req] = calls(server, "/api/account").filter((c) => "authKey" in c.body);
    expect(req!.body).toEqual({ authKey: server.state.acct.registration.authKey });
    expect(await storage.getAccount(USER_ID)).toBeNull();
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBeNull();
    expect(localStorage.getItem("vault.lastUser")).toBeNull();
    expect(await storage.load(USER_ID)).toBeNull();
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByText(/your account was deleted/i)).toBeTruthy();
    session.dispose();
  });

  async function fillDelete(region: Awaited<ReturnType<typeof setup>>["region"], user: Awaited<ReturnType<typeof setup>>["user"], password: string) {
    const r = region("Delete account");
    await user.type(r.getByLabelText("Type your email address to confirm"), "a@example.com");
    await user.type(r.getByLabelText("Master password"), password);
    await user.click(r.getByRole("button", { name: "Delete account permanently" }));
  }

  it("when the server deleted the account but clearing local data fails, this device is still signed out and told", async () => {
    const { server, session, storage, region, user } = await setup();
    vi.spyOn(storage, "clear").mockRejectedValue(new Error("idb broke"));
    await fillDelete(region, user, server.password);
    await waitFor(() => expect(session.state().phase).toBe("anon"));
    expect(localStorage.getItem(`vault.refresh.${USER_ID}`)).toBeNull();
    expect(localStorage.getItem("vault.lastUser")).toBeNull();
    expect(await screen.findByText(/your account was deleted/i)).toBeTruthy();
    expect(screen.getByText(/some local data could not be removed/i)).toBeTruthy();
    session.dispose();
  });

  it("still wipes when the session is dropped by a 401 between the delete and the wipe", async () => {
    const { server, session, storage, region, user } = await setup();
    const realDelete = session.api.deleteAccount.bind(session.api);
    vi.spyOn(session.api, "deleteAccount").mockImplementation(async (b) => {
      const r = await realDelete(b);
      (session as unknown as { signedOutByServer(): void }).signedOutByServer();
      return r;
    });
    await fillDelete(region, user, server.password);
    await waitFor(async () => expect(await storage.getAccount(USER_ID)).toBeNull());
    expect(await storage.load(USER_ID)).toBeNull();
    expect(localStorage.getItem("vault.lastUser")).toBeNull();
    expect(session.state().phase).toBe("anon");
    session.dispose();
  });

  it("a wrong master password deletes nothing and makes no call", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Delete account");
    await user.type(r.getByLabelText("Type your email address to confirm"), "a@example.com");
    await user.type(r.getByLabelText("Master password"), "wrong wrong");
    const before = server.state.requests.length;
    await user.click(r.getByRole("button", { name: "Delete account permanently" }));
    expect((await r.findByRole("alert")).textContent).toMatch(/wrong master password/i);
    expect(server.state.requests.length).toBe(before);
    expect(session.state().phase).toBe("unlocked");
    session.dispose();
  });

  it("asks for an authenticator code when 2FA is on", async () => {
    const { server, session, region, user } = await setup({ twoFactor: true });
    const r = region("Delete account");
    await user.type(r.getByLabelText("Type your email address to confirm"), "a@example.com");
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.type(await r.findByLabelText("Code from your authenticator app"), "123456");
    await user.click(r.getByRole("button", { name: "Delete account permanently" }));
    await waitFor(() => expect(session.state().phase).toBe("anon"));
    const [req] = calls(server, "/api/account").filter((c) => "authKey" in c.body);
    expect(req!.body.totpCode).toBe("123456");
    session.dispose();
  });
});

describe("settings: teams", () => {
  it("Security shows the user's key fingerprint", async () => {
    const { session, region } = await setup();
    const fp = await session.account!.myFingerprint();
    const r = region("Security");
    expect(r.getByText("Your key fingerprint")).toBeTruthy();
    expect(await r.findByText(fp)).toBeTruthy();
    session.dispose();
  });

  it("an account delete answered 409 last_admin names the team to hand over", async () => {
    const w = await teamWorld();
    const teamId = await w.session.account!.createTeam("Ops");
    await w.session.account!.invite(teamId, B_EMAIL);
    const inv = (await w.b.invites()).find((i) => i.teamId === teamId)!;
    await w.b.acceptInvite(inv.id);
    await (await w.session.account!.confirm(teamId, B_ID)).commit();
    await w.session.syncAndWait();
    w.server.state.lastAdmin = true;
    const user = userEvent.setup();
    renderAt(w.session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Delete account" }));
    await user.type(r.getByLabelText("Type your email address to confirm"), "a@example.com");
    await user.type(r.getByLabelText("Master password"), w.server.password);
    await user.click(r.getByRole("button", { name: "Delete account permanently" }));
    expect((await r.findByRole("alert")).textContent).toBe("Make someone else an admin of Ops or delete the team first.");
    expect(w.session.state().phase).toBe("unlocked");
    w.session.dispose();
  });
});

describe("settings: fingerprint failure", () => {
  it("says so instead of waiting forever", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    vi.spyOn(session.account!, "myFingerprint").mockRejectedValue(new Error("broken key"));
    renderAt(session, "/vault/settings");
    const r = within(await screen.findByRole("region", { name: "Security" }));
    expect((await r.findByRole("alert")).textContent).toMatch(/couldn't show your key fingerprint/i);
    session.dispose();
  });
});

describe("settings: re-encrypt vault", () => {
  it("re-encrypts after the password, shows the new recovery key, and keeps the vault open", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Re-encrypt vault");
    await user.type(r.getByLabelText("Master password"), "not my password at all");
    await user.click(r.getByRole("button", { name: "Re-encrypt vault" }));
    expect(await r.findByRole("alert")).toBeTruthy();
    expect(calls(server, "/api/account/key-rotation")).toHaveLength(0);

    await user.clear(r.getByLabelText("Master password"));
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.click(r.getByRole("button", { name: "Re-encrypt vault" }));
    const key = (await screen.findByTestId("recovery-key")).textContent!;
    expect(key).toMatch(/^[A-Z0-9-]+$/);
    expect(server.state.rotated).not.toBeNull();
    expect(JSON.stringify(server.state.requests)).not.toContain(key);
    // The section remounted while the vault reopened under the new key: look it up again.
    const after = region("Re-encrypt vault");
    await user.click(after.getByLabelText(/I saved my recovery key/));
    await user.click(after.getByRole("button", { name: "Done" }));
    expect(await after.findByText("Your vault is re-encrypted.")).toBeTruthy();
    expect(session.state().phase).toBe("unlocked");
    session.dispose();
  });

  it("asks for the 2FA code when it is on", async () => {
    const { server, session, region, user } = await setup({ twoFactor: true });
    const r = region("Re-encrypt vault");
    await user.type(r.getByLabelText("Master password"), server.password);
    const go = r.getByRole("button", { name: "Re-encrypt vault" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    await user.type(r.getByLabelText("Code from your authenticator app"), "123456");
    await user.click(go);
    expect(await screen.findByTestId("recovery-key")).toBeTruthy();
    expect(server.state.rotated!.totpCode).toBe("123456");
    session.dispose();
  });
});

describe("settings: recovery key", () => {
  it("checks the password here, shows the new key, and sends it only once it is saved", async () => {
    const { server, session, region, user } = await setup();
    const r = region("Recovery key");
    await user.type(r.getByLabelText("Master password"), "not my password at all");
    await user.click(r.getByRole("button", { name: "Make a new recovery key" }));
    expect(await r.findByRole("alert")).toBeTruthy();
    expect(calls(server, "/api/account/recovery-key")).toHaveLength(0);

    await user.clear(r.getByLabelText("Master password"));
    await user.type(r.getByLabelText("Master password"), server.password);
    await user.click(r.getByRole("button", { name: "Make a new recovery key" }));
    const key = (await r.findByTestId("recovery-key")).textContent!;
    expect(key).toMatch(/^[A-Z0-9-]+$/);
    // Nothing is sent before the user says they saved it.
    const use = r.getByRole("button", { name: "Use this recovery key" }) as HTMLButtonElement;
    expect(use.disabled).toBe(true);
    expect(calls(server, "/api/account/recovery-key")).toHaveLength(0);
    await user.click(r.getByLabelText(/I saved my recovery key/));
    await user.click(use);
    expect(await r.findByText("New recovery key saved. The old one no longer works.")).toBeTruthy();

    const [req] = calls(server, "/api/account/recovery-key");
    expect(Object.keys(req!.body).sort()).toEqual(["currentAuthKey", "recoveryAuth", "wrappedAccountKeyRecovery"]);
    expect(req!.body.recoveryAuth).toBe(await deriveRecoveryAuth(key));
    expect(JSON.stringify(server.state.requests)).not.toContain(key);
    session.dispose();
  });
});
