import type { ContextUsage } from "../types/acp.js";

export const DEFAULT_AUTO_COMPACT_TOKENS = 400_000;

export type ParsedAutoCompactOverride =
  | { kind: "tokens"; tokens: number; normalized: string }
  | { kind: "percent"; percent: number; normalized: string };

const OVERRIDE_RE = /^(\d+(?:\.\d+)?)\s*([kKmM%]?)$/;

/**
 * Parse an auto-compact override string (`"300000"`, `"300K"`, `"0.5M"`, `"80%"`)
 * into normalized token count or percentage, returning `null` if invalid.
 */
export function parseAutoCompactOverride(raw: unknown): ParsedAutoCompactOverride | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  const match = OVERRIDE_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const numPart = match[1]!;
  const unitPart = match[2] ?? "";

  if (unitPart === "%") {
    if (!/^\d+$/.test(numPart)) {
      return null;
    }
    const percent = Number(numPart);
    if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
      return null;
    }
    return { kind: "percent", percent, normalized: `${percent}%` };
  }

  if (unitPart === "k" || unitPart === "K" || unitPart === "m" || unitPart === "M") {
    const n = Number(numPart);
    if (!Number.isFinite(n) || n <= 0) {
      return null;
    }
    const upperUnit = unitPart.toUpperCase() as "K" | "M";
    const multiplier = upperUnit === "M" ? 1_000_000 : 1_000;
    const tokens = Math.round(n * multiplier);
    if (!Number.isSafeInteger(tokens) || tokens < 1) {
      return null;
    }
    return { kind: "tokens", tokens, normalized: `${n}${upperUnit}` };
  }

  if (!/^\d+$/.test(numPart)) {
    return null;
  }
  const tokens = Number(numPart);
  if (!Number.isSafeInteger(tokens) || tokens < 1) {
    return null;
  }
  return { kind: "tokens", tokens, normalized: String(tokens) };
}

/** Return true when `raw` is a supported auto-compact override string. */
export function isValidAutoCompactOverride(raw: unknown): raw is string {
  return parseAutoCompactOverride(raw) !== null;
}

/**
 * Resolve the effective auto-compact window tokens and display label for a model
 * context window, applying `override` when valid and clamping to `modelWindowSize`.
 */
export function resolveAutoCompactWindow(
  modelWindowSize: number,
  override?: string,
): { windowTokens: number; label: string; isOverride: boolean } {
  const safeModelWindow =
    Number.isFinite(modelWindowSize) && modelWindowSize > 0 ? modelWindowSize : 0;
  const parsed = parseAutoCompactOverride(override);
  if (parsed) {
    const rawWindow =
      parsed.kind === "percent"
        ? Math.round(safeModelWindow * (parsed.percent / 100))
        : parsed.tokens;
    const windowTokens =
      safeModelWindow > 0 ? Math.min(safeModelWindow, rawWindow) : rawWindow;
    return { windowTokens, label: parsed.normalized, isOverride: true };
  }
  const windowTokens = Math.min(safeModelWindow, DEFAULT_AUTO_COMPACT_TOKENS);
  return {
    windowTokens,
    label: `${Math.round(windowTokens / 1000)}K`,
    isOverride: false,
  };
}

/** Context usage as a percent of the effective auto-compact window. */
export function computeAutoCompactPercent(
  contextUsage: ContextUsage,
  override?: string,
): number {
  if (contextUsage.size <= 0) {
    return 0;
  }
  const { windowTokens } = resolveAutoCompactWindow(contextUsage.size, override);
  if (windowTokens <= 0) {
    return 0;
  }
  return Math.round((contextUsage.used / windowTokens) * 100);
}
