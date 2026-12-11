import { createRequire } from "node:module";

/**
 * - `production`: React, the JSX runtime, Ink's reconciler, its constants and the scheduler all
 *   ran as production builds.
 * - `skipped`: `NODE_ENV` is set (to anything, `""` included), so React applies its own rule.
 * - `already-loaded`: one of those modules already ran; nothing was loaded, to avoid a mixed build.
 * - `failed`: nothing could be resolved, or a load threw and every module first loaded in the
 *   window was dropped from the cache again. The build that loads afterwards may be development.
 */
export type ReactPreload = "production" | "skipped" | "already-loaded" | "failed";

/**
 * React, its reconciler and the scheduler pick `cjs/*.production.js` or `*.development.js` once,
 * when they load, from `process.env.NODE_ENV`. Load them as production builds while
 * `NODE_ENV` is set, and unset it again before anything else can run: every child process
 * (agy, git, clipboard tools) must see exactly the environment the user gave sgy.
 *
 * Everything between setting and deleting `NODE_ENV` is synchronous, so no timer, signal
 * handler or spawn can observe it. `load` is a test seam.
 */
export function preloadProductionReact(
  load?: (file: string) => unknown,
): ReactPreload {
  const env = process.env;
  // Any value, even "", is the user's choice; React then applies its own rule.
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
    return "failed"; // nothing was loaded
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
    // Roll back so the later imports load one consistent (development) build.
    for (const key of Object.keys(cache)) if (!before.has(key)) delete cache[key];
    return "failed";
  } finally {
    delete env.NODE_ENV;
  }
}
