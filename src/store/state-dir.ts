import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type StateMigrationResult = {
  status: "migrated" | "already_new" | "conflict" | "none";
  stateDir: string;
  legacyDir: string;
  warning?: string;
};

function pathApi(platform: NodeJS.Platform): typeof path {
  return platform === "win32" ? path.win32 : path;
}

function resolveStateHome(
  env: NodeJS.ProcessEnv,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = pathApi(platform);
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg && p.isAbsolute(xdg)) {
    return xdg;
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData && p.isAbsolute(localAppData)) {
      return localAppData;
    }
    const effectiveHome = homeDir ?? (env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir());
    return p.join(effectiveHome, "AppData", "Local");
  }
  const effectiveHome = homeDir ?? (env.HOME?.trim() || os.homedir());
  return p.join(effectiveHome, ".local", "state");
}

/** `$XDG_STATE_HOME/supergravity` (fallback `~/.local/state/supergravity` or `%LOCALAPPDATA%\supergravity`). */
export function resolveStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return pathApi(platform).join(resolveStateHome(env, homeDir, platform), "supergravity");
}

/** `<stateDir>/quota-cache.json`: last successful quota snapshot. */
export function resolveQuotaCachePath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return pathApi(platform).join(resolveStateDir(env, homeDir, platform), "quota-cache.json");
}

/** `<stateDir>/stats.jsonl`: policy-safe local turn & token usage stats (append-only). */
export function resolveStatsPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return pathApi(platform).join(resolveStateDir(env, homeDir, platform), "stats.jsonl");
}

/** Pre-rename state directory: `<stateHome>/anti-friction`. */
export function resolveLegacyStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return pathApi(platform).join(resolveStateHome(env, homeDir, platform), "anti-friction");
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
