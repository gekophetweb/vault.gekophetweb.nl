import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { ExtensionSession, SIGN_OUT_UNSURE_NOTICE } from "./session";
import { IdbStorage } from "./storage/idb";
import { local } from "./storage/stores";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-24, fifth round: signing out while locked has no refresh token to use.
type Server = Awaited<ReturnType<typeof fakeServer>>;
let n = 0;
const open = async (server: Server, storage: IdbStorage) => {
  const s = new ExtensionSession({ storage, fetch: server.fetch, deviceName: "Chrome extension" });
  await s.ready;
  return s;
};

async function signedIn(server: Server) {
  const storage = new IdbStorage(`ext-fifth-${++n}`);
  const s = await open(server, storage);
  await s.signIn("a@example.com", server.password);
  await s.account()!.personal.idle();
  return { s, storage };
}
const ended = (server: Server) => server.state.requests.filter((r) => r.path === "/api/auth/end-session" || r.path === "/api/auth/logout");

describe("signing out", () => {
  beforeEach(() => void installFastArgon2());

  it("while locked ends the session at the server", async () => {
    const server = await fakeServer();
    const { s } = await signedIn(server);
    await s.lock();
    await s.signOut();
    expect(ended(server)).toEqual([{ path: "/api/auth/end-session", body: { signOutToken: "sign-out-1" } }]);
    expect(s.state()).toMatchObject({ phase: "anon", userId: null, notice: null });
    expect(await local.getSignOutToken(USER_ID)).toBeNull();
    expect(JSON.stringify(await browser.storage.local.get())).not.toContain("sign-out-1");
  });

  it("after a browser restart, without an unlock, ends it too", async () => {
    const server = await fakeServer();
    const { storage } = await signedIn(server);
    await browser.storage.session.clear();
    const s = await open(server, storage);
    expect(s.state().phase).toBe("locked");
    await s.signOut();
    expect(ended(server).map((r) => r.path)).toEqual(["/api/auth/end-session"]);
    expect(s.state()).toMatchObject({ phase: "anon", notice: null });
  });

  it("gets the token at a refresh, for a session from before it existed", async () => {
    const server = await fakeServer();
    server.state.signOutTokens = false;
    const { s } = await signedIn(server);
    expect(await local.getSignOutToken(USER_ID)).toBeNull();
    server.state.signOutTokens = true;
    let expired = true;
    const real = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (input, init) => {
      if (expired && String(input).includes("/api/sync")) {
        expired = false;
        return new Response(JSON.stringify({ code: "unauthorized", message: "no" }), { status: 401, headers: { "content-type": "application/json" } });
      }
      return real(input, init);
    });
    s.syncNow();
    await vi.waitFor(async () => expect(await local.getSignOutToken(USER_ID)).toBe("sign-out-1"));
  });

  it.each(["locked", "unlocked"])("offline (%s) says the session may still be open", async (phase) => {
    const server = await fakeServer();
    const { s } = await signedIn(server);
    if (phase === "locked") await s.lock();
    server.state.offline = true;
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", userId: null, notice: SIGN_OUT_UNSURE_NOTICE });
    expect(await browser.storage.session.get()).toEqual({});
  });

  it("while locked at a server without sign-out tokens says so too", async () => {
    const server = await fakeServer();
    server.state.signOutTokens = false;
    const { s } = await signedIn(server);
    await s.lock();
    await s.signOut();
    expect(ended(server)).toEqual([]);
    expect(s.state()).toMatchObject({ phase: "anon", notice: SIGN_OUT_UNSURE_NOTICE });
  });

  it("of a session the server ended already says nothing", async () => {
    const server = await fakeServer();
    const { s } = await signedIn(server);
    const real = server.fetch.getMockImplementation()!;
    server.fetch.mockImplementation(async (input, init) =>
      /auth\/(logout|refresh)/.test(String(input)) ? new Response(JSON.stringify({ code: "unauthorized", message: "no" }), { status: 401, headers: { "content-type": "application/json" } }) : real(input, init),
    );
    await s.signOut();
    expect(s.state()).toMatchObject({ phase: "anon", notice: null });
  });
});
