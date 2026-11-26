export class DecryptError extends Error {
  constructor(message = "Decryption failed") {
    super(message);
    this.name = "DecryptError";
  }
}

export class EncodingError extends Error {
  constructor(message = "Invalid encoding") {
    super(message);
    this.name = "EncodingError";
  }
}
