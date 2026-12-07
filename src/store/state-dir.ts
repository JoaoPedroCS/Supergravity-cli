import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type StateMigrationResult = {
  status: "migrated" | "already_new" | "conflict" | "none";
  stateDir: string;
  legacyDir: string;
  warning?: string;
};

function resolveStateHome(env: NodeJS.ProcessEnv, homeDir?: string): string {
  const effectiveHome = homeDir ?? (env.HOME?.trim() || os.homedir());
  const xdg = env.XDG_STATE_HOME?.trim();
  return xdg && path.isAbsolute(xdg)
    ? xdg
    : path.join(effectiveHome, ".local", "state");
}

/** `$XDG_STATE_HOME/supergravity` (fallback `~/.local/state/supergravity`). */
export function resolveStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateHome(env, homeDir), "supergravity");
}

/** `<stateDir>/quota-cache.json`: last successful quota snapshot. */
export function resolveQuotaCachePath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "quota-cache.json");
}

/** `<stateDir>/stats.jsonl`: policy-safe local turn & token usage stats (append-only). */
export function resolveStatsPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "stats.jsonl");
}

/** `<stateDir>/stats.json`: pre-jsonl stats file, imported once and never modified. */
export function resolveLegacyStatsPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "stats.json");
}

/** Pre-rename state directory: `<stateHome>/anti-friction`. */
export function resolveLegacyStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateHome(env, homeDir), "anti-friction");
}

/**
 * Rename the legacy `anti-friction` state directory to `supergravity` when only
 * the legacy one exists. When both exist, neither is touched.
 */
export function migrateLegacyStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): StateMigrationResult {
  const stateDir = resolveStateDir(env, homeDir);
  const legacyDir = resolveLegacyStateDir(env, homeDir);
  const hasLegacy = fs.existsSync(legacyDir);
  const hasNew = fs.existsSync(stateDir);

  if (hasLegacy && hasNew) {
    return {
      status: "conflict",
      stateDir,
      legacyDir,
      warning:
        "Both legacy anti-friction and supergravity state directories exist; using supergravity and leaving anti-friction untouched.",
    };
  }
  if (hasLegacy) {
    fs.renameSync(legacyDir, stateDir);
    return { status: "migrated", stateDir, legacyDir };
  }
  return { status: hasNew ? "already_new" : "none", stateDir, legacyDir };
}
