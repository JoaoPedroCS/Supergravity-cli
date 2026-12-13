export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export const VALID_EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const VALID_EFFORT_SET: ReadonlySet<string> = new Set(VALID_EFFORT_LEVELS);

const EFFORT_ORDER = new Map<string, number>(VALID_EFFORT_LEVELS.map((level, index) => [level, index]));

export const EFFORT_SUFFIX_RE = new RegExp(`-(?:${VALID_EFFORT_LEVELS.join("|")})$`, "i");

export const AGY_DEFAULT_BLUE = "#4285F4";

/** The agy version whose model catalog, default efforts, and Orchestrator presets were last verified. */
export const CATALOG_VERIFIED_AGY = "1.5.25";

/** Catalog IDs kept for older or account-specific sessions rather than the 1.5.25 8-model baseline. */
export const LEGACY_MODEL_IDS: readonly string[] = ["gemini-4-argon", "claude-fable-5-2", "claude-haiku-5-5"];

export type ModelFamily =
  "neon" | "hydrogen" | "argon" | "carbon" | "orchestrator" | "opus" | "fable" | "sonnet" | "haiku" | "unknown";

export type ModelArtKey =
  "neon" | "carbon" | "hydrogen" | "argon" | "orch-neon" | "orch-carbon" | "orch-argon" | "opus" | "sonnet" | "default";

export interface OrchestratorRoleSpec {
  modelName: string;
  modelId: string;
  effort: EffortLevel | "preset";
}

export interface OrchestratorPresetSpec {
  shortName: string;
  planner: OrchestratorRoleSpec;
  executor: OrchestratorRoleSpec;
}

export interface ModelSpec {
  family: ModelFamily;
  artKey: ModelArtKey;
  accentHex: string;
  symbolHex?: string;
  ansi16: string;
  secondaryHex?: string;
  bgHex: string;
  tileSymbol: string;
  tileNumber: string;
  tileNormalTop: string;
  tileAtomicMass?: string;
  tileLabel: string;
  defaultEffort: EffortLevel | null;
  useCase: string | null;
  orchestratorPreset: OrchestratorPresetSpec | null;
}

export interface ModelCatalogEntry {
  match: (baseId: string) => boolean;
  officialModelId?: string;
  aliases?: readonly string[];
  spec: ModelSpec;
}

const UNKNOWN_MODEL_SPEC: ModelSpec = {
  family: "unknown",
  artKey: "default",
  accentHex: AGY_DEFAULT_BLUE,
  symbolHex: "#93C5FD",
  ansi16: "blueBright",
  bgHex: "#101D33",
  tileSymbol: "Sg",
  tileNumber: "AI",
  tileNormalTop: "AI",
  tileAtomicMass: "SGY",
  tileLabel: "Model",
  defaultEffort: null,
  useCase: null,
  orchestratorPreset: null,
};

function claudeEntry(opts: {
  family: ModelFamily;
  artKey: ModelArtKey;
  match: (baseId: string) => boolean;
  officialModelId: string;
  accentHex: string;
  symbolHex: string;
  ansi16: string;
  bgHex: string;
  tileSymbol: string;
  tileNumber: string;
  tileLabel: string;
  defaultEffort: EffortLevel;
  useCase: string;
}): ModelCatalogEntry {
  return {
    match: opts.match,
    officialModelId: opts.officialModelId,
    spec: {
      family: opts.family,
      artKey: opts.artKey,
      accentHex: opts.accentHex,
      symbolHex: opts.symbolHex,
      ansi16: opts.ansi16,
      bgHex: opts.bgHex,
      tileSymbol: opts.tileSymbol,
      tileNumber: opts.tileNumber,
      tileNormalTop: opts.tileNumber,
      tileAtomicMass: "CLD",
      tileLabel: opts.tileLabel,
      defaultEffort: opts.defaultEffort,
      useCase: opts.useCase,
      orchestratorPreset: null,
    },
  };
}

/**
 * Single authoritative catalog for model families, palettes, tiles, art keys,
 * default efforts, official use-cases, and Orchestrator presets.
 * Ordered most-specific first (Orchestrator variants before standalone elements).
 */
