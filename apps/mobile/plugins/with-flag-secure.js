const { withMainActivity } = require("expo/config-plugins");
const { addFlagSecure } = require("./flag-secure-source");

/** Expo config plugin: FLAG_SECURE on the main activity's window from the first frame. */
module.exports = (config) =>
  withMainActivity(config, (c) => {
    c.modResults.contents = addFlagSecure(c.modResults.contents);
    return c;
  });
