import { isFiniteNonNegative, isRecord } from "../util/guards.js";
import type { TurnUsage } from "../types/acp.js";

export const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
] as const;

/** Normalize a raw ACP `usage` payload, dropping negative or non-finite numbers. */
export function normalizeTurnUsage(raw: unknown): TurnUsage | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    return null;
  }
  const usage: TurnUsage = {};
  for (const field of TOKEN_FIELDS) {
    const value = raw[field];
    if (isFiniteNonNegative(value)) {
      usage[field] = value;
    }
  }
  return usage;
}

/** Reported total when valid, else input + output + thought. */
export function turnTotalTokens(usage: TurnUsage): number {
  if (isFiniteNonNegative(usage.totalTokens)) {
    return usage.totalTokens;
  }
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0);
}

/** Resolve effective total tokens for a turn, falling back when `totalTokens` is 0 or unset. */
export function resolveTurnTokens(usage: TurnUsage): number {
  return (usage.totalTokens ?? 0) > 0
    ? usage.totalTokens!
    : (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0);
}
