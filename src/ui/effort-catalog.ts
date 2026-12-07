import {
  isValidEffortLevel,
  VALID_EFFORT_LEVELS,
  type EffortLevel,
} from "../store/local-config.js";
import type { AvailableThoughtLevel, SessionState } from "../types/acp.js";

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

const GEMINI_DESCRIPTIONS: Record<EffortLevel, string> = {
  low: "Faster responses, lighter reasoning: quick lookups, syntax checks, straightforward edits",
  medium: "Balanced speed and reasoning for everyday software work",
  high: "Deeper reasoning: complex architecture, subtle bugs, multi-file refactors",
  xhigh: "Extra-high reasoning, only on models that offer it",
  max: "Highest reasoning budget, only on models that offer it",
};

const CLAUDE_DESCRIPTIONS: Record<EffortLevel, string> = {
  low: "Quick exchanges you review each time: brainstorming, first sketch, small change like a rename",
  medium: "Day-to-day work with a clear scope, like a new feature",
  high: "Work where verification matters or edge cases are likely, like fixing a bug",
  xhigh: "Deeper reasoning at higher token spend; long-running agentic and coding work",
  max: "Hardest problems; diminishing returns and prone to overthinking",
};

const GEMINI_LEVEL_COLORS: Record<EffortLevel, string> = {
  low: "#38BDF8",
  medium: "#60A5FA",
  high: "#A78BFA",
  xhigh: "#F7BC1B",
  max: "#F59E0B",
};

const CLAUDE_LEVEL_COLORS: Record<EffortLevel, string> = {
  low: "#86EFAC",
  medium: "#E5A97C",
  high: "#D97757",
  xhigh: "#F97316",
  max: "#EF4444",
};

const UNKNOWN_LEVEL_COLOR = "#94A3B8";

/** Concise official model use-cases from Antigravity and Claude docs only. */
const OFFICIAL_MODEL_USE_CASES: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Balanced depth and speed for everyday coding workflows",
  "gemini-4-carbon": "Deep reasoning for complex architecture and long-horizon tasks",
  "gemini-4-hydrogen": "Fast, lightweight everyday execution and quick edits",
  "gemini-pro-orchestrator-neon": "Planner (Neon) + Executor (Hydrogen) multi-step routing",
  "gemini-pro-orchestrator": "Planner (Carbon) + Executor (Hydrogen) multi-step routing",
  "gemini-pro-orchestrator-argon": "Planner (Argon) + Executor (Hydrogen) multi-step routing",
  "claude-opus-5-5": "Long-running agentic coding and knowledge work",
  "claude-sonnet-5-5": "Best combination of speed and intelligence for everyday tasks",
  "claude-haiku-5-5": "Fastest model for high-volume, latency-sensitive tasks",
  "claude-fable-5-2": "Demanding reasoning and long-horizon agentic work",
};

const EFFORT_ORDER = new Map<string, number>(
  VALID_EFFORT_LEVELS.map((level, index) => [level, index]),
);

const EFFORT_SUFFIX_RE = new RegExp(`-(?:${VALID_EFFORT_LEVELS.join("|")})$`, "i");

export interface OrchestratorRoleSpec {
  modelName: string;
  modelId: string;
  effort: EffortLevel | "preset";
}

export interface OrchestratorPresetInfo {
  modelId: string;
  shortName: string;
  planner: OrchestratorRoleSpec;
  executor: OrchestratorRoleSpec;
}

const KNOWN_ORCHESTRATOR_PRESETS: Readonly<
  Record<string, Omit<OrchestratorPresetInfo, "modelId">>
> = {
  "gemini-pro-orchestrator": {
    shortName: "Carbon",
    planner: {
      modelName: "Gemini 4 Carbon",
      modelId: "gemini-4-carbon",
      effort: "high",
    },
    executor: {
      modelName: "Gemini 4 Hydrogen",
      modelId: "gemini-4-hydrogen",
      effort: "high",
    },
  },
  "gemini-pro-orchestrator-neon": {
    shortName: "Neon",
    planner: {
      modelName: "Gemini 4 Neon",
      modelId: "gemini-4-neon",
      effort: "preset",
    },
    executor: {
      modelName: "Gemini 4 Hydrogen",
      modelId: "gemini-4-hydrogen",
      effort: "preset",
    },
  },
  "gemini-pro-orchestrator-argon": {
    shortName: "Argon",
    planner: {
      modelName: "Gemini 4 Argon",
      modelId: "gemini-4-argon",
      effort: "preset",
    },
    executor: {
      modelName: "Gemini 4 Hydrogen",
      modelId: "gemini-4-hydrogen",
      effort: "preset",
    },
  },
};

