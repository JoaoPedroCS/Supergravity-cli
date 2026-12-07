import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { QuotaErrorKind, QuotaViewState } from "../acp/quota.js";
import {
  computeAutoCompactPercent,
  parseAutoCompactOverride,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";
import { VALID_EFFORT_LEVELS, type EffortLevel } from "../domain/models.js";
import type { LocalConfig } from "../store/local-config.js";
import {
  summarizeStats,
  type DailyActivityPoint,
  type StatsRange,
  type StatsSummary,
  type TurnStatRecord,
} from "../store/local-stats.js";
import {
  getFirstUserPrompt,
  resolveSessionDisplayTitle,
} from "../store/session-title.js";
import type { SessionState, SessionStatus } from "../types/acp.js";
import {
  formatQuotaRing,
  formatResetTime,
  formatUpdatedAgo,
} from "./quota-format.js";
import {
  adjustScrollWindow,
  collapseWhitespace,
  padRight,
  truncateText,
} from "./slash-menu-layout.js";
import { formatContextPercent, formatTokenCount, severityColor } from "./token-format.js";
import { isSgrMouseSequence } from "./terminal.js";

export type SettingsTab = "status" | "config" | "usage" | "stats";

export interface SettingsModalProps {
  initialTab: SettingsTab;
  session: SessionState;
  overrideTitle?: string;
  workspaceRoot: string;
  appVersion?: string;
  agyVersion?: string;
  localConfig: LocalConfig;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  quotaState: QuotaViewState | null;
  statsTurns: readonly TurnStatRecord[];
  maxHeightRows?: number;
  columns?: number;
  onToggleQuota: (enabled: boolean) => void;
  onRefreshQuota: () => void;
  onChangeDefaultEffort: (effort: EffortLevel | undefined) => void;
  onChangeStickyHeader: (sticky: boolean) => void;
  onChangeAutoCompactOverride: (override: string | undefined) => void;
  onClose: () => void;
}

export const SETTINGS_TABS: readonly SettingsTab[] = [
  "status",
  "config",
  "usage",
  "stats",
];

const TAB_LABELS: Record<SettingsTab, string> = {
  status: "Status",
  config: "Config",
  usage: "Usage",
  stats: "Stats",
};

const STATS_RANGES: readonly StatsRange[] = ["all", "7d", "30d"];
const RANGE_LABELS: Record<StatsRange, string> = {
  all: "All time",
  "7d": "7d",
  "30d": "30d",
};

const STATUS_LABELS: Record<SessionStatus, string> = {
  idle: "Idle",
  thinking: "Thinking...",
  working: "Working...",
  waiting_approval: "Needs Approval",
  waiting_input: "Needs Input",
  done: "Done",
  interrupted: "Interrupted",
  error: "Error",
};

const QUOTA_ERROR_MESSAGES: Record<Exclude<QuotaErrorKind, "too_old">, string> = {
  auth: "Sign in by running `agy` in a terminal",
  timeout: "Timed out reading quota from agy",
  error: "Couldn't read quota from agy",
};

const EFFORT_CYCLE: readonly (EffortLevel | undefined)[] = [
  undefined,
  ...VALID_EFFORT_LEVELS,
];

interface OuterLayout {
  showBorder: boolean;
  showSpacer: boolean;
  showFooter: boolean;
  contentBudget: number | null;
}

function resolveOuterLayout(maxHeightRows?: number): OuterLayout {
  if (maxHeightRows === undefined || !Number.isFinite(maxHeightRows)) {
    return {
      showBorder: true,
      showSpacer: true,
      showFooter: true,
      contentBudget: null,
    };
  }
  const budget = Math.max(1, Math.floor(maxHeightRows));
  if (budget >= 11) {
    return {
      showBorder: true,
      showSpacer: true,
      showFooter: true,
      contentBudget: budget - 6,
    };
  }
  if (budget >= 9) {
    return {
      showBorder: true,
      showSpacer: false,
      showFooter: false,
      contentBudget: budget - 3,
    };
  }
  return {
    showBorder: false,
    showSpacer: false,
    showFooter: false,
    contentBudget: budget - 1,
  };
}

function sanitizePrintableInput(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f]/g, "");
}

function formatBucketLabel(windowName: string, fallbackName?: string): string {
  if (windowName === "5h") return "5h";
  if (windowName === "weekly") return "Weekly";
  return fallbackName ?? windowName;
}

function formatLocalDateKeyFromDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function intensityGlyph(tokens: number, maxTokens: number): string {
  if (tokens <= 0 || maxTokens <= 0) {
    return "·";
  }
  const ratio = tokens / maxTokens;
  if (ratio <= 0.25) return "░";
  if (ratio <= 0.5) return "▒";
  if (ratio <= 0.75) return "▓";
  return "█";
}

