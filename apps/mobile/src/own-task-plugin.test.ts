import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const { ownTask } = createRequire(import.meta.url)("../plugins/own-task-source.js") as {
  ownTask: (manifest: object) => { manifest: { application: { $: Record<string, string> }[] } };
};

describe("ownTask", () => {
  // Android 7 to 10: an app that names our package as its task affinity could show its own screen in our task.
  it("gives every screen of the app an empty task affinity", () => {
    const out = ownTask({ manifest: { application: [{ $: { "android:name": ".MainApplication" }, activity: [{ $: { "android:name": ".MainActivity", "android:launchMode": "singleTask" } }] }] } });
    expect(out.manifest.application[0]!.$).toEqual({ "android:name": ".MainApplication", "android:taskAffinity": "" });
  });

  it("fails the build when there is no application to set it on", () => {
    expect(() => ownTask({ manifest: {} })).toThrow(/with-own-task/);
  });
});
