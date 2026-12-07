import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { addFlagSecure } = createRequire(import.meta.url)("../plugins/flag-secure-source.js") as {
  addFlagSecure: (source: string) => string;
};

const MAIN_ACTIVITY = `class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    SplashScreenManager.registerOnActivity(this)
    super.onCreate(null)
  }
}
`;

describe("addFlagSecure", () => {
  it("sets FLAG_SECURE in onCreate, before super.onCreate shows any content", () => {
    const out = addFlagSecure(MAIN_ACTIVITY);
    expect(out).toContain("FLAG_SECURE");
    expect(out.indexOf("FLAG_SECURE")).toBeLessThan(out.indexOf("super.onCreate(null)"));
    expect(out).toContain("android.view.WindowManager.LayoutParams.FLAG_SECURE");
  });

  it("handles super.onCreate(savedInstanceState) too", () => {
    expect(addFlagSecure(MAIN_ACTIVITY.replace("(null)", "(savedInstanceState)"))).toContain("FLAG_SECURE");
  });

  it("is idempotent", () => {
    const once = addFlagSecure(MAIN_ACTIVITY);
    expect(addFlagSecure(once)).toBe(once);
  });

  it("fails loudly when the activity has no onCreate to hook", () => {
    expect(() => addFlagSecure("class MainActivity {}")).toThrow(/super\.onCreate/);
  });
});
