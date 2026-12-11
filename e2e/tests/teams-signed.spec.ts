import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { BASE, checkBothSides, registerVerifyLogin } from "./helpers";

/**
 * Signed team member lists, release B (design §5.4, §6): the stack builds the web app with VITE_SIGNED_ROSTERS
 * and runs the server with REQUIRE_SIGNED_ROSTERS (docker/compose.e2e.yml). A member gets the team only after
 * the admin and the member both typed the groups of the safety number the other one's device shows.
 */

const ITEM = "Signed VPN";
const NOTE_AFTER_ROTATION = "written under the new team key";

/** Three registrations: a client address of its own (as team-anchors.spec.ts), the others' buckets untouched. */
const CLIENT = { "cf-connecting-ip": "203.0.113.48" };
test.use({ extraHTTPHeaders: CLIENT });

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close();
});

/** A second person, in a browser of their own. */
async function person(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: BASE, extraHTTPHeaders: CLIENT });
  contexts.push(ctx);
  return ctx.newPage();
}

/** Fires the sync a focused tab would run (the app also syncs every 60 s). */
const sync = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

const topNav = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

async function openSettings(page: Page) {
  await topNav(page, "Teams").click();
  await page.getByRole("link", { name: "Settings for Acme" }).click();
  await expect(page.getByRole("heading", { name: "Acme", exact: true })).toBeVisible();
}

/** The team's items, from the Teams page (client-side navigation only: the vault stays unlocked). */
async function openTeam(page: Page) {
  await topNav(page, "Teams").click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(ITEM) })).toBeVisible({ timeout: 3_000 });
}

/** The team's key version in the server's answer to this person's app (GET /api/teams). */
async function keyVersionSeenBy(page: Page): Promise<number | undefined> {
  await page.getByRole("link", { name: "Vault home" }).click();
  const [res] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/teams" && r.request().method() === "GET"),
    topNav(page, "Teams").click(),
  ]);
  const { teams } = (await res.json()) as { teams: { keyVersion: number }[] };
  return teams[0]?.keyVersion;
}

/** A invites `email`; that person registers, accepts, and both check the safety number; then A confirms them. */
async function inviteCheckConfirm(
  request: APIRequestContext,
  admin: Page,
  adminEmail: string,
  member: Page,
  email: string,
) {
  await openSettings(admin);
  await admin.getByLabel("Email address").fill(email);
  await admin.getByRole("button", { name: "Send invite" }).click();
  await expect(admin.getByText(email)).toBeVisible();

  await registerVerifyLogin(member, request, email);
  await topNav(member, "Teams").click();
  await expect(member.getByText(`${adminEmail} invited you to a team.`, { exact: false })).toBeVisible();
  await member.getByRole("button", { name: "Accept" }).click();
  const joining = member.getByRole("region", { name: "Joining" });
  await expect(joining.getByText("Waiting for an admin to confirm you")).toBeVisible();

  // The admin starts first (design §5.4 step 1): opening Confirm shows the number and names this admin as
  // the one the member checks with (GET /confirming-admin). There is no "they match" button, and Confirm
  // waits for the check.
  await openSettings(admin);
  await expect(admin.getByText("Accepted the invite. Waiting to be confirmed.")).toBeVisible();
  await admin.getByRole("button", { name: `Confirm ${email}` }).click();
  const dialog = admin.getByRole("dialog");
  await expect(dialog.getByRole("list", { name: `Your number with ${email}` })).toBeVisible();
  const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole("button", { name: /match/i })).toHaveCount(0);

  // The member's side (step 2): from the Teams page while waiting, the same number for that admin.
  await joining.getByRole("button", { name: "Check with an admin" }).click();
  const memberCheck = member.getByRole("group", { name: `Check with ${adminEmail}` });
  await expect(memberCheck.getByRole("list", { name: `Your number with ${adminEmail}` })).toBeVisible();

  await checkBothSides(dialog, memberCheck);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(admin.getByLabel(`Role of ${email}`)).toBeVisible();
  await memberCheck.getByRole("button", { name: "Done" }).click();
}

