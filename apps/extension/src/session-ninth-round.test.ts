import { beforeEach, expect, it } from "vitest";
import { ExtensionSession } from "./session";
import { IdbStorage } from "./storage/idb";
import { local } from "./storage/stores";
import { USER_ID, fakeServer, installFastArgon2 } from "./test/fake-server";

// Security review 2026-12-25, ninth round, finding 6: the popup said "signed out" while the tokens and the vault stayed on
// the device for as long as the server didn't answer a sync.
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
beforeEach(() => void installFastArgon2());

it.each([
  ["open", false],
  ["locked", true],
])("a sync the server doesn't answer, the vault %s: signing out clears the device, and the next sign-in works", async (name, locked) => {
  const server = await fakeServer();
  const real = server.fetch.getMockImplementation()!;
  const storage = new IdbStorage(`ext-ninth-${name}`);
  const s = new ExtensionSession({ storage, fetch: server.fetch, deviceName: "Chrome extension" });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  await s.account()!.personal.idle();
  const answers: (() => void)[] = [];
  server.fetch.mockImplementation(async (input, init) => {
    if (String(input).includes("/api/sync")) await new Promise<void>((r) => answers.push(r));
    return real(input, init);
  });
  s.syncNow();
  await settle(50);
  expect(answers.length).toBeGreaterThan(0);
  if (locked) await s.lock();
  expect(await Promise.race([s.signOut().then(() => "done"), settle(3000).then(() => "still waiting")])).toBe("done");
  const left = async () => ({ record: (await storage.getAccount(USER_ID)) !== null, spaces: (await storage.listSpaces(USER_ID)).length, refresh: await local.hasRefreshToken(USER_ID) });
  const nothing = { record: false, spaces: 0, refresh: false };
  expect(await left()).toEqual(nothing);
  expect(s.state().phase).toBe("anon");
  server.fetch.mockImplementation(real);
  // Not before the old answer came: that is what this could still wait for.
  expect(await Promise.race([s.signIn("a@example.com", server.password).then(() => "done"), settle(4000).then(() => "still waiting")])).toBe("done");
  expect(s.state().phase).toBe("unlocked");
  await s.signOut();
  for (const a of answers) a();
  await settle(200);
  expect(await left()).toEqual(nothing);
}, 20_000);
