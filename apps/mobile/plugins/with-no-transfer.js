const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");
const { RULES_FILE, RULES_XML, noTransfer } = require("./no-transfer-source");

/** Expo config plugin: no app data in Android backups or phone-to-phone transfers. */
module.exports = (config) =>
  withDangerousMod(
    withAndroidManifest(config, (c) => {
      c.modResults = noTransfer(c.modResults);
      return c;
    }),
    [
      "android",
      (c) => {
        const dir = path.join(c.modRequest.platformProjectRoot, "app/src/main/res/xml");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, RULES_FILE), RULES_XML);
        return c;
      },
    ],
  );
