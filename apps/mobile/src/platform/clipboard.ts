export const CLIPBOARD_CLEAR_MS = 30_000;

export type ClipboardDeps = {
  /** Writes `text`; `sensitive` marks it so Android hides it in the clipboard preview. */
  set(text: string, sensitive: boolean): Promise<void>;
  get(): Promise<string>;
  now: () => number;
};

/**
 * Puts text on the clipboard and takes a copied secret off again after 30 s, but only while the clipboard still
 * holds it (the user may have copied something else since). JS timers do not run reliably while the app is in the
 * background, and Android lets only the app in front read the clipboard: so the clear is also tried when the app
 * comes back (`onForeground`) and when the vault locks (`clearNow`). Only the last secret is remembered, in memory.
 */
export class ClipboardGuard {
  private ours: { text: string; at: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: ClipboardDeps) {}

  /** Copies `text`. A secret (password, 2FA code, hidden field) is marked sensitive and cleared after 30 s. */
  async copy(text: string, secret: boolean): Promise<void> {
    await this.deps.set(text, secret);
    // What we put there before is gone now (replaced by this copy).
    this.forget();
    if (!secret) return;
    this.ours = { text, at: this.deps.now() };
    this.arm(CLIPBOARD_CLEAR_MS);
  }

  /** The app came to the front: clears a secret whose 30 s ran out meanwhile, or starts the clock for what is left. */
  async onForeground(): Promise<void> {
    const ours = this.ours;
    if (!ours) return;
    const left = ours.at + CLIPBOARD_CLEAR_MS - this.deps.now();
    if (left <= 0) await this.clearIfOurs();
    else this.arm(left);
  }

  /** On lock and sign-out: clears the secret now, if it is still ours. */
  async clearNow(): Promise<void> {
    await this.clearIfOurs();
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.clearIfOurs().catch(() => undefined);
    }, ms);
  }

  private forget(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ours = null;
  }

  /**
   * An empty read is never proof that the clipboard is empty: on Android 10+ an app without focus reads nothing
   * (lock in the background, or AppState "active" before the window has focus). So an empty read keeps the secret
   * for the next `onForeground` or `clearNow`. We do not write "" blindly either: that could wipe something the
   * user copied that we are not allowed to see. Only a readable clipboard with other text drops it.
   */
  private async clearIfOurs(): Promise<void> {
    const ours = this.ours;
    if (!ours) return;
    let current: string;
    try {
      current = await this.deps.get();
    } catch {
      return; // Cannot read now (background): try again when the app is back.
    }
    if (this.ours !== ours) return; // Copied again while reading.
    if (current === "") return;
    this.forget();
    if (current === ours.text) await this.deps.set("", false);
  }
}