export const MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  {
    match: (b) => b.includes("orchestrator-neon"),
    officialModelId: "gemini-pro-orchestrator-neon",
    spec: {
      family: "orchestrator",
      artKey: "orch-neon",
      accentHex: "#F5B82E",
      symbolHex: "#FF2E54",
      ansi16: "yellow",
      secondaryHex: "#FF2E54",
      bgHex: "#261D0A",
      tileSymbol: "Ne",
      tileNumber: "OR",
      tileNormalTop: "OR",
      tileAtomicMass: "Ne→H",
      tileLabel: "Orch·Ne",
      defaultEffort: null,
      useCase: "Planner (Neon) + Executor (Hydrogen) multi-step routing",
      orchestratorPreset: {
        shortName: "Neon",
        planner: { modelName: "Gemini 4 Neon", modelId: "gemini-4-neon", effort: "preset" },
        executor: { modelName: "Gemini 4 Hydrogen", modelId: "gemini-4-hydrogen", effort: "preset" },
      },
    },
  },
  {
    match: (b) => b.includes("orchestrator-argon"),
    officialModelId: "gemini-pro-orchestrator-argon",
    spec: {
      family: "orchestrator",
      artKey: "orch-argon",
      accentHex: "#F5B82E",
      symbolHex: "#A855F7",
      ansi16: "yellow",
      secondaryHex: "#A855F7",
      bgHex: "#261D0A",
      tileSymbol: "Ar",
      tileNumber: "OR",
      tileNormalTop: "OR",
      tileAtomicMass: "Ar→H",
      tileLabel: "Orch·Ar",
      defaultEffort: null,
      useCase: "Planner (Argon) + Executor (Hydrogen) multi-step routing",
      orchestratorPreset: {
        shortName: "Argon",
        planner: { modelName: "Gemini 4 Argon", modelId: "gemini-4-argon", effort: "preset" },
        executor: { modelName: "Gemini 4 Hydrogen", modelId: "gemini-4-hydrogen", effort: "preset" },
      },
    },
  },
  {
    match: (b) => b === "gemini-pro-orchestrator",
    officialModelId: "gemini-pro-orchestrator",
    spec: {
      family: "orchestrator",
      artKey: "orch-carbon",
      accentHex: "#F5B82E",
      symbolHex: "#94A3B8",
      ansi16: "yellow",
      secondaryHex: "#94A3B8",
      bgHex: "#261D0A",
      tileSymbol: "C",
      tileNumber: "OR",
      tileNormalTop: "OR",
      tileAtomicMass: "C→H",
      tileLabel: "Orch·C",
      defaultEffort: null,
      useCase: "Planner (Carbon) + Executor (Hydrogen) multi-step routing",
      orchestratorPreset: {
        shortName: "Carbon",
        planner: { modelName: "Gemini 4 Carbon", modelId: "gemini-4-carbon", effort: "high" },
        executor: { modelName: "Gemini 4 Hydrogen", modelId: "gemini-4-hydrogen", effort: "high" },
      },
    },
  },
  {
    match: (b) => b.includes("orchestrator"),
    spec: {
      family: "orchestrator",
      artKey: "orch-carbon",
      accentHex: "#F5B82E",
      symbolHex: "#FDE68A",
      ansi16: "yellow",
      bgHex: "#261D0A",
      tileSymbol: "Or",
      tileNumber: "OR",
      tileNormalTop: "OR",
      tileLabel: "Orch",
      defaultEffort: null,
      useCase: null,
      orchestratorPreset: null,
    },
  },
  {
    match: (b) => b.includes("gemini-4-neon"),
    officialModelId: "gemini-4-neon",
    spec: {
      family: "neon",
      artKey: "neon",
      accentHex: "#FF2E54",
      symbolHex: "#FF758F",
      ansi16: "magenta",
      bgHex: "#2B0D15",
      tileSymbol: "Ne",
      tileNumber: "10",
      tileNormalTop: "10",
      tileAtomicMass: "20.18",
      tileLabel: "Neon",
      defaultEffort: "medium",
      useCase: "Balanced depth and speed for everyday coding workflows",
      orchestratorPreset: null,
    },
  },
  {
    match: (b) => b.includes("gemini-4-hydrogen"),
    officialModelId: "gemini-4-hydrogen",
    spec: {
      family: "hydrogen",
      artKey: "hydrogen",
      accentHex: "#E2F1FF",
      symbolHex: "#FFFFFF",
      ansi16: "whiteBright",
      bgHex: "#162336",
      tileSymbol: "H",
      tileNumber: "1",
      tileNormalTop: "1",
      tileAtomicMass: "1.01",
      tileLabel: "Hydrogen",
      defaultEffort: null,
      useCase: "Fast, lightweight everyday execution and quick edits",
      orchestratorPreset: null,
    },
  },
  {
    match: (b) => b.includes("gemini-4-argon"),
    officialModelId: "gemini-4-argon",
    spec: {
      family: "argon",
      artKey: "argon",
      accentHex: "#A855F7",
      symbolHex: "#DDD6FE",
      ansi16: "magentaBright",
      bgHex: "#1F1336",
      tileSymbol: "Ar",
      tileNumber: "18",
      tileNormalTop: "18",
      tileAtomicMass: "39.95",
      tileLabel: "Argon",
      defaultEffort: null,
      useCase: null,
      orchestratorPreset: null,
    },
  },
  {
    match: (b) => b.includes("gemini-4-carbon"),
    officialModelId: "gemini-4-carbon",
    spec: {
      family: "carbon",
      artKey: "carbon",
      accentHex: "#94A3B8",
      symbolHex: "#E2E8F0",
      ansi16: "gray",
      bgHex: "#17191E",
      tileSymbol: "C",
      tileNumber: "6",
      tileNormalTop: "6",
      tileAtomicMass: "12.01",
      tileLabel: "Carbon",
      defaultEffort: null,
      useCase: "Deep reasoning for complex architecture and long-horizon tasks",
      orchestratorPreset: null,
    },
  },
  claudeEntry({
    family: "opus",
    artKey: "opus",
    match: (b) => /opus[-.]?5[-.]?5/.test(b),
    officialModelId: "claude-opus-5-5",
    accentHex: "#E06D3B",
    symbolHex: "#FDBA8C",
    ansi16: "yellow",
    bgHex: "#29150C",
    tileSymbol: "Op",
    tileNumber: "5.5",
    tileLabel: "Opus",
    defaultEffort: "medium",
    useCase: "Long-running agentic coding and knowledge work",
  }),
  claudeEntry({
    family: "opus",
    artKey: "opus",
    match: (b) => b.includes("opus"),
    officialModelId: "claude-opus-5-5",
    accentHex: "#E06D3B",
    symbolHex: "#FDBA8C",
    ansi16: "yellow",
    bgHex: "#29150C",
    tileSymbol: "Op",
    tileNumber: "5.5",
    tileLabel: "Opus",
    defaultEffort: "high",
    useCase: "Long-running agentic coding and knowledge work",
  }),
  claudeEntry({
    family: "fable",
    artKey: "default",
    match: (b) => b.includes("fable"),
    officialModelId: "claude-fable-5-2",
    accentHex: "#F4726A",
    symbolHex: "#FECACA",
    ansi16: "magenta",
    bgHex: "#2A1315",
    tileSymbol: "Fa",
    tileNumber: "5.2",
    tileLabel: "Fable",
    defaultEffort: "high",
    useCase: "Demanding reasoning and long-horizon agentic work",
  }),
  claudeEntry({
    family: "sonnet",
    artKey: "sonnet",
    match: (b) => b.includes("sonnet"),
    officialModelId: "claude-sonnet-5-5",
    accentHex: "#F59E0B",
    symbolHex: "#FDE68A",
    ansi16: "yellow",
    bgHex: "#261B07",
    tileSymbol: "So",
    tileNumber: "5.5",
    tileLabel: "Sonnet",
    defaultEffort: "high",
    useCase: "Best combination of speed and intelligence for everyday tasks",
  }),
  claudeEntry({
    family: "haiku",
    artKey: "default",
    match: (b) => /haiku[-.]?5[-.]?5/.test(b),
    officialModelId: "claude-haiku-5-5",
    accentHex: "#FB923C",
    symbolHex: "#FFEDD5",
    ansi16: "yellowBright",
    bgHex: "#26180E",
    tileSymbol: "Ha",
    tileNumber: "5.5",
    tileLabel: "Haiku",
    defaultEffort: "medium",
    useCase: "Fastest model for high-volume, latency-sensitive tasks",
  }),
  claudeEntry({
    family: "haiku",
    artKey: "default",
    match: (b) => b.includes("haiku"),
    officialModelId: "claude-haiku-5-5",
    accentHex: "#FB923C",
    symbolHex: "#FFEDD5",
    ansi16: "yellowBright",
    bgHex: "#26180E",
    tileSymbol: "Ha",
    tileNumber: "5.5",
    tileLabel: "Haiku",
    defaultEffort: "high",
    useCase: "Fastest model for high-volume, latency-sensitive tasks",
  }),
];

