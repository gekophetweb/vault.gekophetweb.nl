import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { BASE, forgeTeamKey, login, registerVerifyLogin } from "./helpers";

const ITEM = "Anchor VPN";

/**
 * The server allows 5 registrations an hour per client IP, and the other specs already use all five.
 * With no Cloudflare in front, the stack takes the client IP from cf-connecting-ip, so this spec
 * presents its own (documentation range) address: a bucket of its own, the others' left as they are.
 */
const CLIENT = { "cf-connecting-ip": "203.0.113.47" };
test.use({ extraHTTPHeaders: CLIENT });

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close();
});

/** Fires the sync a focused tab would run (the app also syncs every 60 s). */
const sync = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

const topNav = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

/** The vault's space switcher: the usable vaults and teams, then All items. */
const spaceSwitcher = (page: Page) => page.getByLabel("Space", { exact: true });

/** A fresh browser (own IndexedDB and storage): a new device of the same account. */
async function newDevice(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: BASE, extraHTTPHeaders: CLIENT });
  contexts.push(ctx);
  return ctx.newPage();
}

test("team key anchors: a device refuses a team key that isn't the one the account anchored", async ({ page, browser, request }) => {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const emailA = `e2e-anchor-${stamp}@example.test`;

  await test.step("A registers, creates the team Acme and moves an item into it", async () => {
    await registerVerifyLogin(page, request, emailA);
    await topNav(page, "Teams").click();
    await page.getByLabel("Team name").fill("Acme");
    await page.getByRole("button", { name: "Create team" }).click();
    await expect(page.getByRole("heading", { name: "Acme", exact: true })).toBeVisible();

    await page.getByRole("link", { name: "Vault home" }).click();
    await page.getByRole("link", { name: "New item" }).click();
    await page.getByLabel("Name", { exact: true }).fill(ITEM);
    await page.getByLabel("Username", { exact: true }).fill("deploy");
    await page.getByLabel("Password", { exact: true }).fill("t34m-Passw0rd!");
    await page.getByRole("button", { name: "Save item" }).click();
    await expect(page).toHaveURL(/\/vault\/item\//);
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();

    await page.getByRole("button", { name: "Move to team…" }).click();
    await page.getByRole("button", { name: "Move to team", exact: true }).click();
    await expect(page).toHaveURL(/space=/);
    await expect(page.getByRole("button", { name: "Copy to my vault" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
  });

  await test.step("a second device signs in as A and sees the team item", async () => {
    const second = await newDevice(browser);
    await login(second, emailA);
    await expect(async () => {
      await sync(second);
      await second.getByRole("link", { name: "Vault home" }).click();
      // The team is a usable space here (the control for the third device below).
      await expect(spaceSwitcher(second).locator("option")).toHaveText(["My vault", "Team: Acme", "All items"], { timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    await spaceSwitcher(second).selectOption({ label: "Team: Acme" });
    await expect(second.getByRole("link", { name: new RegExp(ITEM) })).toBeVisible();
  });

  await test.step("the server swaps A's sealed team key for a forged one", async () => {
    await forgeTeamKey(emailA);
  });

  await test.step("a third device signs in as A: the team is refused, not usable", async () => {
    const third = await newDevice(browser);
    await login(third, emailA);
    // Release B (signed member lists, on in e2e): the team's signed list is sealed under the real key and
    // the account trusts that list (A's own check), so the forged key opens no list the device trusts, and no
    // list A signed either. The team stays closed before the anchor comparison is reached: refused all the
    // same, with its name hidden. There is nobody to check with (A is the only admin): "can't be verified",
    // never "waiting for your check" with A itself (R37).
    const unverifiable = third.getByRole("region", { name: "Teams that can't be verified here" });
    await expect(async () => {
      await sync(third);
      await topNav(third, "Teams").click();
      await expect(unverifiable).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    await expect(unverifiable.getByText("A team", { exact: true })).toBeVisible();
    await expect(unverifiable.getByText("This team's key or member list can't be verified on this device.")).toBeVisible();
    await expect(unverifiable.getByRole("button")).toHaveCount(0);
    await expect(unverifiable.getByText("Acme")).toHaveCount(0);
    await expect(third.getByRole("region", { name: "Teams waiting for your check" })).toHaveCount(0);
    await expect(third.getByRole("region", { name: "Your teams" }).getByText("You are not in a team yet.")).toBeVisible();
    await expect(third.getByRole("link", { name: "Settings for Acme" })).toHaveCount(0);

    await third.getByRole("link", { name: "Vault home" }).click();
    await expect(spaceSwitcher(third).locator("option")).toHaveText(["My vault", "All items"]);
    await spaceSwitcher(third).selectOption({ label: "All items" });
    await expect(third.getByRole("link", { name: new RegExp(ITEM) })).toHaveCount(0);
  });
});
