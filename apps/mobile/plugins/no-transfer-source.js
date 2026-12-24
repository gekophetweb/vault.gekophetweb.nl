// Android 12 and later: allowBackup="false" doesn't stop every maker's phone-to-phone transfer, only rules that leave
// everything out do (security review 2026-12-23, fourth round). Only ciphertext would move, but the vault stays on its phone.
const RULES_NAME = "vault_no_transfer";
const RULES_FILE = `${RULES_NAME}.xml`;

const DOMAINS = ["root", "file", "database", "sharedpref", "external", "device_root", "device_file", "device_database", "device_sharedpref"];
const section = (name) => `  <${name}>\n${DOMAINS.map((d) => `    <exclude domain="${d}" path="." />\n`).join("")}  </${name}>\n`;
const RULES_XML = `<?xml version="1.0" encoding="utf-8"?>\n<data-extraction-rules>\n${section("cloud-backup")}${section("device-transfer")}</data-extraction-rules>\n`;

/** The Android manifest (as xml2js reads it) pointing at the rules above. */
function noTransfer(manifest) {
  const app = manifest.manifest?.application?.[0];
  if (!app) throw new Error("with-no-transfer: no <application> found in the Android manifest");
  app.$ = { ...app.$, "android:dataExtractionRules": `@xml/${RULES_NAME}` };
  return manifest;
}

module.exports = { RULES_FILE, RULES_XML, noTransfer };
