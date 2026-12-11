// Loaded with `node --import <this file>`: prints one line to stderr for each
// resolve of the UI or ACP SDK packages, so a test can check that a code path
// never loads them, without timing anything.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^(ink|react|@agentclientprotocol\/sdk)(\/|$)/.test(specifier)) {
      process.stderr.write(`IMPORT_TRACE ${specifier}\n`);
    }
    return nextResolve(specifier, context);
  },
});
