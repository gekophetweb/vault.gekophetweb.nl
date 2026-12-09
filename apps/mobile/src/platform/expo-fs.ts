import { Directory, File, Paths } from "expo-file-system";
import type { Fs } from "./fs";

/** Fs over expo-file-system (Expo SDK 58 object API). Not unit-tested under Vitest: kept thin. */
export class ExpoFs implements Fs {
  /** `file://` URI of the app's private document directory, no trailing slash. */
  readonly documentRoot: string = Paths.document.uri.replace(/\/+$/, "");

  async readText(path: string): Promise<string | null> {
    const file = new File(path);
    return file.exists ? await file.text() : null;
  }

  async writeText(path: string, text: string): Promise<void> {
    const file = new File(path);
    file.parentDirectory.create({ intermediates: true, idempotent: true });
    file.create({ intermediates: true, overwrite: true });
    await file.write(text);
  }

  async move(from: string, to: string): Promise<void> {
    await new File(from).move(new File(to), { overwrite: true });
  }

  async remove(path: string): Promise<void> {
    const file = new File(path);
    if (file.exists) return file.delete();
    const dir = new Directory(path);
    if (dir.exists) dir.delete();
  }

  async list(dir: string): Promise<string[]> {
    const d = new Directory(dir);
    return d.exists ? d.list().map((e) => e.name) : [];
  }
}
