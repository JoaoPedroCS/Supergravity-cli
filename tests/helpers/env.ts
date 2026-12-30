import { spawnSync } from "node:child_process";
import path from "node:path";

export const isPosix = process.platform !== "win32";

// setup.ts puts the Windows placeholder first on PATH before tests inject a spawn.
const searchPath = Object.entries(process.env).find(([key]) => key.toLowerCase() === "path")?.[1];
export const expectedAgyCommand = isPosix ? "agy" : path.join(searchPath?.split(";")[0] ?? "", "agy.exe");

const commandCache = new Map<string, boolean>();

export function hasCommand(name: string, args: readonly string[] = ["--version"]): boolean {
  const cached = commandCache.get(name);
  if (cached !== undefined) return cached;
  const result = spawnSync(name, [...args], { stdio: "ignore", timeout: 5000 });
  const ok = result.error === undefined && result.status === 0;
  commandCache.set(name, ok);
  return ok;
}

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

export function gitEnvFor(dir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(dir)) };
}

export function armProcessKillDeadline(
  child: { exitCode: number | null; signalCode: NodeJS.Signals | null; kill: (signal?: NodeJS.Signals) => boolean },
  options: { timeoutMs: number; signal?: NodeJS.Signals; graceKillMs?: number; onTimeout?: () => void },
): () => void {
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    try {
      child.kill(options.signal ?? "SIGTERM");
    } catch {}
    if (options.graceKillMs !== undefined) {
      graceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, options.graceKillMs);
      graceTimer.unref?.();
    }
    options.onTimeout?.();
  }, options.timeoutMs);
  timer.unref?.();
  return () => {
    clearTimeout(timer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
  };
}
