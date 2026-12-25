import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { newItemPayload, type ItemPayload } from "@vault/core";
import { handle } from "./handlers";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { local } from "./storage/stores";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-25, seventh round.
beforeEach(() => {
  installFastArgon2();
});

describe("an item nested thousands of levels deep", () => {
  it("doesn't empty the popup's list: Chrome sends the answer as JSON", async () => {
    const server = await fakeServer();
    const s = new ExtensionSession({ storage: new IdbStorage("seventh-deep"), fetch: server.fetch, deviceName: "Chrome extension" });
    await s.ready;
    await s.signIn("a@example.com", server.password);
    const vault = s.account()!.personal;
    await vault.saveItem(null, newItemPayload({ name: "My own bank", password: "p" }), null);
    await vault.sync();
    const id = "0190a000-0000-7000-8000-00000000dead";
    const raw = `{"name":"P","x":${'{"0":'.repeat(2600)}1${"}".repeat(2600)}}`;
    const spy = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => raw);
    const enc = await (vault as unknown as { key: { encryptItem(id: string, p: ItemPayload): Promise<object> } }).key.encryptItem(id, newItemPayload({ name: "x" }));
    spy.mockRestore();
    server.state.items.set(id, { id, folderId: null, deletedAt: null, updatedAt: new Date().toISOString(), revision: ++server.state.revision, ...enc });
    await vault.sync();
    expect(vault.unsupported().map((u) => u.id)).toEqual([id]);
    const res = await handle(s, { type: "items", query: "", tabUrl: null }, { id: browser.runtime.id });
    expect(JSON.stringify(res)).toContain("My own bank");
  });
});

const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Json = Record<string, unknown>;
let n = 0;

/** The fake server with a space list and team creation, and one space list upload it can hold. */
async function world() {
  const server = await fakeServer();
  const st = { list: null as { enc: string; revision: number } | null, teams: [] as Json[], hold: null as { reached: () => void; wait: Promise<void> } | null, refuse: false };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
    if (st.refuse && (path === "/api/sync" || path === "/api/auth/refresh")) return json(401, { code: "unauthorized", message: "no" });
    if (path === "/api/sync") {
      const r = (await (await server.fetch(input, init)).json()) as Json;
      return json(200, { ...r, teams: st.teams, moved: [], spaceList: st.list });
    }
    if (path === "/api/account/space-list") {
      st.list = { enc: String(body.enc), revision: (st.list?.revision ?? 0) + 1 };
      const answer = json(200, { revision: st.list.revision });
      if (st.hold) {
        const h = st.hold;
        st.hold = null;
        h.reached();
        await h.wait;
      }
      return answer;
    }
    if (path === "/api/account/sign-key") {
      server.state.keys = { ...server.state.keys, signPublicKey: body.signPublicKey, signPrivateKeyEnc: body.signPrivateKeyEnc, keySig: body.keySig };
      return json(200, {});
    }
    if (path === "/api/teams" && init?.method === "POST") {
      const t = { id: body.id, nameEnc: body.nameEnc, role: "admin", status: "confirmed", keyVersion: 1, wrappedTeamKey: body.wrappedTeamKey, rotationPending: false, memberCount: 1, notesEnc: null, rosterEnc: body.rosterEnc, rosterSeq: body.rosterSeq ?? null };
      st.teams.push(t);
      return json(201, t);
    }
    if (/^\/api\/teams\/[^/]+\/sync$/.test(path)) return json(200, { revision: 0, epoch: "e", reset: false, folders: [], items: [] });
    return server.fetch(input, init);
  };
  const storage = new IdbStorage(`seventh-late-${++n}`);
  const s = new ExtensionSession({ storage, fetch, deviceName: "Chrome extension" });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  await s.account()!.sync();
  const holdPut = () => {
    let release!: () => void;
    let reached!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const arrived = new Promise<void>((r) => (reached = r));
    st.hold = { reached, wait };
    return { release, arrived };
  };
  return { server, st, storage, s, holdPut };
}

describe("a space list upload the server answers late", () => {
  it("a sign-out meanwhile leaves nothing of the teams behind", async () => {
    const w = await world();
    const h = w.holdPut();
    const creating = w.s.account()!.createTeam("Secret project").catch(() => undefined);
    await h.arrived;
    await w.s.signOut();
    h.release();
    await creating;
    await settle();
    expect(await w.storage.loadTeams(USER_ID)).toBeNull();
  });

  it("after the server ended the session and a new sign-in, the record of the account open now stays", async () => {
    const w = await world();
    const h = w.holdPut();
    const creating = w.s.account()!.createTeam("One").catch(() => undefined);
    await h.arrived;
    w.st.refuse = true;
    w.s.syncNow();
    await vi.waitFor(() => expect(w.s.state().phase).toBe("anon"));
    w.st.refuse = false;
    await w.s.signIn("a@example.com", w.server.password);
    await w.s.account()!.sync();
    await w.s.account()!.createTeam("Two");
    const stored = await w.storage.loadTeams(USER_ID);
    h.release();
    await creating;
    await settle();
    expect(await w.storage.loadTeams(USER_ID)).toEqual(stored);
  });
});