test("signed member lists: two-sided check, confirm, remove with rotation", async ({ page, browser, request }) => {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const emailA = `e2e-signed-a-${stamp}@example.test`;
  const emailB = `e2e-signed-b-${stamp}@example.test`;
  const emailC = `e2e-signed-c-${stamp}@example.test`;
  const pageB = await person(browser);
  const pageC = await person(browser);

  await test.step("admin A creates the team Acme with an item in it", async () => {
    await registerVerifyLogin(page, request, emailA);
    await topNav(page, "Teams").click();
    await page.getByLabel("Team name").fill("Acme");
    await page.getByRole("button", { name: "Create team" }).click();
    await expect(page.getByRole("heading", { name: "Acme", exact: true })).toBeVisible();
    await expect(page.getByText("You are an admin of this team.")).toBeVisible();

    await page.getByRole("link", { name: "Vault home" }).click();
    await page.getByRole("link", { name: "New item" }).click();
    await page.getByLabel("Name", { exact: true }).fill(ITEM);
    await page.getByLabel("Username", { exact: true }).fill("deploy");
    await page.getByLabel("Password", { exact: true }).fill("s1gned-Passw0rd!");
    await page.getByRole("button", { name: "Save item" }).click();
    await expect(page).toHaveURL(/\/vault\/item\//);
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
    await page.getByRole("button", { name: "Move to team…" }).click();
    await page.getByRole("button", { name: "Move to team", exact: true }).click();
    await expect(page).toHaveURL(/space=/);
    await expect(page.getByRole("button", { name: "Copy to my vault" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
  });

  await test.step("A invites B; B accepts; both check the safety number; A confirms B", async () => {
    await inviteCheckConfirm(request, page, emailA, pageB, emailB);
  });

  await test.step("B opens the team and sees the item", async () => {
    await expect(async () => {
      await sync(pageB);
      await openTeam(pageB);
    }).toPass({ timeout: 60_000 });
    await pageB.getByRole("link", { name: new RegExp(ITEM) }).click();
    await expect(pageB.getByLabel("Username", { exact: true })).toHaveValue("deploy");
  });

  await test.step("C joins the same way and sees the item", async () => {
    await inviteCheckConfirm(request, page, emailA, pageC, emailC);
    await expect(async () => {
      await sync(pageC);
      await openTeam(pageC);
    }).toPass({ timeout: 60_000 });
    await pageC.getByRole("link", { name: new RegExp(ITEM) }).click();
    await expect(pageC.getByLabel("Username", { exact: true })).toHaveValue("deploy");
  });

  await test.step("A removes B: the team key rotates and B loses the team", async () => {
    await openSettings(page);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Remove ${emailB}` }).click();
    await expect(page.getByLabel(`Role of ${emailB}`)).toBeHidden();

    await expect(async () => {
      expect(await keyVersionSeenBy(page)).toBe(2);
    }).toPass({ timeout: 90_000 });

    await expect(async () => {
      await sync(pageB);
      await topNav(pageB, "Teams").click();
      await expect(pageB.getByText("You are not in a team yet.")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    await expect(async () => {
      await sync(pageB);
      await pageB.getByRole("link", { name: "Vault home" }).click();
      await expect(pageB.getByRole("heading", { name: "All items" })).toBeVisible({
        timeout: 2_000,
      });
      await expect(pageB.getByRole("link", { name: new RegExp(ITEM) })).toHaveCount(0);
    }).toPass({ timeout: 30_000 });
  });

  await test.step("A writes under the new key", async () => {
    await expect(async () => {
      await openTeam(page);
      await page.getByRole("link", { name: new RegExp(ITEM) }).click();
      await expect(page.getByLabel("Notes", { exact: true })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await page.getByLabel("Notes", { exact: true }).fill(NOTE_AFTER_ROTATION);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
  });

  await test.step("C still opens the team, on the new key", async () => {
    await expect(async () => {
      await sync(pageC);
      expect(await keyVersionSeenBy(pageC)).toBe(2);
    }).toPass({ timeout: 60_000 });
    // The note A wrote after the rotation is encrypted under key version 2: C reads it, so C holds that key.
    await expect(async () => {
      await sync(pageC);
      await openTeam(pageC);
      await pageC.getByRole("link", { name: new RegExp(ITEM) }).click();
      await expect(pageC.getByLabel("Notes", { exact: true })).toHaveValue(NOTE_AFTER_ROTATION, {
        timeout: 2_000,
      });
    }).toPass({ timeout: 60_000 });
    // Still a plain open team for C: no new check asked after the rotation.
    await topNav(pageC, "Teams").click();
    await expect(pageC.getByRole("link", { name: "Settings for Acme" })).toBeVisible();
    await expect(pageC.getByRole("region", { name: "Teams waiting for your check" })).toHaveCount(0);
  });
});