/**
 * Resolve the unified `ModelSpec` (family, palette, tile, art key, effort, and
 * preset metadata) for any model ID.
 */
export function resolveModelSpec(modelId: string): ModelSpec {
  const base = baseModelId(modelId);
  for (const entry of MODEL_CATALOG) {
    if (!entry.match(base)) {
      continue;
    }
    if (entry.officialModelId && entry.officialModelId !== base && entry.spec.useCase !== null) {
      return { ...entry.spec, useCase: null };
    }
    return entry.spec;
  }
  return UNKNOWN_MODEL_SPEC;
}

/** Return true when `value` is one of the supported discrete effort levels. */
export function isValidEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && VALID_EFFORT_SET.has(value);
}

export interface CatalogComparison {
  /** Normalized advertised base IDs not present as an exact official ID or explicit alias in `MODEL_CATALOG`. */
  unknown: string[];
  /** Catalog `officialModelId`s absent from this advertised list (may reflect account tier, not retirement). */
  neverAdvertised: string[];
}

/**
 * Compare advertised model IDs against exact normalized catalog IDs and explicit aliases
 * (never broad substring matchers, so a new model ID cannot silently inherit known artwork).
 */
export function compareCatalog(advertisedIds: readonly string[]): CatalogComparison {
  const knownIds = new Set<string>();
  const officialIds: string[] = [];
  for (const entry of MODEL_CATALOG) {
    if (entry.officialModelId) {
      const normalized = baseModelId(entry.officialModelId);
      if (!knownIds.has(normalized)) {
        knownIds.add(normalized);
        officialIds.push(normalized);
      }
    }
    for (const alias of entry.aliases ?? []) {
      knownIds.add(baseModelId(alias));
    }
  }

  const advertisedSet = new Set<string>();
  const unknown: string[] = [];
  for (const rawId of advertisedIds) {
    const base = baseModelId(rawId);
    if (!base || advertisedSet.has(base)) continue;
    advertisedSet.add(base);
    if (!knownIds.has(base)) {
      unknown.push(base);
    }
  }

  const neverAdvertised = officialIds.filter((id) => !advertisedSet.has(id));
  return { unknown, neverAdvertised };
}

