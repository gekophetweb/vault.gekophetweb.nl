import { generateKey, newItemPayload } from "@vault/core";
import { describe, expect, it } from "vitest";
import { MemoryStorage, Vault, personalCrypto, spaceApi, teamCrypto, unsyncedCount, vaultLabel } from "../src/index.js";
import { FakeApi } from "./fake-api.js";

// Security review 2026-12-23, fourth round (L7, M4).
const USER = "0190a0a0-0000-7000-8000-0000000000aa";
const TEAM = "0190a0a0-0000-7000-8000-0000000000ee";

describe("unsyncedCount", () => {
  async function stored() {
    const storage = new MemoryStorage();
    const personal = await Vault.open({ api: new FakeApi(), storage, crypto: personalCrypto(generateKey()), spaceId: "personal", userId: USER });
    const team = await Vault.open({ api: spaceApi(new FakeApi(), TEAM), storage, crypto: teamCrypto(generateKey(), { teamId: TEAM, keyVersion: 1 }), spaceId: TEAM, userId: USER });
    await personal.saveItem(null, newItemPayload({ name: "Mine" }), null);
    for (const name of ["A", "B"]) await team.saveItem(null, newItemPayload({ name }), null);
    return { storage, personal, team };
  }

  it("counts the changes of a team that isn't open, once each", async () => {
    const { storage, personal, team } = await stored();
    expect(await unsyncedCount(storage, USER, null)).toBe(3);
    expect(await unsyncedCount(storage, USER, { personal, teams: () => [] })).toBe(3);
    expect(await unsyncedCount(storage, USER, { personal, teams: () => [{ id: TEAM, vault: team }] })).toBe(3);
  });
});

describe("vaultLabel", () => {
  it("marks a team as one, whatever its name", () => {
    expect(vaultLabel("My vault", true)).toBe("Team: My vault");
    expect(vaultLabel("My vault", false)).toBe("My vault");
  });
});
