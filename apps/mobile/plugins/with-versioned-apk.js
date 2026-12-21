const { withAppBuildGradle } = require("expo/config-plugins");
const { addVersionedApk } = require("./versioned-apk-source");

/**
 * Expo config plugin: a release build is refused with the public debug key, and leaves a versioned copy of its APK in
 * apps/mobile/releases. android/ itself is generated (expo prebuild), hence a config plugin.
 */
module.exports = (config) =>
  withAppBuildGradle(config, (c) => {
    c.modResults.contents = addVersionedApk(c.modResults.contents);
    return c;
  });
