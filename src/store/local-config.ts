import path from "node:path";
import { parseAutoCompactOverride } from "./auto-compact.js";
import { resolveStateDir } from "./state-dir.js";
import { readJsonRecord, writeJsonAtomic } from "./atomic-file.js";
import { nonEmptyString } from "../util/guards.js";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";

export type FileIconMode = "nerd" | "unicode" | "off";
export type ChatDetail = "focused" | "detailed";
export type HeaderSize = "full" | "small";

export interface LocalConfig {
  quotaEnabled: boolean;
  stickyHeader: boolean;
  headerSize: HeaderSize;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  defaultMode: string;
  autoCompactOverride?: string;
}

const bool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const oneOf =
  <T extends string>(allowed: readonly T[]) =>
  (value: unknown): T | undefined =>
    allowed.find((a) => a === value);

/** One entry per config key: its default (if any) and a parser returning `undefined` for invalid input. */
const FIELDS = {
  quotaEnabled: { default: true, parse: bool },
  stickyHeader: { default: true, parse: bool },
  headerSize: {
    default: "full" as HeaderSize,
    parse: oneOf<HeaderSize>(["full", "small"]),
  },
  fileIcons: {
    default: "unicode" as FileIconMode,
    parse: oneOf<FileIconMode>(["nerd", "unicode", "off"]),
  },
  chatDetail: {
    default: "detailed" as ChatDetail,
    parse: oneOf<ChatDetail>(["focused", "detailed"]),
  },
  defaultModel: { parse: nonEmptyString },
  defaultMode: { default: "auto", parse: nonEmptyString },
  defaultEffort: { parse: (v: unknown) => (isValidEffortLevel(v) ? v : undefined) },
  autoCompactOverride: { parse: (v: unknown) => parseAutoCompactOverride(v)?.normalized },
} as const;

type FieldKey = keyof typeof FIELDS;
const FIELD_KEYS = Object.keys(FIELDS) as FieldKey[];

export type LocalConfigPatch = { [K in FieldKey]?: LocalConfig[K] | undefined };

export interface LocalConfigStore {
  get(): LocalConfig;
  update(patch: LocalConfigPatch): LocalConfig;
  setQuotaEnabled(enabled: boolean): LocalConfig;
  setDefaultModel(modelId: string | undefined): LocalConfig;
  setDefaultEffort(effort: EffortLevel | undefined): LocalConfig;
  setDefaultMode(modeId: string): LocalConfig;
  setStickyHeader(sticky: boolean): LocalConfig;
  setHeaderSize(size: HeaderSize): LocalConfig;
  setFileIcons(mode: FileIconMode): LocalConfig;
  setChatDetail(detail: ChatDetail): LocalConfig;
  setAutoCompactOverride(override: string | undefined): LocalConfig;
}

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

function applyConfigPatch(base: LocalConfig, patch: LocalConfigPatch): LocalConfig {
  const out: Record<string, unknown> = { ...base };
  for (const key of FIELD_KEYS) {
    if (!(key in patch)) {
      continue;
    }
    const value = patch[key];
    if (value === undefined) {
      const field = FIELDS[key];
      if ("default" in field) {
        out[key] = field.default;
      } else {
        delete out[key];
      }
      continue;
    }
    const parsed = parseField(key, value);
    if (parsed !== undefined) {
      out[key] = parsed;
    }
  }
  return out as unknown as LocalConfig;
}

function configsEqual(a: LocalConfig, b: LocalConfig): boolean {
  for (const key of FIELD_KEYS) {
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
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
  return normalizeLocalConfig(readJsonRecord(filePath));
}

/** Persist atomically (temp file + rename) with `0o700` dir and `0o600` file. */
export function saveLocalConfig(
  config: LocalConfig,
  filePath: string = resolveConfigPath(),
): void {
  writeJsonAtomic(filePath, config);
}

function buildConfigStore(
  readLatest: () => LocalConfig,
  commit: (next: LocalConfig) => void,
  initial: LocalConfig,
): LocalConfigStore {
  let current = initial;

  /** `undefined` deletes an optional key; an invalid value keeps the previous one. */
  const update = (patch: LocalConfigPatch): LocalConfig => {
    const baseline = readLatest();
    const next = applyConfigPatch(baseline, patch);
    if (configsEqual(current, next) && configsEqual(baseline, next)) {
      return current;
    }
    if (!configsEqual(baseline, next)) {
      commit(next);
    }
    current = next;
    return current;
  };

  return {
    get: () => current,
    update,
    setQuotaEnabled: (quotaEnabled) => update({ quotaEnabled }),
    setDefaultModel: (defaultModel) => update({ defaultModel }),
    setDefaultEffort: (defaultEffort) => update({ defaultEffort }),
    setDefaultMode: (defaultMode) => update({ defaultMode }),
    setStickyHeader: (stickyHeader) => update({ stickyHeader }),
    setHeaderSize: (headerSize) => update({ headerSize }),
    setFileIcons: (fileIcons) => update({ fileIcons }),
    setChatDetail: (chatDetail) => update({ chatDetail }),
    setAutoCompactOverride: (autoCompactOverride) => update({ autoCompactOverride }),
  };
}

/** Create an in-memory config store for tests or isolated sessions. */
export function createInMemoryConfigStore(
  initial: LocalConfigPatch = {},
): LocalConfigStore {
  let stored = applyConfigPatch(normalizeLocalConfig({}), initial);
  return buildConfigStore(
    () => stored,
    (next) => {
      stored = next;
    },
    stored,
  );
}

export function createLocalConfigStore(
  filePath: string = resolveConfigPath(),
): LocalConfigStore {
  return buildConfigStore(
    () => loadLocalConfig(filePath),
    (next) => saveLocalConfig(next, filePath),
    loadLocalConfig(filePath),
  );
}
