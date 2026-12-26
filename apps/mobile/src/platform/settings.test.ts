import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeFs } from "../test/node-fs";
import { DEFAULT_GENERATOR_SETTINGS, DEFAULT_SETTINGS, FileSettings } from "./settings";

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "vault-settings-"));
  path = join(dir, "settings.json");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("FileSettings", () => {
  it("gives the defaults when there is no file", async () => {
    expect(await new FileSettings(new NodeFs(), path).get()).toEqual({
      server: "https://vault.gekophetweb.nl",
      userId: null,
      autoLock: 5,
      vaultChoice: "all",
      appearance: "system",
      generator: DEFAULT_GENERATOR_SETTINGS,
      biometric: { enabled: false, lastPasswordUnlockAt: null, offered: false },
      regions: null,
    });
    expect(DEFAULT_SETTINGS.autoLock).toBe(5);
  });

  it("keeps updates across instances", async () => {
    const a = new FileSettings(new NodeFs(), path);
    await a.update({ server: "https://other.example", userId: "U", autoLock: "never" });
    await a.update({ vaultChoice: "personal" });
    const b = await new FileSettings(new NodeFs(), path).get();
    expect(b).toMatchObject({ server: "https://other.example", userId: "U", autoLock: "never", vaultChoice: "personal" });
  });

  it("keeps the chosen appearance, and follows the phone for one it doesn't know", async () => {
    const s = new FileSettings(new NodeFs(), path);
    await s.update({ appearance: "dark" });
    expect((await new FileSettings(new NodeFs(), path).get()).appearance).toBe("dark");
    await writeFile(path, JSON.stringify({ appearance: "sepia" }));
    expect((await s.get()).appearance).toBe("system");
  });

  it("applies concurrent updates one after the other", async () => {
    const s = new FileSettings(new NodeFs(), path);
    await Promise.all([s.update({ userId: "U" }), s.update({ autoLock: 15 }), s.update({ vaultChoice: "personal" })]);
    expect(await s.get()).toMatchObject({ userId: "U", autoLock: 15, vaultChoice: "personal" });
  });

  it("writes through a tmp file and leaves none behind", async () => {
    const fs = new NodeFs();
    const moves: [string, string][] = [];
    const s = new FileSettings({ ...fs, move: async (a, b) => (moves.push([a, b]), fs.move(a, b)) }, path);
    await s.update({ userId: "U" });
    expect(moves).toEqual([[`${path}.tmp`, path]]);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ userId: "U" });
  });

  it("recovers the settings from the tmp file after a kill mid-replace", async () => {
    await writeFile(`${path}.tmp`, JSON.stringify({ userId: "U" }));
    expect((await new FileSettings(new NodeFs(), path).get()).userId).toBe("U");
  });

  it("falls back to the default for a broken file or an invalid field", async () => {
    await writeFile(path, "{not json");
    expect(await new FileSettings(new NodeFs(), path).get()).toEqual(DEFAULT_SETTINGS);
    await writeFile(path, JSON.stringify({ server: 7, autoLock: 3, userId: 1, vaultChoice: "", generator: { mode: "passphrase" } }));
    const v = await new FileSettings(new NodeFs(), path).get();
    expect(v).toMatchObject({ server: DEFAULT_SETTINGS.server, autoLock: 5, userId: null, vaultChoice: "all" });
    expect(v.generator).toEqual({ ...DEFAULT_GENERATOR_SETTINGS, mode: "passphrase" });
  });

  it("checks the type of every generator option and of the kept region list", async () => {
    const region = { id: "eu", name: "EU", origin: "https://vault.gekophetweb.nl" };
    await writeFile(
      path,
      JSON.stringify({
        generator: { mode: "password", password: { length: "20", upper: false, digits: null }, passphrase: { words: 7, separator: 3 } },
        regions: { server: "https://vault.gekophetweb.nl", info: { current: "eu", regions: [region, { id: 1 }] } },
      }),
    );
    const v = await new FileSettings(new NodeFs(), path).get();
    expect(v.generator.password).toEqual({ ...DEFAULT_GENERATOR_SETTINGS.password, upper: false });
    expect(v.generator.passphrase).toEqual({ ...DEFAULT_GENERATOR_SETTINGS.passphrase, words: 7 });
    expect(v.regions).toBeNull();

    await writeFile(path, JSON.stringify({ regions: { server: "https://vault.gekophetweb.nl", info: { current: "eu", regions: [region] } } }));
    expect((await new FileSettings(new NodeFs(), path).get()).regions).toEqual({
      server: "https://vault.gekophetweb.nl",
      info: { current: "eu", regions: [region] },
    });
    await writeFile(path, JSON.stringify({ regions: { server: "x", info: { current: 1, regions: [] } } }));
    expect((await new FileSettings(new NodeFs(), path).get()).regions).toBeNull();
  });

  it("returns copies: changing a result does not change the stored settings", async () => {
    const s = new FileSettings(new NodeFs(), path);
    const v = await s.get();
    v.generator.password.length = 99;
    v.biometric.enabled = true;
    expect(await s.get()).toEqual(DEFAULT_SETTINGS);
  });
});
