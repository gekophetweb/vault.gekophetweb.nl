import { expect, test } from "@playwright/test";
import { BASE, MASTER, TOTP_SECRET, expectTotpCode, login, verificationLink } from "./helpers";

const B_NOTE = "edited on the second browser";
const EXPORT_PW = "copper-willow-harbor-mosaic-river-77";

test("register, sync, conflict, export/import, auto-lock", async ({ page, browser, request }, testInfo) => {
  const email = `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.test`;

  await test.step("the browser can use WebCrypto", async () => {
    await page.goto("/");
    const secure = await page.evaluate(() => window.isSecureContext && !!globalThis.crypto?.subtle);
    expect(secure, "not a secure context: check --unsafely-treat-insecure-origin-as-secure").toBe(true);
  });

  await test.step("register and save the recovery key", async () => {
    await page.goto("/register");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Master password", { exact: true }).fill(MASTER);
    await page.getByLabel("Repeat master password").fill(MASTER);
    await page.getByRole("button", { name: "Create account" }).click();
    await expect(page.getByRole("heading", { name: "Save your recovery key" })).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download as text" }).click(),
    ]);
    const file = testInfo.outputPath("vault-recovery-key.txt");
    await download.saveAs(file);
    expect(download.suggestedFilename()).toBe("vault-recovery-key.txt");
    await page.getByLabel("I saved my recovery key").check();
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
  });

  await test.step("verify the email address from the Mailpit message", async () => {
    const link = await verificationLink(request, email);
    await page.goto(link);
    await expect(page.getByRole("heading", { name: "Email confirmed" })).toBeVisible();
  });

  await test.step("log in", async () => {
    await login(page, email);
    await expect(page.getByText("Your vault is empty")).toBeVisible();
  });

  await test.step("create a folder and an item with password, two URLs and a TOTP secret", async () => {
    await page.getByRole("button", { name: "New folder" }).click();
    await page.getByLabel("New folder name").fill("Work");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("button", { name: "Work", exact: true })).toBeVisible();

    await page.getByRole("link", { name: "New item" }).click();
    await page.getByLabel("Name", { exact: true }).fill("GitHub");
    await page.getByLabel("Folder", { exact: true }).selectOption({ label: "Work" });
    await page.getByLabel("Username", { exact: true }).fill("octocat");
    await page.getByLabel("Password", { exact: true }).fill("s3cret-Passw0rd!");
    await page.getByRole("button", { name: "Add website" }).click();
    await page.getByRole("button", { name: "Add website" }).click();
    await page.getByLabel("Website 1", { exact: true }).fill("https://github.com");
    await page.getByLabel("Website 2", { exact: true }).fill("https://gist.github.com");
    await page.getByLabel("Two-factor secret", { exact: true }).fill(TOTP_SECRET);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expectTotpCode(page);
    await page.getByRole("button", { name: "Save item" }).click();
    await expect(page).toHaveURL(/\/vault\/item\//);
    await expect(page.getByRole("link", { name: /GitHub/ })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
    await expectTotpCode(page);
  });

  // A second, independent browser (own IndexedDB and storage).
  const ctxB = await browser.newContext({ baseURL: BASE });
  const pageB = await ctxB.newPage();

  await test.step("a second browser logs in and sees the item (sync)", async () => {
    await login(pageB, email);
    await expect(pageB.getByRole("link", { name: /GitHub/ })).toBeVisible();
    await pageB.getByRole("link", { name: /GitHub/ }).click();
    await expect(pageB.getByLabel("Username", { exact: true })).toHaveValue("octocat");
    await expect(pageB.getByLabel("Website 2", { exact: true })).toHaveValue("https://gist.github.com");
    await expectTotpCode(pageB);
  });

  await test.step("a stale edit becomes a conflict copy", async () => {
    // B goes offline while it still shows the old version, so its stale edit is deterministic.
    await expect(pageB.getByLabel("Name", { exact: true })).toHaveValue("GitHub");
    await ctxB.setOffline(true);

    // A edits and syncs first.
    await page.getByLabel("Name", { exact: true }).fill("GitHub work");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();
    await expect(page.getByRole("link", { name: /GitHub work/ })).toBeVisible();

    // B edits the stale item (saved on its device only), then comes back online and syncs.
    await pageB.getByLabel("Notes", { exact: true }).fill(B_NOTE);
    await pageB.getByRole("button", { name: "Save changes" }).click();
    await expect(pageB.getByRole("link", { name: /GitHub/ })).toBeVisible();
    await ctxB.setOffline(false);
    await expect(pageB.getByText("Conflict", { exact: true })).toBeVisible({ timeout: 40_000 });
    await expect(pageB.getByRole("status").filter({ hasText: "Synced" })).toBeVisible();

    // The conflict copy holds B's note.
    await pageB.getByRole("link", { name: /GitHub \(conflict/ }).click();
    await expect(pageB.getByLabel("Notes", { exact: true })).toHaveValue(B_NOTE);
    // The original holds A's change and not B's note.
    await pageB.getByRole("link", { name: "GitHub work" }).click();
    await expect(pageB.getByLabel("Name", { exact: true })).toHaveValue("GitHub work");
    await expect(pageB.getByLabel("Notes", { exact: true })).toHaveValue("");
  });
  await ctxB.close();

  await test.step("encrypted export, delete the item, import the export", async () => {
    await page.getByRole("link", { name: "Export" }).click();
    await page.getByLabel("Export password", { exact: true }).fill(EXPORT_PW);
    await page.getByLabel("Repeat export password").fill(EXPORT_PW);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download encrypted export" }).click(),
    ]);
    const file = testInfo.outputPath("vault-export.json");
    await download.saveAs(file);
    await expect(page.getByText("Export downloaded")).toBeVisible();

    // Delete both the original and the conflict copy: the import must bring the originals back.
    await page.getByRole("link", { name: "Vault home" }).click();
    for (const name of [/GitHub \(conflict/, /GitHub work/]) {
      await page.getByRole("link", { name }).first().click();
      await page.getByRole("button", { name: "Move to trash" }).click();
    }
    await expect(page.getByText("Your vault is empty")).toBeVisible();

    await page.getByRole("link", { name: "Import" }).click();
    await page.getByLabel("File", { exact: true }).setInputFiles(file);
    await page.getByLabel("Export password", { exact: true }).fill(EXPORT_PW);
    await page.getByRole("button", { name: "Open file" }).click();
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByText(/Imported \d+ items?/)).toBeVisible();
    await page.getByRole("link", { name: "Vault home" }).click();
    // The restored item is complete: username, both URLs and a working TOTP.
    await page.getByRole("link", { name: "GitHub work" }).click();
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("GitHub work");
    await expect(page.getByLabel("Username", { exact: true })).toHaveValue("octocat");
    await expect(page.getByLabel("Website 1", { exact: true })).toHaveValue("https://github.com");
    await expect(page.getByLabel("Website 2", { exact: true })).toHaveValue("https://gist.github.com");
    await expectTotpCode(page);
  });

  await test.step("lock after idle", async () => {
    await page.getByRole("link", { name: "Settings" }).click();
    // Fake timers (and Date) from here on; they keep ticking in real time until we jump ahead.
    await page.clock.install();
    await page.getByLabel("Lock the vault when idle").selectOption({ label: "After 1 minute" });
    // Negative control: just below the timeout it is still unlocked.
    await page.clock.fastForward("00:45");
    await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
    await page.clock.fastForward("00:30");
    await expect(page.getByRole("heading", { name: "Unlock your vault" })).toBeVisible();
    // Locked: no item name is left in the page.
    await expect(page.locator("body")).not.toContainText("GitHub");
  });

  await test.step("unlock with the master password", async () => {
    await page.getByLabel("Master password", { exact: true }).fill(MASTER);
    await page.getByRole("button", { name: "Unlock" }).click();
    await expect(page.getByRole("heading", { name: "All items" })).toBeVisible();
    await expect(page.getByRole("link", { name: /GitHub work/ })).toBeVisible();
  });
});
