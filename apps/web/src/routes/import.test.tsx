import { beforeEach, describe, expect, it, vi } from "vitest";
import { configure, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DEFAULT_KDF, VaultError, exportEncrypted, newItemPayload, parseCsvHeaders, type ExportData, type ImportResult } from "@vault/core";
import bitwardenJson from "../../../../packages/core/test/fixtures/import/bitwarden.json?raw";
import genericCsv from "../../../../packages/core/test/fixtures/import/generic.csv?raw";
import { SAMPLE_ENTRIES, migrationUri } from "../../../../packages/core/test/helpers/migration";
import { collectExport } from "../export-flow";
import { CHUNK, guessColumnMap, quotaProblem, readImportFile, runImport } from "../import-flow";
import { fakeServer, installFastArgon2 } from "../test/fake-server";
import { renderAt, signedIn } from "../test/render";
import { sharedTeam, teamWorld } from "../test/teams";

vi.setConfig({ testTimeout: 20_000 });
configure({ asyncUtilTimeout: 5000 });

beforeEach(() => {
  installFastArgon2();
});

const file = (text: string, name: string, type = "application/json") => new File([text], name, { type });

describe("import page", () => {
  it("creates folders before items and gives items the mapped folder ids (Bitwarden fixture)", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.vault!;
    const saveFolder = vi.spyOn(vault, "saveFolder");
    const saveItem = vi.spyOn(vault, "saveItem");
    const sync = vi.spyOn(session, "syncAndWait");
    const user = userEvent.setup();
    renderAt(session, "/vault/import");

    await user.selectOptions(await screen.findByLabelText("Format"), "bitwarden-json");
    await user.upload(screen.getByLabelText("File"), file(bitwardenJson, "bitwarden.json"));
    expect(await screen.findByText(/\d+ items?, 2 folders, \d+ warnings?/, {}, { timeout: 15000 })).toBeTruthy();
    // The importer's warnings are listed, not just counted.
    expect(screen.getByRole("list", { name: "Warnings" })).toBeTruthy();
    expect(saveFolder).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /^Import into / }));
    expect(await screen.findByText(/imported \d+ items? and 2 folders/i, {}, { timeout: 15000 })).toBeTruthy();

    expect(saveFolder).toHaveBeenCalledTimes(2);
    const lastFolder = Math.max(...saveFolder.mock.invocationCallOrder);
    const firstItem = Math.min(...saveItem.mock.invocationCallOrder);
    expect(lastFolder).toBeLessThan(firstItem);

    const folders = vault.folders();
    const work = folders.find((f) => f.name === "Work")!;
    const personal = folders.find((f) => f.name === "Personal")!;
    const byName = new Map(vault.items().map((i) => [i.payload.name, i]));
    expect(byName.get("Café ☕")!.folderId).toBe(work.id);
    expect(byName.get("Wifi note")!.folderId).toBe(personal.id);
    expect(byName.get("Bad totp")!.folderId).toBeNull();
    expect(sync).toHaveBeenCalled();
    session.dispose();
  }, 30_000); // parses and imports a real export: slow when the whole suite runs at once

  it("creates parent folders before children even when the file lists them the other way round", async () => {
    const calls: string[] = [];
    let n = 0;
    const vault = {
      saveFolder: async (_id: string | null, name: string, parentId: string | null) => {
        calls.push(`${name}<${parentId}`);
        return `id${++n}`;
      },
      saveItem: async (_id: string | null, _p: unknown, folderId: string | null) => {
        calls.push(`item@${folderId}`);
        return "x";
      },
    };
    const result: ImportResult = {
      folders: [
        { tempId: "c", name: "Child", parentTempId: "p" },
        { tempId: "g", name: "Grandchild", parentTempId: "c" },
        { tempId: "p", name: "Parent" },
        { tempId: "z", name: "Orphan", parentTempId: "missing" },
      ],
      items: [{ folderTempId: "g", payload: newItemPayload({ name: "Deep" }) }],
      warnings: [],
    };
    const out = await runImport(vault as never, result);
    expect(calls).toEqual(["Parent<null", "Child<id1", "Grandchild<id2", "Orphan<null", "item@id3"]);
    expect(out).toMatchObject({ folders: 4, items: 1, cancelled: false });
  });

  it("yields to the event loop every 50 items and reports progress", async () => {
    const items = Array.from({ length: CHUNK * 2 + 1 }, (_, i) => ({ payload: newItemPayload({ name: `n${i}` }) }));
    const vault = { saveFolder: async () => "f", saveItem: async () => "i" };
    const timers = vi.spyOn(globalThis, "setTimeout");
    const seen: number[] = [];
    await runImport(vault as never, { folders: [], items, warnings: [] }, { onProgress: (p) => seen.push(p.done) });
    expect(timers.mock.calls.filter((c) => c[1] === 0).length).toBe(2);
    expect(seen.at(-1)).toBe(items.length);
  });

  it("cancelling midway keeps what was created and says how many items made it", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.vault!;
    const ctl = new AbortController();
    const real = vault.saveItem.bind(vault);
    let count = 0;
    vi.spyOn(vault, "saveItem").mockImplementation(async (...a) => {
      const id = await real(...a);
      if (++count === 2) ctl.abort();
      return id;
    });
    const items = [1, 2, 3, 4].map((i) => ({ payload: newItemPayload({ name: `Item ${i}` }) }));
    const out = await runImport(vault, { folders: [], items, warnings: [] }, { signal: ctl.signal });
    expect(out).toMatchObject({ items: 2, totalItems: 4, cancelled: true });
    expect(vault.items().map((i) => i.payload.name).sort()).toEqual(["Item 1", "Item 2"]);
    session.dispose();
  });

  it("opens a vault export: asks for its password, warns about heavy memory, imports it", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const data: ExportData = {
      folders: [{ id: "f1", name: "Bank", parentId: null }],
      items: [{ id: "i1", folderId: "f1", payload: newItemPayload({ name: "Savings", username: "me", password: "s3cret" }) }],
    };
    const heavy = { ...DEFAULT_KDF, memoryKiB: 262_144 };
    const text = await exportEncrypted(data, "export pass 123", heavy);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");

    // The format dropdown is left on its default: the file itself says what it is.
    await user.upload(await screen.findByLabelText("File"), file(text, "vault-export-2026-11-26.json"));
    expect(await screen.findByText(/needs 256 MB of memory to open/i)).toBeTruthy();
    await user.type(screen.getByLabelText("Export password"), "wrong one");
    await user.click(screen.getByRole("button", { name: "Open file" }));
    expect(await screen.findByRole("alert")).toBeTruthy();

    const pw = screen.getByLabelText("Export password");
    await user.clear(pw);
    await user.type(pw, "export pass 123");
    await user.click(screen.getByRole("button", { name: "Open file" }));
    expect(await screen.findByText(/1 item, 1 folder, 0 warnings/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Import into / }));
    expect(await screen.findByText(/imported 1 item and 1 folder/i, {}, { timeout: 5000 })).toBeTruthy();

    const item = vault(session).items().find((i) => i.payload.name === "Savings")!;
    expect(item.payload.password).toBe("s3cret");
    expect(item.folderId).toBe(vault(session).folders().find((f) => f.name === "Bank")!.id);
    expect(item.folderId).not.toBe("f1"); // new ids, not the file's
    session.dispose();
  });

  it("generic CSV: lists each detected header with a select of target fields", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");
    await user.selectOptions(await screen.findByLabelText("Format"), "generic-csv");
    await user.upload(screen.getByLabelText("File"), file(genericCsv, "generic.csv", "text/csv"));

    const headers = await parseCsvHeaders(genericCsv);
    expect(headers).toEqual(["Title", "Login", "Secret", "Website", "2FA", "Extra", "Group"]);
    for (const h of headers) expect(await screen.findByLabelText(`Column ${h}`)).toBeTruthy();
    // "Secret" is not a name the importer guesses: map it to password by hand.
    expect((screen.getByLabelText("Column Secret") as HTMLSelectElement).value).toBe("");
    await user.selectOptions(screen.getByLabelText("Column Secret"), "password");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText(/\d+ items?, \d+ folders?/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Import into / }));
    await screen.findByText(/^Imported [0-9]+ items?/, {}, { timeout: 5000 });
    const cafe = session.vault!.items().find((i) => i.payload.name.startsWith("Café"))!;
    expect(cafe.payload.password).toBe("p@ss,word");
    session.dispose();
  });

  it("shows an importer's error instead of a preview", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");
    await user.selectOptions(await screen.findByLabelText("Format"), "bitwarden-json");
    await user.upload(screen.getByLabelText("File"), file("{not json", "x.json"));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/.+/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Import into / })).toBeNull();
    session.dispose();
  });
});

