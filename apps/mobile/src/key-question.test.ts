import { describe, expect, it } from "vitest";
import * as shared from "@vault/vault-client";
import { KEY_WENT_BACK, OLD_PASSWORD_NEEDED, PASSWORD_PER_SERVER } from "./key-question";

describe("key-question", () => {
  it("has the codes the session fails with", () => {
    expect([KEY_WENT_BACK, OLD_PASSWORD_NEEDED, PASSWORD_PER_SERVER]).toEqual([shared.KEY_WENT_BACK, shared.OLD_PASSWORD_NEEDED, shared.PASSWORD_PER_SERVER]);
  });
});
