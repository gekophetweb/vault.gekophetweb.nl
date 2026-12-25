import { describe, expect, it } from "vitest";
import { v7 as uuid } from "uuid";
import { MAX_FOLDERS_PER_USER, MAX_ITEMS_PER_USER } from "@vault/api-client";
import { generateTotp } from "@vault/core";
import { SESSION_WRONG_SECRETS } from "../src/security/guard.js";
import { bearer, loginBody, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, makeTeam, teamWorld, type U } from "./helpers/team.js";

// Security review 2026-12-25, eighth round: junk a member's session uploaded to a team filled it, and nothing removed it.
const { db } = withTestDb();
const enc = "v1.AAAAAAAAAAAAAAAA.xx";
const codeOf = async (res: Response) => `${res.status} ${((await res.json().catch(() => ({}))) as { code?: string }).code ?? ""}`;
type Sync = { revision: number; epoch: string; reset: boolean; items: { id: string; folderId: string | null }[]; folders: { id: string }[] };

async function world() {
  const s = setup(db);
  const w = await teamWorld(s);
  const url = `/api/teams/${w.team.id}`;
  const item = async (u: U, folderId: string | null = null, id = uuid()) => {
    expect((await call(s, "PUT", `/api/items/${id}`, u.auth, { teamId: w.team.id, keyVersion: 1, baseRevision: null, folderId, wrappedItemKey: enc, payloadEnc: enc })).status).toBe(201);
    return id;
  };
  const folder = async (u: U, id = uuid()) => {
    expect((await call(s, "PUT", `/api/folders/${id}`, u.auth, { teamId: w.team.id, keyVersion: 1, parentId: null, nameEnc: enc, baseRevision: null })).status).toBe(201);
    return id;
  };
  const trash = async (id: string) => expect((await call(s, "DELETE", `/api/items/${id}`, w.admin.auth, { teamId: w.team.id })).status).toBe(200);
  const sync = async (u: U, q = "") => (await (await call(s, "GET", `${url}/sync${q}`, u.auth)).json()) as Sync;
  const empty = (u: U, body?: unknown) => call(s, "POST", `${url}/empty-trash`, u.auth, body);
  return { s, ...w, item, folder, trash, sync, empty };
}
const wrong = Buffer.alloc(32, 9).toString("base64url");

