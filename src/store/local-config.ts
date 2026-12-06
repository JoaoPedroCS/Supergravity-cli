import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./state-dir.js";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export const VALID_EFFORT_LEVELS: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const VALID_EFFORT_SET: ReadonlySet<string> = new Set(VALID_EFFORT_LEVELS);

/** Return true when `value` is one of the supported discrete effort levels. */
export function isValidEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && VALID_EFFORT_SET.has(value);
}

export interface LocalConfig {
  quotaEnabled: boolean;
  defaultEffort?: EffortLevel;
}

export interface LocalConfigStore {
  get(): LocalConfig;
  setQuotaEnabled(enabled: boolean): LocalConfig;
  setDefaultEffort(effort: EffortLevel | undefined): LocalConfig;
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
    const record = parsed as Record<string, unknown>;
    if (typeof record.quotaEnabled === "boolean") {
      config.quotaEnabled = record.quotaEnabled;
    }
    if (isValidEffortLevel(record.defaultEffort)) {
      config.defaultEffort = record.defaultEffort;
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
  const serialized: LocalConfig = {
    quotaEnabled: config.quotaEnabled,
    ...(isValidEffortLevel(config.defaultEffort)
      ? { defaultEffort: config.defaultEffort }
      : {}),
  };
  const payload = `${JSON.stringify(serialized, null, 2)}\n`;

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
  const update = (buildNext: (latest: LocalConfig) => LocalConfig): LocalConfig => {
    const next = buildNext(loadLocalConfig(filePath));
    saveLocalConfig(next, filePath);
    current = next;
    return current;
  };
  return {
    get: () => current,
    setQuotaEnabled(enabled: boolean): LocalConfig {
      return update((latest) => ({
        quotaEnabled: enabled,
        ...(latest.defaultEffort ? { defaultEffort: latest.defaultEffort } : {}),
      }));
    },
    setDefaultEffort(effort: EffortLevel | undefined): LocalConfig {
      return update((latest) => {
        if (effort === undefined) {
          return { quotaEnabled: latest.quotaEnabled };
        }
        if (!isValidEffortLevel(effort)) {
          return latest;
        }
        return { quotaEnabled: latest.quotaEnabled, defaultEffort: effort };
      });
    },
  };
}
