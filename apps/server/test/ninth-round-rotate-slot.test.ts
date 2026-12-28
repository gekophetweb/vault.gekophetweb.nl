import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { TEAM_SIGNATURE_HEADER } from "@vault/api-client";
import { createSignKeys, generateKey, signEncryptionKey, signTeamChange } from "@vault/core";
import { bearer, loginBody, newUser, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call, fullMember, makeTeam } from "./helpers/team.js";

// Security review 2026-12-25, ninth round, finding 9: an account had one key change upload at a time, whichever session sent it.
const { db } = withTestDb();
const b64 = (n: number) => randomBytes(n).toString("base64url");
const junk = (n = 48) => `v1.${b64(12)}.${b64(n)}`;

it("a stolen session's slow, unsigned upload doesn't keep the owner from changing a team's key and removing a member", async () => {
  const s = setup(db);
  const admin = await newUser(s, "admin@example.com");
  const team = await makeTeam(s, admin);
  const member = await fullMember(s, admin, team, "member@example.com");
  const { keys, upload } = await createSignKeys(generateKey());
  expect((await call(s, "PUT", "/api/account/sign-key", admin.auth, { ...upload, keySig: signEncryptionKey(keys, admin.userId, admin.keys.publicKey) })).status).toBe(204);
  const T = `/api/teams/${team.id}`;
  const signed = async (path: string, body: unknown) => {
    const signature = await signTeamChange(keys, { userId: admin.userId, method: "POST", path, accessToken: admin.auth.authorization!.slice(7), body: JSON.stringify(body) });
    return call(s, "POST", path, { ...admin.auth, [TEAM_SIGNATURE_HEADER]: signature }, body);
  };
  expect((await signed("/api/account/signs-team-changes", {})).status).toBe(204);

  // Another session of the account: the stolen one. No signing key, no password. (It signs in here only to exist.)
  const thief = bearer(((await (await s.post("/api/auth/login", loginBody(admin.authKey, "admin@example.com"))).json()) as { accessToken: string }).accessToken);
  // What a small team's key change may be: 1.5 MB for the notes and 2 MiB. At its pace that takes just under a minute.
  const size = 3_500_000;
  let drip: ReturnType<typeof setInterval> | undefined;
  let stop!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(ctl) {
      const piece = new Uint8Array(size / 500).fill(32);
      drip = setInterval(() => ctl.enqueue(piece), 100);
      stop = () => (clearInterval(drip), ctl.close());
    },
    cancel: () => clearInterval(drip),
  });
  let over = false;
  const slow = Promise.resolve(
    s.app.request(`${T}/rotate`, { method: "POST", headers: { "content-type": "application/json", "content-length": String(size), ...thief }, body: stream, duplex: "half" } as RequestInit),
  ).finally(() => (over = true));

  await new Promise((r) => setTimeout(r, 500));
  // One at a time for the session itself.
  expect((await call(s, "POST", `${T}/rotate`, thief, {})).status).toBe(429);
  const [t] = await db.sql`select revision from teams where id = ${team.id}`;
  const r = await signed(`${T}/rotate`, {
    baseRevision: Number(t!.revision), keyVersion: 2, nameEnc: junk(), notesEnc: junk(), rosterEnc: junk(), keyLink: junk(), removeUserIds: [member.userId],
    members: [{ userId: admin.userId, wrappedTeamKey: `s1.${b64(32)}.${b64(12)}.${b64(48)}` }], items: [], folders: [],
  });
  expect(r.status).toBe(200);
  expect(over).toBe(false);
  stop();
  // Without a signature it goes before anything of it is read (security audit 2026-12-28, thirteenth round).
  expect((await slow).status).toBe(426);
}, 60_000);
