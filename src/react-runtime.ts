import { createRequire } from "node:module";

export type ReactPreload = "production" | "skipped" | "already-loaded" | "failed";

export function preloadProductionReact(load?: (file: string) => unknown): ReactPreload {
  const env = process.env;
  if (env.NODE_ENV !== undefined) return "skipped";
  const appRequire = createRequire(import.meta.url);
  const loadFile = load ?? ((file: string) => appRequire(file));
  let files: string[];
  try {
    const inkRequire = createRequire(import.meta.resolve("ink"));
    const reconcilerFile = inkRequire.resolve("react-reconciler");
    const reconcilerRequire = createRequire(reconcilerFile);
    files = [
      appRequire.resolve("react"),
      appRequire.resolve("react/jsx-runtime"),
      inkRequire.resolve("react"),
      reconcilerFile,
      inkRequire.resolve("react-reconciler/constants.js"),
      reconcilerRequire.resolve("react"),
      reconcilerRequire.resolve("scheduler"), // required lazily inside createReconciler()
    ];
  } catch {
    return "failed";
  }
  const cache = appRequire.cache;
  const unique = [...new Set(files)];
  // `loaded === false` entries are placeholders from Node's ESM linker and have not run yet.
  if (unique.some((file) => cache[file]?.loaded)) return "already-loaded";
  const before = new Set(Object.keys(cache));
  env.NODE_ENV = "production";
  try {
    for (const file of unique) loadFile(file);
    return "production";
  } catch {
    for (const key of Object.keys(cache)) if (!before.has(key)) delete cache[key];
    return "failed";
  } finally {
    delete env.NODE_ENV;
  }
}
