export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export const VALID_EFFORT_LEVELS: readonly EffortLevel[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const VALID_EFFORT_SET: ReadonlySet<string> = new Set(VALID_EFFORT_LEVELS);

const EFFORT_ORDER = new Map<string, number>(
  VALID_EFFORT_LEVELS.map((level, index) => [level, index]),
);

const EFFORT_SUFFIX_RE = new RegExp(`-(?:${VALID_EFFORT_LEVELS.join("|")})$`, "i");

/** Return true when `value` is one of the supported discrete effort levels. */
export function isValidEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && VALID_EFFORT_SET.has(value);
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
  if (/claude|opus|sonnet|haiku|fable|gpt/i.test(modelId)) {
    return "third_party";
  }
  if (/gemini|orchestrator/i.test(modelId)) {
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
