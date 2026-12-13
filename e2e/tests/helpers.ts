import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { createTeamKey, fromB64url, generateTotp, parseTotpInput, sealTeamKey } from "@vault/core";
import postgres from "postgres";

export const BASE = process.env.E2E_BASE_URL ?? "http://vault.test:3000";
export const MAILPIT = process.env.E2E_MAILPIT_URL ?? "http://mailpit:8025";

export const TOTP_SECRET = "JBSWY3DPEHPK3PXP";
export const MASTER = "violet-anchor-granite-lantern-meadow-42";

/** Polls the Mailpit API for the verification mail sent to `to` and returns the link, on the app origin. */
export async function verificationLink(request: APIRequestContext, to: string): Promise<string> {
  let link = "";
  await expect
    .poll(
      async () => {
        const list = await request.get(`${MAILPIT}/api/v1/messages`);
        if (!list.ok()) return "";
        const { messages } = (await list.json()) as { messages: { ID: string; To: { Address: string }[] }[] };
        // The address may have received other mails too (a team invite): look at each of them.
        for (const msg of messages.filter((m) => m.To.some((t) => t.Address.toLowerCase() === to.toLowerCase()))) {
          const full = await request.get(`${MAILPIT}/api/v1/message/${msg.ID}`);
          const { Text } = (await full.json()) as { Text: string };
          const m = /(https?:\/\/[^\s/]+)\/verify\?token=([A-Za-z0-9_-]+)/.exec(Text);
          if (!m) continue;
          // The mailed link must already point at the app origin: no rewriting.
          expect(m[1], "origin of the mailed verification link").toBe(new URL(BASE).origin);
          link = `${m[1]}/verify?token=${m[2]}`;
          return link;
        }
        return "";
      },
      { message: `no verification email for ${to} in Mailpit`, timeout: 30_000 },
    )
    .not.toBe("");
  return link;
}

/** Opens the confirmation link and confirms it with the sign-up's email and master password. */
export async function confirmEmail(page: Page, link: string, email: string) {
  await page.goto(link);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Master password", { exact: true }).fill(MASTER);
  await page.getByRole("button", { name: "Confirm email" }).click();
  await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();
}

export async function login(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Master password", { exact: true }).fill(MASTER);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "All items" })).toBeVisible();
}

/** Registers `email` (recovery key acknowledged without saving it), verifies it from Mailpit and signs in. */
export async function registerVerifyLogin(page: Page, request: APIRequestContext, email: string) {
  await page.goto("/register");
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Master password", { exact: true }).fill(MASTER);
  await page.getByLabel("Repeat master password").fill(MASTER);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Save your recovery key" })).toBeVisible();
  await page.getByLabel("I saved my recovery key").check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  await confirmEmail(page, await verificationLink(request, email), email);
  await login(page, email);
}

/** The shown code must be the code of the current 30 s step (or the neighbour right at a boundary). */
export async function expectTotpCode(page: Page) {
  const config = parseTotpInput(TOTP_SECRET);
  const code = page.getByTestId("totp-code");
  await expect(code).toHaveText(/^\d{6}$/);
  for (let attempt = 0; ; attempt++) {
    const before = Date.now();
    const shown = (await code.textContent()) ?? "";
    const after = Date.now();
    const accepted = new Set([
      await generateTotp(config, before),
      await generateTotp(config, after),
      // a re-render may lag the step boundary by up to one tick
      await generateTotp(config, before - 1000),
    ]);
    if (accepted.has(shown)) return;
    if (attempt >= 1) expect(shown, "TOTP code differs from generateTotp").toBe(await generateTotp(config, after));
    await page.waitForTimeout(1500);
  }
}

/**
 * Makes `email` an operator straight in the database (the e2e runner cannot run the server's CLI).
 * Needs E2E_DATABASE_URL (set by docker/e2e.sh); there is deliberately no default.
 */
