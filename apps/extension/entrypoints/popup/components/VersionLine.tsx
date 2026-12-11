declare const __APP_VERSION__: string;

/** The extension's version (from package.json, set at build time); "dev" when not built by WXT. */
export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

/** "Version x.y.z", small and quiet, for the bottom of the sign-in, unlock and settings screens. */
export function VersionLine() {
  return <p className="version">{`Version ${APP_VERSION}`}</p>;
}
