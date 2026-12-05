import React from "react";
import { Box, Text } from "ink";
import type { ContextUsage, TurnUsage } from "../types/acp.js";

export interface StatusLineProps {
  turnUsage: TurnUsage | null;
  contextUsage: ContextUsage | null;
}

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

function formatTurnUsage(turnUsage: TurnUsage | null): string {
  if (!turnUsage) {
    return "Turn: —";
  }

  if (
    turnUsage.inputTokens !== undefined ||
    turnUsage.outputTokens !== undefined
  ) {
    const parts = [
      `Turn: ${formatTokenCount(turnUsage.inputTokens ?? 0)} in / ${formatTokenCount(turnUsage.outputTokens ?? 0)} out`,
    ];
    if ((turnUsage.cachedReadTokens ?? 0) > 0) {
      parts.push(`${formatTokenCount(turnUsage.cachedReadTokens!)} cached`);
    }
    if ((turnUsage.thoughtTokens ?? 0) > 0) {
      parts.push(`${formatTokenCount(turnUsage.thoughtTokens!)} thought`);
    }
    return parts.join(" · ");
  }

  if (turnUsage.totalTokens !== undefined) {
    return `Turn: ${formatTokenCount(turnUsage.totalTokens)} total`;
  }

  return "Turn: —";
}

/**
 * Render the persistent bottom status line showing per-turn token usage and context window occupancy.
 */
export function StatusLine({
  turnUsage,
  contextUsage,
}: StatusLineProps): React.JSX.Element {
  const turnText = formatTurnUsage(turnUsage);

  let ctxText = "Ctx: —";
  let ctxColor: string | undefined;
  if (contextUsage) {
    const pct =
      contextUsage.size > 0
        ? Math.round((contextUsage.used / contextUsage.size) * 100)
        : 0;
    ctxText = `Ctx: ${formatTokenCount(contextUsage.used)} / ${formatTokenCount(contextUsage.size)} (${pct}%)`;
    if (pct >= 95) {
      ctxColor = "red";
    } else if (pct >= 80) {
      ctxColor = "yellow";
    }
  }

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      justifyContent="space-between"
      paddingX={1}
    >
      <Text dimColor>{turnText}</Text>
      <Text color={ctxColor} dimColor={ctxColor === undefined}>
        {ctxText}
      </Text>
    </Box>
  );
}
