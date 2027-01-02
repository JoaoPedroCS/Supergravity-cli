import fs from "node:fs";
import path from "node:path";
import { parseAutoCompactOverride } from "./auto-compact.js";
import { resolveStateDir } from "./state-dir.js";
import { readJsonRecord, writeJsonAtomic } from "./atomic-file.js";
import { isRecord, nonEmptyString } from "../util/guards.js";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";

export interface PlannerCacheKeepaliveConfig {
  enabled: boolean;
  onlyWhileBuildersActive: boolean;
  intervalSeconds: number;
  maxPings: number;
  minContextTokens: number;
}

export interface OrchestratorRoleConfig {
  model?: string;
  effort?: EffortLevel;
}

export interface OrchestratorConfig {
  enabled: boolean;
  planner: OrchestratorRoleConfig;
  builder: OrchestratorRoleConfig;
  maxParallel: number;
  maxConsecutiveBuilderFailures: number;
  builderIdleTtlSeconds: number;
  maxBuilderTurnsBeforeRecycle: number;
  plannerCacheKeepalive: PlannerCacheKeepaliveConfig;
}

export type OrchestratorRolePatch = {
  model?: string | undefined;
  effort?: EffortLevel | undefined;
};

export type OrchestratorConfigPatch = {
  enabled?: boolean;
  planner?: OrchestratorRolePatch;
  builder?: OrchestratorRolePatch;
  maxParallel?: number;
  maxConsecutiveBuilderFailures?: number;
  builderIdleTtlSeconds?: number;
  maxBuilderTurnsBeforeRecycle?: number;
  plannerCacheKeepalive?: Partial<PlannerCacheKeepaliveConfig>;
};

export const DEFAULT_ORCHESTRATOR_CONFIG: OrchestratorConfig = {
  enabled: false,
  planner: {},
  builder: {},
  maxParallel: 3,
  maxConsecutiveBuilderFailures: 2,
  builderIdleTtlSeconds: 300,
  maxBuilderTurnsBeforeRecycle: 12,
  plannerCacheKeepalive: {
    enabled: false,
    onlyWhileBuildersActive: true,
    intervalSeconds: 240,
    maxPings: 2,
    minContextTokens: 20_000,
  },
};

export type FileIconMode = "nerd" | "unicode" | "off";
export type ChatDetail = "minimal" | "balanced" | "detailed";
export type HeaderSize = "full" | "small";
export type Chrome = "standard" | "compact";
export type ThemePreference = "auto" | "dark" | "light";

export const CHAT_DETAIL_CYCLE: readonly ChatDetail[] = ["detailed", "balanced", "minimal"];
export const THEME_CYCLE: readonly ThemePreference[] = ["auto", "dark", "light"];

function parseChatDetail(value: unknown): ChatDetail | undefined {
  if (value === "focused") return "minimal";
  if (value === "minimal" || value === "balanced" || value === "detailed") {
    return value;
  }
  return undefined;
}

export interface LocalConfig {
  quotaEnabled: boolean;
  setupCompleted?: boolean;
  notifications?: boolean;
  reducedMotion?: boolean;
  stickyHeader: boolean;
  headerSize: HeaderSize;
  chrome: Chrome;
  theme: ThemePreference;
  colorblind: boolean;
  showHints: boolean;
  sharedCheckoutWarning: boolean;
  fileCheckpoints: boolean;
  fileIcons: FileIconMode;
  chatDetail: ChatDetail;
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  defaultRole?: "planner";
  defaultMode: string;
  autoCompactOverride?: string;
  orchestrator?: OrchestratorConfig;
}

const bool = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined);

function parseClampedInt(value: unknown, min: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(min, Math.trunc(value));
}

function trimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveRoleField<T>(
  raw: Record<string, unknown>,
  key: string,
  baseValue: T | undefined,
  parse: (value: unknown) => T | undefined,
): T | undefined {
  if (!(key in raw)) return baseValue;
  if (raw[key] === undefined) return undefined;
  return parse(raw[key]) ?? baseValue;
}

