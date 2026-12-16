import { createRequire, registerHooks } from "node:module";

const TRACED_PACKAGES = /^(ink|react|react-reconciler|scheduler|@agentclientprotocol\/sdk)(\/|$)/;
const TRACED_UI_MODULES = /\/(?:src|dist)\/(?:ui|mascot)\/|\/(?:src|dist)\/(?:react-runtime|cli)\.[cm]?[jt]s$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (TRACED_PACKAGES.test(specifier)) {
      process.stderr.write(`IMPORT_TRACE ${specifier}\n`);
    }
    const resolved = nextResolve(specifier, context);
    if (resolved.url && TRACED_UI_MODULES.test(resolved.url)) {
      process.stderr.write(`UI_MODULE_TRACE ${resolved.url}\n`);
    }
    return resolved;
  },
});

// Only `loaded === true` entries ran: Node's ESM loader also lists modules it merely linked.
const BUILD_FILE = /[\\/](react|react-reconciler|scheduler)[\\/]cjs[\\/]([\w.-]+)\.(production|development)(?:\.min)?\.js$/;
const BUILD_NAMES = {
  "react/react": "react",
  "react/react-jsx-runtime": "react/jsx-runtime",
  "react-reconciler/react-reconciler": "react-reconciler",
  "react-reconciler/react-reconciler-constants": "react-reconciler/constants",
  "scheduler/scheduler": "scheduler",
};

process.on("exit", () => {
  const cache = createRequire(import.meta.url).cache;
  const builds = {};
  for (const [file, mod] of Object.entries(cache)) {
    if (!mod?.loaded) continue;
    const match = BUILD_FILE.exec(file);
    if (!match) continue;
    const name = BUILD_NAMES[`${match[1]}/${match[2]}`];
    if (!name) continue;
    builds[name] = builds[name] === undefined || builds[name] === match[3] ? match[3] : "mixed";
  }
  if (Object.keys(builds).length > 0) {
    process.stderr.write(`REACT_BUILD ${JSON.stringify(builds)}\n`);
  }
});
