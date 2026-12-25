import { describe, expect, it } from "vitest";
import { VaultError, newItemPayload, parseTotpInput, type ItemPayload } from "@vault/core";
import type { DecryptedItem } from "@vault/vault-client";
import { rowProblems, runLink, suggestChoice, suggestRows, type LinkRow } from "./totp-link";

const GH_TOTP = parseTotpInput("otpauth://totp/GitHub:octocat?secret=GEZDGNBVGY3TQOJQ&issuer=GitHub");
const account = (issuer: string, user?: string, secret = "GEZDGNBVGY3TQOJQ"): ItemPayload =>
  newItemPayload({
    name: issuer,
    username: user,
    totp: parseTotpInput(`otpauth://totp/${encodeURIComponent(issuer)}:${user ?? ""}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`),
  });

let n = 0;
const item = (p: Partial<ItemPayload> & { name: string }, extra: Partial<DecryptedItem> = {}): DecryptedItem => ({
  id: `i${++n}`,
  folderId: "f1",
  revision: 1,
  updatedAt: "",
  deletedAt: null,
  version: `v${n}`,
  payload: newItemPayload(p),
  ...extra,
});

describe("suggestChoice", () => {
  it("links to the one item for the same service and username", () => {
    const gh = item({ name: "GitHub", username: "octocat" });
    const other = item({ name: "GitHub", username: "someone" });
    expect(suggestChoice(account("GitHub", "octocat"), [other, gh])).toEqual({ kind: "link", itemId: gh.id });
  });

  it("matches by a URL's host label and ignores case and punctuation", () => {
    const gh = item({ name: "Work code", username: "OctoCat", urls: [{ url: "https://github.com/login", match: "domain" }] });
    expect(suggestChoice(account("GitHub", "octocat"), [gh])).toEqual({ kind: "link", itemId: gh.id });
  });

  it("creates a new item when it is unclear, the username differs, or the item already has a code", () => {
    const a = item({ name: "GitHub" });
    const b = item({ name: "GitHub" });
    expect(suggestChoice(account("GitHub"), [a, b])).toEqual({ kind: "new" });
    expect(suggestChoice(account("GitHub", "octocat"), [item({ name: "GitHub", username: "other" })])).toEqual({ kind: "new" });
    const withCode = item({ name: "GitHub", totp: parseTotpInput("JBSWY3DPEHPK3PXP") });
    expect(suggestChoice(account("GitHub"), [withCode])).toEqual({ kind: "new" });
    expect(suggestChoice(account("GitHub"), [item({ name: "GitHub" }, { deletedAt: "2026-01-01" })])).toEqual({ kind: "new" });
  });

  it("skips an account whose secret is already in the vault", () => {
    expect(suggestChoice(account("GitHub"), [item({ name: "Anything", totp: GH_TOTP })])).toEqual({ kind: "skip" });
  });

  it("never suggests one item for two accounts", () => {
    const gh = item({ name: "GitHub" });
    const rows = suggestRows([account("GitHub", undefined, "GEZDGNBVGY3TQOJQ"), account("GitHub", undefined, "JBSWY3DPEHPK3PXP")], [gh]);
    expect(rows.map((r) => r.choice)).toEqual([{ kind: "link", itemId: gh.id }, { kind: "new" }]);
  });
});

describe("rowProblems", () => {
  it("flags an item chosen twice, a missing item, and a code that would be replaced unasked", () => {
    const gh = item({ name: "GitHub" });
    const coded = item({ name: "Other", totp: parseTotpInput("JBSWY3DPEHPK3PXP") });
    const link = (itemId: string, replace = false): LinkRow => ({ payload: account("GitHub"), choice: { kind: "link", itemId }, replace });
    const p = rowProblems([link(gh.id), link(gh.id), link("gone"), link(coded.id), link(coded.id, true)], [gh, coded]);
    expect(p[0]).toBeNull();
    expect(p[1]).toMatch(/already chosen/);
    expect(p[2]).toMatch(/no longer/);
    expect(p[3]).toMatch(/already has a two-factor code/);
    expect(p[4]).toMatch(/already chosen/);
  });
});

describe("runLink", () => {
  it("creates new items, puts codes on linked items (keeping their folder and data) and leaves skipped ones out", async () => {
    const gh = item({ name: "GitHub", username: "octocat", password: "pw" });
    const calls: unknown[][] = [];
    const vault = {
      saveItem: async (...args: unknown[]) => {
        calls.push(args);
        return (args[0] as string | null) ?? "new1";
      },
    };
    const rows: LinkRow[] = [
      { payload: account("GitHub", "octocat"), choice: { kind: "link", itemId: gh.id }, replace: false },
      { payload: account("Slack"), choice: { kind: "new" }, replace: false },
      { payload: account("Old"), choice: { kind: "skip" }, replace: false },
    ];
    const out = await runLink(vault as never, rows, [gh]);
    expect(out).toMatchObject({ created: 1, linked: 1, skipped: [], ids: [gh.id, "new1"] });
    const [id, payload, folderId, opts] = calls[0]!;
    expect(id).toBe(gh.id);
    expect(folderId).toBe("f1");
    expect(payload).toMatchObject({ name: "GitHub", password: "pw", totp: { secret: "GEZDGNBVGY3TQOJQ" } });
    expect(opts).toEqual({ builtOn: gh });
    expect(calls[1]![0]).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("goes on without an item that has no room left for the code (security review 2026-12-25, eighth round)", async () => {
    const full = item({ name: "GitHub", username: "octocat" });
    const vault = {
      saveItem: async (id: string | null) => {
        if (id === full.id) throw new VaultError("item_too_large", "nope");
        return "new1";
      },
    };
    const rows: LinkRow[] = [
      { payload: account("GitHub", "octocat"), choice: { kind: "link", itemId: full.id }, replace: false },
      { payload: account("Slack"), choice: { kind: "new" }, replace: false },
    ];
    const out = await runLink(vault as never, rows, [full]);
    expect(out).toMatchObject({ created: 1, linked: 0, ids: ["new1"], skipped: ['"GitHub" was skipped because the item would become too large.'] });
  });
});