/** Return true when `agyVersion` has the same `major.minor` as `CATALOG_VERIFIED_AGY`. */
export function isCatalogVersionMatch(agyVersion: string | undefined): boolean {
  if (!agyVersion) return false;
  const parseMajorMinor = (v: string): [number, number] | null => {
    const match = /^v?(\d+)\.(\d+)/.exec(v.trim());
    return match ? [Number(match[1]), Number(match[2])] : null;
  };
  const actual = parseMajorMinor(agyVersion);
  const verified = parseMajorMinor(CATALOG_VERIFIED_AGY);
  return actual !== null && verified !== null && actual[0] === verified[0] && actual[1] === verified[1];
}

/** Trim, lowercase and strip one trailing `-<effort>` suffix from a model ID. */
export function baseModelId(modelId: string): string {
  return modelId.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
}

/** Return true when `modelId` identifies a Claude model family. */
export function isClaudeModel(modelId: string): boolean {
  return /claude|opus|sonnet|haiku|fable/i.test(modelId);
}

/** Return true when `modelId` identifies a fixed-effort Orchestrator preset. */
export function isOrchestratorModel(modelId: string): boolean {
  return /orchestrator/i.test(modelId);
}

export type QuotaPool = "gemini" | "third_party";

/**
 * Quota-specific pool for a model. Intentionally broader than `isClaudeModel`:
 * GPT models share the third-party pool.
 */
export function quotaPoolForModel(modelId: string): QuotaPool | null {
  if (isClaudeModel(modelId) || /gpt/i.test(modelId)) {
    return "third_party";
  }
  if (/gemini/i.test(modelId) || isOrchestratorModel(modelId)) {
    return "gemini";
  }
  return null;
}

/**
 * Map ACP's expanded `models.availableModels` entries onto the base IDs from
 * `configOptions[id="model"]`, returning levels ordered by `VALID_EFFORT_LEVELS`.
 */
export function extractModelThoughtLevels(
  rawModels: readonly { modelId: string }[],
  baseModelIds: readonly string[],
): Record<string, string[]> {
  const buckets = new Map<string, Set<EffortLevel>>();
  for (const baseId of baseModelIds) {
    if (!buckets.has(baseId)) {
      buckets.set(baseId, new Set<EffortLevel>());
    }
  }

  const baseSet = new Set(baseModelIds);
  // Check longer base IDs before shorter prefixes so overlapping prefixes cannot misbind.
  const sortedBases = [...baseSet].sort((a, b) => b.length - a.length);

  for (const entry of rawModels) {
    const rawId = entry.modelId;
    if (baseSet.has(rawId)) {
      continue;
    }
    for (const baseId of sortedBases) {
      const prefix = `${baseId}-`;
      if (!rawId.startsWith(prefix)) {
        continue;
      }
      const suffix = rawId.slice(prefix.length);
      if (isValidEffortLevel(suffix)) {
        buckets.get(baseId)!.add(suffix);
        break;
      }
    }
  }

  const result: Record<string, string[]> = {};
  for (const baseId of baseModelIds) {
    const levels = [...(buckets.get(baseId) ?? [])];
    levels.sort((a, b) => (EFFORT_ORDER.get(a) ?? 0) - (EFFORT_ORDER.get(b) ?? 0));
    result[baseId] = levels;
  }
  return result;
}

/** Resolve the user-facing display name for `modelId`, falling back to the raw ID. */
export function resolveModelDisplayName(
  modelId: string,
  availableModels: readonly { modelId: string; name: string }[],
): string {
  return availableModels.find((model) => model.modelId === modelId)?.name || modelId;
}
