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

// Security review 2026-12-25, seventh round.
type Json = Record<string, unknown>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let dir: string;
beforeEach(async () => {
  installFastArgon2();
  dir = await mkdtemp(join(tmpdir(), "seventh-round-"));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));

it("a sign-out during a space list upload leaves nothing of the teams behind", async () => {
  const server = await fakeServer();
  let list: { enc: string; revision: number } | null = null;
  let release!: () => void;
  let reached!: () => void;
  const wait = new Promise<void>((r) => (release = r));
  const arrived = new Promise<void>((r) => (reached = r));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
    if (path === "/api/sync") return json(200, { ...((await (await server.fetch(input, init)).json()) as Json), teams: [], moved: [], spaceList: list });
    if (path === "/api/account/sign-key") return json(200, {});
    if (path === "/api/teams" && init?.method === "POST")
      return json(201, { id: body.id, nameEnc: body.nameEnc, role: "admin", status: "confirmed", keyVersion: 1, wrappedTeamKey: body.wrappedTeamKey, rotationPending: false, memberCount: 1, notesEnc: null, rosterEnc: body.rosterEnc, rosterSeq: body.rosterSeq ?? null });
    if (path === "/api/account/space-list") {
      list = { enc: String(body.enc), revision: 1 };
      reached();
      await wait;
      return json(200, { revision: 1 });
    }
    return server.fetch(input, init);
  };
  const fs = new NodeFs();
  const storage = new FileVaultStorage(fs, join(dir, "vault"));
  const s = new MobileSession({ storage, secrets: new FakeSecrets(), settings: new FileSettings(fs, join(dir, "settings.json")), deviceName: "Pixel 8", allowDevHttp: false, fetch });
  await s.ready;
  await s.signIn("a@example.com", server.password);
  await s.account()!.sync();
  const creating = s.account()!.createTeam("Secret project").catch(() => undefined);
  await arrived;
  await s.signOut();
  expect(s.state().phase).toBe("anon");
  expect(await storage.loadTeams(USER_ID)).toBeNull();
  release();
  await creating;
  await new Promise((r) => setTimeout(r, 50));
  expect(await storage.loadTeams(USER_ID)).toBeNull();
});
