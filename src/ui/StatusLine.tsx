import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import type { QuotaViewState } from "../acp/quota.js";
import { formatStatusLineQuota } from "./quota-format.js";
import type { ContextUsage, TurnUsage } from "../types/acp.js";

export const STATUS_HINT_INTERVAL_MS = 6000;

export const STATUS_HINTS: readonly string[] = [
  "← sessions · /help · Ctrl+C×2 exit · PgUp/PgDn scroll",
  "/clear · /usage · /quota · /context · /resume · /rename",
  "/model · /mode · /thought · Esc cancel",
];

export interface StatusLineProps {
  turnUsage: TurnUsage | null;
  contextUsage: ContextUsage | null;
  /** Optional transient status notice (e.g. "Press Ctrl+C again to exit"). */
  notice?: string | null;
  /** Account quota state; the compact segment is hidden when unavailable. */
  quotaState?: QuotaViewState | null;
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
 * Render the persistent 1-row bottom status line showing per-turn token usage,
 * a rotating hint (or transient notice), and context window occupancy.
 */
export function StatusLine({
  turnUsage,
  contextUsage,
  notice = null,
  quotaState = null,
}: StatusLineProps): React.JSX.Element {
  const [hintIndex, setHintIndex] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setHintIndex((prev) => (prev + 1) % STATUS_HINTS.length);
    }, STATUS_HINT_INTERVAL_MS);
    timer.unref?.();
    return () => {
      clearInterval(timer);
    };
  }, []);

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

  // Drop the quota segment first when the row is too narrow, so `Ctx:` never gets pushed off.
  const { stdout } = useStdout();
  const columns = (stdout as { columns?: number } | undefined)?.columns ?? 80;
  let quota = formatStatusLineQuota(quotaState);
  if (quota) {
    // padding (2) + two gaps (4) + " · " separator (3)
    const needed = turnText.length + ctxText.length + quota.text.length + 9;
    if (needed > columns) {
      quota = null;
    }
  }

  const centerText = notice ?? STATUS_HINTS[hintIndex % STATUS_HINTS.length] ?? "";

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      height={1}
      justifyContent="space-between"
      gap={2}
      paddingX={1}
    >
      <Box flexShrink={0}>
        <Text dimColor wrap="truncate">
          {turnText}
        </Text>
      </Box>
      <Box flexShrink={1} overflow="hidden">
        <Text dimColor wrap="truncate">
          {centerText}
        </Text>
      </Box>
      <Box flexShrink={0}>
        {quota ? (
          <Text color={quota.color} dimColor={quota.dim} wrap="truncate">
            {quota.text}
            <Text dimColor>{" · "}</Text>
          </Text>
        ) : null}
        <Text color={ctxColor} dimColor={ctxColor === undefined} wrap="truncate">
          {ctxText}
        </Text>
      </Box>
    </Box>
  );
}
