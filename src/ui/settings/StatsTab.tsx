import React, { useMemo } from "react";
import { Box, Text } from "ink";
import type {
  StatsRange,
  StatsSummary,
  TurnStatRecord,
} from "../../store/local-stats.js";
import { padRight, truncateText } from "../slash-menu-layout.js";
import { formatTokenCount } from "../token-format.js";
import { useTheme } from "../theme.js";
import { buildHeatmapGrid } from "./heatmap.js";

const RANGE_LABELS: Record<StatsRange, string> = {
  all: "All time",
  "7d": "7d",
  "30d": "30d",
};

function HeatmapLine({
  prefix,
  cells,
  midColor,
}: {
  prefix?: string;
  cells: string;
  midColor: string | undefined;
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
                    ? midColor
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

export function StatsTabView({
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
  const { accent } = useTheme();
  const heatmapWidth = Math.max(1, safeColumns - (showBorder ? 4 : 2));
  const innerCols = Math.max(20, heatmapWidth);
  const rangeLabel = RANGE_LABELS[statsRange];
  const showDayLabels = heatmapWidth >= 32;
  const prefixW = showDayLabels ? 4 : 0;
  const fullMode = contentBudget === null || contentBudget >= 17;
  const fullGrid = useMemo(
    () =>
      fullMode
        ? buildHeatmapGrid(
            summary.heatmap,
            Math.max(1, heatmapWidth - prefixW),
            7,
          )
        : [],
    [fullMode, summary.heatmap, heatmapWidth, prefixW],
  );
  const stripPrefix =
    contentBudget !== null && contentBudget > 5
      ? "Activity (1y): "
      : `1y (${rangeLabel}): `;
  const stripCells = useMemo(
    () =>
      !fullMode
        ? (buildHeatmapGrid(
            summary.heatmap,
            Math.max(1, heatmapWidth - stripPrefix.length),
            1,
          )[0] ?? "")
        : "",
    [fullMode, summary.heatmap, heatmapWidth, stripPrefix],
  );

  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  if (statsTurns.length === 0) {
    const emptyRows: React.JSX.Element[] = [
      <Text key="range" wrap="truncate">
        <Text bold>Range: </Text>
        <Text bold>{rangeLabel}</Text>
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

  if (fullMode) {
    const dayLabels = ["Sun ", "    ", "Tue ", "    ", "Thu ", "    ", "Sat "];
    const maxModelRows =
      contentBudget === null ? 4 : Math.max(1, contentBudget - 15);
    const shownModels = summary.perModel.slice(0, maxModelRows);

    return (
      <Box flexDirection="column" overflow="hidden">
        <Box flexDirection="row" justifyContent="space-between" overflow="hidden">
          <Text wrap="truncate">
            <Text bold>Range: </Text>
            <Text bold>{rangeLabel}</Text>
            <Text dimColor> (t to cycle)</Text>
          </Text>
          <Text dimColor wrap="truncate">
            Less · ░ ▒ ▓ █ More
          </Text>
        </Box>

        <Box flexDirection="column" overflow="hidden">
          {fullGrid.map((rowCells, idx) => (
            <HeatmapLine
              key={idx}
              midColor={accent}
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
  if (contentBudget <= 3) {
    const topModel = summary.perModel[0];
    const compactRows: React.JSX.Element[] = [
      <HeatmapLine key="hm" prefix={stripPrefix} cells={stripCells} midColor={accent} />,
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
      <HeatmapLine key="hm" prefix={stripPrefix} cells={stripCells} midColor={accent} />,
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
      <Text bold>{rangeLabel}</Text>
      <Text dimColor> (t to cycle)</Text>
    </Text>,
    <HeatmapLine key="hm" prefix={stripPrefix} cells={stripCells} midColor={accent} />,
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
