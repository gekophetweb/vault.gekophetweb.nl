import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { generateTotp, parseTotpInput } from "@vault/core";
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
  await page.goto(await verificationLink(request, email));
  await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();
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
