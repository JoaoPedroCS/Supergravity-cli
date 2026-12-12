// Run as `node --import tsx --import import-trace.mjs react-rollback.mjs` with NODE_ENV unset.
// Makes the production preload fail on `scheduler`, then loads React, the JSX runtime and Ink
// the normal way; import-trace.mjs prints the build of each module that ran. Prints the
// preload result and what NODE_ENV was afterwards.
import { createRequire } from "node:module";
import { preloadProductionReact } from "../../src/react-runtime.js";

const appRequire = createRequire(import.meta.url);
const inkRequire = createRequire(import.meta.resolve("ink"));
const schedulerFile = createRequire(inkRequire.resolve("react-reconciler")).resolve("scheduler");

const result = preloadProductionReact((file) => {
  if (file === schedulerFile) throw new Error("injected load failure");
  return appRequire(file);
});
process.stdout.write(
  `PRELOAD ${JSON.stringify({ result, nodeEnv: process.env.NODE_ENV ?? null })}\n`,
);
await import("react");
await import("react/jsx-runtime");
await import("ink");
