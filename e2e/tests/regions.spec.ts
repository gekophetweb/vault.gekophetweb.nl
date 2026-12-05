import { expect, test } from "@playwright/test";
import { BASE } from "./helpers";

const OTHER = "https://usa.vault.example.test";

test("the region picker opens the same page on the other region's address", async ({ page }) => {
  const here = new URL(BASE).origin;
  // The production stack runs as a single region; the list is answered here so the picker shows.
  await page.route("**/api/regions", (route) =>
    route.fulfill({
      json: {
        current: "eu",
        regions: [
          { id: "eu", name: "EU", origin: here },
          { id: "usa", name: "USA", origin: OTHER },
        ],
      },
    }),
  );
  await page.route(`${OTHER}/**`, (route) => route.fulfill({ contentType: "text/html", body: "<title>USA</title>" }));

  await page.goto("/login");
  const region = page.getByLabel("Region");
  await expect(region).toHaveValue("eu");
  await page.getByLabel("Email", { exact: true }).fill("someone@example.test");
  await region.selectOption("usa");
  await page.waitForURL(`${OTHER}/login`);
  expect(page.url()).toBe(`${OTHER}/login`);
});
