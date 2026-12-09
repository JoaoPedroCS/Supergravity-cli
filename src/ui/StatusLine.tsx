import React from "react";
import { Box, Text, useStdout } from "ink";
import type { QuotaViewState } from "../acp/quota.js";
import { formatStatusLineQuota } from "./quota-format.js";
import { useTheme } from "./theme.js";
import { usageColor } from "./usage-color.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";
import { formatModelWindow, formatTokenCount, severityColor } from "./token-format.js";
import type { ContextUsage } from "../types/acp.js";

const REMOTE_TEXT = "⇄ remote";
const SHORTCUT_FULL_TEXT = "? for shortcuts";
const SHORTCUT_SHORT_TEXT = "?";
const SEP = " · ";
const LEFT_RESERVE = 16;

export interface StatusLineContextDisplay {
  text: string;
  color: "red" | "yellow" | undefined;
}

/**
 * Format context usage in compact token units (`Ctx: 42k / 1M` or `Ctx: 42k`)
 * while preserving auto-compact percentage thresholds for severity coloring.
 */
export function formatStatusLineContext(
  contextUsage: ContextUsage | null,
  launchAutoCompact: ParsedAutoCompactOverride | null,
): StatusLineContextDisplay {
  if (!contextUsage) {
    return { text: "Ctx: —", color: undefined };
  }
  const { windowTokens } = resolveAutoCompactWindow(contextUsage.size, launchAutoCompact);
  const pct = computeAutoCompactPercent(contextUsage.used, windowTokens);
  const usedText = formatTokenCount(contextUsage.used);
  const text =
    windowTokens > 0
      ? `Ctx: ${usedText} / ${formatModelWindow(windowTokens)}`
      : `Ctx: ${usedText}`;
  return { text, color: severityColor(pct) };
}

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
 * Render the persistent 1-row bottom status line showing transient notices or turn-interrupt hint on the left,
 * and remote/quota/context occupancy plus `? for shortcuts` on the right.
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
  const { text: ctxText, color: ctxColor } = formatStatusLineContext(
    contextUsage,
    launchAutoCompact,
  );
  const leftText = notice ?? (isTurnRunning ? "Esc to interrupt" : "");

  const { colorMode } = useTheme();
  const { stdout } = useStdout();
  const columns = (stdout as { columns?: number } | undefined)?.columns ?? 80;
  let quota = formatStatusLineQuota(quotaState, modelId ? { modelId } : {});
  let showRemote = remoteActive;
  let shortcutText = SHORTCUT_FULL_TEXT;

  const rightBudget = Math.max(0, columns - 4 - Math.max(leftText.length, LEFT_RESERVE));
  const rightWidth = (): number =>
    (showRemote ? REMOTE_TEXT.length + SEP.length : 0) +
    (quota ? quota.text.length + SEP.length : 0) +
    ctxText.length +
    SEP.length +
    shortcutText.length;

  if (rightWidth() > rightBudget) {
    shortcutText = SHORTCUT_SHORT_TEXT;
  }
  if (showRemote && rightWidth() > rightBudget) {
    showRemote = false;
  }
  if (quota && rightWidth() > rightBudget) {
    quota = null;
  }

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
            <Text dimColor>{SEP}</Text>
          </Text>
        ) : null}
        {quota ? (
          <Text color={usageColor(quota.percent, colorMode)} dimColor={quota.dim} wrap="truncate">
            {quota.text}
            <Text dimColor>{SEP}</Text>
          </Text>
        ) : null}
        <Text color={ctxColor} dimColor={ctxColor === undefined} wrap="truncate">
          {ctxText}
        </Text>
        <Text dimColor wrap="truncate">
          {`${SEP}${shortcutText}`}
        </Text>
      </Box>
    </Box>
  );
}
