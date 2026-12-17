const { withAppBuildGradle } = require("expo/config-plugins");

const MARKER = "// with-versioned-apk";

// After assembleRelease, copy the APK to apps/mobile/releases/vault-<versionName>.apk. That folder is tracked in
// git, like the extension's release zips. android/ itself is generated (expo prebuild), hence a config plugin.
const SNIPPET = `
${MARKER}
tasks.matching { it.name == "assembleRelease" }.configureEach { t ->
    t.doLast {
        def name = "vault-\${android.defaultConfig.versionName}.apk"
        copy {
            from(layout.buildDirectory.file("outputs/apk/release/app-release.apk"))
            into(new File(rootDir, "../releases"))
            rename { name }
        }
        logger.lifecycle("Release APK: releases/\${name}")
    }
}
`;

/** Expo config plugin: a release build also leaves a versioned copy of its APK in apps/mobile/releases. */
module.exports = (config) =>
  withAppBuildGradle(config, (c) => {
    if (!c.modResults.contents.includes(MARKER)) c.modResults.contents += SNIPPET;
    return c;
  });
