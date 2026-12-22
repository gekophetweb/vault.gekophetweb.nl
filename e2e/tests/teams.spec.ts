import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { BASE, TOTP_SECRET, checkBothSides, expectTotpCode, registerVerifyLogin } from "./helpers";

const ITEM = "Acme VPN";
const B_NOTE = "edited by the second member";
const A_NOTE = "edited by the admin after the rotation";

let ctxB: BrowserContext | undefined;
test.afterEach(async () => {
  await ctxB?.close();
  ctxB = undefined;
});

/** Opens the Teams page and returns the team list the app fetched for it (GET /api/teams, A's own session). */
async function fetchedTeams(page: Page): Promise<{ keyVersion: number; rotationPending: boolean }[]> {
  await page.getByRole("link", { name: "Vault home" }).click();
  const [res] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/teams" && r.request().method() === "GET"),
    topNav(page, "Teams").click(),
  ]);
  const body = (await res.json()) as { teams: { keyVersion: number; rotationPending: boolean }[] };
  return body.teams;
}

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

  ctxB = await browser.newContext({ baseURL: BASE });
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

  await test.step("A confirms B after both check the safety number", async () => {
    // A's side first: the confirm dialog holds the check, and Confirm stays off until it passed.
    await openAcmeSettings(page);
    await page.getByRole("button", { name: `Confirm ${emailB}` }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("list", { name: `Your code for ${emailB}` })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Confirm", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "They match, confirm" })).toHaveCount(0);

    // B's side: from the Teams page, while waiting to be confirmed, the same number for A.
    await pageB.getByRole("region", { name: "Joining" }).getByRole("button", { name: "Check with an admin" }).click();
    const checkB = pageB.getByRole("group", { name: `Check with ${emailA}` });
    await expect(checkB.getByRole("list", { name: `Your code for ${emailA}` })).toBeVisible();

    await checkBothSides(dialog, checkB);
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByLabel(`Role of ${emailB}`)).toBeVisible();
    await checkB.getByRole("button", { name: "Done" }).click();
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
        "This item will belong to the team. You can copy it back to your vault later, but you can't take it out of the team. Its password history isn't shared with the team: it is deleted.",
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

    // Directly: the server's own answer for A says the team is on key version 2 and no longer pending.
    await expect(async () => {
      const [acme] = await fetchedTeams(page);
      expect(acme?.keyVersion).toBe(2);
      expect(acme?.rotationPending).toBe(false);
    }).toPass({ timeout: 30_000 });

    await expect(async () => {
      await sync(pageB);
      await topNav(pageB, "Teams").click();
      await expect(pageB.getByText("You are not in a team yet.")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 60_000 });
    await expect(pageB.getByText("Acme")).toHaveCount(0);
    // B's vault holds nothing of the team any more: no item, no space to pick.
    await expect(async () => {
      await sync(pageB);
      await pageB.getByRole("link", { name: "Vault home" }).click();
      await expect(pageB.getByRole("heading", { name: "All items" })).toBeVisible({ timeout: 2_000 });
      await expect(pageB.getByRole("link", { name: new RegExp(ITEM) })).toHaveCount(0);
      await expect(pageB.getByRole("option", { name: "Acme" })).toHaveCount(0);
    }).toPass({ timeout: 30_000 });
  });

  await test.step("A sees the passwords to change", async () => {
    await openAcmeSettings(page);
    await expect(page.getByRole("heading", { name: "Passwords to change" })).toBeVisible();
    await expect(
      page.getByText(
        `${emailB} no longer has access. They may have seen or copied these passwords before. Change them to be safe.`,
      ),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: `Mark ${ITEM} as changed` })).toBeVisible();
  });

  await test.step("A can still edit the item under the new key", async () => {
    await expect(async () => {
      await openAcme(page);
      await page.getByRole("link", { name: new RegExp(ITEM) }).click();
      await expect(page.getByLabel("Notes", { exact: true })).toHaveValue(B_NOTE, { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await page.getByLabel("Notes", { exact: true }).fill(A_NOTE);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
    await openAcme(page);
    await page.getByRole("link", { name: new RegExp(ITEM) }).click();
    await expect(page.getByLabel("Notes", { exact: true })).toHaveValue(A_NOTE);
    await expectTotpCode(page);
  });
});
