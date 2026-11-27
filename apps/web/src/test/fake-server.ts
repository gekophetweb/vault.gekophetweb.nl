import { createAccount, deriveRecoveryAuth, setArgon2id, type KdfParams } from "@vault/core";
import { vi } from "vitest";

/**
 * A fast stand-in for Argon2id (SHA-256 of password and salt) so tests don't spend seconds in
 * WASM. Counts its calls: login must run the KDF exactly once.
 */
export function installFastArgon2() {
  const calls = { n: 0 };
  setArgon2id(async ({ password, salt }) => {
    calls.n++;
    const buf = new Uint8Array(password.length + salt.length);
    buf.set(password);
    buf.set(salt, password.length);
    return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  });
  return calls;
}

export const STRONG_KDF: KdfParams = { alg: "argon2id", memoryKiB: 65536, iterations: 3, parallelism: 1 };
export const USER_ID = "0190a000-0000-7000-8000-000000000001";

type Json = Record<string, unknown>;
const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** An in-memory server with one account, enough for the auth flows. */
export async function fakeServer(opts: { password?: string; totp?: string; kdf?: KdfParams } = {}) {
  const password = opts.password ?? "correct horse battery staple";
  const acct = await createAccount(password, STRONG_KDF);
  const state = {
    acct,
    recoveryAuth: await deriveRecoveryAuth(acct.secrets.recoveryKey),
    preloginKdf: opts.kdf ?? STRONG_KDF,
    totp: opts.totp,
    requests: [] as { path: string; body: Json }[],
    offline: false,
    /** Paths whose next request fails with a network error. */
    failOnce: new Set<string>(),
    /** While set, /api/sync waits for it before answering (a slow sync). */
    syncGate: null as Promise<void> | null,
    items: new Map<string, Json>(),
    revision: 0,
  };
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (state.offline) throw new TypeError("Failed to fetch");
    const url = new URL(String(input), "http://x");
    if (state.failOnce.delete(url.pathname)) throw new TypeError("Failed to fetch");
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Json;
    state.requests.push({ path: url.pathname, body });
    const r = state.acct.registration;
    switch (url.pathname) {
      case "/api/auth/prelogin":
        return json(200, { kdf: state.preloginKdf, salt: r.salt });
      case "/api/auth/login":
        if (body.authKey !== r.authKey) return json(401, { code: "invalid_credentials", message: "bad" });
        if (state.totp) {
          if (body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
          if (body.totpCode !== state.totp) return json(401, { code: "totp_invalid", message: "bad code" });
        }
        return json(200, {
          accessToken: "access-1",
          refreshToken: "refresh-1",
          kdf: r.kdf,
          salt: r.salt,
          wrappedAccountKey: r.wrappedAccountKey,
          userId: USER_ID,
        });
      case "/api/auth/register":
        return json(201, {});
      case "/api/auth/logout":
        return json(204, null);
      case "/api/auth/refresh":
        return json(200, { accessToken: "access-2", refreshToken: "refresh-2" });
      case "/api/sync":
        if (state.syncGate) await state.syncGate;
        return json(200, { revision: state.revision, reset: false, folders: [], items: [...state.items.values()] });
      case "/api/auth/recover/challenge":
        if (body.recoveryAuth !== state.recoveryAuth) return json(401, { code: "invalid_credentials", message: "bad" });
        return json(200, { wrappedAccountKeyRecovery: r.wrappedAccountKeyRecovery });
      case "/api/auth/recover":
        if (state.totp && body.totpCode === undefined) return json(401, { code: "totp_required", message: "code" });
        return json(204, null);
      default: {
        const m = /^\/api\/items\/([^/]+)$/.exec(url.pathname);
        if (m && init?.method === "PUT") {
          const row = {
            id: m[1]!,
            folderId: body.folderId ?? null,
            wrappedItemKey: body.wrappedItemKey,
            payloadEnc: body.payloadEnc,
            revision: ++state.revision,
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          };
          state.items.set(row.id, row);
          return json(200, row);
        }
        return json(404, { code: "not_found", message: "nope" });
      }
    }
  });
  return { state, fetch, password, paths: () => state.requests.map((q) => q.path) };
}
