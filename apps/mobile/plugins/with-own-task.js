const { withAndroidManifest } = require("expo/config-plugins");
const { ownTask } = require("./own-task-source");

/** Expo config plugin: no other app's screens in the vault's task. */
module.exports = (config) =>
  withAndroidManifest(config, (c) => {
    c.modResults = ownTask(c.modResults);
    return c;
  });
