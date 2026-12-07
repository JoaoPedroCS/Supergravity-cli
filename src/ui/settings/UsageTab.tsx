import React from "react";
import { Box, Text } from "ink";
import type { AccountTier } from "../../acp/agent-info.js";
import type { QuotaErrorKind, QuotaViewState } from "../../acp/quota.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../../store/auto-compact.js";
import type { SessionState } from "../../types/acp.js";
import { useTheme } from "../theme.js";
import {
  formatQuotaBar,
  formatQuotaRing,
  formatResetTime,
  formatUpdatedAgo,
} from "../quota-format.js";
import {
  formatAutoCompactLine,
  formatContextPercent,
  formatTokenCount,
  severityColor,
} from "../token-format.js";

const QUOTA_ERROR_MESSAGES: Record<Exclude<QuotaErrorKind, "too_old">, string> = {
  auth: "Sign in by running `agy` in a terminal",
  timeout: "Timed out reading quota from agy",
  error: "Couldn't read quota from agy",
};

function formatBucketLabel(windowName: string, fallbackName?: string): string {
  if (windowName === "5h") return "5h";
  if (windowName === "weekly") return "Weekly";
  return fallbackName ?? windowName;
}

function formatBucketSummary(
  bucket: NonNullable<QuotaViewState["snapshot"]>["groups"][number]["buckets"][number],
  withColon: boolean,
): string {
  const label = formatBucketLabel(bucket.window, bucket.name);
  const sep = withColon ? ": " : " ";
  return `${formatQuotaRing(bucket.usedPercent)} ${label}${sep}${bucket.usedPercent}% used (${formatResetTime(bucket.resetTime)})`;
}

const BAR_LABEL_WIDTH = 6;
const BAR_MIN_WIDTH = 10;
const BAR_MAX_WIDTH = 40;
// Indent, label, spaces and the longest tail: " 100% used · resets in 6d 23h".
const BAR_RESERVED_COLUMNS = 2 + BAR_LABEL_WIDTH + 1 + 30;

/** Bar width that fits the modal's inner width next to the label and reset text. */
export function usageBarWidth(innerColumns: number | null): number {
  if (innerColumns === null || !Number.isFinite(innerColumns)) return 20;
  return Math.min(
    BAR_MAX_WIDTH,
    Math.max(BAR_MIN_WIDTH, Math.floor(innerColumns) - BAR_RESERVED_COLUMNS),
  );
}

function QuotaBarRow({
  bucket,
  barWidth,
  accent,
}: {
  bucket: NonNullable<QuotaViewState["snapshot"]>["groups"][number]["buckets"][number];
  barWidth: number;
  accent: string | undefined;
}): React.JSX.Element {
  const severity = severityColor(bucket.usedPercent);
  const { filled, empty } = formatQuotaBar(bucket.usedPercent, barWidth);
  const label = formatBucketLabel(bucket.window, bucket.name).padEnd(BAR_LABEL_WIDTH);
  const pct = `${bucket.usedPercent}%`.padStart(4);
  return (
    <Text wrap="truncate">
      {`  ${label} `}
      <Text color={severity ?? accent}>{filled}</Text>
      <Text dimColor>{empty}</Text>
      <Text color={severity}>{` ${pct} used`}</Text>
      <Text dimColor>{` · ${formatResetTime(bucket.resetTime)}`}</Text>
    </Text>
  );
}

function formatSessionTokensText(session: SessionState): string {
  const totals = session.sessionUsage;
  if (!totals || totals.turns <= 0) {
    return "Session tokens: no completed turns yet";
  }
  const parts = [
    `${formatTokenCount(totals.inputTokens)} in`,
    `${formatTokenCount(totals.outputTokens)} out`,
  ];
  const cachedTotal = totals.cachedReadTokens + totals.cachedWriteTokens;
  if (cachedTotal > 0) {
    parts.push(`${formatTokenCount(cachedTotal)} cached`);
  }
  if (totals.thoughtTokens > 0) {
    parts.push(`${formatTokenCount(totals.thoughtTokens)} thought`);
  }
  const turnLabel = totals.turns === 1 ? "1 turn" : `${totals.turns} turns`;
  return `Session tokens (${turnLabel}): ${parts.join(" · ")}`;
}