const vault = (s: { vault: unknown }) => s.vault as NonNullable<Awaited<ReturnType<typeof signedIn>>["session"]["vault"]>;

describe("import scale and limits", () => {
  it("runs the items in batches of 50", async () => {
    const batches: number[] = [];
    let inBatch = 0;
    const vault = {
      batch: async <T,>(fn: () => Promise<T>) => {
        const r = await fn();
        batches.push(inBatch);
        inBatch = 0;
        return r;
      },
      saveFolder: async () => "f",
      saveItem: async () => {
        inBatch++;
        return "i";
      },
    };
    const items = Array.from({ length: 120 }, (_, i) => ({ payload: newItemPayload({ name: `n${i}` }) }));
    await runImport(vault as never, { folders: [], items, warnings: [] });
    expect(batches).toEqual([50, 50, 20]);
  });

  it("blocks a preview that would go over the server limits, with the numbers", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.vault!;
    const many = Array.from({ length: 9_999 }, (_, i) => ({ id: `x${i}`, deletedAt: null }));
    vi.spyOn(vault, "items").mockReturnValue(many as never);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");
    await user.selectOptions(await screen.findByLabelText("Format"), "bitwarden-json");
    await user.upload(screen.getByLabelText("File"), file(bitwardenJson, "bitwarden.json"));
    const alert = await screen.findByRole("alert", {}, { timeout: 5000 });
    expect(alert.textContent).toMatch(/10,000 items/);
    expect(alert.textContent).toMatch(/9,999/);
    expect((screen.getByRole("button", { name: /^Import into / }) as HTMLButtonElement).disabled).toBe(true);
    session.dispose();
  });

  it("quotaProblem counts folders too and passes a fitting import", () => {
    const r = { folders: Array(5).fill({ tempId: "a", name: "a" }), items: [], warnings: [] };
    expect(quotaProblem({ items: 0, folders: 1_998 }, r)).toMatch(/2,000 folders.*1,998.*2,003/);
    expect(quotaProblem({ items: 0, folders: 10 }, r)).toBeNull();
  });

  it("skips an item that fails validation and reports it, without aborting the run", async () => {
    const saved: string[] = [];
    const vault = {
      saveFolder: async () => "f",
      saveItem: async (_i: string | null, p: { name: string }) => {
        if (p.name === "Bad") throw new VaultError("invalid_payload", "nope");
        if (p.name === "Big") throw new VaultError("item_too_large", "nope");
        saved.push(p.name);
        return p.name;
      },
    };
    const items = ["A", "Bad", "Big", "C"].map((n) => ({ payload: newItemPayload({ name: n }) }));
    const out = await runImport(vault as never, { folders: [], items, warnings: [] });
    expect(saved).toEqual(["A", "C"]);
    expect(out.skipped).toEqual([expect.stringContaining("Bad"), '"Big" was skipped because it is too large for one item.']);
    expect(out.cancelled).toBe(false);
  });

  it("the done screen says so when the upload did not happen, instead of '0 rejected'", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");
    await user.selectOptions(await screen.findByLabelText("Format"), "bitwarden-json");
    await user.upload(screen.getByLabelText("File"), file(bitwardenJson, "bitwarden.json"));
    const button = await screen.findByRole("button", { name: /^Import into / });
    server.state.offline = true;
    await user.click(button);
    expect(await screen.findByText(/saved on this device; not yet uploaded/)).toBeTruthy();
    expect(screen.queryByText(/rejected by the server/)).toBeNull();
    session.dispose();
  });

  it("the done screen waits for the sync and reports what the server refused", async () => {
    const server = await fakeServer();
    server.state.rejectItems = true;
    const { session } = await signedIn(server);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");
    await user.selectOptions(await screen.findByLabelText("Format"), "bitwarden-json");
    await user.upload(screen.getByLabelText("File"), file(bitwardenJson, "bitwarden.json"));
    await user.click(await screen.findByRole("button", { name: /^Import into / }, { timeout: 5000 }));
    expect(await screen.findByText(/\d+ imported, \d+ rejected by the server/, {}, { timeout: 5000 })).toBeTruthy();
    const n = session.vault!.rejected().length;
    expect(n).toBeGreaterThan(0);
    expect(screen.getByText(new RegExp(`${n} rejected by the server`))).toBeTruthy();
    expect(screen.getByRole("link", { name: /refused changes/i })).toBeTruthy();
    session.dispose();
  });
});

