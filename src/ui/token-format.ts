import type { SessionUsageTotals, TurnUsage } from "../types/acp.js";

/**
 * Format a token count compactly (e.g., `340` -> `"340"`, `1200` -> `"1.2k"`, `1048576` -> `"1048k"`).
 */
export function formatTokenCount(count: number): string {
  const n = Math.max(0, count);
  if (n < 1000) {
    return String(Math.round(n));
  }
  if (n < 100_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${Math.floor(n / 1000)}k`;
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

/** The single usage-severity rule: >= 95% red, >= 80% yellow. */
export function severityColor(percent: number): "red" | "yellow" | undefined {
  if (percent >= 95) return "red";
  if (percent >= 80) return "yellow";
  return undefined;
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

/** Model window size for labels: `1048576` -> `"1M"`, `200000` -> `"200K"`. */
export function formatModelWindow(size: number): string {
  const n = Math.max(0, size);
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  return `${Math.round(n / 1000)}K`;
}

/** `75% of auto-compact (400K) · model window 1M`, with `(custom)` for an override. */
export function formatAutoCompactLine(
  percent: number,
  autoCompact: { label: string; isOverride: boolean },
  modelWindowSize: number,
): string {
  return `${percent}% of auto-compact (${autoCompact.label}) · model window ${formatModelWindow(modelWindowSize)}${autoCompact.isOverride ? " (custom)" : ""}`;
}