function normalizeRoleConfig(raw: unknown, base: OrchestratorRoleConfig): OrchestratorRoleConfig {
  if (!isRecord(raw)) {
    return { ...base };
  }
  const model = resolveRoleField(raw, "model", base.model, trimmedNonEmpty);
  const effort = resolveRoleField(raw, "effort", base.effort, (v) => (isValidEffortLevel(v) ? v : undefined));
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function normalizeKeepaliveConfig(raw: unknown, base: PlannerCacheKeepaliveConfig): PlannerCacheKeepaliveConfig {
  if (!isRecord(raw)) {
    return { ...base };
  }
  return {
    enabled: bool(raw.enabled) ?? base.enabled,
    onlyWhileBuildersActive: bool(raw.onlyWhileBuildersActive) ?? base.onlyWhileBuildersActive,
    intervalSeconds: parseClampedInt(raw.intervalSeconds, 30) ?? base.intervalSeconds,
    maxPings: parseClampedInt(raw.maxPings, 0) ?? base.maxPings,
    minContextTokens: parseClampedInt(raw.minContextTokens, 0) ?? base.minContextTokens,
  };
}

export function normalizeOrchestratorConfig(
  raw: unknown,
  base: OrchestratorConfig = DEFAULT_ORCHESTRATOR_CONFIG,
): OrchestratorConfig {
  if (!isRecord(raw)) {
    return {
      ...base,
      planner: { ...base.planner },
      builder: { ...base.builder },
      plannerCacheKeepalive: { ...base.plannerCacheKeepalive },
    };
  }
  return {
    enabled: bool(raw.enabled) ?? base.enabled,
    planner: normalizeRoleConfig(raw.planner, base.planner),
    builder: normalizeRoleConfig(raw.builder, base.builder),
    maxParallel: parseClampedInt(raw.maxParallel, 1) ?? base.maxParallel,
    maxConsecutiveBuilderFailures:
      parseClampedInt(raw.maxConsecutiveBuilderFailures, 1) ?? base.maxConsecutiveBuilderFailures,
    builderIdleTtlSeconds: parseClampedInt(raw.builderIdleTtlSeconds, 60) ?? base.builderIdleTtlSeconds,
    maxBuilderTurnsBeforeRecycle:
      parseClampedInt(raw.maxBuilderTurnsBeforeRecycle, 1) ?? base.maxBuilderTurnsBeforeRecycle,
    plannerCacheKeepalive: normalizeKeepaliveConfig(raw.plannerCacheKeepalive, base.plannerCacheKeepalive),
  };
}

export function parseOrchestratorConfig(raw: unknown): OrchestratorConfig | undefined {
  return isRecord(raw) ? normalizeOrchestratorConfig(raw) : undefined;
}

export function resolveOrchestratorConfig(config: Pick<LocalConfig, "orchestrator">): OrchestratorConfig {
  return config.orchestrator ?? DEFAULT_ORCHESTRATOR_CONFIG;
}

function orchestratorConfigsEqual(a: OrchestratorConfig | undefined, b: OrchestratorConfig | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.enabled === b.enabled &&
    a.maxParallel === b.maxParallel &&
    a.maxConsecutiveBuilderFailures === b.maxConsecutiveBuilderFailures &&
    a.builderIdleTtlSeconds === b.builderIdleTtlSeconds &&
    a.maxBuilderTurnsBeforeRecycle === b.maxBuilderTurnsBeforeRecycle &&
    a.planner.model === b.planner.model &&
    a.planner.effort === b.planner.effort &&
    a.builder.model === b.builder.model &&
    a.builder.effort === b.builder.effort &&
    a.plannerCacheKeepalive.enabled === b.plannerCacheKeepalive.enabled &&
    a.plannerCacheKeepalive.onlyWhileBuildersActive === b.plannerCacheKeepalive.onlyWhileBuildersActive &&
    a.plannerCacheKeepalive.intervalSeconds === b.plannerCacheKeepalive.intervalSeconds &&
    a.plannerCacheKeepalive.maxPings === b.plannerCacheKeepalive.maxPings &&
    a.plannerCacheKeepalive.minContextTokens === b.plannerCacheKeepalive.minContextTokens
  );
}

const oneOf =
  <T extends string>(allowed: readonly T[]) =>
  (value: unknown): T | undefined =>
    allowed.find((a) => a === value);

const FIELDS = {
  quotaEnabled: { default: true, parse: bool },
  setupCompleted: { parse: bool },
  notifications: { parse: bool },
  reducedMotion: { parse: bool },
  stickyHeader: { default: true, parse: bool },
  headerSize: {
    default: "full" as HeaderSize,
    parse: oneOf<HeaderSize>(["full", "small"]),
  },
  chrome: {
    default: "standard" as Chrome,
    parse: oneOf<Chrome>(["standard", "compact"]),
  },
  theme: {
    default: "auto" as ThemePreference,
    parse: oneOf<ThemePreference>(["auto", "dark", "light"]),
  },
  showHints: { default: true, parse: bool },
  sharedCheckoutWarning: { default: true, parse: bool },
  fileCheckpoints: { default: false, parse: bool },
  colorblind: { default: false, parse: bool },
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
  defaultRole: { parse: (v: unknown): "planner" | undefined => (v === "planner" ? "planner" : undefined) },
  autoCompactOverride: { parse: (v: unknown) => parseAutoCompactOverride(v)?.normalized },
  orchestrator: { parse: parseOrchestratorConfig },
} as const;