function buildHeatmapGrid(
  heatmap: readonly DailyActivityPoint[],
  maxWeeks: number,
  rowsCount: 7 | 1,
  now: number = Date.now(),
): string[] {
  const byDate = new Map<string, number>();
  let maxDayTokens = 0;
  for (const pt of heatmap) {
    byDate.set(pt.dateKey, pt.tokens);
    if (pt.tokens > maxDayTokens) {
      maxDayTokens = pt.tokens;
    }
  }

  const today = new Date(now);
  const todayNoon = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate(),
    12,
  );
  const todayDow = todayNoon.getDay();
  const safeWeeks = Math.max(1, Math.min(53, Math.floor(maxWeeks)));
  const totalDaysBeforeToday = (safeWeeks - 1) * 7 + todayDow;

  if (rowsCount === 1) {
    const weekTotals: number[] = [];
    let maxWeekTokens = 0;
    for (let col = 0; col < safeWeeks; col += 1) {
      let sum = 0;
      for (let dow = 0; dow < 7; dow += 1) {
        const offset = -totalDaysBeforeToday + col * 7 + dow;
        if (offset > 0) continue;
        const d = new Date(
          todayNoon.getFullYear(),
          todayNoon.getMonth(),
          todayNoon.getDate() + offset,
          12,
        );
        sum += byDate.get(formatLocalDateKeyFromDate(d)) ?? 0;
      }
      weekTotals.push(sum);
      if (sum > maxWeekTokens) {
        maxWeekTokens = sum;
      }
    }
    return [
      weekTotals.map((t) => intensityGlyph(t, maxWeekTokens)).join(""),
    ];
  }

  const rows: string[] = [];
  for (let dow = 0; dow < 7; dow += 1) {
    let line = "";
    for (let col = 0; col < safeWeeks; col += 1) {
      const offset = -totalDaysBeforeToday + col * 7 + dow;
      if (offset > 0) {
        line += " ";
        continue;
      }
      const d = new Date(
        todayNoon.getFullYear(),
        todayNoon.getMonth(),
        todayNoon.getDate() + offset,
        12,
      );
      const tokens = byDate.get(formatLocalDateKeyFromDate(d)) ?? 0;
      line += intensityGlyph(tokens, maxDayTokens);
    }
    rows.push(line);
  }
  return rows;
}

function HeatmapLine({
  prefix,
  cells,
}: {
  prefix?: string;
  cells: string;
}): React.JSX.Element {
  const segments: Array<{ ch: string; text: string }> = [];
  for (const ch of cells) {
    const prev = segments[segments.length - 1];
    if (prev && prev.ch === ch) {
      prev.text += ch;
    } else {
      segments.push({ ch, text: ch });
    }
  }
  return (
    <Box flexDirection="row" flexShrink={0} overflow="hidden">
      <Text wrap="truncate">
        {prefix ? <Text dimColor>{prefix}</Text> : null}
        {segments.map((seg, idx) => (
          <Text
            key={idx}
            color={
              seg.ch === "█"
                ? "greenBright"
                : seg.ch === "▓"
                  ? "green"
                  : seg.ch === "▒"
                    ? "cyan"
                    : seg.ch === "░"
                      ? "blue"
                      : undefined
            }
            dimColor={seg.ch === "·"}
          >
            {seg.text}
          </Text>
        ))}
      </Text>
    </Box>
  );
}

interface ConfigListLayout {
  showTopLine: boolean;
  listBudget: number | null;
  windowCap: number;
}

function resolveConfigListLayout({
  rowCount,
  editingAutoCompact,
  editError,
  searchQueryLength,
  searchFocused,
  contentBudget,
}: {
  rowCount: number;
  editingAutoCompact: boolean;
  editError: string | null;
  searchQueryLength: number;
  searchFocused: boolean;
  contentBudget: number | null;
}): ConfigListLayout {
  const showTopLine =
    editingAutoCompact ||
    contentBudget === null ||
    contentBudget >= 4 ||
    searchQueryLength > 0 ||
    searchFocused;

  const topLinesCount =
    (showTopLine ? 1 : 0) +
    (editingAutoCompact &&
    editError &&
    (contentBudget === null || contentBudget >= 2)
      ? 1
      : 0);

  const listBudget =
    contentBudget === null ? null : Math.max(0, contentBudget - topLinesCount);

  const windowCap =
    listBudget === null || rowCount <= listBudget
      ? Math.max(1, rowCount)
      : Math.max(1, listBudget - 1);

  return { showTopLine, listBudget, windowCap };
}

interface ConfigSettingRow {
  id: "quota" | "effort" | "header" | "autocompact";
  label: string;
  value: string;
  note?: string;
  searchText: string;
}

