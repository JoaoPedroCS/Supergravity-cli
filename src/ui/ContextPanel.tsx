import React from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
} from "../store/auto-compact.js";
import type { SessionState, SessionUsageTotals, TurnUsage } from "../types/acp.js";
import {
  formatCachedTokens,
  formatContextPercent,
  formatExactTokens,
} from "./slash-commands.js";
import { collapseWhitespace } from "./slash-menu-layout.js";

export const DEFAULT_GRID_COLS = 20;
export const DEFAULT_GRID_ROWS = 3;
export const WIDE_LAYOUT_MIN_COLUMNS = 58;

export interface ContextPanelProps {
  session: SessionState;
  autoCompactOverride?: string;
  maxHeightRows?: number;
  columns?: number;
  onClose: () => void;
}

interface ContextPanelLayout {
  showBorder: boolean;
  showTitle: boolean;
  showSpacers: boolean;
  gridRows: 1 | 3;
  compactMetrics: boolean;
  inlineGridWithUsed: boolean;
  showAutoCompact: boolean;
  showTurnUsage: boolean;
  showSessionTotals: boolean;
}

/**
 * Build a character-cell occupancy grid (`█` used, `┆` auto-compact threshold when
 * distinct from 100%, `░` free) with `rows` lines of `cols` cells.
 */
export function buildOccupancyGrid(
  used: number,
  size: number,
  autoCompactWindow: number,
  cols: number = DEFAULT_GRID_COLS,
  rows: number = DEFAULT_GRID_ROWS,
): string[] {
  const safeCols =
    Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : DEFAULT_GRID_COLS;
  const safeRows =
    Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : DEFAULT_GRID_ROWS;
  const totalCells = safeCols * safeRows;
  const cells = Array.from({ length: totalCells }, () => "░");

  if (Number.isFinite(size) && size > 0) {
    const safeUsed = Number.isFinite(used) ? Math.max(0, used) : 0;
    const rawUsed = Math.round((safeUsed / size) * totalCells);
    const usedCells =
      safeUsed > 0 ? Math.max(1, Math.min(totalCells, rawUsed)) : 0;
    for (let i = 0; i < usedCells; i += 1) {
      cells[i] = "█";
    }
    if (
      Number.isFinite(autoCompactWindow) &&
      autoCompactWindow > 0 &&
      autoCompactWindow < size
    ) {
      const thresholdIdx = Math.min(
        totalCells - 1,
        Math.max(0, Math.round((autoCompactWindow / size) * totalCells)),
      );
      cells[thresholdIdx] = "┆";
    }
  }

  const lines: string[] = [];
  for (let r = 0; r < safeRows; r += 1) {
    lines.push(cells.slice(r * safeCols, (r + 1) * safeCols).join(""));
  }
  return lines;
}

function estimateContextPanelRows(
  layout: ContextPanelLayout,
  options: { hasContextUsage: boolean; isWide: boolean },
): number {
  const { hasContextUsage, isWide } = options;
  let rows = 0;
  if (layout.showBorder) {
    rows += 2;
  }
  if (layout.showTitle) {
    rows += 1;
  }
  if (layout.showSpacers) {
    rows += 1;
  }
  if (!hasContextUsage) {
    rows += 1;
  } else if (layout.compactMetrics) {
    rows += layout.inlineGridWithUsed ? 1 : 2;
    if (layout.showAutoCompact) {
      rows += 1;
    }
  } else if (isWide) {
    rows += Math.max(layout.gridRows, 3);
  } else {
    rows += layout.gridRows + 3;
  }
  const hasFooterLines = layout.showTurnUsage || layout.showSessionTotals;
  if (layout.showSpacers && hasFooterLines) {
    rows += 1;
  }
  if (layout.showTurnUsage) {
    rows += 1;
  }
  if (layout.showSessionTotals) {
    rows += 1;
  }
  return rows;
}

