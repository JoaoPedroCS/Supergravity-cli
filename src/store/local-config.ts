import fs from "node:fs";
import path from "node:path";
import { parseAutoCompactOverride } from "./auto-compact.js";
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
  stickyHeader: boolean;
  defaultEffort?: EffortLevel;
  autoCompactOverride?: string;
}

export interface LocalConfigStore {
  get(): LocalConfig;
  setQuotaEnabled(enabled: boolean): LocalConfig;
  setDefaultEffort(effort: EffortLevel | undefined): LocalConfig;
  setStickyHeader(sticky: boolean): LocalConfig;
  setAutoCompactOverride(override: string | undefined): LocalConfig;
}

function normalizeLocalConfig(raw: Record<string, unknown> | LocalConfig): LocalConfig {
  const quotaEnabled = typeof raw.quotaEnabled === "boolean" ? raw.quotaEnabled : true;
  const stickyHeader = typeof raw.stickyHeader === "boolean" ? raw.stickyHeader : true;
  const parsedOverride = parseAutoCompactOverride(raw.autoCompactOverride);
  return {
    quotaEnabled,
    stickyHeader,
    ...(isValidEffortLevel(raw.defaultEffort) ? { defaultEffort: raw.defaultEffort } : {}),
    ...(parsedOverride ? { autoCompactOverride: parsedOverride.normalized } : {}),
  };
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return { quotaEnabled: true, stickyHeader: true };
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return normalizeLocalConfig(parsed as Record<string, unknown>);
  }
  return { quotaEnabled: true, stickyHeader: true };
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
  const serialized = normalizeLocalConfig(config);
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
    const next = normalizeLocalConfig(buildNext(loadLocalConfig(filePath)));
    saveLocalConfig(next, filePath);
    current = next;
    return current;
  };
  return {
    get: () => current,
    setQuotaEnabled(enabled: boolean): LocalConfig {
      return update((latest) => ({ ...latest, quotaEnabled: enabled }));
    },
    setDefaultEffort(effort: EffortLevel | undefined): LocalConfig {
      return update((latest) => {
        if (effort === undefined) {
          const { defaultEffort: _omitted, ...rest } = latest;
          return rest;
        }
        if (!isValidEffortLevel(effort)) {
          return latest;
        }
        return { ...latest, defaultEffort: effort };
      });
    },
    setStickyHeader(sticky: boolean): LocalConfig {
      return update((latest) => ({ ...latest, stickyHeader: sticky }));
    },
    setAutoCompactOverride(override: string | undefined): LocalConfig {
      return update((latest) => {
        if (override === undefined) {
          const { autoCompactOverride: _omitted, ...rest } = latest;
          return rest;
        }
        const parsed = parseAutoCompactOverride(override);
        if (!parsed) {
          return latest;
        }
        return { ...latest, autoCompactOverride: parsed.normalized };
      });
    },
  };
}
