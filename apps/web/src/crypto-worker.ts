import { argon2id } from "hash-wasm";
import { setArgon2id, type Argon2idFn } from "@vault/core";
import type { Argon2Request, Argon2Response } from "./argon2.worker";

type Args = Parameters<Argon2idFn>[0];

/** The same hash-wasm call core makes by default, used when the worker is unavailable. */
const mainThread: Argon2idFn = ({ password, salt, memoryKiB, iterations, parallelism, hashLength }) =>
  argon2id({ password, salt, parallelism, iterations, memorySize: memoryKiB, hashLength, outputType: "binary" });

/**
 * Moves Argon2id (the only slow step of login, unlock, register and recovery) into a Web Worker
 * so the page stays responsive. @vault/core does everything else on the main thread and reaches
 * the worker through `setArgon2id`. Without Worker support (tests) nothing is installed and core
 * runs hash-wasm on the main thread; if the worker dies, pending and later calls fall back too.
 */
export function installArgon2Worker(): boolean {
  if (typeof Worker === "undefined") return false;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./argon2.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return false;
  }
  let nextId = 1;
  type Waiting = { args: Args; resolve: (h: Uint8Array) => void; reject: (e: unknown) => void };
  const waiting = new Map<number, Waiting>();
  const fallBack = () => {
    worker.terminate();
    setArgon2id(mainThread);
    for (const w of waiting.values()) mainThread(w.args).then(w.resolve, w.reject);
    waiting.clear();
  };
  worker.onmessage = (e: MessageEvent<Argon2Response>) => {
    const data = e.data as Partial<Argon2Response> | null;
    const w = typeof data?.id === "number" ? waiting.get(data.id) : undefined;
    if (!w || !data) return;
    waiting.delete(data.id!);
    if ("hash" in data) {
      // A key is only as good as its length: never hand core anything but the bytes it asked for.
      const ok = data.hash instanceof Uint8Array && data.hash.length === w.args.hashLength;
      if (ok) w.resolve(data.hash as Uint8Array);
      else w.reject(new Error("argon2 worker returned a malformed hash"));
    } else {
      w.reject(new Error("error" in data && typeof data.error === "string" ? data.error : "argon2 failed"));
    }
  };
  worker.onerror = fallBack;
  // A reply that can't be deserialized: we can't tell which request it was, so restart them all.
  worker.onmessageerror = fallBack;
  setArgon2id(
    (args) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        waiting.set(id, { args, resolve, reject });
        // A copy, so transferring it doesn't detach the caller's buffer.
        const req: Argon2Request = { id, ...args, password: args.password.slice() };
        worker.postMessage(req, [req.password.buffer]);
      }),
  );
  return true;
}
