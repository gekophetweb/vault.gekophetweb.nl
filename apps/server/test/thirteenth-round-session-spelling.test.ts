import { randomBytes } from "node:crypto";
import { generateKey, rewrapForNewPassword } from "@vault/core";
import { describe, expect, it } from "vitest";
import { signAccessToken } from "../src/auth/tokens.js";
import { FAST, bearer, loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

/**
 * Security audit 2026-12-28 (thirteenth round), finding 18: a session id is a UUID, which the database compares without
 * looking at letter case. The counters per session compare text, so one session spelled in several ways had its limits
 * several times over.
 */
const { db } = withTestDb();
type Tokens = { accessToken: string; refreshToken: string; userId: string };
const claimsOf = (t: string) => JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as { sid: string; sub: string; gen: number };

let n = 0;
/** Another network for every guess, so only the limit per session counts. */
const ip = () => ({ "cf-connecting-ip": `198.18.${n >> 8}.${n++ & 255}` });

async function signedIn(): Promise<{ s: Setup; tokens: Tokens }> {
  const s = setup(db);
  const reg = await registerAndVerify(s, "alice@example.com");
  const r = await s.post("/api/auth/login", loginBody(reg.authKey, "alice@example.com"));
  expect(r.status).toBe(200);
  return { s, tokens: (await r.json()) as Tokens };
}

/** A password change with a wrong current password; the answer's code. */
async function guess(s: Setup, accessToken: string): Promise<string> {
  const body = { ...(await rewrapForNewPassword(generateKey(), "x", FAST)), currentAuthKey: randomBytes(32).toString("base64url") };
  const r = await call(s, "POST", "/api/account/password", { ...bearer(accessToken), ...ip() }, body);
  return ((await r.json()) as { code: string }).code;
}

describe("a session id in another letter case (finding 18)", () => {
  it("a refresh gives tokens with the session's own spelling", async () => {
    const { s, tokens } = await signedIn();
    const { sid } = claimsOf(tokens.accessToken);
    const [id, secret] = tokens.refreshToken.split(".") as [string, string];
    const r = await s.post("/api/auth/refresh", { refreshToken: `${id.toUpperCase()}.${secret}` });
    expect(r.status).toBe(200);
    const next = (await r.json()) as Tokens;
    expect(claimsOf(next.accessToken).sid).toBe(sid);
    expect(next.refreshToken.startsWith(`${sid}.`)).toBe(true);
  });

  it("wrong passwords count for the session, also under a token with another spelling", async () => {
    const { s, tokens } = await signedIn();
    const { sid, sub, gen } = claimsOf(tokens.accessToken);
    // As a refresh made them before.
    const respelled = await signAccessToken(s.config, new Date(s.now.t), { userId: sub, sessionId: sid.toUpperCase(), gen });
    const codes: string[] = [];
    for (let i = 0; i < 12; i++) codes.push(await guess(s, i % 2 === 0 ? tokens.accessToken : respelled));
    expect(codes).toContain("unauthorized");
    const [row] = await db.sql`select revoked_at from sessions where id = ${sid}`;
    expect(row!.revoked_at).not.toBeNull();
  });
});
