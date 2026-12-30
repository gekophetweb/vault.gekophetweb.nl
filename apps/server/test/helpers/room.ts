import { randomBytes } from "node:crypto";
import { expect } from "vitest";
import { v7 as uuid } from "uuid";
import type { Db } from "../../src/db/client.js";
import { purgeDeleted } from "../../src/vault/purge.js";
import { newUser, setup } from "./auth.js";
import { call, fullMember, makeTeam, type U } from "./team.js";

/** A team with an admin and two members, and what its items count for: the tests of the room an item keeps (vault/size.ts). */
const b64 = (n: number) => randomBytes(n).toString("base64url");
export const enc = (n = 48) => `v1.${b64(12)}.${b64(n)}`;
const sealed = () => `s1.${b64(32)}.${b64(12)}.${b64(48)}`;
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const MIB = 1024 * 1024;
export type Body = { wrappedItemKey: string; payloadEnc: string };
export const KEY = enc();
export const GOOD: Body = { wrappedItemKey: KEY, payloadEnc: enc(6000) };
/** The same content with a letter more in its name. */
export const GROWN: Body = { wrappedItemKey: KEY, payloadEnc: enc(6003) };
export const BIG: Body = { wrappedItemKey: KEY, payloadEnc: enc(30_000) };
export const JUNK: Body = { wrappedItemKey: KEY, payloadEnc: enc() };
export const LESS_JUNK: Body = { wrappedItemKey: KEY, payloadEnc: enc(30) };
export const sizeOf = (b: Body) => b.payloadEnc.length + b.wrappedItemKey.length;

export async function roomWorld(db: Db) {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const m1 = await fullMember(s, admin, team, "m1@example.com");
  const m2 = await fullMember(s, admin, team, "m2@example.com");
  const emails = new Map([[admin, "admin@example.com"], [m1, "m1@example.com"], [m2, "m2@example.com"]]);
  let keyVersion = 1;
  const put = async (u: U, id: string, body: Body) => {
    const [cur] = await db.sql`select revision::int as revision from items where id = ${id}`;
    const r = await call(s, "PUT", `/api/items/${id}`, u.auth, { folderId: null, ...body, baseRevision: cur?.revision ?? null, teamId: team.id, keyVersion });
    return r.status < 300 ? "ok" : ((await r.json()) as { message: string }).message;
  };
  const change = async (method: "DELETE" | "POST", path: string, u: U) => expect((await call(s, method, path, u.auth, { teamId: team.id })).status).toBe(200);
  const trash = (u: U, id: string) => change("DELETE", `/api/items/${id}`, u);
  const restore = (u: U, id: string) => change("POST", `/api/items/${id}/restore`, u);
  const leave = async (u: U) => expect((await call(s, "DELETE", `/api/teams/${team.id}/members/${u.userId}`, u.auth)).status).toBe(204);
  /** A key change; `bodies` are the items it changes, the others go along as they are. */
  const rotate = async (remove: U[] = [], bodies: Record<string, Body> = {}) => {
    const [t] = await db.sql`select revision::int as revision from teams where id = ${team.id}`;
    const gone = remove.map((u) => u.userId);
    const members = (await db.sql`select user_id from team_members where team_id = ${team.id}`).map((m) => m.user_id as string).filter((m) => !gone.includes(m));
    const rows = await db.sql`select id, wrapped_item_key as k, payload_enc as p from items where team_id = ${team.id}`;
    const r = await call(s, "POST", `/api/teams/${team.id}/rotate`, admin.auth, {
      baseRevision: t!.revision, keyVersion: keyVersion + 1, nameEnc: enc(), notesEnc: enc(), rosterEnc: enc(), keyLink: enc(), removeUserIds: gone,
      members: members.map((userId) => ({ userId, wrappedTeamKey: sealed() })), folders: [],
      items: rows.map((i) => ({ id: i.id, ...(bodies[i.id as string] ?? { wrappedItemKey: i.k, payloadEnc: i.p }) })),
    });
    if (r.status !== 200) return ((await r.json()) as { message: string }).message;
    keyVersion++;
    return "ok";
  };
  const charged = async (u: U) =>
    Number((await db.sql`select coalesce(sum(greatest(octet_length(payload_enc) + octet_length(wrapped_item_key), coalesce(reserved_size, 0))), 0)::int as n from items where created_by = ${u.userId}`)[0]!.n);
  /** What an item counts for in the team. */
  const counted = async (id: string) =>
    Number((await db.sql`select greatest(octet_length(payload_enc) + octet_length(wrapped_item_key), coalesce(reserved_size, 0))::int as n from items where id = ${id}`)[0]!.n);
  /** One big row fills the team, up to `left` bytes. It is small in the database, so a key change stays small. */
  const fill = async (left: number) => {
    const [used] = await db.sql`select coalesce(sum(greatest(octet_length(payload_enc) + octet_length(wrapped_item_key), coalesce(reserved_size, 0))), 0)::int as n from items where team_id = ${team.id}`;
    await db.sql`insert into items (id, team_id, key_version, created_by, wrapped_item_key, payload_enc, revision, reserved_size, reserved_at)
      values (${uuid()}, ${team.id}, ${keyVersion}, null, ${JUNK.wrappedItemKey}, ${JUNK.payloadEnc}, 1, ${64 * MIB - Number(used!.n) - left}::int, '2100-01-01')`;
  };
  /** The clock goes on, and with it the sign-ins; the server cleans up every day. */
  const later = async (ms: number) => {
    const end = s.now.t + ms;
    for (let t = s.now.t + DAY; t < end; t += DAY) await purgeDeleted(db, new Date(t));
    s.now.t = end;
    await purgeDeleted(db, new Date(end));
    for (const [u, email] of emails) {
      const login = await s.post("/api/auth/login", { email, authKey: u.authKey, deviceName: "x", deviceType: "web" });
      u.auth = { authorization: `Bearer ${((await login.json()) as { accessToken: string }).accessToken}` };
    }
  };
  const has = async (u: U, body: Body) => {
    const id = uuid();
    expect(await put(u, id, body)).toBe("ok");
    return id;
  };
  return { s, team, admin, m1, m2, put, trash, restore, leave, rotate, charged, counted, fill, later, has };
}