function resolveUnknownOrchestratorShortName(
  modelId: string,
  fallbackName?: string,
): string {
  const trimmedName = fallbackName?.trim() ?? "";
  if (trimmedName.length > 0) {
    const parenMatch = /\(([^)]+)\)/.exec(trimmedName);
    const suffix = parenMatch?.[1]?.trim();
    if (suffix) {
      return suffix;
    }
    return trimmedName;
  }
  return modelId.trim() || modelId;
}

/**
 * Return verified Planner/Executor preset details for an Orchestrator model ID,
 * falling back cleanly without inventing unpublished models or effort levels.
 */
export function getOrchestratorPresetInfo(
  modelId: string,
  fallbackName?: string,
): OrchestratorPresetInfo {
  const trimmedId = modelId.trim();
  const normalizedId = trimmedId.toLowerCase();
  const known = KNOWN_ORCHESTRATOR_PRESETS[normalizedId];
  if (known) {
    return {
      modelId: trimmedId || modelId,
      shortName: known.shortName,
      planner: { ...known.planner },
      executor: { ...known.executor },
    };
  }
  return {
    modelId: trimmedId || modelId,
    shortName: resolveUnknownOrchestratorShortName(modelId, fallbackName),
    planner: {
      modelName: "Preset-managed",
      modelId: "",
      effort: "preset",
    },
    executor: {
      modelName: "Preset-managed",
      modelId: "",
      effort: "preset",
    },
  };
}

/** Return true when `modelId` identifies a Claude model family. */
export function isClaudeModel(modelId: string): boolean {
  return /claude|opus|sonnet|haiku|fable/i.test(modelId);
}

/** Return true when `modelId` identifies a fixed-effort Orchestrator preset. */
export function isOrchestratorModel(modelId: string): boolean {
  return /orchestrator/i.test(modelId);
}

/**
 * Return the documented default effort level for a model, or `null` when
 * effort is fixed by the model (e.g. Orchestrator) or unverified.
 */
export function getDefaultEffortForModel(modelId: string): EffortLevel | null {
  if (isOrchestratorModel(modelId)) {
    return null;
  }
  if (isClaudeModel(modelId)) {
    return /opus[-.]?5[-.]?5|haiku[-.]?5[-.]?5/i.test(modelId) ? "medium" : "high";
  }
  if (/gemini-4-neon/i.test(modelId)) {
    return "medium";
  }
  return null;
}

/** Return the display label, official sourced description, and default marker for a level. */
export function getEffortDescription(
  level: string,
  modelId: string,
): { label: string; description: string; isDefault: boolean } {
  const normalized = level.trim().toLowerCase();
  const defaultLevel = getDefaultEffortForModel(modelId);
  const isDefault = defaultLevel !== null && normalized === defaultLevel;

  if (!isValidEffortLevel(normalized)) {
    const fallbackLabel =
      level.length > 0 ? `${level[0]!.toUpperCase()}${level.slice(1)}` : "Default";
    return { label: fallbackLabel, description: "", isDefault };
  }

  const descriptions = isClaudeModel(modelId) ? CLAUDE_DESCRIPTIONS : GEMINI_DESCRIPTIONS;
  return {
    label: EFFORT_LABELS[normalized],
    description: descriptions[normalized],
    isDefault,
  };
}

/** Return the per-level palette color (Claude warm palette vs. Gemini blue-to-gold). */
export function getEffortLevelColor(level: string, modelId: string): string {
  const normalized = level.trim().toLowerCase();
  if (!isValidEffortLevel(normalized)) {
    return UNKNOWN_LEVEL_COLOR;
  }
  const palette = isClaudeModel(modelId) ? CLAUDE_LEVEL_COLORS : GEMINI_LEVEL_COLORS;
  return palette[normalized];
}

/** Return the concise official use-case for a known model, or `null` when unpublished. */
export function getModelUseCase(modelId: string): string | null {
  const baseId = modelId.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
  return OFFICIAL_MODEL_USE_CASES[baseId] ?? null;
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

/**
 * Resolve the effort levels supported by `modelId` in `session`.
 * Active model uses `session.availableThoughtLevels`; other models use `session.modelThoughtLevels`.
 */
export function getEffortLevelsForModel(
  session: SessionState,
  modelId: string,
): AvailableThoughtLevel[] {
  if (isOrchestratorModel(modelId)) {
    return [];
  }
  if (modelId === session.modelId) {
    return session.availableThoughtLevels;
  }
  const levels = session.modelThoughtLevels?.[modelId];
  if (!levels) {
    return [];
  }
  return levels.map((value) => ({
    value,
    name: getEffortDescription(value, modelId).label,
  }));
}