type FieldKey = keyof typeof FIELDS;
const FIELD_KEYS = Object.keys(FIELDS) as FieldKey[];

export type LocalConfigPatch = Omit<{ [K in FieldKey]?: LocalConfig[K] | undefined }, "orchestrator"> & {
  orchestrator?: OrchestratorConfigPatch | undefined;
};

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
  setChrome(chrome: Chrome): LocalConfig;
  setTheme?(theme: ThemePreference): LocalConfig;
  setColorblind?(colorblind: boolean): LocalConfig;
  setFileCheckpoints?(enabled: boolean): LocalConfig;
  setFileIcons(mode: FileIconMode): LocalConfig;
  setChatDetail(detail: ChatDetail): LocalConfig;
  setAutoCompactOverride(override: string | undefined): LocalConfig;
  setOrchestrator?(patch: OrchestratorConfigPatch | undefined): LocalConfig;
}

function normalizeLocalConfig(raw: Record<string, unknown>): LocalConfig {
  const setupCompleted = FIELDS.setupCompleted.parse(raw.setupCompleted);
  const notifications = FIELDS.notifications.parse(raw.notifications);
  const reducedMotion = FIELDS.reducedMotion.parse(raw.reducedMotion);
  const defaultModel = FIELDS.defaultModel.parse(raw.defaultModel);
  const defaultEffort = FIELDS.defaultEffort.parse(raw.defaultEffort);
  const defaultRole = FIELDS.defaultRole.parse(raw.defaultRole);
  const autoCompactOverride = FIELDS.autoCompactOverride.parse(raw.autoCompactOverride);
  const orchestrator = FIELDS.orchestrator.parse(raw.orchestrator);
  return {
    quotaEnabled: FIELDS.quotaEnabled.parse(raw.quotaEnabled) ?? FIELDS.quotaEnabled.default,
    stickyHeader: FIELDS.stickyHeader.parse(raw.stickyHeader) ?? FIELDS.stickyHeader.default,
    headerSize: FIELDS.headerSize.parse(raw.headerSize) ?? FIELDS.headerSize.default,
    chrome: FIELDS.chrome.parse(raw.chrome) ?? FIELDS.chrome.default,
    theme: FIELDS.theme.parse(raw.theme) ?? FIELDS.theme.default,
    showHints: FIELDS.showHints.parse(raw.showHints) ?? FIELDS.showHints.default,
    sharedCheckoutWarning:
      FIELDS.sharedCheckoutWarning.parse(raw.sharedCheckoutWarning) ?? FIELDS.sharedCheckoutWarning.default,
    fileCheckpoints: FIELDS.fileCheckpoints.parse(raw.fileCheckpoints) ?? FIELDS.fileCheckpoints.default,
    colorblind: FIELDS.colorblind.parse(raw.colorblind) ?? FIELDS.colorblind.default,
    fileIcons: FIELDS.fileIcons.parse(raw.fileIcons) ?? FIELDS.fileIcons.default,
    chatDetail: FIELDS.chatDetail.parse(raw.chatDetail) ?? FIELDS.chatDetail.default,
    defaultMode: FIELDS.defaultMode.parse(raw.defaultMode) ?? FIELDS.defaultMode.default,
    ...(setupCompleted !== undefined ? { setupCompleted } : {}),
    ...(notifications !== undefined ? { notifications } : {}),
    ...(reducedMotion !== undefined ? { reducedMotion } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(defaultRole !== undefined ? { defaultRole } : {}),
    ...(autoCompactOverride !== undefined ? { autoCompactOverride } : {}),
    ...(orchestrator !== undefined ? { orchestrator } : {}),
  };
}

function resolveRequiredField<
  K extends
    | "quotaEnabled"
    | "stickyHeader"
    | "headerSize"
    | "chrome"
    | "theme"
    | "colorblind"
    | "showHints"
    | "sharedCheckoutWarning"
    | "fileCheckpoints"
    | "fileIcons"
    | "chatDetail"
    | "defaultMode",
>(key: K, base: LocalConfig, patch: LocalConfigPatch): LocalConfig[K] {
  if (!(key in patch)) {
    return base[key];
  }
  const value = patch[key];
  if (value === undefined) {
    return FIELDS[key].default as LocalConfig[K];
  }
  return (FIELDS[key].parse(value) as LocalConfig[K] | undefined) ?? base[key];
}

function resolveOptionalField<
  K extends
    | "setupCompleted"
    | "notifications"
    | "reducedMotion"
    | "defaultModel"
    | "defaultEffort"
    | "defaultRole"
    | "autoCompactOverride",
>(key: K, base: LocalConfig, patch: LocalConfigPatch): LocalConfig[K] | undefined {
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
  const setupCompleted = resolveOptionalField("setupCompleted", base, patch);
  const notifications = resolveOptionalField("notifications", base, patch);
  const reducedMotion = resolveOptionalField("reducedMotion", base, patch);
  const defaultModel = resolveOptionalField("defaultModel", base, patch);
  const defaultEffort = resolveOptionalField("defaultEffort", base, patch);
  const defaultRole = resolveOptionalField("defaultRole", base, patch);
  const autoCompactOverride = resolveOptionalField("autoCompactOverride", base, patch);
  const orchestrator = !("orchestrator" in patch)
    ? base.orchestrator
    : patch.orchestrator === undefined
      ? undefined
      : normalizeOrchestratorConfig(patch.orchestrator, base.orchestrator ?? DEFAULT_ORCHESTRATOR_CONFIG);
  return {
    quotaEnabled: resolveRequiredField("quotaEnabled", base, patch),
    stickyHeader: resolveRequiredField("stickyHeader", base, patch),
    headerSize: resolveRequiredField("headerSize", base, patch),
    chrome: resolveRequiredField("chrome", base, patch),
    theme: resolveRequiredField("theme", base, patch),
    showHints: resolveRequiredField("showHints", base, patch),
    sharedCheckoutWarning: resolveRequiredField("sharedCheckoutWarning", base, patch),
    fileCheckpoints: resolveRequiredField("fileCheckpoints", base, patch),
    colorblind: resolveRequiredField("colorblind", base, patch),
    fileIcons: resolveRequiredField("fileIcons", base, patch),
    chatDetail: resolveRequiredField("chatDetail", base, patch),
    defaultMode: resolveRequiredField("defaultMode", base, patch),
    ...(setupCompleted !== undefined ? { setupCompleted } : {}),
    ...(notifications !== undefined ? { notifications } : {}),
    ...(reducedMotion !== undefined ? { reducedMotion } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(defaultRole !== undefined ? { defaultRole } : {}),
    ...(autoCompactOverride !== undefined ? { autoCompactOverride } : {}),
    ...(orchestrator !== undefined ? { orchestrator } : {}),
  };
}

function configsEqual(a: LocalConfig, b: LocalConfig): boolean {
  for (const key of FIELD_KEYS) {
    if (key === "orchestrator") {
      if (!orchestratorConfigsEqual(a.orchestrator, b.orchestrator)) {
        return false;
      }
      continue;
    }
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  return path.join(resolveStateDir(env, homeDir), "config.json");
}

export function loadLocalConfig(filePath: string = resolveConfigPath()): LocalConfig {
  return normalizeLocalConfig(readJsonRecord(filePath));
}

export function saveLocalConfig(config: LocalConfig, filePath: string = resolveConfigPath()): void {
  writeJsonAtomic(filePath, config);
}

function buildConfigStore(
  readLatest: () => LocalConfig,
  commit: (next: LocalConfig) => void,
  initial: LocalConfig,
): LocalConfigStore {
  let current = initial;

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
    setChrome: (chrome) => update({ chrome }),
    setTheme: (theme) => update({ theme }),
    setColorblind: (colorblind) => update({ colorblind }),
    setFileCheckpoints: (fileCheckpoints) => update({ fileCheckpoints }),
    setFileIcons: (fileIcons) => update({ fileIcons }),
    setChatDetail: (chatDetail) => update({ chatDetail }),
    setAutoCompactOverride: (autoCompactOverride) => update({ autoCompactOverride }),
    setOrchestrator: (orchestrator) => update({ orchestrator }),
  };
}

export function createInMemoryConfigStore(initial: LocalConfigPatch = {}): LocalConfigStore {
  let stored = applyConfigPatch(normalizeLocalConfig({}), initial);
  return buildConfigStore(
    () => stored,
    (next) => {
      stored = next;
    },
    stored,
  );
}

export function createLocalConfigStore(filePath: string = resolveConfigPath()): LocalConfigStore {
  return buildConfigStore(
    () => {
      // Defaults are safe for display. A write needs a readable baseline so it
      // cannot replace a damaged file or a dangling symlink with defaults.
      if (!fs.lstatSync(filePath, { throwIfNoEntry: false })) return normalizeLocalConfig({});
      const contents = fs.readFileSync(filePath, "utf8");
      let raw: unknown;
      try {
        raw = JSON.parse(contents);
      } catch {
        // The native syntax error can quote private file contents in the banner.
        throw new Error("Invalid JSON in config.json");
      }
      if (!isRecord(raw)) throw new Error("Invalid config.json");
      return normalizeLocalConfig(raw);
    },
    (next) => saveLocalConfig(next, filePath),
    loadLocalConfig(filePath),
  );
}
