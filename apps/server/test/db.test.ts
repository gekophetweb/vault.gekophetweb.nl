import { describe, expect, it } from "vitest";
import { users } from "../src/db/schema.js";
import { withTestDb } from "./helpers/db.js";

const { db } = withTestDb();

const userRow = (email: string) => ({
  email,
  kdfParams: { memoryKiB: 65536, iterations: 3, parallelism: 1 },
  kdfSalt: "salt",
  authHash: "hash",
  wrappedAccountKey: "wak",
  wrappedAccountKeyRecovery: "wakr",
  recoveryAuthHash: "rhash",
});

describe("database schema", () => {
  it("applies migrations to an empty database", async () => {
    expect(await db.sql`select * from items`).toHaveLength(0);
  });

  it("rejects a second user whose email differs only by case", async () => {
    await db.orm.insert(users).values(userRow("Alice@Example.test"));
    await expect(db.orm.insert(users).values(userRow("alice@example.TEST"))).rejects.toThrow();
  });

  it("generates uuid v7 ids and cascades deletes to owned rows", async () => {
    const [u] = await db.orm.insert(users).values(userRow("a@b.test")).returning();
    expect(u!.id[14]).toBe("7");
    await db.sql`insert into items (id, user_id, wrapped_item_key, payload_enc, revision)
      values (gen_random_uuid(), ${u!.id}, 'k', 'p', 1)`;
    await db.sql`delete from users where id = ${u!.id}`;
    expect(await db.sql`select * from items`).toHaveLength(0);
  });

  it("truncates between tests", async () => {
    expect(await db.sql`select * from users`).toHaveLength(0);
  });
});