function resolveContextPanelLayout(options: {
  hasContextUsage: boolean;
  hasSessionTotals: boolean;
  isWide: boolean;
  maxHeightRows?: number;
}): ContextPanelLayout {
  const { hasContextUsage, hasSessionTotals, isWide, maxHeightRows } = options;
  const full: ContextPanelLayout = {
    showBorder: true,
    showTitle: true,
    showSpacers: true,
    gridRows: 3,
    compactMetrics: false,
    inlineGridWithUsed: false,
    showAutoCompact: true,
    showTurnUsage: true,
    showSessionTotals: hasSessionTotals,
  };
  if (maxHeightRows === undefined || !Number.isFinite(maxHeightRows)) {
    return full;
  }

  const budget = Math.max(1, Math.floor(maxHeightRows));
  const compactBase: ContextPanelLayout = {
    showBorder: false,
    showTitle: true,
    showSpacers: false,
    gridRows: 1,
    compactMetrics: true,
    inlineGridWithUsed: isWide,
    showAutoCompact: true,
    showTurnUsage: false,
    showSessionTotals: false,
  };
  const candidates: ContextPanelLayout[] = [
    full,
    { ...full, showSpacers: false },
    { ...full, showSpacers: false, showBorder: false },
    { ...full, showSpacers: false, showBorder: false, gridRows: 1 },
    { ...compactBase, showTurnUsage: true, showSessionTotals: hasSessionTotals },
    { ...compactBase, showTurnUsage: true },
    compactBase,
    { ...compactBase, inlineGridWithUsed: true },
    { ...compactBase, showTitle: false, inlineGridWithUsed: true },
    { ...compactBase, showTitle: false, inlineGridWithUsed: true, showAutoCompact: false },
  ];

  const matched = candidates.find(
    (candidate) =>
      estimateContextPanelRows(candidate, { hasContextUsage, isWide }) <= budget,
  );
  return matched ?? candidates[candidates.length - 1]!;
}

function formatLastTurnLine(turnUsage: TurnUsage | null): string {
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

function formatSessionTotalsLine(totals: SessionUsageTotals): string {
  const turnLabel = totals.turns === 1 ? "1 turn" : `${totals.turns} turns`;
  const cachedTotal = totals.cachedReadTokens + totals.cachedWriteTokens;
  return `Session totals (${turnLabel}): ${formatExactTokens(totals.inputTokens)} in · ${formatExactTokens(totals.outputTokens)} out · ${formatExactTokens(totals.thoughtTokens)} thought · ${formatExactTokens(cachedTotal)} cached`;
}

function resolveThresholdColor(percent: number): string | undefined {
  if (percent >= 95) {
    return "red";
  }
  if (percent >= 80) {
    return "yellow";
  }
  return undefined;
}

function OccupancyGridRow({
  line,
  usedColor,
}: {
  line: string;
  usedColor: string;
}): React.JSX.Element {
  const segments: Array<{ kind: string; text: string }> = [];
  for (const ch of line) {
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === ch) {
      prev.text += ch;
    } else {
      segments.push({ kind: ch, text: ch });
    }
  }

  return (
    <Box flexDirection="row" flexShrink={0}>
      {segments.map((seg, idx) => (
        <Text
          key={idx}
          color={
            seg.kind === "█"
              ? usedColor
              : seg.kind === "┆"
                ? "yellow"
                : undefined
          }
          dimColor={seg.kind === "░"}
        >
          {seg.text}
        </Text>
      ))}
    </Box>
  );
}

/**
 * Height-aware, Esc-closable `/context` pop-up panel displaying real ACP context
 * window occupancy, auto-compact threshold, and token usage totals.
 */
