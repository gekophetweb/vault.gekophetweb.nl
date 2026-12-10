import { describe, expect, it } from "vitest";
import type { ConfigEnv, UserManifest, UserManifestFn } from "wxt";
import config from "../wxt.config";

async function manifestFor(browser: "chrome" | "firefox"): Promise<UserManifest> {
  const env: ConfigEnv = { browser, command: "build", mode: "production", manifestVersion: 3 };
  return await (config.manifest as UserManifestFn)(env);
}

describe("manifest", () => {
  it("targets Manifest V3 for every browser", () => {
    expect(config.manifestVersion).toBe(3);
  });

  describe.each(["chrome", "firefox"] as const)("%s", (browser) => {
    it("declares exactly the step-1 permissions", async () => {
      const m = await manifestFor(browser);
      const expected = ["storage", "alarms", "activeTab", "scripting", "clipboardWrite"];
      if (browser === "chrome") expected.push("offscreen");
      expect([...(m.permissions ?? [])].sort()).toEqual(expected.sort());
    });

    it("has host permission for the default server only, no content scripts", async () => {
      const m = await manifestFor(browser);
      expect(m.host_permissions).toEqual(["https://vault.gekophetweb.nl/*"]);
      expect(m.content_scripts).toBeUndefined();
      expect(JSON.stringify(m)).not.toContain("<all_urls>");
    });

    it("allows wasm in extension pages, nothing else beyond self", async () => {
      const m = await manifestFor(browser);
      expect(m.content_security_policy).toEqual({
        extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
      });
    });

  });

  it("offers other servers as optional host permissions", async () => {
    const patterns = ["http://*/*", "https://*/*"];
    for (const browser of ["chrome", "firefox"] as const) {
      const m = await manifestFor(browser);
      expect(m.optional_host_permissions).toEqual(patterns);
      expect(m.optional_permissions).toBeUndefined();
    }
  });

  it("sets the minimum Chrome version for Chrome only", async () => {
    expect((await manifestFor("chrome")).minimum_chrome_version).toBe("116");
    expect((await manifestFor("firefox")).minimum_chrome_version).toBeUndefined();
  });

  it("sets gecko settings for Firefox only", async () => {
    const ff = await manifestFor("firefox");
    // data_collection_permissions needs Firefox 140 (desktop) and 142 (Android).
    expect(ff.browser_specific_settings?.gecko?.strict_min_version).toBe("140.0");
    expect(ff.browser_specific_settings?.gecko_android?.strict_min_version).toBe("142.0");
    expect((await manifestFor("chrome")).browser_specific_settings).toBeUndefined();
  });
});
