// Renders the extension icons from the web app's logo (apps/web/public/favicon.svg) with Playwright's
// Chromium, in the light colour scheme, on a transparent background. Run: node scripts/make-icons.mjs
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { URL } from "node:url";
import { chromium } from "playwright";

const svg = readFileSync(new URL("../../web/public/favicon.svg", import.meta.url), "utf8");
const outDir = new URL("../public/icon/", import.meta.url);
mkdirSync(outDir, { recursive: true });

// Prefer an installed Chrome or Edge, so no Playwright browser download is needed.
const launch = async () => {
  for (const channel of ["chrome", "msedge", undefined]) {
    try {
      return await chromium.launch({ channel });
    } catch (e) {
      if (channel === undefined) throw e;
    }
  }
};
const browser = await launch();
try {
  const page = await browser.newPage({ colorScheme: "light" });
  for (const size of [16, 32, 48, 128]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
    writeFileSync(new URL(`${size}.png`, outDir), png);
  }
} finally {
  await browser.close();
}
