import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import type { QuotaViewState } from "../acp/quota.js";
import { formatStatusLineQuota } from "./quota-format.js";
import type { ContextUsage, TurnUsage } from "../types/acp.js";

export const STATUS_HINT_INTERVAL_MS = 6000;

export const STATUS_HINTS: readonly string[] = [
  "← sessions · /help · Ctrl+C×2 exit",
  "/model · /mode · /thought · Esc cancel",
  "/usage · /quota · /context · /clear",
];

export interface StatusLineProps {
  /** Accepted for caller compatibility; no longer rendered. */
  turnUsage?: TurnUsage | null;
  contextUsage: ContextUsage | null;
  /** Active model id, used to pick the quota pool to show. */
  modelId?: string;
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

export const AUTO_COMPACT_WINDOW_TOKENS = 400_000;

/** Context usage as a percent of the auto-compact window (min of model window and 400k). */
export function computeAutoCompactPercent(contextUsage: ContextUsage): number {
  if (contextUsage.size <= 0) return 0;
  const window = Math.min(contextUsage.size, AUTO_COMPACT_WINDOW_TOKENS);
  return Math.round((contextUsage.used / window) * 100);
}

/**
 * Render the persistent 1-row bottom status line showing a rotating hint (or transient notice), and context window occupancy.
 */
export function StatusLine({
  contextUsage,
  modelId,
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

  let ctxText = "Ctx: —";
  let ctxColor: string | undefined;
  if (contextUsage) {
    const pct = computeAutoCompactPercent(contextUsage);
    ctxText = `Ctx: ${pct}%`;
    if (pct >= 95) {
      ctxColor = "red";
    } else if (pct >= 80) {
      ctxColor = "yellow";
    }
  }

  // Drop the quota segment first when the row is too narrow, so `Ctx:` never gets pushed off.
  const { stdout } = useStdout();
  const columns = (stdout as { columns?: number } | undefined)?.columns ?? 80;
  let quota = formatStatusLineQuota(quotaState, modelId ? { modelId } : {});
  if (quota) {
    // padding (2) + gap (2) + " · " separator (3) + room for a hint (20)
    const needed = ctxText.length + quota.text.length + 27;
    if (needed > columns) {
      quota = null;
    }
  }

  const leftText = notice ?? STATUS_HINTS[hintIndex % STATUS_HINTS.length] ?? "";

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      height={1}
      justifyContent="space-between"
      gap={2}
      paddingX={1}
    >
      <Box flexShrink={1} overflow="hidden">
        <Text dimColor wrap="truncate">
          {leftText}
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
