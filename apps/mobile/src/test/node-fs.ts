import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Fs } from "../platform/fs";

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Fs over node:fs (tests only). Arrow properties, so `{ ...fs, move }` keeps every method. */
export class NodeFs implements Fs {
  readText = async (path: string): Promise<string | null> => {
    try {
      return await readFile(path, "utf8");
    } catch (e) {
      if (isMissing(e)) return null;
      throw e;
    }
  };

  writeText = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, "utf8");
  };

  move = async (from: string, to: string): Promise<void> => {
    await rename(from, to);
  };

  remove = async (path: string): Promise<void> => {
    await rm(path, { recursive: true, force: true });
  };

  list = async (dir: string): Promise<string[]> => {
    try {
      return await readdir(dir);
    } catch (e) {
      if (isMissing(e)) return [];
      throw e;
    }
  };
}
