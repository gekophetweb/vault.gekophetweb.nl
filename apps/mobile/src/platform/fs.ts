/** The few file operations the offline cache needs. Paths are plain strings joined with "/". */
export interface Fs {
  /** The file's text, or null when it does not exist. */
  readText(path: string): Promise<string | null>;
  /** Writes the file, creating missing parent directories and replacing an existing file. */
  writeText(path: string, text: string): Promise<void>;
  /** Moves a file, replacing `to`. */
  move(from: string, to: string): Promise<void>;
  /** Removes a file or a directory (recursively); no error when it does not exist. */
  remove(path: string): Promise<void>;
  /** The names (not paths) in a directory; [] when it does not exist. */
  list(dir: string): Promise<string[]>;
}
