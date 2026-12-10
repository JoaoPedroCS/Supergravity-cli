import path from "node:path";
import { parseAutoCompactOverride } from "./auto-compact.js";
import { resolveStateDir } from "./state-dir.js";
import { readJsonRecord, writeJsonAtomic } from "./atomic-file.js";
import { nonEmptyString } from "../util/guards.js";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";

export type FileIconMode = "nerd" | "unicode" | "off";
export type ChatDetail = "minimal" | "balanced" | "detailed";
export type HeaderSize = "full" | "small";

export const CHAT_DETAIL_CYCLE: readonly ChatDetail[] = [
  "detailed",
  "balanced",
  "minimal",
];

function parseChatDetail(value: unknown): ChatDetail | undefined {
  if (value === "focused") return "minimal";
  if (value === "minimal" || value === "balanced" || value === "detailed") {
    return value;
  }
  return undefined;
}

export interface LocalConfig {
  quotaEnabled: boolean;
  notifications?: boolean;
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
  notifications: { parse: bool },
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
    parse: parseChatDetail,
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
  setNotifications?(enabled: boolean): LocalConfig;
  setDefaultModel(modelId: string | undefined): LocalConfig;
  setDefaultEffort(effort: EffortLevel | undefined): LocalConfig;
  setDefaultMode(modeId: string): LocalConfig;
  setStickyHeader(sticky: boolean): LocalConfig;
  setHeaderSize(size: HeaderSize): LocalConfig;
  setFileIcons(mode: FileIconMode): LocalConfig;
  setChatDetail(detail: ChatDetail): LocalConfig;
  setAutoCompactOverride(override: string | undefined): LocalConfig;
}

function normalizeLocalConfig(raw: Record<string, unknown>): LocalConfig {
  const notifications = FIELDS.notifications.parse(raw.notifications);
  const defaultModel = FIELDS.defaultModel.parse(raw.defaultModel);
  const defaultEffort = FIELDS.defaultEffort.parse(raw.defaultEffort);
  const autoCompactOverride = FIELDS.autoCompactOverride.parse(raw.autoCompactOverride);
  return {
    quotaEnabled: FIELDS.quotaEnabled.parse(raw.quotaEnabled) ?? FIELDS.quotaEnabled.default,
    stickyHeader: FIELDS.stickyHeader.parse(raw.stickyHeader) ?? FIELDS.stickyHeader.default,
    headerSize: FIELDS.headerSize.parse(raw.headerSize) ?? FIELDS.headerSize.default,
    fileIcons: FIELDS.fileIcons.parse(raw.fileIcons) ?? FIELDS.fileIcons.default,
    chatDetail: FIELDS.chatDetail.parse(raw.chatDetail) ?? FIELDS.chatDetail.default,
    defaultMode: FIELDS.defaultMode.parse(raw.defaultMode) ?? FIELDS.defaultMode.default,
    ...(notifications !== undefined ? { notifications } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(autoCompactOverride !== undefined ? { autoCompactOverride } : {}),
  };
}

function resolveRequiredField<K extends "quotaEnabled" | "stickyHeader" | "headerSize" | "fileIcons" | "chatDetail" | "defaultMode">(
  key: K,
  base: LocalConfig,
  patch: LocalConfigPatch,
): LocalConfig[K] {
  if (!(key in patch)) {
    return base[key];
  }
  const value = patch[key];
  if (value === undefined) {
    return FIELDS[key].default as LocalConfig[K];
  }
  return (FIELDS[key].parse(value) as LocalConfig[K] | undefined) ?? base[key];
}

function resolveOptionalField<K extends "notifications" | "defaultModel" | "defaultEffort" | "autoCompactOverride">(
  key: K,
  base: LocalConfig,
  patch: LocalConfigPatch,
): LocalConfig[K] | undefined {
  if (!(key in patch)) {
    return base[key];
  }
  const value = patch[key];
  if (value === undefined) {
    return undefined;
  }
  return (FIELDS[key].parse(value) as LocalConfig[K] | undefined) ?? base[key];
}

function applyConfigPatch(base: LocalConfig, patch: LocalConfigPatch): LocalConfig {
  const notifications = resolveOptionalField("notifications", base, patch);
  const defaultModel = resolveOptionalField("defaultModel", base, patch);
  const defaultEffort = resolveOptionalField("defaultEffort", base, patch);
  const autoCompactOverride = resolveOptionalField("autoCompactOverride", base, patch);
  return {
    quotaEnabled: resolveRequiredField("quotaEnabled", base, patch),
    stickyHeader: resolveRequiredField("stickyHeader", base, patch),
    headerSize: resolveRequiredField("headerSize", base, patch),
    fileIcons: resolveRequiredField("fileIcons", base, patch),
    chatDetail: resolveRequiredField("chatDetail", base, patch),
    defaultMode: resolveRequiredField("defaultMode", base, patch),
    ...(notifications !== undefined ? { notifications } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(autoCompactOverride !== undefined ? { autoCompactOverride } : {}),
  };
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
    setNotifications: (notifications) => update({ notifications }),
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
