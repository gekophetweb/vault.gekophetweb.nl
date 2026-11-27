import { expect, test, type Page } from "@playwright/test";
import { BASE, TOTP_SECRET, expectTotpCode, registerVerifyLogin } from "./helpers";

const ITEM = "Acme VPN";
const B_NOTE = "edited by the second member";

/** Fires the sync a focused tab would run (the app also syncs every 60 s). */
const sync = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

const topNav = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

/** Teams page -> the Acme space (client-side navigation only: the vault stays unlocked). */
async function openAcme(page: Page) {
  await topNav(page, "Teams").click();
  await page.getByRole("link", { name: "Open", exact: true }).click();
  await expect(page.getByRole("link", { name: new RegExp(ITEM) })).toBeVisible({ timeout: 3_000 });
}

async function openAcmeSettings(page: Page) {
  await topNav(page, "Teams").click();
  await page.getByRole("link", { name: "Settings for Acme" }).click();
  await expect(page.getByRole("heading", { name: "Acme", exact: true })).toBeVisible();
}

test("team sharing: invite, confirm, move, edit, remove with rotation", async ({ page, browser, request }) => {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const emailA = `e2e-a-${stamp}@example.test`;
  const emailB = `e2e-b-${stamp}@example.test`;

  const ctxB = await browser.newContext({ baseURL: BASE });
  const pageB = await ctxB.newPage();

  await test.step("admin A registers and creates the team Acme", async () => {
    await registerVerifyLogin(page, request, emailA);
    await topNav(page, "Teams").click();
    await page.getByLabel("Team name").fill("Acme");
    await page.getByRole("button", { name: "Create team" }).click();
    await expect(page.getByRole("heading", { name: "Acme", exact: true })).toBeVisible();
    await expect(page.getByText("You are an admin of this team.")).toBeVisible();
  });

  await test.step("A invites B, who registers, verifies and accepts", async () => {
    await page.getByLabel("Email address").fill(emailB);
    await page.getByRole("button", { name: "Send invite" }).click();
    await expect(page.getByText(emailB)).toBeVisible();

    await registerVerifyLogin(pageB, request, emailB);
    await topNav(pageB, "Teams").click();
    await expect(
      pageB.getByText(`${emailA} invited you to a team. You'll see its name once an admin confirms you.`),
    ).toBeVisible();
    await pageB.getByRole("button", { name: "Accept" }).click();
    await expect(pageB.getByText("Waiting for an admin to confirm you")).toBeVisible();
  });

  await test.step("A confirms B after comparing the fingerprint with B's Settings -> Security", async () => {
    await topNav(pageB, "Settings").click();
    const fingerprintB = pageB.locator(".fingerprint");
    await expect(pageB.getByText("Your key fingerprint")).toBeVisible();
    await expect(fingerprintB).not.toHaveText("…");
    const shownToB = ((await fingerprintB.textContent()) ?? "").trim();
    expect(shownToB.length).toBeGreaterThan(8);

    await openAcmeSettings(page);
    await page.getByRole("button", { name: `Confirm ${emailB}` }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByText(`Compare this code with the one ${emailB} sees under Settings → Security.`, { exact: false }),
    ).toBeVisible();
    const fingerprintA = dialog.locator(".fingerprint");
    await expect(fingerprintA).not.toHaveText("…");
    expect(((await fingerprintA.textContent()) ?? "").trim()).toBe(shownToB);
    await dialog.getByRole("button", { name: "They match, confirm" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel(`Role of ${emailB}`)).toBeVisible();
  });

  await test.step("A moves an item with a TOTP secret into Acme", async () => {
    await page.getByRole("link", { name: "Vault home" }).click();
    await page.getByRole("link", { name: "New item" }).click();
    await page.getByLabel("Name", { exact: true }).fill(ITEM);
    await page.getByLabel("Username", { exact: true }).fill("deploy");
    await page.getByLabel("Password", { exact: true }).fill("t34m-Passw0rd!");
    await page.getByLabel("Two-factor secret", { exact: true }).fill(TOTP_SECRET);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("button", { name: "Save item" }).click();
    await expect(page).toHaveURL(/\/vault\/item\//);
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();

    await page.getByRole("button", { name: "Move to team…" }).click();
    await expect(
      page.getByText(
        "This item will belong to the team. You can copy it back to your vault later, but you can't take it out of the team.",
      ),
    ).toBeVisible();
    await page.getByRole("button", { name: "Move to team", exact: true }).click();
    await expect(page).toHaveURL(/space=/);
    await expect(page.getByRole("button", { name: "Copy to my vault" })).toBeVisible();
    await expectTotpCode(page);
  });

  await test.step("B sees the item with the same TOTP code", async () => {
    await expect(async () => {
      await sync(pageB);
      await topNav(pageB, "Teams").click();
      await expect(pageB.getByRole("link", { name: "Settings for Acme" })).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    await expect(async () => {
      await sync(pageB);
      await openAcme(pageB);
    }).toPass({ timeout: 60_000 });
    await pageB.getByRole("link", { name: new RegExp(ITEM) }).click();
    await expect(pageB.getByLabel("Username", { exact: true })).toHaveValue("deploy");
    await expectTotpCode(pageB);
  });

  await test.step("B edits it and A sees the edit", async () => {
    await pageB.getByLabel("Notes", { exact: true }).fill(B_NOTE);
    await pageB.getByRole("button", { name: "Save changes" }).click();
    await expect(pageB.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();

    await expect(async () => {
      await sync(page);
      await openAcme(page);
      await page.getByRole("link", { name: new RegExp(ITEM) }).click();
      await expect(page.getByLabel("Notes", { exact: true })).toHaveValue(B_NOTE, { timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
  });

  await test.step("A removes B: the team key rotates and B loses Acme", async () => {
    await openAcmeSettings(page);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Remove ${emailB}` }).click();
    await expect(page.getByLabel(`Role of ${emailB}`)).toBeHidden();

    // The rotation runs in A's app; its audit entry shows the team key moved on to a new version.
    await expect(async () => {
      await openAcmeSettings(page);
      await expect(page.getByText("Team key changed")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 90_000 });

    await expect(async () => {
      await sync(pageB);
      await topNav(pageB, "Teams").click();
      await expect(pageB.getByText("You are not in a team yet.")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    await expect(pageB.getByText("Acme")).toHaveCount(0);
  });

  await test.step("A sees the passwords to change", async () => {
    await expect(page.getByRole("heading", { name: "Passwords to change" })).toBeVisible();
    await expect(
      page.getByText(
        `${emailB} no longer has access. They may have seen or copied these passwords before. Change them to be safe.`,
      ),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: `Mark ${ITEM} as changed` })).toBeVisible();
  });

  await ctxB.close();
});
