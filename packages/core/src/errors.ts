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