export function ContextPanel({
  session,
  autoCompactOverride,
  maxHeightRows,
  columns,
  onClose,
}: ContextPanelProps): React.JSX.Element {
  const { columns: windowColumns } = useWindowSize();
  const rawColumns = columns ?? windowColumns;
  const safeColumns =
    Number.isFinite(rawColumns) && rawColumns > 0
      ? Math.floor(rawColumns)
      : 80;
  const isWide = safeColumns >= WIDE_LAYOUT_MIN_COLUMNS;

  useInput((_input, key) => {
    if (key.escape || key.return) {
      onClose();
    }
  });

  const rawModelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
    (session.modelId || "default");
  const modelName = collapseWhitespace(rawModelName) || session.modelId || "default";

  const contextUsage =
    session.contextUsage && session.contextUsage.size > 0
      ? session.contextUsage
      : null;
  const hasContextUsage = contextUsage !== null;
  const hasSessionTotals = Boolean(
    session.sessionUsage && session.sessionUsage.turns > 0,
  );

  const layout = resolveContextPanelLayout({
    hasContextUsage,
    hasSessionTotals,
    isWide,
    maxHeightRows,
  });

  let gridLines: string[] = [];
  let usedLine = "";
  let freeLine = "";
  let autoCompactLine = "";
  let compactSummaryLine = "";
  let usedColor = "cyan";
  let autoCompactColor: string | undefined;

  if (contextUsage) {
    const used = Math.max(0, contextUsage.used);
    const size = contextUsage.size;
    const free = Math.max(0, size - used);
    const usedPct = formatContextPercent(used, size);
    const freePct = formatContextPercent(free, size);
    const autoCompact = resolveAutoCompactWindow(size, autoCompactOverride);
    const autoPct = computeAutoCompactPercent(contextUsage, autoCompactOverride);

    gridLines = buildOccupancyGrid(
      used,
      size,
      autoCompact.windowTokens,
      DEFAULT_GRID_COLS,
      layout.gridRows,
    );
    usedLine = `Used: ${formatExactTokens(used)} / ${formatExactTokens(size)} tokens (${usedPct}%)`;
    freeLine = `Free: ${formatExactTokens(free)} tokens (${freePct}%)`;
    autoCompactLine = `Auto-compact (${autoCompact.label}): ${autoPct}%${autoCompact.isOverride ? " (custom)" : ""}`;
    autoCompactColor = resolveThresholdColor(autoPct);
    usedColor = autoCompactColor ?? "cyan";
    compactSummaryLine = layout.showAutoCompact
      ? `Used: ${formatExactTokens(used)} / ${formatExactTokens(size)} (${usedPct}%) · Free: ${formatExactTokens(free)} (${freePct}%)`
      : `Used: ${formatExactTokens(used)} / ${formatExactTokens(size)} (${usedPct}%) · ${autoCompactLine}`;
  }

  const lastTurnLine = formatLastTurnLine(session.turnUsage);
  const sessionTotalsLine =
    hasSessionTotals && session.sessionUsage
      ? formatSessionTotalsLine(session.sessionUsage)
      : null;

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder
        ? { borderStyle: "round" as const, borderColor: "cyan" }
        : {})}
      paddingX={1}
      paddingY={0}
    >
      {layout.showTitle ? (
        <Box
          flexDirection="row"
          justifyContent="space-between"
          gap={2}
          overflow="hidden"
        >
          <Box flexShrink={1} overflow="hidden">
            <Text bold color="cyan" wrap="truncate">
              {`Context Usage — ${modelName}`}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text dimColor>Esc Close</Text>
          </Box>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={layout.showSpacers ? 1 : 0}>
        {!contextUsage ? (
          <Text dimColor wrap="truncate">
            Context window: not yet reported by agent
          </Text>
        ) : layout.compactMetrics ? (
          <>
            {layout.inlineGridWithUsed ? (
              <Box flexDirection="row" gap={2} overflow="hidden">
                <OccupancyGridRow line={gridLines[0] ?? ""} usedColor={usedColor} />
                <Box flexShrink={1} overflow="hidden">
                  <Text wrap="truncate">{compactSummaryLine}</Text>
                </Box>
              </Box>
            ) : (
              <>
                <OccupancyGridRow line={gridLines[0] ?? ""} usedColor={usedColor} />
                <Text wrap="truncate">{compactSummaryLine}</Text>
              </>
            )}
            {layout.showAutoCompact ? (
              <Text color={autoCompactColor} wrap="truncate">
                {autoCompactLine}
              </Text>
            ) : null}
          </>
        ) : isWide ? (
          <Box flexDirection="row" gap={2} overflow="hidden">
            <Box flexDirection="column" flexShrink={0}>
              {gridLines.map((line, idx) => (
                <OccupancyGridRow key={idx} line={line} usedColor={usedColor} />
              ))}
            </Box>
            <Box flexDirection="column" flexShrink={1} overflow="hidden">
              <Text wrap="truncate">{usedLine}</Text>
              <Text wrap="truncate">{freeLine}</Text>
              <Text color={autoCompactColor} wrap="truncate">
                {autoCompactLine}
              </Text>
            </Box>
          </Box>
        ) : (
          <Box flexDirection="column" overflow="hidden">
            {gridLines.map((line, idx) => (
              <OccupancyGridRow key={idx} line={line} usedColor={usedColor} />
            ))}
            <Text wrap="truncate">{usedLine}</Text>
            <Text wrap="truncate">{freeLine}</Text>
            <Text color={autoCompactColor} wrap="truncate">
              {autoCompactLine}
            </Text>
          </Box>
        )}
      </Box>

      {layout.showTurnUsage || (layout.showSessionTotals && sessionTotalsLine) ? (
        <Box flexDirection="column" marginTop={layout.showSpacers ? 1 : 0}>
          {layout.showTurnUsage ? (
            <Text dimColor={!session.turnUsage} wrap="truncate">
              {lastTurnLine}
            </Text>
          ) : null}
          {layout.showSessionTotals && sessionTotalsLine ? (
            <Text dimColor wrap="truncate">
              {sessionTotalsLine}
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}
