import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { addVersionedApk } = createRequire(import.meta.url)("../plugins/versioned-apk-source.js") as {
  addVersionedApk: (source: string) => string;
};

const GRADLE = "android {\n    buildTypes {\n        release {\n            signingConfig signingConfigs.debug\n        }\n    }\n}\n";

describe("addVersionedApk", () => {
  it("copies the release APK to releases/ with its version", () => {
    expect(addVersionedApk(GRADLE)).toContain('into(new File(rootDir, "../releases"))');
  });

  it("refuses a release build signed with the public debug key", () => {
    const out = addVersionedApk(GRADLE);
    expect(out).toContain("gradle.taskGraph.whenReady");
    expect(out).toContain('"debug.keystore"');
    expect(out).toContain("throw new GradleException");
  });

  it("signs with the private keystore named in the user's Gradle properties, never one in the repo", () => {
    const out = addVersionedApk(GRADLE);
    for (const p of ["vaultReleaseStoreFile", "vaultReleaseStorePassword", "vaultReleaseKeyAlias", "vaultReleaseKeyPassword"]) {
      expect(out).toContain(`findProperty("${p}")`);
    }
    expect(out).toContain("signingConfig signingConfigs.vaultRelease");
  });

  it("is idempotent", () => {
    const once = addVersionedApk(GRADLE);
    expect(addVersionedApk(once)).toBe(once);
  });
});
