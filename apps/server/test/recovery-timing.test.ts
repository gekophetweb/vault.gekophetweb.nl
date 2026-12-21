import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount, createRecoveryMaterial, rewrapForNewPassword } from "@vault/core";
import { verifySecret } from "../src/auth/password.js";
import { EMAIL, FAST, PASSWORD, registerAndVerify, setup } from "./helpers/auth.js";
import { withTestDb } from "./helpers/db.js";

// The real Argon2 check, only counted: response times are too noisy to assert on.
vi.mock("../src/auth/password.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/password.js")>();
  return { ...real, verifySecret: vi.fn(real.verifySecret) };
});

const { db } = withTestDb();
const WRONG = "d3JvbmcK";

describe("recovery does the same Argon2 work whether or not the email has an account (login and teams review 4)", () => {
  beforeEach(() => vi.mocked(verifySecret).mockClear());

  async function bodies(email: string) {
    const acct = await createAccount(PASSWORD, FAST);
    const next = await rewrapForNewPassword(acct.secrets.accountKey, PASSWORD, FAST);
    const { recoveryKey: _shown, ...newRecovery } = await createRecoveryMaterial(acct.secrets.accountKey);
    return {
      "/api/auth/recover/challenge": { email, recoveryAuth: WRONG },
      "/api/auth/recover": { email, recoveryAuth: WRONG, ...next, newRecovery },
    };
  }

  it.each(["/api/auth/recover/challenge", "/api/auth/recover"] as const)("%s", async (path) => {
    const s = setup(db);
    await registerAndVerify(s);
    const unverified = await createAccount(PASSWORD, FAST);
    await s.post("/api/auth/register", { email: "unv@example.com", ...unverified.registration, recoveryAuth: WRONG });
    for (const email of [EMAIL, "nobody@example.com", "unv@example.com"]) {
      const body = (await bodies(email))[path];
      vi.mocked(verifySecret).mockClear();
      expect((await s.post(path, body)).status).toBe(401);
      expect(verifySecret, email).toHaveBeenCalledTimes(1);
    }
  });
});
