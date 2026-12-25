import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FileSettings } from "./platform/settings";
import { MobileSession } from "./session";
import { FileVaultStorage } from "./storage";
import { FakeSecrets } from "./test/fake-secrets";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";
import { NodeFs } from "./test/node-fs";

// Security review 2026-12-25, ninth round, finding 6: the app said "signed out" while the tokens and the vault stayed on
// the phone for as long as the server didn't answer a sync.
let dir: string;
beforeEach(async () => {
  installFastArgon2();
  dir = await mkdtemp(join(tmpdir(), "ninth-round-"));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

it.each([
  ["open", false],
  ["locked", true],
])("a sync the server doesn't answer, the vault %s: signing out clears the phone, and the next sign-in works", async (_, locked) => {
  const server = await fakeServer();
  const fs = new NodeFs();
  const secrets = new FakeSecrets();
  const storage = new FileVaultStorage(fs, join(dir, "vault"));
  const settings = new FileSettings(fs, join(dir, "settings.json"));
  const s = new MobileSession({ storage, secrets, settings, deviceName: "Pixel 8", allowDevHttp: false, fetch: server.fetch as unknown as typeof globalThis.fetch });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  await s.account()!.sync();
  let answer!: () => void;
  server.state.syncGate = new Promise((r) => (answer = r));
  void s.account()!.sync().catch(() => undefined);
  await settle(50);
  if (locked) await s.lock();
  expect(await Promise.race([s.signOut().then(() => "done"), settle(3000).then(() => "still waiting")])).toBe("done");
  const left = async () => ({ spaces: (await storage.listSpaces(USER_ID)).length, tokens: [...secrets.values.keys()].filter((k) => k.includes(USER_ID)), user: (await settings.get()).userId });
  const nothing = { spaces: 0, tokens: [], user: null };
  expect(await left()).toEqual(nothing);
  expect(s.state().phase).toBe("anon");
  server.state.syncGate = null;
  expect(await Promise.race([s.signIn("a@example.com", server.password).then(() => "done"), settle(4000).then(() => "still waiting")])).toBe("done");
  expect(s.state().phase).toBe("unlocked");
  await s.signOut();
  answer();
  await settle(200);
  expect(await left()).toEqual(nothing);
}, 20_000);
