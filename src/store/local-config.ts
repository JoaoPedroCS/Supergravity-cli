import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./state-dir.js";

export interface LocalConfig {
  quotaEnabled: boolean;
}

export interface LocalConfigStore {
  get(): LocalConfig;
  setQuotaEnabled(enabled: boolean): LocalConfig;
}

/** `<stateHome>/supergravity/config.json`. */
export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "config.json");
}

/** Load `config.json`; missing or malformed content yields defaults. */
export function loadLocalConfig(filePath: string = resolveConfigPath()): LocalConfig {
  const config: LocalConfig = { quotaEnabled: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return config;
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const value = (parsed as Record<string, unknown>).quotaEnabled;
    if (typeof value === "boolean") {
      config.quotaEnabled = value;
    }
  }
  return config;
}

/** Persist atomically (temp file + rename) with `0o700` dir and `0o600` file. */
export function saveLocalConfig(
  config: LocalConfig,
  filePath: string = resolveConfigPath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpName = `.config.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const payload = `${JSON.stringify({ quotaEnabled: config.quotaEnabled }, null, 2)}\n`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    fs.writeSync(fd, payload, null, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors if temp file was never created or already moved.
    }
    throw error;
  }
}

export function createLocalConfigStore(
  filePath: string = resolveConfigPath(),
): LocalConfigStore {
  let current = loadLocalConfig(filePath);
  return {
    get: () => current,
    setQuotaEnabled(enabled: boolean): LocalConfig {
      const next = { ...current, quotaEnabled: enabled };
      saveLocalConfig(next, filePath);
      current = next;
      return current;
    },
  };
}
