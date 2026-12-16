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
