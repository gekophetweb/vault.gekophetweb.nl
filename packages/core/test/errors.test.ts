import { describe, expect, it } from "vitest";
import {
  DEFAULT_PASSWORD_OPTIONS,
  DecryptError,
  EncodingError,
  GeneratorOptionsError,
  KdfParamsError,
  TotpSecretError,
  UnsupportedPayloadError,
  VaultError,
} from "../src/index.js";

describe("error hierarchy", () => {
  it.each([
    [new DecryptError(), "decrypt"],
    [new EncodingError(), "encoding"],
    [new TotpSecretError("x"), "totp_secret"],
    [new GeneratorOptionsError("x"), "generator_options"],
    [new UnsupportedPayloadError(), "unsupported_payload"],
    [new KdfParamsError(), "kdf_params"],
  ])("%s extends VaultError with a stable code", (err, code) => {
    expect(err).toBeInstanceOf(VaultError);
    expect(err).toBeInstanceOf(Error);
    expect((err as VaultError).code).toBe(code);
  });

  it("freezes the default generator options", () => {
    expect(Object.isFrozen(DEFAULT_PASSWORD_OPTIONS)).toBe(true);
  });
});
