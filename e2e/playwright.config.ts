import { defineConfig, devices } from "@playwright/test";

// The e2e runner lives on the same Docker network as the production stack: `app` is the real
// production image (real CSP, bundled server, built web app), `mailpit` catches the emails.
const baseURL = process.env.E2E_BASE_URL ?? "http://vault.test:3000";
const out = process.env.E2E_OUT ?? "out";

export default defineConfig({
  testDir: "./tests",
  outputDir: `${out}/results`,
  reporter: [["list"], ["html", { open: "never", outputFolder: `${out}/report` }]],
  // One long flow; argon2 in the browser is slow on a small CI runner.
  timeout: 240_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // The full Chromium in new headless mode: the headless shell ignores the secure-origin flag.
        channel: "chromium",
        launchOptions: {
          // WebCrypto only exists in secure contexts and http://vault.test:3000 is not one (localhost is).
          // The test asserts window.isSecureContext, so a wrong flag fails with a clear message.
          args: [`--unsafely-treat-insecure-origin-as-secure=${new URL(baseURL).origin}`],
        },
      },
    },
  ],
});