export async function grantOperator(email: string): Promise<void> {
  const url = process.env.E2E_DATABASE_URL;
  if (!url) throw new Error("E2E_DATABASE_URL is not set: grantOperator needs database access");
  const sql = postgres(url, { max: 1 });
  try {
    const rows = await sql`UPDATE users SET is_operator = true WHERE lower(email) = lower(${email}) RETURNING id`;
    if (rows.length !== 1) throw new Error(`grantOperator: expected to update 1 user for ${email}, updated ${rows.length}`);
  } finally {
    await sql.end();
  }
}

/**
 * Plays a hostile server: replaces the team key `email` holds for their one confirmed team with a fresh
 * key, sealed properly to their public key (user_keys) for the same team and key version, so it opens
 * fine but isn't the key the account anchored. A key copied from another team would not do: its AAD
 * names that team, so it wouldn't open at all. Returns the team id. Needs E2E_DATABASE_URL.
 */
export async function forgeTeamKey(email: string): Promise<string> {
  const url = process.env.E2E_DATABASE_URL;
  if (!url) throw new Error("E2E_DATABASE_URL is not set: forgeTeamKey needs database access");
  const sql = postgres(url, { max: 1 });
  try {
    const users = await sql<{ id: string; public_key: string }[]>`
      SELECT u.id, k.public_key FROM users u JOIN user_keys k ON k.user_id = u.id WHERE lower(u.email) = lower(${email})`;
    if (users.length !== 1) throw new Error(`forgeTeamKey: expected 1 user with keys for ${email}, found ${users.length}`);
    const { id: userId, public_key: publicKey } = users[0]!;
    const teams = await sql<{ team_id: string; key_version: number }[]>`
      SELECT team_id, key_version FROM team_members WHERE user_id = ${userId} AND status = 'confirmed'`;
    if (teams.length !== 1) throw new Error(`forgeTeamKey: expected 1 confirmed team for ${email}, found ${teams.length}`);
    const { team_id: teamId, key_version: keyVersion } = teams[0]!;
    const forged = await sealTeamKey(createTeamKey(), fromB64url(publicKey), { teamId, keyVersion }, userId);
    const rows = await sql`
      UPDATE team_members SET wrapped_team_key = ${forged} WHERE team_id = ${teamId} AND user_id = ${userId} RETURNING team_id`;
    if (rows.length !== 1) throw new Error(`forgeTeamKey: expected to update 1 row, updated ${rows.length}`);
    return teamId;
  } finally {
    await sql.end();
  }
}

/**
 * One side of the safety-number check (design §5.4): `mine` asks for a few groups ("Group N" inputs) of the
 * number the other person's device shows (`theirs`, its "Your number with …" list). Reads each asked group from
 * the other page, as the other person would read it out, types it and checks. The check must pass.
 */
export async function typeTheirGroups(mine: Locator, theirs: Locator): Promise<void> {
  const shown = theirs.getByRole("list", { name: /^Your number with / }).getByRole("listitem");
  await expect(shown).toHaveCount(12);
  // The own number and the inputs are two steps: step to the inputs (the other page still shows its number).
  await mine.getByRole("button", { name: "Next: type their groups" }).click();
  const labels = mine.locator("label").filter({ hasText: /^Group \d+$/ });
  await expect(labels.first()).toBeVisible();
  const asked = (await labels.allTextContents()).map((l) => l.trim());
  expect(asked.length, "groups a fresh check asks for").toBe(4);
  for (const label of asked) {
    const n = Number(/^Group (\d+)$/.exec(label)![1]);
    const digits = ((await shown.nth(n - 1).textContent()) ?? "").trim();
    expect(digits).toMatch(/^\d{5}$/);
    await mine.getByLabel(label, { exact: true }).fill(digits);
  }
  await mine.getByRole("button", { name: "Check", exact: true }).click();
  await expect(mine.getByText("Checked: the number matches.")).toBeVisible();
}

/** Both sides of a check: each types the groups its own page asks for, read from the other page. */
export async function checkBothSides(a: Locator, b: Locator): Promise<void> {
  await typeTheirGroups(a, b);
  await typeTheirGroups(b, a);
}
