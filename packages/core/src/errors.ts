/** Base class for every error @vault/core throws on purpose. `code` is stable and machine-readable. */
export class VaultError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

/** The decrypted payload is valid JSON but from a newer client or an unknown item type. */
export class UnsupportedPayloadError extends VaultError {
  constructor(message = "Unsupported item payload") {
    super("unsupported_payload", message);
    this.name = "UnsupportedPayloadError";
  }
}

/** KDF parameters or salt are unusable, or the Argon2id implementation failed. */
export class KdfParamsError extends VaultError {
  constructor(message = "Invalid KDF parameters") {
    super("kdf_params", message);
    this.name = "KdfParamsError";
  }
}

/** An import file is unusable as a whole (wrong format, corrupt archive, invalid JSON, over a size bound). A single bad item is a warning instead. */
export class ImportError extends VaultError {
  constructor(message = "Import failed") {
    super("import", message);
    this.name = "ImportError";
  }
}
