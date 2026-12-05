import { expect, test, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { BASE, MAILPIT, MASTER, grantOperator, registerVerifyLogin } from "./helpers";

const TITLE = "Export button does nothing";

let ctxB: BrowserContext | undefined;
test.afterEach(async () => {
  await ctxB?.close();
  ctxB = undefined;
});

/** The subjects of every Mailpit mail sent to `to`. */
async function subjectsTo(request: APIRequestContext, to: string): Promise<{ id: string; subject: string }[]> {
  const res = await request.get(`${MAILPIT}/api/v1/messages`);
  const { messages } = (await res.json()) as {
    messages: { ID: string; Subject: string; To: { Address: string }[] }[];
  };
  return messages
    .filter((m) => m.To.some((t) => t.Address.toLowerCase() === to.toLowerCase()))
    .map((m) => ({ id: m.ID, subject: m.Subject }));
}

test("feedback: bug report, operator reply with status, user reply, close", async ({ page, browser, request }) => {
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const emailA = `e2e-fb-a-${stamp}@example.test`;
  const emailB = `e2e-fb-b-${stamp}@example.test`;

  ctxB = await browser.newContext({ baseURL: BASE });
  const pageB = await ctxB.newPage();
  const nav = (p: typeof page, name: RegExp | string) => p.getByRole("link", { name });

  await test.step("A registers and sends a bug", async () => {
    await registerVerifyLogin(page, request, emailA);
    await nav(page, /^Feedback/).click();
    await page.getByRole("link", { name: "New feedback" }).first().click();
    await page.getByLabel("Bug").check();
    await page.getByLabel("Title").fill(TITLE);
    await page.getByLabel("Message").fill("I click Export and nothing downloads.");
    await page.getByRole("button", { name: "Send feedback" }).click();
    await expect(page.getByRole("heading", { name: TITLE })).toBeVisible();
  });

  await test.step("B becomes an operator and sees the thread in the Admin inbox with a badge of 1", async () => {
    await registerVerifyLogin(pageB, request, emailB);
    await grantOperator(emailB);
    // The operator flag is read at sign-in: sign in again.
    // A reload forgets the cached account and locks the vault: unlock it again.
    await pageB.goto("/login");
    await pageB.getByLabel("Master password", { exact: true }).fill(MASTER);
    await pageB.getByRole("button", { name: "Unlock" }).click();
    await expect(pageB.getByRole("heading", { name: "All items" })).toBeVisible();
    await expect(nav(pageB, /^Admin\s*1$/)).toBeVisible();
    await nav(pageB, /^Admin/).click();
    await expect(pageB.getByRole("heading", { name: "Feedback inbox" })).toBeVisible();
    await pageB.getByRole("link", { name: new RegExp(TITLE) }).click();
    await expect(pageB.getByRole("heading", { name: TITLE })).toBeVisible();
  });

  await test.step("B chooses Planned and replies in one save", async () => {
    await pageB.getByLabel("Status", { exact: true }).selectOption({ label: "Planned" });
    await pageB.getByLabel("Reply").fill("Which browser?");
    await pageB.getByRole("button", { name: "Save status" }).click();
    await expect(pageB.getByText("Status changed from New to Planned")).toBeVisible();
    await expect(pageB.locator(".fb-text", { hasText: "Which browser?" })).toBeVisible();
  });

  await test.step("A got exactly one mail, without the reply text", async () => {
    await expect
      .poll(async () => (await subjectsTo(request, emailA)).filter((m) => m.subject.startsWith("Reply to")).length, {
        timeout: 30_000,
      })
      .toBe(1);
    // Give a (wrong) second mail time to show up, then count again.
    await page.waitForTimeout(2_000);
    const replies = (await subjectsTo(request, emailA)).filter((m) => m.subject.startsWith("Reply to"));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.subject).toBe(`Reply to your feedback: ${TITLE}`);
    const full = await request.get(`${MAILPIT}/api/v1/message/${replies[0]!.id}`);
    const { Text } = (await full.json()) as { Text: string };
    expect(Text).not.toContain("Which browser?");
  });

  await test.step("A sees the badge, the reply and the status, and answers", async () => {
    // Leave the thread first: an open thread refetches on focus too, and that fetch marks it read,
    // racing the badge back to 0.
    await page.getByRole("link", { name: "Vault home" }).click();
    await expect(page.getByRole("link", { name: "Back to feedback" })).toHaveCount(0);
    // The badge refreshes when the tab regains focus: simulate that.
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("visibilitychange")); // what react-query listens to
    });
    await expect(nav(page, /^Feedback\s*1$/)).toBeVisible();
    await nav(page, /^Feedback/).click();
    await page.getByRole("link", { name: new RegExp(TITLE) }).click();
    await expect(page.locator(".fb-text", { hasText: "Which browser?" })).toBeVisible();
    await expect(page.getByText("Planned", { exact: true }).first()).toBeVisible();
    await page.getByLabel("Reply").fill("Firefox");
    await page.getByRole("button", { name: "Send reply" }).click();
    await expect(page.locator(".fb-text", { hasText: "Firefox" })).toBeVisible();
  });

  await test.step("B sets it to Done", async () => {
    await nav(pageB, /^Admin/).click();
    await pageB.getByRole("link", { name: new RegExp(TITLE) }).click();
    await expect(pageB.locator(".fb-text", { hasText: "Firefox" })).toBeVisible();
    await pageB.getByLabel("Status", { exact: true }).selectOption({ label: "Done" });
    await pageB.getByRole("button", { name: "Save status" }).click();
    await expect(pageB.getByText("Status changed from Planned to Done")).toBeVisible();
  });

  await test.step("A's list hides it; with Show on the thread is closed", async () => {
    // Closing makes the thread unread for A, so the list still shows it until A has opened it.
    await nav(page, /^Feedback/).click();
    await page.getByRole("link", { name: new RegExp(TITLE) }).click();
    await expect(page.getByText("Status changed from Planned to Done")).toBeVisible();
    await nav(page, /^Feedback/).click();
    await expect(page.getByRole("link", { name: new RegExp(TITLE) })).toHaveCount(0);
    await expect(page.getByText("1 closed hidden")).toBeVisible();
    // Not .check(): the box mirrors ?closed=1, and React Router applies URL updates in a
    // transition, so right after the click it is briefly still unchecked. Wait for it instead.
    const showClosed = page.getByLabel("Show closed");
    await showClosed.click();
    await expect(showClosed).toBeChecked();
    await page.getByRole("link", { name: new RegExp(TITLE) }).click();
    await expect(page.getByLabel("Reply")).toHaveCount(0);
    await expect(
      page.getByText("This feedback is closed. Something new or still wrong? Send new feedback."),
    ).toBeVisible();
  });
});
