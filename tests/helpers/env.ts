import { spawnSync } from "node:child_process";
import path from "node:path";

/** True on Linux and macOS, where POSIX signals, symlinks and PTYs exist. */
export const isPosix = process.platform !== "win32";

// setup.ts puts the Windows placeholder first on PATH before tests inject a spawn.
const searchPath = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1];
export const expectedAgyCommand = isPosix ? "agy" : path.join(searchPath?.split(";")[0] ?? "", "agy.exe");

const commandCache = new Map<string, boolean>();

/**
 * Whether `name` runs on this machine and exits 0 for `args`. Use it in `describe.runIf(...)` /
 * `it.runIf(...)` so a missing tool shows up as a skip in the report instead
 * of a silently weaker test.
 */
export function hasCommand(name: string, args: readonly string[] = ["--version"]): boolean {
  const cached = commandCache.get(name);
  if (cached !== undefined) return cached;
  const result = spawnSync(name, [...args], { stdio: "ignore", timeout: 5000 });
  // A command that runs but fails (e.g. `false`, or a stub that errors on
  // `--version`) is not usable, so require a clean exit.
  const ok = result.error === undefined && result.status === 0;
  commandCache.set(name, ok);
  return ok;
}

/**
 * Runs `fn` with `process.platform` reporting `platform`, then restores it,
 * even when `fn` throws or rejects. Lets Windows-only branches run on Linux.
 */
export function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  const restore = () => Object.defineProperty(process, "platform", original);
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore) as T;
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

/**
 * Environment for running `git` inside a temp directory. Stops git from
 * walking up into an enclosing repository when `TMPDIR` lives inside one.
 */
export function gitEnvFor(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)) };
}
