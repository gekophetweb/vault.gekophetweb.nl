// Metro for an app with its own install inside the pnpm monorepo. The repo root is watched so the linked
// workspace packages (@vault/core and friends) bundle, and their own dependencies come from the repo's
// node_modules. React, React Native and react-dom always come from this app's install: the repo root holds
// the web app's React, and two Reacts in one bundle break hooks.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const repoRoot = path.resolve(projectRoot, "../..");
const ownPackages = ["react", "react-native", "react-dom"];
const appOrigin = path.join(projectRoot, "package.json");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [repoRoot];
config.resolver.nodeModulesPaths = [path.join(projectRoot, "node_modules"), path.join(repoRoot, "node_modules")];

const isOwnPackage = (name) => ownPackages.some((p) => name === p || name.startsWith(`${p}/`));

// The workspace packages are TypeScript ESM: their relative imports say "./x.js" for the file x.ts.
const isRelativeJs = (name) => name.startsWith(".") && name.endsWith(".js");

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (isOwnPackage(moduleName)) {
    return context.resolveRequest({ ...context, originModulePath: appOrigin }, moduleName, platform);
  }
  if (isRelativeJs(moduleName)) {
    try {
      return context.resolveRequest(context, moduleName, platform);
    } catch {
      return context.resolveRequest(context, moduleName.slice(0, -3), platform);
    }
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