function buildConfigRows(localConfig: LocalConfig, launchAutoCompact: ParsedAutoCompactOverride | null): ConfigSettingRow[] {
  return [
    {
      id: "quota",
      label: "Quota polling",
      value: localConfig.quotaEnabled ? "on" : "off",
      note: "Poll account quota via agy usage",
      searchText: "quota polling usage",
    },
    {
      id: "effort",
      label: "Default effort",
      value: localConfig.defaultEffort ?? "default",
      note: "Default reasoning effort on launch",
      searchText: "default effort thought reasoning",
    },
    {
      id: "header",
      label: "Session header",
      value: localConfig.stickyHeader ? "pinned" : "scroll with chat",
      note: "Keep header pinned or scroll with chat",
      searchText: "session header sticky pinned scroll",
    },
    {
      id: "autocompact",
      label: "Auto-compact threshold",
      value: localConfig.autoCompactOverride ?? "default (400K)",
      ...(localConfig.autoCompactOverride !== launchAutoCompact?.normalized ? { note: "Applies on next launch" } : {}),
      searchText: "auto-compact threshold compact window",
    },
  ];
}

function StatusTabView({
  session,
  overrideTitle,
  workspaceRoot,
  appVersion,
  agyVersion,
  contentBudget,
}: {
  session: SessionState;
  overrideTitle?: string;
  workspaceRoot: string;
  appVersion?: string;
  agyVersion?: string;
  contentBudget: number | null;
}): React.JSX.Element {
  const displayTitle = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: getFirstUserPrompt(session.entries),
    overrideTitle,
  });
  const modelName =
    collapseWhitespace(
      session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
        (session.modelId || "default"),
    ) || "default";
  const effortName =
    collapseWhitespace(
      session.availableThoughtLevels.find((t) => t.value === session.thoughtLevel)
        ?.name ?? (session.thoughtLevel || "fixed"),
    ) || "fixed";
  const modeName =
    collapseWhitespace(
      session.availableModes.find((m) => m.id === session.modeId)?.name ??
        (session.modeId || "default"),
    ) || "default";

  const appVerText = appVersion
    ? appVersion.startsWith("v")
      ? appVersion
      : `v${appVersion}`
    : "unknown";
  const agyVerText = agyVersion ?? "unknown";
  const statusLabel = STATUS_LABELS[session.status];
  const agyStatusText =
    session.status === "error"
      ? session.errorMessage
        ? `error (${collapseWhitespace(session.errorMessage)})`
        : "error"
      : `connected · ${statusLabel}`;
  const cwdText = session.cwd || workspaceRoot;

  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  let lines: string[];
  if (contentBudget !== null && contentBudget <= 4) {
    lines = [
      `App: Supergravity ${appVerText} · agy: ${agyVerText} (${agyStatusText})`,
      `Session: ${displayTitle.text} (${session.sessionId}) · CWD: ${cwdText}`,
      `Model: ${modelName} · Effort: ${effortName} · Mode: ${modeName}`,
    ].slice(0, contentBudget);
  } else if (contentBudget === 5) {
    lines = [
      `App: Supergravity ${appVerText} · agy: ${agyVerText} (${agyStatusText})`,
      `Session: ${displayTitle.text} (${session.sessionId})`,
      `CWD: ${cwdText}`,
      `Model: ${modelName} · Effort: ${effortName}`,
      `Mode: ${modeName}`,
    ];
  } else {
    lines = [
      `App: Supergravity ${appVerText}`,
      `agy: ${agyVerText} (${agyStatusText})`,
      `Session: ${displayTitle.text} (${session.sessionId})`,
      `CWD: ${cwdText}`,
      `Model: ${modelName} · Effort: ${effortName}`,
      `Mode: ${modeName}`,
    ];
  }

  return (
    <Box flexDirection="column" overflow="hidden">
      {lines.map((line, idx) => (
        <Text key={idx} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  );
}

function ConfigTabView({
  rows,
  selectedIndex,
  windowStart,
  searchQuery,
  searchFocused,
  editingAutoCompact,
  editBuffer,
  editError,
  contentBudget,
  listLayout,
}: {
  rows: readonly ConfigSettingRow[];
  selectedIndex: number;
  windowStart: number;
  searchQuery: string;
  searchFocused: boolean;
  editingAutoCompact: boolean;
  editBuffer: string;
  editError: string | null;
  contentBudget: number | null;
  listLayout: ConfigListLayout;
}): React.JSX.Element {
  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  const { showTopLine, listBudget, windowCap } = listLayout;

  let visibleRows: readonly ConfigSettingRow[] = rows;
  let aboveCount = 0;
  let belowCount = 0;

  if (listBudget !== null && rows.length > 0) {
    if (listBudget === 0) {
      visibleRows = [];
    } else if (rows.length <= listBudget) {
      visibleRows = rows;
    } else if (listBudget === 1) {
      const idx = Math.max(0, Math.min(selectedIndex, rows.length - 1));
      visibleRows = [rows[idx]!];
    } else {
      const clampedStart = adjustScrollWindow(
        windowStart,
        selectedIndex,
        rows.length,
        windowCap,
      );
      visibleRows = rows.slice(clampedStart, clampedStart + windowCap);
      aboveCount = clampedStart;
      belowCount = Math.max(0, rows.length - (clampedStart + visibleRows.length));
    }
  }

  const indicatorParts = [
    aboveCount > 0 ? `↑ ${aboveCount} more` : null,
    belowCount > 0 ? `↓ ${belowCount} more` : null,
  ].filter(Boolean);
  const indicatorLine = indicatorParts.join(" · ");

  return (
    <Box flexDirection="column" overflow="hidden">
      {showTopLine ? (
        editingAutoCompact ? (
          <Box flexDirection="column" overflow="hidden">
            <Text wrap="truncate">
              <Text bold color="cyan">
                Auto-compact threshold:{" "}
              </Text>
              <Text>{editBuffer}</Text>
              <Text inverse> </Text>
              {editError && contentBudget === 1 ? (
                <Text color="red">{` · ${editError}`}</Text>
              ) : (
                <Text dimColor>
                  {"  (Enter save · Esc cancel · Applies on next launch)"}
                </Text>
              )}
            </Text>
            {editError && (contentBudget === null || contentBudget >= 2) ? (
              <Text color="red" wrap="truncate">
                {editError}
              </Text>
            ) : null}
          </Box>
        ) : (
          <Text wrap="truncate">
            <Text dimColor>Search: </Text>
            <Text>
              {searchQuery.length > 0
                ? searchQuery
                : searchFocused
                  ? ""
                  : "(type or / to filter)"}
            </Text>
            {searchFocused ? <Text inverse> </Text> : null}
          </Text>
        )
      ) : null}

      {listBudget === 0 ? null : rows.length === 0 ? (
        <Text dimColor wrap="truncate">
          {`No settings match "${searchQuery}".`}
        </Text>
      ) : (
        <Box flexDirection="column" overflow="hidden">
          {visibleRows.map((item) => {
            const actualIndex = rows.indexOf(item);
            const isSelected = actualIndex === selectedIndex;
            const showNote =
              item.id === "autocompact" ||
              (contentBudget === null || contentBudget >= 5);
            return (
              <Box key={item.id} flexDirection="row" gap={1} overflow="hidden">
                <Box flexShrink={0}>
                  <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
                    {`${isSelected ? "❯" : " "} ${item.label}: `}
                  </Text>
                  <Text color={isSelected ? "green" : undefined}>{item.value}</Text>
                </Box>
                {showNote && item.note ? (
                  <Box flexShrink={1} overflow="hidden">
                    <Text dimColor wrap="truncate">
                      {`· ${item.note}`}
                    </Text>
                  </Box>
                ) : null}
              </Box>
            );
          })}
          {indicatorLine ? (
            <Text dimColor wrap="truncate">
              {indicatorLine}
            </Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
}

function formatBucketSummary(
  bucket: NonNullable<QuotaViewState["snapshot"]>["groups"][number]["buckets"][number],
  withColon: boolean,
): string {
  const label = formatBucketLabel(bucket.window, bucket.name);
  const sep = withColon ? ": " : " ";
  return `${formatQuotaRing(bucket.usedPercent)} ${label}${sep}${bucket.usedPercent}% used (${formatResetTime(bucket.resetTime)})`;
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

function UsageTabView({
  session,
  quotaState,
  launchAutoCompact,
  contentBudget,
}: {
  session: SessionState;
  quotaState: QuotaViewState | null;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  contentBudget: number | null;
}): React.JSX.Element {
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
      const autoPct = computeAutoCompactPercent(session.contextUsage.used, autoCompact.windowTokens);
      autoCompactLine = `Auto-compact (${autoCompact.label}): ${autoPct}%${autoCompact.isOverride ? " (custom)" : ""}`;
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
    estimatedFullQuotaRows + 1 + 2 + (autoCompactLine ? 1 : 0);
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
        for (const bucket of group.buckets) {
          const color = severityColor(bucket.usedPercent);
          quotaNodes.push(
            <Text key={`gb-${group.name}-${bucket.id}`} color={color} wrap="truncate">
              {`  ${formatBucketSummary(bucket, true)}`}
            </Text>,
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

function StatsTabView({
  statsTurns,
  summary,
  statsRange,
  safeColumns,
  showBorder,
  contentBudget,
}: {
  statsTurns: readonly TurnStatRecord[];
  summary: StatsSummary;
  statsRange: StatsRange;
  safeColumns: number;
  showBorder: boolean;
  contentBudget: number | null;
}): React.JSX.Element {
  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  const heatmapWidth = Math.max(1, safeColumns - (showBorder ? 4 : 2));
  const innerCols = Math.max(20, heatmapWidth);
  const rangeLabel = RANGE_LABELS[statsRange];

  if (statsTurns.length === 0) {
    const emptyRows: React.JSX.Element[] = [
      <Text key="range" wrap="truncate">
        <Text bold>Range: </Text>
        <Text color="cyan">{rangeLabel}</Text>
        <Text dimColor> (t to cycle)</Text>
      </Text>,
      <Text key="empty" dimColor wrap="truncate">
        No turns recorded yet.
      </Text>,
    ];
    return (
      <Box flexDirection="column" overflow="hidden">
        {contentBudget !== null ? emptyRows.slice(0, contentBudget) : emptyRows}
      </Box>
    );
  }

  const cachedTotal = summary.cachedReadTokens + summary.cachedWriteTokens;
  const maxPerDay = Math.max(
    1,
    ...summary.perModel.map((m) => m.tokensPerDay),
  );
  const nameColWidth = Math.min(26, Math.max(10, Math.floor(innerCols * 0.36)));
  const barWidth = Math.max(4, Math.min(14, innerCols - nameColWidth - 18));

  const formatModelBarLine = (m: (typeof summary.perModel)[number]): string => {
    const ratio = m.tokensPerDay / maxPerDay;
    const filled =
      m.tokensPerDay > 0 ? Math.max(1, Math.round(ratio * barWidth)) : 0;
    const bar = "█".repeat(filled) + "░".repeat(Math.max(0, barWidth - filled));
    const name = padRight(truncateText(m.modelId, nameColWidth), nameColWidth);
    const rate = `${formatTokenCount(Math.round(m.tokensPerDay))}/day`;
    return `${name} ${bar} ${rate}`;
  };

  const totalLine = `Total: ${formatTokenCount(summary.totalTokens)} tokens · Sessions: ${summary.sessions} · Turns: ${summary.turns} · Active days: ${summary.activeDays}`;
  const favoriteLine = `Favorite: ${summary.favoriteModelId ?? "—"} · Streaks: ${summary.currentStreakDays}d current / ${summary.longestStreakDays}d longest`;
  const breakdownLine = `Breakdown: ${formatTokenCount(summary.inputTokens)} in · ${formatTokenCount(summary.outputTokens)} out · ${formatTokenCount(cachedTotal)} cached · ${formatTokenCount(summary.thoughtTokens)} thought`;

  const fullMode = contentBudget === null || contentBudget >= 17;
  if (fullMode) {
    const showDayLabels = heatmapWidth >= 32;
    const prefixW = showDayLabels ? 4 : 0;
    const gridRows = buildHeatmapGrid(
      summary.heatmap,
      Math.max(1, heatmapWidth - prefixW),
      7,
    );
    const dayLabels = ["Sun ", "    ", "Tue ", "    ", "Thu ", "    ", "Sat "];
    const maxModelRows =
      contentBudget === null ? 4 : Math.max(1, contentBudget - 15);
    const shownModels = summary.perModel.slice(0, maxModelRows);

    return (
      <Box flexDirection="column" overflow="hidden">
        <Box flexDirection="row" justifyContent="space-between" overflow="hidden">
          <Text wrap="truncate">
            <Text bold>Range: </Text>
            <Text color="cyan">{rangeLabel}</Text>
            <Text dimColor> (t to cycle)</Text>
          </Text>
          <Text dimColor wrap="truncate">
            Less · ░ ▒ ▓ █ More
          </Text>
        </Box>

        <Box flexDirection="column" overflow="hidden">
          {gridRows.map((rowCells, idx) => (
            <HeatmapLine
              key={idx}
              prefix={showDayLabels ? dayLabels[idx] : undefined}
              cells={rowCells}
            />
          ))}
        </Box>

        <Box flexDirection="column" marginTop={1} overflow="hidden">
          <Text wrap="truncate">{totalLine}</Text>
          <Text wrap="truncate">{favoriteLine}</Text>
          <Text wrap="truncate">{breakdownLine}</Text>
        </Box>

        {shownModels.length > 0 ? (
          <Box flexDirection="column" marginTop={1} overflow="hidden">
            <Text dimColor wrap="truncate">
              Tokens/day by model:
            </Text>
            {shownModels.map((m) => (
              <Text key={m.modelId} wrap="truncate">
                {formatModelBarLine(m)}
              </Text>
            ))}
          </Box>
        ) : null}
      </Box>
    );
  }

  // Condensed Stats view for tight budgets (contentBudget < 17)
  const stripPrefix =
    contentBudget > 5 ? "Activity (1y): " : `1y (${rangeLabel}): `;
  const stripCells =
    buildHeatmapGrid(
      summary.heatmap,
      Math.max(1, heatmapWidth - stripPrefix.length),
      1,
    )[0] ?? "";

  if (contentBudget <= 3) {
    const topModel = summary.perModel[0];
    const compactRows: React.JSX.Element[] = [
      <HeatmapLine key="hm" prefix={stripPrefix} cells={stripCells} />,
      <Text key="sum" wrap="truncate">
        {`Total: ${formatTokenCount(summary.totalTokens)} (${formatTokenCount(summary.inputTokens)} in · ${formatTokenCount(summary.outputTokens)} out · ${formatTokenCount(cachedTotal)} cached · ${formatTokenCount(summary.thoughtTokens)} thought) · Favorite: ${summary.favoriteModelId ?? "—"} · Sessions: ${summary.sessions} · Active days: ${summary.activeDays} · Streaks: ${summary.currentStreakDays}d/${summary.longestStreakDays}d`}
      </Text>,
      ...(topModel
        ? [
            <Text key="mod" wrap="truncate">
              {formatModelBarLine(topModel)}
            </Text>,
          ]
        : []),
    ].slice(0, contentBudget);
    return (
      <Box flexDirection="column" overflow="hidden">
        {compactRows}
      </Box>
    );
  }

  if (contentBudget <= 5) {
    const modelBudget = Math.max(0, contentBudget - 3);
    const mediumRows: React.JSX.Element[] = [
      <HeatmapLine key="hm" prefix={stripPrefix} cells={stripCells} />,
      <Text key="sum1" wrap="truncate">
        {`Total: ${formatTokenCount(summary.totalTokens)} · Sessions: ${summary.sessions} · Active days: ${summary.activeDays} · Streaks: ${summary.currentStreakDays}d/${summary.longestStreakDays}d · Favorite: ${summary.favoriteModelId ?? "—"}`}
      </Text>,
      <Text key="sum2" wrap="truncate">
        {breakdownLine}
      </Text>,
      ...summary.perModel.slice(0, modelBudget).map((m) => (
        <Text key={`m-${m.modelId}`} wrap="truncate">
          {formatModelBarLine(m)}
        </Text>
      )),
    ].slice(0, contentBudget);
    return (
      <Box flexDirection="column" overflow="hidden">
        {mediumRows}
      </Box>
    );
  }

  // contentBudget 6..16: range + 1-row heatmap + 3 summary lines + model bars
  const modelBudget = Math.max(0, contentBudget - 5);
  const mediumRichRows: React.JSX.Element[] = [
    <Text key="range" wrap="truncate">
      <Text bold>Range: </Text>
      <Text color="cyan">{rangeLabel}</Text>
      <Text dimColor> (t to cycle)</Text>
    </Text>,
    <HeatmapLine key="hm" prefix={stripPrefix} cells={stripCells} />,
    <Text key="sum1" wrap="truncate">
      {totalLine}
    </Text>,
    <Text key="sum2" wrap="truncate">
      {favoriteLine}
    </Text>,
    <Text key="sum3" wrap="truncate">
      {breakdownLine}
    </Text>,
    ...summary.perModel.slice(0, modelBudget).map((m) => (
      <Text key={`m-${m.modelId}`} wrap="truncate">
        {formatModelBarLine(m)}
      </Text>
    )),
  ].slice(0, contentBudget);

  return (
    <Box flexDirection="column" overflow="hidden">
      {mediumRichRows}
    </Box>
  );
}

/**
 * Tabbed Settings overlay modal (`/config`, `/usage`, `/quota`) covering
 * Status, Config, Usage, and Stats with height-aware layout condensation.
 */
export function SettingsModal({
  initialTab,
  session,
  overrideTitle,
  workspaceRoot,
  appVersion,
  agyVersion,
  localConfig,
  launchAutoCompact,
  quotaState,
  statsTurns,
  maxHeightRows,
  columns,
  onToggleQuota,
  onRefreshQuota,
  onChangeDefaultEffort,
  onChangeStickyHeader,
  onChangeAutoCompactOverride,
  onClose,
}: SettingsModalProps): React.JSX.Element {
  const { columns: windowColumns } = useWindowSize();
  const rawColumns = columns ?? windowColumns;
  const safeColumns =
    Number.isFinite(rawColumns) && rawColumns > 0
      ? Math.floor(rawColumns)
      : 80;

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [configNav, setConfigNav] = useState<{ index: number; windowStart: number }>({
    index: 0,
    windowStart: 0,
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [editingAutoCompact, setEditingAutoCompact] = useState(false);
  const [editBuffer, setEditBuffer] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [statsRange, setStatsRange] = useState<StatsRange>("all");

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const allConfigRows = useMemo(
    () => buildConfigRows(localConfig, launchAutoCompact),
    [localConfig, launchAutoCompact],
  );
  const filteredConfigRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return allConfigRows;
    return allConfigRows.filter(
      (row) =>
        row.label.toLowerCase().includes(q) ||
        row.searchText.toLowerCase().includes(q),
    );
  }, [allConfigRows, searchQuery]);

  const clampedConfigIndex =
    filteredConfigRows.length > 0
      ? ((configNav.index % filteredConfigRows.length) + filteredConfigRows.length) %
        filteredConfigRows.length
      : 0;

  const summary = useMemo(
    () => summarizeStats(statsTurns, statsRange),
    [statsTurns, statsRange],
  );

  const layout = resolveOuterLayout(maxHeightRows);
  const configLayout = resolveConfigListLayout({
    rowCount: filteredConfigRows.length,
    editingAutoCompact,
    editError,
    searchQueryLength: searchQuery.length,
    searchFocused,
    contentBudget: layout.contentBudget,
  });
  const configWindowCap = configLayout.windowCap;

  const switchTab = (delta: -1 | 1): void => {
    setActiveTab((prevTab) => {
      const currentIdx = SETTINGS_TABS.indexOf(prevTab);
      const nextIdx =
        (currentIdx + delta + SETTINGS_TABS.length) % SETTINGS_TABS.length;
      return SETTINGS_TABS[nextIdx]!;
    });
    setSearchQuery("");
    setSearchFocused(false);
    setEditingAutoCompact(false);
    setEditError(null);
  };

  const activateConfigRow = (row: ConfigSettingRow): void => {
    switch (row.id) {
      case "quota":
        onToggleQuota(!localConfig.quotaEnabled);
        break;
      case "effort": {
        const currentIdx = EFFORT_CYCLE.indexOf(localConfig.defaultEffort);
        const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % EFFORT_CYCLE.length : 1;
        onChangeDefaultEffort(EFFORT_CYCLE[nextIdx]);
        break;
      }
      case "header":
        onChangeStickyHeader(!localConfig.stickyHeader);
        break;
      case "autocompact":
        setEditBuffer(localConfig.autoCompactOverride ?? "");
        setEditError(null);
        setEditingAutoCompact(true);
        break;
    }
  };

  useInput((input, key) => {
    // 1. Inline Auto-compact threshold editor precedence
    if (activeTab === "config" && editingAutoCompact) {
      if (key.escape) {
        setEditingAutoCompact(false);
        setEditError(null);
        return;
      }
      if (key.return) {
        const trimmed = editBuffer.trim();
        if (trimmed === "" || trimmed.toLowerCase() === "default") {
          onChangeAutoCompactOverride(undefined);
          setEditingAutoCompact(false);
          setEditError(null);
          return;
        }
        const parsed = parseAutoCompactOverride(trimmed);
        if (!parsed) {
          setEditError(
            "Invalid threshold. Use tokens (300000, 300K, 0.5M), %, or default.",
          );
          return;
        }
        onChangeAutoCompactOverride(parsed.normalized);
        setEditingAutoCompact(false);
        setEditError(null);
        return;
      }
      if (key.backspace) {
        setEditBuffer((prev) => prev.slice(0, -1));
        setEditError(null);
        return;
      }
      if (
        key.ctrl ||
        key.meta ||
        key.leftArrow ||
        key.rightArrow ||
        key.upArrow ||
        key.downArrow ||
        key.tab ||
        key.delete ||
        !input ||
        input.startsWith("\u001b") ||
        isSgrMouseSequence(input)
      ) {
        return;
      }
      const clean = sanitizePrintableInput(input);
      if (clean.length > 0) {
        setEditBuffer((prev) => prev + clean);
        setEditError(null);
      }
      return;
    }

    // 2. Config tab interaction & search precedence
    if (activeTab === "config") {
      if (key.escape) {
        if (searchQuery.length > 0) {
          setSearchQuery("");
          setSearchFocused(false);
          setConfigNav({ index: 0, windowStart: 0 });
        } else if (searchFocused) {
          setSearchFocused(false);
        } else {
          onClose();
        }
        return;
      }

      if ((key.leftArrow || key.rightArrow) && searchQuery.length === 0) {
        switchTab(key.leftArrow ? -1 : 1);
        return;
      }

      if (key.upArrow || key.downArrow) {
        if (filteredConfigRows.length === 0) return;
        const delta = key.upArrow ? -1 : 1;
        const len = filteredConfigRows.length;
        setConfigNav((prev) => {
          const clampedPrev = ((prev.index % len) + len) % len;
          const nextIndex = (clampedPrev + delta + len) % len;
          const currentStart = adjustScrollWindow(
            prev.windowStart,
            clampedPrev,
            len,
            configWindowCap,
          );
          return {
            index: nextIndex,
            windowStart: adjustScrollWindow(
              currentStart,
              nextIndex,
              len,
              configWindowCap,
            ),
          };
        });
        return;
      }

      if (key.return || (input === " " && searchQuery.length === 0)) {
        const selected = filteredConfigRows[clampedConfigIndex];
        if (selected) {
          activateConfigRow(selected);
        }
        return;
      }

      if (key.backspace) {
        if (searchQuery.length > 0) {
          setSearchQuery((prev) => prev.slice(0, -1));
          setConfigNav({ index: 0, windowStart: 0 });
        } else {
          setSearchFocused(false);
        }
        return;
      }

      if (
        key.ctrl ||
        key.meta ||
        key.tab ||
        key.delete ||
        key.leftArrow ||
        key.rightArrow ||
        !input ||
        input.startsWith("\u001b") ||
        isSgrMouseSequence(input)
      ) {
        return;
      }

      let clean = sanitizePrintableInput(input);
      if (clean.length === 0) return;
      if (searchQuery.length === 0 && !searchFocused && clean.startsWith("/")) {
        setSearchFocused(true);
        clean = clean.slice(1);
        if (clean.length === 0) return;
      }
      if (searchQuery.length === 0 && clean === " ") {
        return;
      }
      setSearchFocused(true);
      setSearchQuery((prev) => prev + clean);
      setConfigNav({ index: 0, windowStart: 0 });
      return;
    }

    // 3. Shared tab & modal controls on Status / Usage / Stats
    if (key.escape) {
      onClose();
      return;
    }

    if (key.leftArrow) {
      switchTab(-1);
      return;
    }
    if (key.rightArrow) {
      switchTab(1);
      return;
    }

    if (
      activeTab === "usage" &&
      !key.ctrl &&
      !key.meta &&
      (input === "r" || input === "R")
    ) {
      onRefreshQuota();
      return;
    }

    if (
      activeTab === "stats" &&
      !key.ctrl &&
      !key.meta &&
      (input === "t" || input === "T")
    ) {
      setStatsRange((prev) => {
        const idx = STATS_RANGES.indexOf(prev);
        return STATS_RANGES[(idx + 1) % STATS_RANGES.length]!;
      });
    }
  });

  const rightHeaderHint =
    activeTab === "usage"
      ? "←/→ Tab · r Refresh · Esc Close"
      : activeTab === "stats"
        ? "←/→ Tab · t Range · Esc Close"
        : activeTab === "config"
          ? "←/→ Tab · Enter Toggle · Esc Close"
          : "←/→ Tab · Esc Close";

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder
        ? { borderStyle: "round" as const, borderColor: "cyan" }
        : {})}
      paddingX={1}
      paddingY={0}
      overflow="hidden"
    >
      <Box
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
        flexShrink={0}
        overflow="hidden"
      >
        <Box flexDirection="row" flexShrink={0}>
          {SETTINGS_TABS.map((tab, idx) => {
            const isActive = tab === activeTab;
            return (
              <React.Fragment key={tab}>
                {idx > 0 ? <Text dimColor> | </Text> : null}
                <Text
                  bold={isActive}
                  color={isActive ? "cyan" : undefined}
                  underline={isActive}
                  dimColor={!isActive}
                >
                  {TAB_LABELS[tab]}
                </Text>
              </React.Fragment>
            );
          })}
        </Box>
        <Box flexShrink={1} overflow="hidden">
          <Text dimColor wrap="truncate">
            {rightHeaderHint}
          </Text>
        </Box>
      </Box>

      {layout.contentBudget === 0 ? null : (
        <Box
          flexDirection="column"
          marginTop={layout.showSpacer ? 1 : 0}
          overflow="hidden"
        >
          {activeTab === "status" ? (
            <StatusTabView
              session={session}
              overrideTitle={overrideTitle}
              workspaceRoot={workspaceRoot}
              appVersion={appVersion}
              agyVersion={agyVersion}
              contentBudget={layout.contentBudget}
            />
          ) : activeTab === "config" ? (
            <ConfigTabView
              rows={filteredConfigRows}
              selectedIndex={clampedConfigIndex}
              windowStart={configNav.windowStart}
              searchQuery={searchQuery}
              searchFocused={searchFocused}
              editingAutoCompact={editingAutoCompact}
              editBuffer={editBuffer}
              editError={editError}
              contentBudget={layout.contentBudget}
              listLayout={configLayout}
            />
          ) : activeTab === "usage" ? (
            <UsageTabView
              session={session}
              quotaState={quotaState}
              launchAutoCompact={launchAutoCompact}
              contentBudget={layout.contentBudget}
            />
          ) : (
            <StatsTabView
              statsTurns={statsTurns}
              summary={summary}
              statsRange={statsRange}
              safeColumns={safeColumns}
              showBorder={layout.showBorder}
              contentBudget={layout.contentBudget}
            />
          )}
        </Box>
      )}

      {layout.showFooter ? (
        <Box marginTop={1} overflow="hidden">
          <Text dimColor wrap="truncate">
            {activeTab === "config"
              ? "↑/↓ Select · Enter/Space Toggle · / Search · Esc Clear/Close"
              : activeTab === "usage"
                ? "r Refresh quota · ←/→ Switch tab · Esc Close"
                : activeTab === "stats"
                  ? "t Cycle range (All time / 7d / 30d) · ←/→ Switch tab · Esc Close"
                  : "←/→ Switch tab · Esc Close"}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