describe("rows of a team that no key opens", () => {
  it("go with the trash when an admin names them, with the password, and every device hears of it", async () => {
    const w = await world();
    const { admin, member } = w;
    const junkFolder = await w.folder(member);
    const [keep, junk, trashed] = [await w.item(admin, junkFolder), await w.item(member), await w.item(admin)];
    await w.trash(trashed);
    const { revision, epoch } = await w.sync(admin);
    const named = { itemIds: [junk], folderIds: [junkFolder], keyVersion: 1, revision };

    // Not with a session alone: they are live rows.
    expect(await codeOf(await w.empty(admin, named))).toBe("403 password_required");
    expect(await codeOf(await w.empty(admin, { ...named, authKey: wrong }))).toBe("401 invalid_credentials");
    expect(await codeOf(await w.empty(member, { ...named, authKey: member.authKey }))).toBe("404 not_found");
    expect((await w.sync(admin)).items).toHaveLength(3);

    const res = await w.empty(admin, { ...named, authKey: admin.authKey });
    expect(await res.json()).toEqual({ removed: 3 });
    const after = await w.sync(member, `?since=${revision}&epoch=${epoch}`);
    expect(after.reset).toBe(true);
    expect(after.items.map((i) => [i.id, i.folderId])).toEqual([[keep, null]]);
    expect(after.folders).toEqual([]);
  });

  it("wrong passwords count like anywhere else", async () => {
    const w = await world();
    const seen: number[] = [];
    for (let i = 0; i <= SESSION_WRONG_SECRETS; i++) seen.push((await w.empty(w.admin, { authKey: wrong, itemIds: [], keyVersion: 1 })).status);
    expect(seen.slice(0, 3)).toEqual([401, 401, 401]);
    expect(seen.at(-1)).not.toBe(200);
    expect(seen.filter((x) => x === 401 || x === 423)).toHaveLength(seen.length);
    expect(seen).toContain(423);
  });

  it("needs the two-factor code when it is on", async () => {
    const w = await world();
    const { secret } = (await (await w.s.post("/api/account/2fa/setup", { authKey: w.admin.authKey }, w.admin.auth)).json()) as { secret: string };
    const code = () => generateTotp({ secret, algorithm: "SHA1", digits: 6, period: 30 }, w.s.now.t);
    expect((await w.s.post("/api/account/2fa/enable", { code: await code() }, w.admin.auth)).status).toBe(204);
    w.s.now.t += 60_000;
    const res = await w.s.post("/api/auth/login", loginBody(w.admin.authKey, "admin@example.com", await code()));
    const admin = { ...w.admin, auth: bearer(((await res.json()) as { accessToken: string }).accessToken) };
    w.s.now.t += 60_000;
    const junk = await w.item(w.member);
    const body = { itemIds: [junk], keyVersion: 1, authKey: w.admin.authKey };
    expect(await codeOf(await w.empty(admin, body))).toBe("401 totp_required");
    expect((await w.empty(admin, { ...body, totpCode: await code() })).status).toBe(200);
    expect((await w.sync(admin)).items).toEqual([]);
  });

  it("are not deleted for a device on another team key: it opens none of the team's rows, and would name them all", async () => {
    const w = await world();
    const good = await w.item(w.admin);
    await db.sql`update teams set key_version = 2`;
    const body = { itemIds: [good], authKey: w.admin.authKey };
    expect(await codeOf(await w.empty(w.admin, { ...body, keyVersion: 1 }))).toBe("409 conflict");
    expect(await codeOf(await w.empty(w.admin, body))).toBe("409 conflict");
    expect((await w.sync(w.admin)).items.map((i) => i.id)).toEqual([good]);
  });

  it("only as the device saw them: a row changed or trashed after its revision stays", async () => {
    const w = await world();
    const [junk, later, trashedLater] = [await w.item(w.member), await w.item(w.member), await w.item(w.admin)];
    const { revision } = await w.sync(w.admin);
    await w.trash(trashedLater);
    // A colleague saved it again meanwhile, with the right key.
    expect((await call(w.s, "PUT", `/api/items/${later}`, w.member.auth, { teamId: w.team.id, keyVersion: 1, baseRevision: revision - 1, folderId: null, wrappedItemKey: enc, payloadEnc: enc })).status).toBe(200);
    const res = await w.empty(w.admin, { itemIds: [junk, later], keyVersion: 1, revision, authKey: w.admin.authKey });
    expect(await res.json()).toEqual({ removed: 1 });
    expect((await w.sync(w.admin)).items.map((i) => i.id).sort()).toEqual([later, trashedLater].sort());
  });

  it("touches no other team or vault, and takes as many ids as a team can have rows", async () => {
    const w = await world();
    const other = await makeTeam(w.s, w.admin);
    const [theirs, mine] = [uuid(), uuid()];
    expect((await call(w.s, "PUT", `/api/items/${theirs}`, w.admin.auth, { teamId: other.id, keyVersion: 1, baseRevision: null, folderId: null, wrappedItemKey: enc, payloadEnc: enc })).status).toBe(201);
    expect((await call(w.s, "PUT", `/api/items/${mine}`, w.admin.auth, { accountKeyVersion: 1, baseRevision: null, folderId: null, wrappedItemKey: enc, payloadEnc: enc })).status).toBe(201);
    const ids = (n: number) => Array.from({ length: n }, () => uuid());
    const itemIds = [theirs, mine, ...ids(MAX_ITEMS_PER_USER - 2)];
    const res = await w.empty(w.admin, { itemIds, folderIds: ids(MAX_FOLDERS_PER_USER), keyVersion: 1, authKey: w.admin.authKey });
    expect([res.status, await res.json()]).toEqual([200, { removed: 0 }]);
    expect(Number((await db.sql`select count(*) as n from items`)[0]!.n)).toBe(2);
  });
});
