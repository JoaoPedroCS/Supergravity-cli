// Loaded with `node --import <this file>`: prints one line to stderr for each
// resolve of the UI or ACP SDK packages, so a test can check that a code path
// never loads them, without timing anything. On exit it also prints one
// `REACT_BUILD {...}` line naming the build (production, development or mixed)
// of each React package that actually ran.
import { createRequire, registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^(ink|react|@agentclientprotocol\/sdk)(\/|$)/.test(specifier)) {
      process.stderr.write(`IMPORT_TRACE ${specifier}\n`);
    }
    return nextResolve(specifier, context);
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
