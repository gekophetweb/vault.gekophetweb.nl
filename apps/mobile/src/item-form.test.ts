import { describe, expect, it } from "vitest";
import { newItemPayload, toOtpauthUri } from "@vault/core";
import { NOT_A_2FA_QR, applyTotpInput, formFromRow, fromScannedQr, newItemDefaults, payloadFromValues, validateItemForm, type ItemFormValues } from "./item-form";

const GITHUB = "otpauth://totp/GitHub:me%40x.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub";
const filled = (over: Partial<ItemFormValues> = {}): ItemFormValues => ({ ...newItemDefaults("all"), name: "Bank", ...over });

describe("newItemDefaults", () => {
  it("uses the chosen vault, or personal for all", () => {
    expect(newItemDefaults("all")).toEqual({ name: "", username: "", password: "", urls: [], totp: "", notes: "", folderId: null, vault: "personal", favorite: false });
    expect(newItemDefaults("team-1").vault).toBe("team-1");
    expect(newItemDefaults("personal").vault).toBe("personal");
  });
});

describe("applyTotpInput", () => {
  it("an otpauth URI fills empty name and username from issuer and account", () => {
    const r = applyTotpInput(newItemDefaults("all"), GITHUB);
    expect(r).toMatchObject({ ok: true, values: { name: "GitHub", username: "me@x.com", vault: "personal", totp: GITHUB } });
  });

  it("does not overwrite a name or username the user typed", () => {
    const r = applyTotpInput(filled({ username: "mine" }), GITHUB);
    expect(r).toMatchObject({ ok: true, values: { name: "Bank", username: "mine" } });
  });

  it("a bare base32 secret is accepted when pasted", () => {
    const r = applyTotpInput(newItemDefaults("all"), "  jbsw y3dp ehpk 3pxp \n");
    expect(r).toMatchObject({ ok: true, values: { name: "", username: "", totp: "jbsw y3dp ehpk 3pxp" } });
  });

  it("an empty input clears the code", () => {
    expect(applyTotpInput(filled({ totp: GITHUB }), "  ")).toMatchObject({ ok: true, values: { totp: "" } });
  });

  it("refuses text that is no secret, with a message", () => {
    const r = applyTotpInput(newItemDefaults("all"), "not a secret!");
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ message: expect.stringContaining("2FA") });
  });
});

describe("fromScannedQr", () => {
  it("takes an otpauth://totp code", () => {
    expect(fromScannedQr(newItemDefaults("all"), GITHUB)).toMatchObject({ ok: true, values: { name: "GitHub", totp: GITHUB } });
  });

  it("a scanned QR must be otpauth://totp", () => {
    expect(fromScannedQr(newItemDefaults("all"), "https://example.com")).toEqual({ ok: false, message: NOT_A_2FA_QR });
    expect(fromScannedQr(newItemDefaults("all"), "otpauth://hotp/x?secret=JBSWY3DP&counter=1")).toEqual({ ok: false, message: NOT_A_2FA_QR });
    expect(fromScannedQr(newItemDefaults("all"), "otpauth-migration://offline?data=abc")).toEqual({ ok: false, message: NOT_A_2FA_QR });
    expect(fromScannedQr(newItemDefaults("all"), "JBSWY3DPEHPK3PXP")).toEqual({ ok: false, message: NOT_A_2FA_QR });
  });

  it("an otpauth://totp code without a usable secret is refused, not stored", () => {
    const r = fromScannedQr(newItemDefaults("all"), "otpauth://totp/x?issuer=Y");
    expect(r.ok).toBe(false);
  });
});

describe("validateItemForm", () => {
  it("needs a name and a readable 2FA secret", () => {
    expect(validateItemForm(newItemDefaults("all"))).toBe("Give the item a name.");
    expect(validateItemForm(filled({ name: "  " }))).toBe("Give the item a name.");
    expect(validateItemForm(filled({ totp: "!!" }))).toContain("2FA");
    expect(validateItemForm(filled({ totp: GITHUB }))).toBeNull();
    expect(validateItemForm(filled())).toBeNull();
  });
});

describe("payloadFromValues and formFromRow", () => {
  const base = newItemPayload({
    name: "Old",
    username: "u",
    password: "p1",
    urls: [{ url: "https://a.example", match: "host" }],
    totp: { secret: "JBSWY3DPEHPK3PXP", algorithm: "SHA256", digits: 8, period: 60, issuer: "Acme" },
    notes: "n",
    fields: [{ name: "PIN", value: "1234", hidden: true }],
    passwordHistory: [{ password: "p0", changedAt: "2026-01-01T00:00:00.000Z" }],
    favorite: true,
    future: { kept: 1 },
  });
  const row = { id: "i", vault: "personal", vaultName: "My vault", team: false, folderId: "f", revision: 3, version: "v", updatedAt: "t", payload: base };

  it("a form opened on an item and saved unchanged gives the same payload", () => {
    expect(payloadFromValues(formFromRow(row), base)).toEqual(base);
  });

  it("keeps custom fields, history and unknown keys of the base, and changes what was edited", () => {
    const v = { ...formFromRow(row), name: " New ", password: "p2", notes: "", username: "", favorite: false, urls: [{ url: " https://b.example ", match: "exact" as const }, { url: " ", match: "domain" as const }] };
    const p = payloadFromValues(v, base);
    expect(p).toMatchObject({ name: "New", password: "p2", urls: [{ url: "https://b.example", match: "exact" }], favorite: false, fields: base.fields, passwordHistory: base.passwordHistory, future: { kept: 1 }, totp: base.totp });
    expect(p.username).toBeUndefined();
    expect(p.notes).toBeUndefined();
  });

  it("a changed code replaces the config, an emptied one removes it", () => {
    expect(payloadFromValues({ ...formFromRow(row), totp: GITHUB }, base).totp).toMatchObject({ secret: "JBSWY3DPEHPK3PXP", issuer: "GitHub", algorithm: "SHA1" });
    expect(payloadFromValues({ ...formFromRow(row), totp: "" }, base).totp).toBeUndefined();
  });

  it("shows the code of an item as its otpauth link", () => {
    expect(formFromRow(row).totp).toBe(toOtpauthUri(base.totp!));
    expect(formFromRow(row)).toMatchObject({ name: "Old", folderId: "f", vault: "personal", favorite: true });
  });

  it("opens an item whose 2FA label or issuer has half a character, and keeps it as it is (security review 2026-12-24, fifth round)", () => {
    const totp = { ...base.totp!, label: "me\ud800", issuer: "\udc00Bank" };
    const broken = { ...row, payload: { ...base, totp } };
    const v = formFromRow(broken);
    expect(v.totp).toContain("otpauth://totp/");
    expect(payloadFromValues(v, broken.payload).totp).toEqual(totp);
  });

  it("a new item has no history and no fields", () => {
    expect(payloadFromValues(filled({ password: "x" }))).toMatchObject({ name: "Bank", password: "x", fields: [], passwordHistory: [], urls: [] });
  });
});
