import { describe, expect, it } from "vitest";
import * as shared from "@vault/vault-client";
import { KEY_WENT_BACK, OLD_PASSWORD_NEEDED } from "./key-question";

describe("key-question", () => {
  it("has the codes the session fails with", () => {
    expect([KEY_WENT_BACK, OLD_PASSWORD_NEEDED]).toEqual([shared.KEY_WENT_BACK, shared.OLD_PASSWORD_NEEDED]);
  });
});