describe("import-flow helpers", () => {
  it("reads 1PUX as bytes and other formats as text", async () => {
    const bytes = await readImportFile("1password-1pux", new Blob([new Uint8Array([80, 75, 3, 4])]));
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes as Uint8Array)).toEqual([80, 75, 3, 4]);
    expect(await readImportFile("bitwarden-csv", new Blob(["a,b\n1,2"]))).toBe("a,b\n1,2");
  });

  it("guessColumnMap fills each target once", () => {
    expect(guessColumnMap(["Name", "Title", "Login", "URL"])).toEqual({ Name: "name", Login: "username", URL: "url" });
  });
});

describe("import page: target space", () => {
  it("warns that everyone in a team sees the import, and not for a personal vault", async () => {
    const w = await teamWorld();
    await sharedTeam(w, "Ops");
    await w.session.account!.createVault("Hobby");
    await w.session.syncAndWait();
    const user = userEvent.setup();
    renderAt(w.session, "/vault/import");
    const target = (await screen.findByLabelText("Import into")) as HTMLSelectElement;
    expect([...target.options].map((o) => o.textContent)).toEqual(["My vault", "Hobby", "Team: Ops"]);
    expect(screen.queryByText(/will see what you import/)).toBeNull();
    await user.selectOptions(target, "Hobby");
    expect(screen.queryByText(/will see what you import/)).toBeNull();
    await user.selectOptions(target, "Team: Ops");
    expect(screen.getByText("Everyone in Team: Ops will see what you import here.")).toBeTruthy();
    w.session.dispose();
  });

  it("offers a target space and imports into the chosen team", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    const user = userEvent.setup();
    renderAt(w.session, "/vault/import");
    const target = (await screen.findByLabelText("Import into")) as HTMLSelectElement;
    expect([...target.options].map((o) => o.textContent)).toEqual(["My vault", "Team: Ops"]);
    await user.selectOptions(target, "Team: Ops");
    await user.selectOptions(screen.getByLabelText("Format"), "bitwarden-json");
    await user.upload(screen.getByLabelText("File"), file(bitwardenJson, "bitwarden.json"));
    await screen.findByText(/\d+ items?, 2 folders, \d+ warnings?/, {}, { timeout: 5000 });
    await user.click(screen.getByRole("button", { name: /^Import into / }));
    expect(await screen.findByText(/imported \d+ items? and 2 folders/i, {}, { timeout: 5000 })).toBeTruthy();
    const team = w.session.account!.team(teamId)!.vault;
    expect(team.items().map((i) => i.payload.name)).toContain("Café ☕");
    expect(w.session.account!.personal.items()).toEqual([]);
    w.session.dispose();
  });

  it("leaves earlier passwords out of a team and says so; a vault of your own keeps them (security review 2026-12-24, sixth round)", async () => {
    const w = await teamWorld();
    const teamId = await sharedTeam(w, "Ops");
    const own = await w.session.account!.createVault("Hobby");
    await w.session.syncAndWait();
    const from = w.session.account!.personal;
    const id = await from.saveItem(null, newItemPayload({ name: "Mail", password: "old-secret" }), null);
    await from.saveItem(id, { ...from.items().find((i) => i.id === id)!.payload, password: "new-secret" }, null);
    const text = await exportEncrypted(collectExport(from), "export password here");
    const user = userEvent.setup();
    for (const space of [teamId, own]) {
      const page = renderAt(w.session, `/vault/import?space=${space}`);
      await user.upload(await screen.findByLabelText("File"), file(text, "export.json"));
      fireEvent.change(await screen.findByLabelText("Export password"), { target: { value: "export password here" } });
      await user.click(screen.getByRole("button", { name: "Open file" }));
      const go = await screen.findByRole("button", { name: /^Import into / });
      expect(screen.queryByText(/Earlier passwords .* left out/) !== null).toBe(space === teamId);
      await user.click(go);
      await screen.findByText(/imported 1 item/i);
      page.unmount();
    }
    const history = (space: string) =>
      w.session.account!.team(space)!.vault.items().map((i) => [i.payload.password, i.payload.passwordHistory.map((h) => h.password)]);
    expect(history(teamId)).toEqual([["new-secret", []]]);
    expect(history(own)).toEqual([["new-secret", ["old-secret"]]]);
    w.session.dispose();
  });

  it("Google Authenticator: suggests the matching login, adds the code to it and creates the rest", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.vault!;
    const gh = await vault.saveItem(null, newItemPayload({ name: "GitHub", username: "octocat", password: "pw" }), null);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");

    await user.selectOptions(await screen.findByLabelText("Format"), "google-authenticator");
    expect(screen.getByRole("button", { name: "Scan with camera" })).toBeTruthy();
    const links = migrationUri(SAMPLE_ENTRIES);
    await user.upload(screen.getByLabelText("Or a text file with the export links"), file(links, "export.txt", "text/plain"));

    const list = await screen.findByRole("list", { name: "Accounts" });
    const ghChoice = within(list).getByLabelText("Where to put GitHub (octocat)") as HTMLSelectElement;
    expect(ghChoice.value).toBe(`item:${gh}`);
    const cafe = within(list).getByLabelText("Where to put Café ☕ (barista@example.com)") as HTMLSelectElement;
    expect(cafe.value).toBe("new");
    // The HOTP entry is reported, not offered.
    expect(screen.getByRole("list", { name: "Warnings" }).textContent).toMatch(/HOTP/);

    await user.click(screen.getByRole("button", { name: /^Import into / }));
    expect(await screen.findByText(/Added 1 two-factor code to existing items and created 1 new item/, {}, { timeout: 5000 })).toBeTruthy();
    const items = vault.items().filter((i) => i.deletedAt === null);
    expect(items).toHaveLength(2);
    const linked = items.find((i) => i.id === gh)!;
    expect(linked.payload).toMatchObject({ password: "pw", totp: { secret: "GEZDGNBVGY3TQOJQ" } });
    expect(items.find((i) => i.id !== gh)!.payload.name).toBe("Café ☕");
    session.dispose();
  });

  it("Google Authenticator: asks before replacing a code an item already has", async () => {
    const server = await fakeServer();
    const { session } = await signedIn(server);
    const vault = session.vault!;
    await vault.saveItem(null, newItemPayload({ name: "Mail", totp: { secret: "JBSWY3DPEHPK3PXQ", algorithm: "SHA1", digits: 6, period: 30 } }), null);
    const user = userEvent.setup();
    renderAt(session, "/vault/import");
    await user.selectOptions(await screen.findByLabelText("Format"), "google-authenticator");
    await user.upload(screen.getByLabelText("Or a text file with the export links"), file(migrationUri([SAMPLE_ENTRIES[1]!]), "e.txt", "text/plain"));

    const choice = await screen.findByLabelText("Where to put GitHub (octocat)");
    await user.selectOptions(choice, "other");
    const picked = screen.getByLabelText("Item for GitHub (octocat)") as HTMLSelectElement;
    const mail = [...picked.options].find((o) => o.textContent?.startsWith("Mail"))!;
    await user.selectOptions(picked, mail.value);
    expect(screen.getByRole("alert").textContent).toMatch(/already has a two-factor code/);
    expect((screen.getByRole("button", { name: /^Import into / }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByLabelText("Replace the two-factor code it has now"));
    expect((screen.getByRole("button", { name: /^Import into / }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: /^Import into / }));
    expect(await screen.findByText(/Added 1 two-factor code/, {}, { timeout: 5000 })).toBeTruthy();
    expect(vault.items().find((i) => i.payload.name === "Mail")!.payload.totp?.secret).toBe("GEZDGNBVGY3TQOJQ");
    session.dispose();
  });
});
