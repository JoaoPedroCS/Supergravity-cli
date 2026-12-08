import React, { useEffect, useState } from "react";
import { Box, Text, useStdout } from "ink";
import type { QuotaViewState } from "../acp/quota.js";
import { formatStatusLineQuota } from "./quota-format.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";
import { severityColor } from "./token-format.js";
import type { ContextUsage } from "../types/acp.js";

const REMOTE_TEXT = "⇄ remote";

export const STATUS_HINT_INTERVAL_MS = 6000;

export const STATUS_HINTS: readonly string[] = [
  "← sessions · /help · Ctrl+C×2 exit",
  "/model · /permissions-mode · /thought · Esc cancel",
  "/usage · /quota · /context · /compact · /clear",
];

export interface StatusLineProps {
  contextUsage: ContextUsage | null;
  /** Active model id, used to pick the quota pool to show. */
  modelId?: string;
  /** Optional transient status notice (e.g. "Press Ctrl+C again to exit"). */
  notice?: string | null;
  /** True while the active session has a turn in progress. */
  isTurnRunning?: boolean;
  /** Account quota state; the compact segment is hidden when unavailable. */
  quotaState?: QuotaViewState | null;
  /** Show the `⇄ remote` segment while the remote-control daemon is active. */
  remoteActive?: boolean;
  /** Auto-compact override `agy acp` was launched with (null = default window). */
  launchAutoCompact: ParsedAutoCompactOverride | null;
}

/**
 * Render the persistent 1-row bottom status line showing a rotating hint (or transient notice), and context window occupancy.
 */
export function StatusLine({
  contextUsage,
  modelId,
  notice = null,
  isTurnRunning = false,
  quotaState = null,
  remoteActive = false,
  launchAutoCompact,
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
    const pct = computeAutoCompactPercent(
      contextUsage.used,
      resolveAutoCompactWindow(contextUsage.size, launchAutoCompact).windowTokens,
    );
    ctxText = `Ctx: ${pct}%`;
    ctxColor = severityColor(pct);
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

  // Drop the remote segment before the quota segment when narrow.
  const quotaLen = quota ? quota.text.length + 3 : 0;
  const showRemote = remoteActive && ctxText.length + quotaLen + REMOTE_TEXT.length + 3 + 27 <= columns;

  const leftText =
    notice ??
    (isTurnRunning
      ? "Esc to interrupt"
      : (STATUS_HINTS[hintIndex % STATUS_HINTS.length] ?? ""));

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
        {showRemote ? (
          <Text color="green" wrap="truncate">
            {REMOTE_TEXT}
            <Text dimColor>{" · "}</Text>
          </Text>
        ) : null}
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
