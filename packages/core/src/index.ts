export const CORE_VERSION = "0.1.0";

export { utf8, fromUtf8, toB64url, fromB64url } from "./crypto/encoding.js";
export {
  randomBytes,
  generateKey,
  encrypt,
  decrypt,
  wrapKey,
  unwrapKey,
  type EncString,
} from "./crypto/aead.js";
export { DecryptError, EncodingError } from "./crypto/errors.js";
