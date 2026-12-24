import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { RULES_FILE, RULES_XML, noTransfer } = createRequire(import.meta.url)("../plugins/no-transfer-source.js") as {
  RULES_FILE: string;
  RULES_XML: string;
  noTransfer: (manifest: object) => { manifest: { application: { $: Record<string, string> }[] } };
};

// Android 12 and later: allowBackup=false doesn't stop every maker's phone-to-phone transfer (fourth round, L17).
describe("noTransfer", () => {
  it("points the app at rules, and leaves the rest alone", () => {
    const out = noTransfer({ manifest: { application: [{ $: { "android:allowBackup": "false" } }] } });
    expect(out.manifest.application[0]!.$).toEqual({ "android:allowBackup": "false", "android:dataExtractionRules": "@xml/vault_no_transfer" });
    expect(RULES_FILE).toBe("vault_no_transfer.xml");
  });

  it.each(["cloud-backup", "device-transfer"])("the rules keep every kind of app data out of %s", (section) => {
    const body = new RegExp(`<${section}>([\\s\\S]*?)</${section}>`).exec(RULES_XML)?.[1] ?? "";
    const domains = [...body.matchAll(/<exclude domain="([a-z_]+)" path="\." \/>/g)].map((m) => m[1]);
    expect(domains.sort()).toEqual(
      ["database", "device_database", "device_file", "device_root", "device_sharedpref", "external", "file", "root", "sharedpref"],
    );
    expect(body).not.toContain("<include");
  });

  it("fails the build when there is no application to set it on", () => {
    expect(() => noTransfer({ manifest: {} })).toThrow(/with-no-transfer/);
  });
});