describe("a lock while a request is under way", () => {
  type Sent = { origin: string; path: string; body: Json };
  let count = 0;

  /** A signed-in extension; every sign-in gets tokens of its own, and one path can be held. */
  async function signedIn() {
    const server = await fakeServer();
    const sent: Sent[] = [];
    const w = { sent, hold: null as { path: string; reached: () => void; answer: Promise<"ok" | "401"> } | null, logins: 0 };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      sent.push({ origin: url.origin, path: url.pathname, body: init?.body ? (JSON.parse(String(init.body)) as Json) : {} });
      if (w.hold && url.pathname.startsWith(w.hold.path)) {
        const h = w.hold;
        w.hold = null;
        h.reached();
        if ((await h.answer) === "401") return json(401, { code: "unauthorized", message: "no" });
      }
      const res = await server.fetch(input, init);
      if (url.pathname !== "/api/auth/login" || res.status !== 200) return res;
      const k = ++w.logins;
      return json(200, { ...((await res.json()) as Json), refreshToken: `REFRESH-${k}`, signOutToken: `SIGNOUT-${k}` });
    };
    const s = new ExtensionSession({ storage: new IdbStorage(`seventh-lock-${++count}`), fetch, deviceName: "Chrome extension" });
    await s.ready;
    await s.signIn("a@example.com", server.password);
    await s.account()!.sync();
    return Object.assign(w, { server, s });
  }
  type World = Awaited<ReturnType<typeof signedIn>>;

  async function lockDuring(w: World, path: string, answer: "ok" | "401", start: () => unknown) {
    let release!: (a: "ok" | "401") => void;
    const reached = vi.fn();
    w.hold = { path, reached, answer: new Promise((r) => (release = r)) };
    void Promise.resolve(start()).catch(() => undefined);
    await vi.waitFor(() => expect(reached).toHaveBeenCalled(), { timeout: 3000 });
    await w.s.lock();
    release(answer);
    await settle(80);
  }

  it("stays a lock when the access token had expired: the server ended nothing", async () => {
    const w = await signedIn();
    await lockDuring(w, "/api/sync", "401", () => w.s.syncNow());
    expect(w.s.state()).toMatchObject({ phase: "locked", userId: USER_ID, notice: null });
    await w.s.unlock(w.server.password);
    await w.s.account()!.sync();
    expect(w.s.state().phase).toBe("unlocked");
    expect(w.s.account()!.personal.status().lastError).toBeNull();
  });

  it("stays a lock when more was to be sent after the answer", async () => {
    const w = await signedIn();
    const account = w.s.account()!;
    await account.personal.saveItem(null, newItemPayload({ name: "Mail" }), null);
    await lockDuring(w, "/api/items/", "ok", () => w.s.syncNow());
    expect(w.s.state()).toMatchObject({ phase: "locked", userId: USER_ID, notice: null });
  });

  it("a sign-in ends the session this browser had before: its tokens go, so no later sign-out could", async () => {
    const w = await signedIn();
    await w.s.lock();
    await w.s.signIn("a@example.com", w.server.password);
    await settle();
    const ended = () => w.sent.filter((r) => r.path === "/api/auth/end-session").map((r) => r.body.signOutToken);
    expect(ended()).toEqual(["SIGNOUT-1"]);
    expect(await local.getSignOutToken(USER_ID)).toBe("SIGNOUT-2");
  });

  it("another server never gets the tokens of the one before", async () => {
    const w = await signedIn();
    await w.s.signOut();
    // What an earlier version left here after such a lock: signed out, with a live session's tokens.
    await local.setRefreshToken(USER_ID, "REFRESH-OLD");
    await local.setSignOutToken(USER_ID, "SIGNOUT-OLD");
    await local.setLastUser({ userId: USER_ID, email: "a@example.com" });
    const before = w.s.state().server;
    w.sent.length = 0;
    await w.s.setServer("https://other-server.example");
    await settle();
    expect(await local.hasRefreshToken(USER_ID)).toBe(false);
    expect(await local.getSignOutToken(USER_ID)).toBeNull();
    expect(await local.getLastUser()).toBeNull();
    // That session is ended, at its own server.
    expect(w.sent.filter((r) => r.path === "/api/auth/end-session")).toEqual([{ origin: before, path: "/api/auth/end-session", body: { signOutToken: "SIGNOUT-OLD" } }]);
  });
});
