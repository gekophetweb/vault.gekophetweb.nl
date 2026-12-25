import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import { FileSettings } from "./platform/settings";
import { MobileSession } from "./session";
import { FileVaultStorage } from "./storage";
import { FakeSecrets } from "./test/fake-secrets";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { NodeFs } from "./test/node-fs";

// Security review 2026-12-25, eighth round.
let dir: string;
beforeEach(async () => {
  installFastArgon2();
  dir = await mkdtemp(join(tmpdir(), "eighth-round-"));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

async function world(opts: { oldServer?: boolean } = {}) {
  let logins = 0;
  const server = await fakeServer();
  const sent: { origin: string; path: string; body: Record<string, unknown> }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    sent.push({ origin: u.origin, path: u.pathname, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    // Every server refuses an empty access token, which makes the app send its refresh token.
    const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer ?/, "");
    if ((u.pathname === "/api/sync" || u.pathname === "/api/auth/logout") && !bearer)
      return new Response(JSON.stringify({ code: "unauthorized", message: "no" }), { status: 401, headers: { "content-type": "application/json" } });
    if (u.pathname === "/api/auth/end-session") return new Response(null, { status: 204 });
    const res = await server.fetch(input, init);
    if (u.pathname !== "/api/auth/login" || !res.ok || opts.oldServer) return res;
    const id = ++logins;
    return new Response(JSON.stringify({ ...((await res.json()) as object), refreshToken: `REFRESH-${id}`, signOutToken: `SIGNOUT-${id}` }), { headers: { "content-type": "application/json" } });
  };
  const fs = new NodeFs();
  const secrets = new FakeSecrets();
  const start = async () => {
    const storage = new FileVaultStorage(fs, join(dir, "vault"));
    const settings = new FileSettings(fs, join(dir, "settings.json"));
    const s = new MobileSession({ storage, secrets, settings, deviceName: "Pixel 8", allowDevHttp: false, fetch });
    await s.ready;
    return { s, storage, settings };
  };
  return { server, sent, secrets, start };
}

it.each([false, true])("another server never gets the tokens of the one before, whose session ends there (no sign-out token: %s)", async (oldServer) => {
  const w = await world({ oldServer });
  const a = await w.start();
  await a.s.signIn("a@example.com", w.server.password);
  await a.s.account()!.sync();
  await a.s.enableBiometrics();
  w.server.state.offline = true;
  await a.s.account()!.personal.saveItem(null, newItemPayload({ name: "Not sent yet" }), null);
  await a.s.lock();
  await settle();
  w.server.state.offline = false;
  const home = a.s.state().server;
  const token = w.secrets.values.get(`refresh.${USER_ID}`)!;
  expect(token).toBeTruthy();

  // The app starts again and Android's keystore fails to read the token this once.
  const read = w.secrets.getRefreshToken;
  w.secrets.getRefreshToken = async () => {
    throw new Error("Keystore operation failed");
  };
  const b = await w.start();
  w.secrets.getRefreshToken = read;
  expect(b.s.state().phase).toBe("anon"); // the sign-in screen
  w.sent.length = 0;
  await b.s.setServer("https://other-server.example");
  await settle();
  expect(w.sent.filter((r) => /logout|end-session/.test(r.path)).at(-1)).toMatchObject(
    oldServer ? { origin: home, path: "/api/auth/logout" } : { origin: home, path: "/api/auth/end-session", body: { signOutToken: "SIGNOUT-1" } },
  );
  expect(w.sent.filter((r) => r.origin !== home)).toEqual([]);
  expect([...w.secrets.values.keys()]).toEqual([]);
  // Not sent yet: kept for the next sign-in as this user.
  expect((await b.storage.load(USER_ID))!.pending).toHaveLength(1);

  // The next start: the token reads fine again.
  w.sent.length = 0;
  const c = await w.start();
  const phase = c.s.state().phase;
  if (phase === "locked") await c.s.unlock(w.server.password).catch(() => undefined);
  await settle();
  const leaked = w.sent.filter((r) => r.origin === "https://other-server.example" && JSON.stringify(r.body).includes(token)).map((r) => r.path);
  expect({ phase, leaked }).toEqual({ phase: "anon", leaked: [] });
});

it("a sign-in that fails after the record was written leaves no account record on a new phone", async () => {
  const w = await world();
  const a = await w.start();
  const real = a.storage.save.bind(a.storage);
  a.storage.save = async () => {
    throw new Error("ENOSPC: no space left on device");
  };
  await expect(a.s.signIn("a@example.com", w.server.password)).rejects.toThrow();
  a.storage.save = real;
  await settle();
  expect(a.s.state().phase).toBe("anon");
  const rec = await a.storage.getAccount(USER_ID);
  expect(rec && Object.keys(rec)).toBeNull();
});

it("a sign-in ends the session this phone had before", async () => {
  const w = await world();
  const a = await w.start();
  await a.s.signIn("a@example.com", w.server.password);
  await a.s.lock();
  await a.s.signIn("a@example.com", w.server.password);
  await settle();
  expect(w.sent.filter((r) => r.path === "/api/auth/end-session").map((r) => r.body.signOutToken)).toEqual(["SIGNOUT-1"]);
  expect(w.secrets.values.get(`signout.${USER_ID}`)).toBe("SIGNOUT-2");
  await a.s.signOut();
  expect([...w.secrets.values.keys()]).toEqual([]);
});

it("a sign-in that fails keeps what the phone held before", async () => {
  const w = await world();
  const a = await w.start();
  await a.s.signIn("a@example.com", w.server.password);
  await a.s.lock();
  const real = a.storage.putAccount.bind(a.storage);
  a.storage.putAccount = async () => {
    throw new Error("ENOSPC: no space left on device");
  };
  await expect(a.s.signIn("a@example.com", w.server.password)).rejects.toThrow();
  a.storage.putAccount = real;
  expect(a.s.state().phase).toBe("anon");
  expect(await a.storage.getAccount(USER_ID)).not.toBeNull();
});
