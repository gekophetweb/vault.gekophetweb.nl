/// <reference lib="webworker" />
import { argon2id } from "hash-wasm";

export type Argon2Request = {
  id: number;
  password: Uint8Array;
  salt: Uint8Array;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
};
export type Argon2Response = { id: number; hash: Uint8Array } | { id: number; error: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async (e: MessageEvent<Argon2Request>) => {
  const r = e.data;
  try {
    const hash = await argon2id({
      password: r.password,
      salt: r.salt,
      parallelism: r.parallelism,
      iterations: r.iterations,
      memorySize: r.memoryKiB,
      hashLength: r.hashLength,
      outputType: "binary",
    });
    r.password.fill(0);
    scope.postMessage({ id: r.id, hash } satisfies Argon2Response, [hash.buffer]);
  } catch (err) {
    scope.postMessage({ id: r.id, error: err instanceof Error ? err.message : "argon2 failed" } satisfies Argon2Response);
  }
};
