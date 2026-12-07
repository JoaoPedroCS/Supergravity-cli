import fs from "node:fs";
import path from "node:path";
import { parseAutoCompactOverride } from "./auto-compact.js";
import { resolveStateDir } from "./state-dir.js";
import { writeFileAtomic } from "./atomic-file.js";
import { isRecord } from "../util/guards.js";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";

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

const bool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

/** One entry per config key: its default (if any) and a parser returning `undefined` for invalid input. */
const FIELDS = {
  quotaEnabled: { default: true, parse: bool },
  stickyHeader: { default: true, parse: bool },
  defaultEffort: { parse: (v: unknown) => (isValidEffortLevel(v) ? v : undefined) },
  autoCompactOverride: { parse: (v: unknown) => parseAutoCompactOverride(v)?.normalized },
} as const;

type FieldKey = keyof typeof FIELDS;
const FIELD_KEYS = Object.keys(FIELDS) as FieldKey[];

function parseField(key: FieldKey, value: unknown): unknown {
  return FIELDS[key].parse(value);
}

function normalizeLocalConfig(raw: Record<string, unknown>): LocalConfig {
  const out: Record<string, unknown> = {};
  for (const key of FIELD_KEYS) {
    const field = FIELDS[key];
    const value =
      parseField(key, raw[key]) ?? ("default" in field ? field.default : undefined);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as unknown as LocalConfig;
}

const readRawConfig = (filePath: string): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** `<stateHome>/supergravity/config.json`. */
export function resolveConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "config.json");
}

/** Load `config.json`; missing or malformed content yields defaults. */
export function loadLocalConfig(filePath: string = resolveConfigPath()): LocalConfig {
  return normalizeLocalConfig(readRawConfig(filePath));
}

/** Persist atomically (temp file + rename) with `0o700` dir and `0o600` file. */
export function saveLocalConfig(
  config: LocalConfig,
  filePath: string = resolveConfigPath(),
): void {
  writeFileAtomic(filePath, `${JSON.stringify(config, null, 2)}\n`);
}

type LocalConfigPatch = { [K in FieldKey]?: LocalConfig[K] | undefined };

export function createLocalConfigStore(
  filePath: string = resolveConfigPath(),
): LocalConfigStore {
  let current = loadLocalConfig(filePath);
  /** `undefined` deletes a key; an invalid value keeps the previous one. */
  const update = (patch: LocalConfigPatch): LocalConfig => {
    const merged = readRawConfig(filePath);
    for (const key of FIELD_KEYS) {
      if (!(key in patch)) {
        continue;
      }
      const value = patch[key];
      if (value === undefined) {
        delete merged[key];
      } else if (parseField(key, value) !== undefined) {
        merged[key] = value;
      }
    }
    current = normalizeLocalConfig(merged);
    saveLocalConfig(current, filePath);
    return current;
  };
  return {
    get: () => current,
    setQuotaEnabled: (quotaEnabled) => update({ quotaEnabled }),
    setDefaultEffort: (defaultEffort) => update({ defaultEffort }),
    setStickyHeader: (stickyHeader) => update({ stickyHeader }),
    setAutoCompactOverride: (autoCompactOverride) => update({ autoCompactOverride }),
  };
}
