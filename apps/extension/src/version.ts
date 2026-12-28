declare const __APP_VERSION__: string;

/** The extension's version (from package.json, set at build time); "dev" when not built by WXT. */
export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
