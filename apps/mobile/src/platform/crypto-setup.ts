// Runs first in the app (index.ts imports it before anything else). Hermes has no WebCrypto and no
// WebAssembly, so @vault/core gets both from native code here:
// - quick-crypto's install() puts a WebCrypto (subtle, getRandomValues) on globalThis.crypto. @vault/core
//   and @noble/* only read globalThis.crypto when called, never at import, so importing @vault/core here
//   before install() runs is safe.
// - Argon2id comes from quick-crypto's own Argon2 (OpenSSL 3.6, RFC 9106), which runs on a native worker
//   thread, so a 64 MiB derivation never blocks the JS thread.
import { setArgon2id, type Argon2idFn } from "@vault/core";
import { argon2, install } from "react-native-quick-crypto";

const nativeArgon2id: Argon2idFn = ({ password, salt, memoryKiB, iterations, parallelism, hashLength }) =>
  new Promise((resolve, reject) => {
    argon2(
      "argon2id",
      { message: password, nonce: salt, memory: memoryKiB, passes: iterations, parallelism, tagLength: hashLength },
      (err, result) => (err ? reject(err) : resolve(new Uint8Array(result))),
    );
  });

let done = false;

/** Installs WebCrypto and the native Argon2id. Safe to call more than once. */
export function setupCrypto(): void {
  if (done) return;
  install();
  setArgon2id(nativeArgon2id);
  done = true;
}

setupCrypto();