export function UsageTabView({
  session,
  accountTier,
  quotaState,
  launchAutoCompact,
  contentBudget,
  innerColumns = null,
}: {
  session: SessionState;
  accountTier?: AccountTier | null;
  quotaState: QuotaViewState | null;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  contentBudget: number | null;
  /** Usable width inside the modal border and padding; null falls back to a 20-cell bar. */
  innerColumns?: number | null;
}): React.JSX.Element {
  const { accent } = useTheme();
  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  const sessionLine = formatSessionTokensText(session);
  let contextLine = "Context window: —";
  let autoCompactLine: string | null = null;
  if (session.contextUsage) {
    const used = Math.max(0, session.contextUsage.used);
    const size = session.contextUsage.size;
    const pct = size > 0 ? formatContextPercent(used, size) : "0";
    contextLine = `Context window: ${formatTokenCount(used)} / ${formatTokenCount(size)} (${pct}%)`;
    if (size > 0) {
      const autoCompact = resolveAutoCompactWindow(size, launchAutoCompact);
      const autoPct = computeAutoCompactPercent(
        session.contextUsage.used,
        autoCompact.windowTokens,
      );
      autoCompactLine = formatAutoCompactLine(autoPct, autoCompact, size);
    }
  }
  const combinedContextLine = autoCompactLine
    ? `${contextLine} · ${autoCompactLine}`
    : contextLine;

  const estimatedFullQuotaRows = quotaState?.snapshot
    ? quotaState.snapshot.groups.reduce(
        (sum, g) => sum + 1 + g.buckets.length,
        1 + (quotaState.error ? 1 : 0),
      )
    : 1;
  const estimatedFullRows =
    estimatedFullQuotaRows + 1 + 2 + (autoCompactLine ? 1 : 0) + (accountTier ? 1 : 0);
  const isCompact =
    contentBudget !== null && contentBudget < estimatedFullRows;
  const isUltraCompact = contentBudget !== null && contentBudget < 5;

  const quotaNodes: React.JSX.Element[] = [];
  if (!quotaState) {
    quotaNodes.push(
      <Text key="q-unavail" dimColor wrap="truncate">
        Account quota: unavailable
      </Text>,
    );
  } else if (!quotaState.enabled) {
    quotaNodes.push(
      <Text key="q-off" dimColor wrap="truncate">
        Quota is off. Enable in Config or run /quota on.
      </Text>,
    );
  } else if (quotaState.error === "too_old") {
    quotaNodes.push(
      <Text key="q-old" color="yellow" wrap="truncate">
        Quota needs agy 1.5.22 or newer. Run `agy update`.
      </Text>,
    );
  } else if (quotaState.snapshot) {
    const { snapshot } = quotaState;
    if (isUltraCompact) {
      const groupSummaries = snapshot.groups.map((group) => {
        const bucketsStr = group.buckets
          .map((b) => formatBucketSummary(b, false))
          .join(" · ");
        return `${group.name}: ${bucketsStr}`;
      });
      quotaNodes.push(
        <Text key="q-ultra" wrap="truncate">
          {groupSummaries.join(" | ")}
        </Text>,
      );
    } else if (isCompact) {
      for (const group of snapshot.groups) {
        const bucketsStr = group.buckets
          .map((b) => formatBucketSummary(b, true))
          .join(" · ");
        quotaNodes.push(
          <Text key={`g-${group.name}`} wrap="truncate">
            <Text bold>{group.name}: </Text>
            <Text>{bucketsStr}</Text>
          </Text>,
        );
      }
      quotaNodes.push(
        <Text key="q-upd" dimColor wrap="truncate">
          {`${formatUpdatedAgo(snapshot.fetchedAt)}${quotaState.loading ? " (refreshing…)" : ""}`}
        </Text>,
      );
    } else {
      for (const group of snapshot.groups) {
        quotaNodes.push(
          <Text key={`gh-${group.name}`} bold wrap="truncate">
            {group.name}
          </Text>,
        );
        const barWidth = usageBarWidth(innerColumns);
        for (const bucket of group.buckets) {
          quotaNodes.push(
            <QuotaBarRow
              key={`gb-${group.name}-${bucket.id}`}
              bucket={bucket}
              barWidth={barWidth}
              accent={accent}
            />,
          );
        }
      }
      quotaNodes.push(
        <Text key="q-upd" dimColor wrap="truncate">
          {`${formatUpdatedAgo(snapshot.fetchedAt)}${quotaState.loading ? " (refreshing…)" : ""}`}
        </Text>,
      );
      if (quotaState.error) {
        quotaNodes.push(
          <Text key="q-err" color="yellow" wrap="truncate">
            {`Last refresh failed: ${QUOTA_ERROR_MESSAGES[quotaState.error]}`}
          </Text>,
        );
      }
    }
  } else if (quotaState.loading) {
    quotaNodes.push(
      <Text key="q-load" dimColor wrap="truncate">
        Checking account quota...
      </Text>,
    );
  } else if (quotaState.error) {
    quotaNodes.push(
      <Text key="q-err" color="yellow" wrap="truncate">
        {QUOTA_ERROR_MESSAGES[quotaState.error]}
      </Text>,
    );
  } else {
    quotaNodes.push(
      <Text key="q-empty" dimColor wrap="truncate">
        Quota not loaded yet. Press r to refresh.
      </Text>,
    );
  }

  if (accountTier) {
    quotaNodes.unshift(
      <Text key="plan" wrap="truncate">
        {`Plan: ${accountTier.name.replace(/\s+/g, " ")}`}
      </Text>,
    );
  }

  if (isUltraCompact) {
    const updatedText = quotaState?.snapshot
      ? ` · ${formatUpdatedAgo(quotaState.snapshot.fetchedAt)}`
      : "";
    const rows: React.JSX.Element[] = [
      ...quotaNodes,
      <Text key="s-tok" wrap="truncate">
        {`${sessionLine}${updatedText}`}
      </Text>,
      <Text key="s-ctx" wrap="truncate">
        {combinedContextLine}
      </Text>,
    ].slice(0, contentBudget);
    return (
      <Box flexDirection="column" overflow="hidden">
        {rows}
      </Box>
    );
  }

  if (isCompact) {
    const rows: React.JSX.Element[] = [
      ...quotaNodes,
      <Text key="s-tok" wrap="truncate">
        {sessionLine}
      </Text>,
      <Text key="s-ctx" wrap="truncate">
        {combinedContextLine}
      </Text>,
    ].slice(0, contentBudget);
    return (
      <Box flexDirection="column" overflow="hidden">
        {rows}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" overflow="hidden">
      {quotaNodes}
      <Box flexDirection="column" marginTop={1} overflow="hidden">
        <Text wrap="truncate">{sessionLine}</Text>
        <Text wrap="truncate">{contextLine}</Text>
        {autoCompactLine ? <Text wrap="truncate">{autoCompactLine}</Text> : null}
      </Box>
    </Box>
  );
}
