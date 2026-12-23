// Android 7 to 10 (StrandHogg): an app that names our package as its task affinity could put its own screen, a fake
// unlock screen, in the vault's task. Without an affinity of ours there is nothing to name. Set on the application,
// so it also holds for the activities libraries bring (security review 2026-12-23, third round).

/** The Android manifest (as xml2js reads it) with an empty task affinity for every activity of the app. */
function ownTask(manifest) {
  const app = manifest.manifest?.application?.[0];
  if (!app) throw new Error("with-own-task: no <application> found in the Android manifest");
  app.$ = { ...app.$, "android:taskAffinity": "" };
  return manifest;
}

module.exports = { ownTask };
