import { VaultError } from "../errors.js";

export class DecryptError extends VaultError {
  constructor(message = "Decryption failed") {
    super("decrypt", message);
    this.name = "DecryptError";
  }
}

export class EncodingError extends VaultError {
  constructor(message = "Invalid encoding") {
    super("encoding", message);
    this.name = "EncodingError";
  }
}
