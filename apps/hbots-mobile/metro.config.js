const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

/** @type {import("expo/metro-config").MetroConfig} */
const config = getDefaultConfig(__dirname);
const workspaceRoot = path.resolve(__dirname, "../..");

// inlineRequires on. Expo's experimentalImportSupport must go off with it: left on, the bundle
// cannot resolve @t3tools/source-control-definitions/registry (exports hold only "import").
// A bare import "x" is not inlined, so the start mark, polyfills and expo still run first.
const expoTransformOptions = config.transformer.getTransformOptions;
config.transformer.getTransformOptions = async (...args) => {
  const options = await expoTransformOptions(...args);
  return {
    ...options,
    transform: { ...options.transform, experimentalImportSupport: false, inlineRequires: true },
  };
};

config.watchFolders = [...new Set([...(config.watchFolders ?? []), workspaceRoot])];
config.resolver.nodeModulesPaths = [
  path.join(__dirname, "node_modules"),
  path.join(workspaceRoot, "node_modules"),
];

// The phone pins react 19.2.3 but personal-client tests against catalog react 19.3.0,
// so packages holding React context would load a second copy and split atom state.
// gt-i18n: take client-runtime's pnpm copy so the bundle carries GT only once.
const SINGLETONS = {
  "@effect/atom-react": __dirname,
  scheduler: path.dirname(require.resolve("react-native/package.json")),
  "gt-i18n": path.join(workspaceRoot, "packages", "client-runtime"),
};

const singletonFor = (moduleName) =>
  Object.keys(SINGLETONS).find((name) => moduleName === name || moduleName.startsWith(`${name}/`));

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const singleton = singletonFor(moduleName);
  const next =
    singleton === undefined
      ? context
      : { ...context, originModulePath: path.join(SINGLETONS[singleton], "package.json") };
  return context.resolveRequest(next, moduleName, platform);
};

module.exports = config;
