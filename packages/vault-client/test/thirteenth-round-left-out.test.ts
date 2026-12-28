import { describe, expect, it } from "vitest";
import { newItemPayload } from "@vault/core";
import { ApiError } from "@vault/api-client";
import { unsyncedCount } from "../src/index.js";
import { A, B, world } from "./team-world.js";

// Security audit 2026-12-28, thirteenth round, finding 10: a team missing from the server's list once (a suspension taken back, or a
// hostile server) lost its changes that weren't on the server, without a word.
const NOTICE = /1 change .*stays on this device/;

/** A has a change in the team that waits, or that the server refused. */
async function unsent(kind: "waiting" | "refused") {
  const w = await world([A, B], [B]);
  const { a } = w;
  const vault = () => a.team(w.id)!.vault!;
  const item = await vault().saveItem(null, newItemPayload({ name: "Bank", password: "old" }), null);
  await a.sync();
  const space = w.server.team(w.id).space;
  const put = space.putItem;
  space.putItem = async () => {
    throw kind === "waiting" ? new ApiError("network", "Network error") : new ApiError("validation", "Item limit reached", 400, undefined, true);
  };
  await vault().saveItem(item, { ...vault().items()[0]!.payload, password: "new" }, null);
  await a.sync().catch(() => undefined);
  space.putItem = put;
  expect(vault().status()).toMatchObject(kind === "waiting" ? { pending: 1 } : { rejected: 1 });
  const suspend = async (on: boolean) => {
    const api = w.server.client(B);
    await (on ? api.suspendMember(w.id, A) : api.unsuspendMember(w.id, A));
    for (let n = 0; n < 2; n++) await a.sync();
  };
  const notice = () => a.personal.status().warning?.message ?? "";
  return { ...w, vault, item, suspend, notice };
}

describe("a team that is missing from the server's list for a while (finding 10)", () => {
  it.each(["waiting", "refused"] as const)("keeps a change that is %s, and says so", async (kind) => {
    const w = await unsent(kind);
    await w.suspend(true);
    expect(w.a.team(w.id)).toBeUndefined();
    expect(w.notice()).toMatch(NOTICE);
    expect(await unsyncedCount(w.storage, A, w.a)).toBe(1);
    // Only that change stays: nothing else of the team, and no key.
    const slot = (await w.storage.load(A, w.id))!;
    expect([slot.items, slot.folders, slot.pending.length + slot.rejected.length]).toEqual([[], [], 1]);
    // Also after a restart.
    const again = await w.open(A, w.storage);
    expect(again.personal.status().warning?.message).toMatch(NOTICE);
    expect(await unsyncedCount(w.storage, A, again)).toBe(1);
  });

  it.each(["waiting", "refused"] as const)("a change that is %s is there again when the team is back", async (kind) => {
    const w = await unsent(kind);
    await w.suspend(true);
    await w.suspend(false);
    await w.a.acknowledgeTeam(w.id);
    await w.a.sync();
    expect(w.notice()).not.toMatch(NOTICE);
    if (kind === "refused") {
      expect(w.vault().refused().map((r) => r.id)).toEqual([w.item]);
      await w.vault().saveRefused(w.item);
      await w.a.sync();
    }
    expect(w.vault().status()).toMatchObject({ pending: 0, rejected: 0 });
    await w.acct[B]!.sync();
    expect(w.acct[B]!.team(w.id)!.vault!.items().map((i) => i.payload.password)).toEqual(["new"]);
  });

  it("the user who leaves the team keeps nothing of it", async () => {
    const w = await unsent("refused");
    await w.a.leave(w.id);
    expect(await w.storage.listSpaces(A)).toEqual(["personal"]);
    expect(w.notice()).not.toMatch(NOTICE);
  });
});
