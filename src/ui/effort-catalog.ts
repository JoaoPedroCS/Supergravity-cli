import {
  isClaudeModel,
  isOrchestratorModel,
  isValidEffortLevel,
  resolveModelSpec,
  type EffortLevel,
  type OrchestratorPresetSpec,
  type OrchestratorRoleSpec,
} from "../domain/models.js";
import type { AvailableThoughtLevel, SessionState } from "../types/acp.js";
import { resolveModelTheme } from "./theme.js";

export type { OrchestratorRoleSpec };

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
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

export interface OrchestratorPresetInfo extends OrchestratorPresetSpec {
  modelId: string;
}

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
  const known = resolveModelSpec(modelId).orchestratorPreset;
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

/**
 * Return the documented default effort level for a model, or `null` when
 * effort is fixed by the model (e.g. Orchestrator) or unverified.
 */
export function getDefaultEffortForModel(modelId: string): EffortLevel | null {
  const spec = resolveModelSpec(modelId);
  if (spec.defaultEffort !== null) {
    return spec.defaultEffort;
  }
  return isClaudeModel(modelId) && !isOrchestratorModel(modelId) ? "high" : null;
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

/** Return the themed accent color for a model and effort level. */
export function getEffortLevelColor(level: string, modelId: string): string | undefined {
  return resolveModelTheme(modelId, level).accent;
}

/** Return the concise official use-case for a known model, or `null` when unpublished. */
export function getModelUseCase(modelId: string): string | null {
  return resolveModelSpec(modelId).useCase;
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
