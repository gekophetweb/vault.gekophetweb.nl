import type { ConfigContext } from "expo/config";
import { afterEach, describe, expect, it, vi } from "vitest";

const context = { config: {} } as ConfigContext;

async function load() {
  vi.resetModules();
  return (await import("../app.config")).default(context);
}

describe("app.config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("asks only for the camera and biometrics, and keeps the vault out of backups", async () => {
    const config = await load();
    expect(config.android?.package).toBe("nl.gekophetweb.vault");
    expect(config.android?.allowBackup).toBe(false);
    expect(config.android?.permissions).toEqual(["CAMERA", "USE_BIOMETRIC"]);
  });

  it("blocks permissions that libraries would otherwise merge in", async () => {
    expect((await load()).android?.blockedPermissions).toEqual([
      "android.permission.RECORD_AUDIO",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
      "android.permission.SYSTEM_ALERT_WINDOW",
      "android.permission.VIBRATE",
      // Photo access (Play's restricted-permission policy) and the screenshot listener: the app uses neither.
      "android.permission.READ_MEDIA_IMAGES",
      "android.permission.DETECT_SCREEN_CAPTURE",
    ]);
  });

  it("does not ship expo-screen-capture (the native plugin sets FLAG_SECURE)", async () => {
    // Its manifest asks for READ_MEDIA_IMAGES and DETECT_SCREEN_CAPTURE, and on Android 14+ its module
    // registers a screen-capture callback at start-up, which throws a SecurityException once
    // DETECT_SCREEN_CAPTURE is blocked. FLAG_SECURE comes from plugins/with-flag-secure instead.
    const pkg = (await import("../package.json")).default as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies)).not.toContain("expo-screen-capture");
  });

  it("turns cleartext traffic off in the main (release) manifest", async () => {
    const plugins = (await load()).plugins ?? [];
    const buildProperties = plugins.find((p) => Array.isArray(p) && p[0] === "expo-build-properties");
    expect(buildProperties).toEqual(["expo-build-properties", { android: { usesCleartextTraffic: false } }]);
  });

  it("sets the camera up for the QR scanner without the microphone", async () => {
    const camera = ((await load()).plugins ?? []).find((p) => Array.isArray(p) && p[0] === "expo-camera");
    expect(camera).toEqual(["expo-camera", { cameraPermission: "To scan the 2FA QR code a site shows you", recordAudioAndroid: false }]);
  });

  it("registers the plugin that makes every window secure from the first frame", async () => {
    expect((await load()).plugins).toContain("./plugins/with-flag-secure");
  });

  it("registers the plugin that keeps other apps' screens out of the vault's task", async () => {
    expect((await load()).plugins).toContain("./plugins/with-own-task");
  });

  it("registers the plugin that keeps the app's data out of phone-to-phone transfers", async () => {
    expect((await load()).plugins).toContain("./plugins/with-no-transfer");
  });

  it("allows plain http only in development builds", async () => {
    vi.stubEnv("APP_VARIANT", "");
    expect((await load()).extra?.devHttp).toBe(false);
    vi.stubEnv("APP_VARIANT", "development");
    expect((await load()).extra?.devHttp).toBe(true);
  });
});
