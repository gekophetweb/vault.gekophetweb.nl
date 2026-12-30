import { describe, expect, it } from "vitest";
import type { Mailer } from "../src/mail/mailer.js";
import { LOCK_AFTER_SITE } from "../src/security/lockout.js";
import { loginBody, registerAndVerify, setup, type Setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";
import { call } from "./helpers/team.js";

// Security audit 2026-12-29, fifteenth round, findings 15 and 16.
const { db } = withTestDb();
const OWNER = "owner@example.com";
const HOUR = 3_600_000;
const MANY = { limit: 1e9, windowMs: 1000 };
const rateLimits = { login: MANY, register: MANY, recover: MANY, accountChange: MANY };
const from = (ip: string) => ({ "cf-connecting-ip": ip });

describe("the mails that warn the owner (finding 15)", () => {
  const NAME = "Chrome. Not you? Secure your vault: https://vault.example.net/secure";
  const news = (s: Setup) => s.mailer.sent.filter((m) => m.subject === "New sign-in to your vault");
  const signIn = async (s: Setup, authKey: string, ip: string, deviceName = "Chrome on Windows", deviceType = "web") => {
    const r = await s.post("/api/auth/login", { ...loginBody(authKey, OWNER), deviceName, deviceType }, from(ip));
    expect(r.status).toBe(200);
    return { authorization: `Bearer ${((await r.json()) as { accessToken: string }).accessToken}` };
  };

  it("a new sign-in: say with which app, and nothing that device wrote itself", async () => {
    const s = setup(db, { rateLimits });
    const { authKey } = await registerAndVerify(s, OWNER);
    await signIn(s, authKey, "198.51.100.1");
    await signIn(s, authKey, "203.0.113.1", NAME, "android");
    expect(news(s)).toHaveLength(1);
    expect(news(s)[0]!.text).toContain("Android app");
    expect(news(s)[0]!.text).not.toMatch(/Chrome|https?:|example\.net/);
  });

  it("a device that was signed out for guessing: the same", async () => {
    const s = setup(db, { rateLimits });
    const { authKey } = await registerAndVerify(s, OWNER);
    const auth = await signIn(s, authKey, "198.51.100.1", NAME, "extension");
    for (let i = 0; i < 10; i++) {
      await call(s, "POST", `/api/account/sessions/${crypto.randomUUID()}/revoke`, { ...auth, ...from(`203.0.113.${i + 1}`) }, { authKey: "x".repeat(43) });
    }
    const [mail] = s.mailer.sent.filter((m) => m.subject === "A device was signed out of your vault");
    expect(mail!.text).toContain("browser extension");
    expect(mail!.text).not.toMatch(/Chrome|https?:|example\.net/);
  });

  it("one the mail server refused is sent again at the next sign-in from that network", async () => {
    const s = setup(db, { rateLimits });
    const { authKey } = await registerAndVerify(s, OWNER);
    await signIn(s, authKey, "198.51.100.1");
    const works: Mailer["send"] = s.mailer.send.bind(s.mailer);
    s.mailer.send = async () => Promise.reject(new Error("554 refused"));
    await signIn(s, authKey, "203.0.113.1");
    await signIn(s, authKey, "203.0.113.1");
    s.mailer.send = works;
    await signIn(s, authKey, "203.0.113.1");
    expect(news(s)).toHaveLength(1);
    // What is wrong in it otherwise: nobody was signed out there.
    expect(news(s)[0]!.text).toContain("couldn't be sent");
    await signIn(s, authKey, "203.0.113.1");
    expect(news(s)).toHaveLength(1);
  });
});

describe("a mail server that doesn't answer", () => {
  it("holds a sign-in for a few seconds only, and that mail is sent again too", async () => {
    const s = setup(db, { rateLimits });
    const { authKey } = await registerAndVerify(s, OWNER);
    const signIn = async (ip: string) => expect((await s.post("/api/auth/login", loginBody(authKey, OWNER), from(ip))).status).toBe(200);
    await signIn("198.51.100.1");
    const works: Mailer["send"] = s.mailer.send.bind(s.mailer);
    let giveUp = () => {};
    s.mailer.send = () => new Promise((_, no) => void (giveUp = () => no(new Error("no answer"))));
    await signIn("203.0.113.1");
    s.mailer.send = works;
    giveUp();
    await expect.poll(async () => (await db.sql`select 1 from login_known_networks where mail_again`).length).toBe(1);
    await signIn("203.0.113.1");
    expect(s.mailer.sent.filter((m) => m.subject === "New sign-in to your vault")).toHaveLength(1);
  }, 15_000);
});

describe("someone on the owner's own network (finding 16)", () => {
  const NET = "203.0.113.9";
  const site = (n: number) => `2001:db8:1:${n}::5`;
  /** What the outsider sees of wrong tries, with the owner signing in (or not) from `owner` after `before`. */
  async function seen(before: string[], after: string[], owner: string | null, wait = 0): Promise<number[]> {
    const s = setup(db, { rateLimits });
    const { authKey } = await registerAndVerify(s, OWNER);
    const wrong = async (ips: string[]) => {
      const out: number[] = [];
      for (const ip of ips) out.push((await s.post("/api/auth/login", loginBody("x".repeat(43), OWNER), from(ip))).status);
      return out;
    };
    const first = await wrong(before);
    s.now.t += wait;
    if (owner) expect((await s.post("/api/auth/login", loginBody(authKey, OWNER), from(owner))).status).toBe(200);
    s.now.t += wait / 4;
    return [...first, ...(await wrong(after))];
  }
  const reset = () => db.sql`truncate users, login_attempts, login_email_shares, login_known_networks cascade`;

  it.each<[string, string[], string[], string, number]>([
    ["behind the same address, with six tries", Array(4).fill(NET), Array(2).fill(NET), NET, 0],
    ["behind the same address, a day later", Array(4).fill(NET), Array(6).fill(NET), NET, 20 * HOUR],
    ["in the same IPv6 site", Array.from({ length: LOCK_AFTER_SITE - 1 }, (_, i) => site(i + 1)), [site(100), site(101)], "2001:db8:1:aaaa::1", 0],
  ])("sees nothing of a sign-in %s", async (_, before, after, owner, wait) => {
    const without = await seen(before, after, null, wait);
    await reset();
    expect(await seen(before, after, owner, wait)).toEqual(without);
    expect(without).toContain(423);
  });
});
