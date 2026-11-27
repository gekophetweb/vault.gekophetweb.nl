// Smoke-test client: does what the web app does, against http://app:3000, with the real @vault/core
// crypto. Run by docker/smoke-test.sh inside the compose network (apps/server/smoke-client.ts, `smoke` service).
//   register        create an account (kdf, wrapped keys and authKey are made client-side)
//   login-and-item  prelogin, derive keys, log in, unlock, create an encrypted item, read it back
//   headers         check the security headers on / and on the API
//   sync-state      log in and print "<epoch> <revision>" from a full sync
//   expect-reset E R  log in; a delta sync from revision R under epoch E must answer reset:true
//                   (after a restore), and one under the new epoch must not
import {
  DEFAULT_KDF,
  createAccount,
  decryptItem,
  deriveLoginKeys,
  deriveRecoveryAuth,
  encryptItem,
  newItemPayload,
  openAccountKey,
} from "@vault/core";

const BASE = process.env.SMOKE_BASE_URL ?? "http://app:3000";
const EMAIL = process.env.SMOKE_EMAIL ?? "";
const PASSWORD = "smoke test password, not a real one";

function die(msg: string): never {
  console.error(`smoke client: ${msg}`);
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

function uuidV7(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function register(): Promise<void> {
  if (!EMAIL) die("SMOKE_EMAIL is not set");
  const acct = await createAccount(PASSWORD, DEFAULT_KDF);
  const recoveryAuth = await deriveRecoveryAuth(acct.secrets.recoveryKey);
  const r = await call("POST", "/api/auth/register", { email: EMAIL, ...acct.registration, recoveryAuth });
  if (r.status !== 201) die(`register answered ${r.status} ${JSON.stringify(r.json)}`);
  console.log("registered", EMAIL);
}

async function login(): Promise<{ token: string; accountKey: Uint8Array }> {
  const pre = await call("POST", "/api/auth/prelogin", { email: EMAIL });
  if (pre.status !== 200) die(`prelogin answered ${pre.status}`);
  const keys = await deriveLoginKeys(PASSWORD, pre.json.salt, pre.json.kdf);
  const res = await call("POST", "/api/auth/login", {
    email: EMAIL,
    authKey: keys.authKey,
    deviceName: "smoke test",
    deviceType: "web",
  });
  if (res.status !== 200) die(`login answered ${res.status} ${JSON.stringify(res.json)}`);
  return { token: res.json.accessToken as string, accountKey: await openAccountKey(keys.wrapKey, res.json.wrappedAccountKey) };
}

async function syncState(): Promise<void> {
  const { token } = await login();
  const sync = await call("GET", "/api/sync", undefined, token);
  if (sync.status !== 200 || typeof sync.json.epoch !== "string") die(`sync answered ${sync.status}`);
  console.log(`${sync.json.epoch} ${sync.json.revision}`);
}

async function expectReset(epoch: string | undefined, revision: string | undefined): Promise<void> {
  if (!epoch || !revision || !/^\d+$/.test(revision)) die("usage: expect-reset <epoch> <revision>");
  const { token } = await login();
  const q = (e: string) => `/api/sync?since=${revision}&epoch=${encodeURIComponent(e)}`;
  const stale = await call("GET", q(epoch), undefined, token);
  if (stale.status !== 200) die(`sync answered ${stale.status}`);
  if (stale.json.reset !== true) die("a client with the pre-restore epoch was not told to reset");
  if (stale.json.epoch === epoch) die("the restore did not start a new sync epoch");
  const fresh = await call("GET", q(stale.json.epoch as string), undefined, token);
  if (fresh.status !== 200 || fresh.json.reset !== false) die("a client with the current epoch was reset");
  console.log("old epoch reset, new epoch kept");
}

async function loginAndItem(): Promise<void> {
  const pre = await call("POST", "/api/auth/prelogin", { email: EMAIL });
  if (pre.status !== 200) die(`prelogin answered ${pre.status}`);
  const keys = await deriveLoginKeys(PASSWORD, pre.json.salt, pre.json.kdf);
  const login = await call("POST", "/api/auth/login", {
    email: EMAIL,
    authKey: keys.authKey,
    deviceName: "smoke test",
    deviceType: "web",
  });
  if (login.status !== 200) die(`login answered ${login.status} ${JSON.stringify(login.json)}`);
  const accountKey = await openAccountKey(keys.wrapKey, login.json.wrappedAccountKey);
  const token = login.json.accessToken as string;

  const id = uuidV7();
  const payload = newItemPayload({ name: "Smoke item", username: "smoke", password: "hunter2-smoke" });
  const enc = await encryptItem(accountKey, id, payload);
  const put = await call("PUT", `/api/items/${id}`, { folderId: null, ...enc, baseRevision: null }, token);
  if (put.status !== 200 && put.status !== 201) die(`create item answered ${put.status} ${JSON.stringify(put.json)}`);

  const sync = await call("GET", "/api/sync", undefined, token);
  if (sync.status !== 200) die(`sync answered ${sync.status}`);
  const row = (sync.json.items as { id: string; wrappedItemKey: string; payloadEnc: string }[]).find((i) => i.id === id);
  if (!row) die("item missing from sync");
  const back = await decryptItem(accountKey, id, row.wrappedItemKey, row.payloadEnc);
  if (back.name !== "Smoke item") die("item did not round-trip");
  // Zero knowledge: the stored payload must not contain the plaintext.
  if (JSON.stringify(row).includes("hunter2-smoke")) die("plaintext leaked into the stored item");
  console.log("logged in, item created and read back");
}

async function headers(): Promise<void> {
  for (const path of ["/", "/api/health"]) {
    const res = await fetch(BASE + path);
    const h = res.headers;
    const need: [string, (v: string) => boolean][] = [
      ["content-security-policy", (v) => v.includes("default-src 'self'") && v.includes("frame-ancestors 'none'")],
      ["x-frame-options", (v) => v === "DENY"],
      ["x-content-type-options", (v) => v === "nosniff"],
      ["referrer-policy", (v) => v === "no-referrer"],
      ["strict-transport-security", (v) => v.includes("max-age=")],
    ];
    for (const [name, ok] of need) {
      const v = h.get(name);
      if (v === null || !ok(v)) die(`${path}: header ${name} is missing or wrong (${v})`);
    }
    if (res.status !== 200) die(`${path} answered ${res.status}`);
  }
  const index = await (await fetch(BASE + "/")).text();
  if (!index.includes("<div id=")) die("/ does not serve the web app");
  console.log("security headers ok");
}

const cmd = process.argv[2];
if (cmd === "register") await register();
else if (cmd === "login-and-item") await loginAndItem();
else if (cmd === "headers") await headers();
else if (cmd === "sync-state") await syncState();
else if (cmd === "expect-reset") await expectReset(process.argv[3], process.argv[4]);
else die(`unknown command ${cmd}`);
