import type { SessionUsageTotals, TurnUsage } from "../types/acp.js";

/**
 * Format a token count compactly (e.g., `340` -> `"340"`, `1200` -> `"1.2k"`, `1048576` -> `"1.0M"`).
 */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count)) {
    return "—";
  }
  const n = Math.max(0, count);
  if (n < 1000) {
    return String(Math.round(n));
  }
  if (n < 100_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (n < 1_000_000) {
    return `${Math.floor(n / 1000)}k`;
  }
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Format a non-negative token count with locale thousands separators. */
export function formatExactTokens(count: number): string {
  return Math.max(0, Math.round(count)).toLocaleString("en-US");
}

/** Format a percentage to one decimal place without a trailing `.0`. */
export function formatContextPercent(numerator: number, denominator: number): string {
  if (denominator <= 0) {
    return "0";
  }
  return ((numerator / denominator) * 100).toFixed(1).replace(/\.0$/, "");
}

/** Format cached token count with `(read, write)` detail when writes are present. */
export function formatCachedTokens(cachedRead: number, cachedWrite: number): string {
  const cachedTotal = cachedRead + cachedWrite;
  return cachedWrite > 0
    ? `${formatExactTokens(cachedTotal)} cached (${formatExactTokens(cachedRead)} read, ${formatExactTokens(cachedWrite)} write)`
    : `${formatExactTokens(cachedTotal)} cached`;
}

export function formatLastTurnLine(turnUsage: TurnUsage | null): string {
  if (!turnUsage) {
    return "Last turn: No completed turns yet";
  }
  const inTokens = turnUsage.inputTokens ?? 0;
  const outTokens = turnUsage.outputTokens ?? 0;
  const thoughtTokens = turnUsage.thoughtTokens ?? 0;
  const cachedRead = turnUsage.cachedReadTokens ?? 0;
  const cachedWrite = turnUsage.cachedWriteTokens ?? 0;
  return `Last turn: ${formatExactTokens(inTokens)} in · ${formatExactTokens(outTokens)} out · ${formatExactTokens(thoughtTokens)} thought · ${formatCachedTokens(cachedRead, cachedWrite)}`;
}

export function formatSessionTotalsLine(totals: SessionUsageTotals): string {
  const turnLabel = totals.turns === 1 ? "1 turn" : `${totals.turns} turns`;
  const cachedTotal = totals.cachedReadTokens + totals.cachedWriteTokens;
  return `Session totals (${turnLabel}): ${formatExactTokens(totals.inputTokens)} in · ${formatExactTokens(totals.outputTokens)} out · ${formatExactTokens(totals.thoughtTokens)} thought · ${formatExactTokens(cachedTotal)} cached`;
}

/** Model window size for labels, rounded to the nearest thousand: `1048576` -> `"1.0M"`, `200000` -> `"200k"`. */
export function formatModelWindow(size: number): string {
  return formatTokenCount(Math.round(Math.max(0, size) / 1000) * 1000);
}

/** `75% of auto-compact (400k) · model window 1.0M`, with `(custom)` for an override. */
export function formatAutoCompactLine(
  percent: number,
  autoCompact: { windowTokens: number; label: string; isOverride: boolean },
  modelWindowSize: number,
): string {
  const threshold = autoCompact.isOverride
    ? autoCompact.label
    : formatModelWindow(autoCompact.windowTokens);
  return `${percent}% of auto-compact (${threshold}) · model window ${formatModelWindow(modelWindowSize)}${autoCompact.isOverride ? " (custom)" : ""}`;
}
