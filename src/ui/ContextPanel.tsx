import React from "react";
import { Box, Text } from "ink";
import { isPlainKey, useSafeInput } from "./input-adapter.js";
import { useShowHints } from "./hint-preference.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";
import type { SessionState } from "../types/acp.js";
import {
  formatAutoCompactLine,
  formatContextPercent,
  formatExactTokens,
  formatLastTurnLine,
  formatSessionTotalsLine,
} from "./token-format.js";
import { fitLayout } from "./fit-layout.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { contextLevelColor } from "./usage-color.js";
import { groupRuns } from "./use-windowed-list.js";

export const DEFAULT_GRID_COLS = 20;
export const DEFAULT_GRID_ROWS = 3;
export const WIDE_LAYOUT_MIN_COLUMNS = 58;

export type ContextPanelSession = Pick<
  SessionState,
  "modelId" | "availableModels" | "contextUsage" | "turnUsage" | "sessionUsage"
>;

export interface ContextPanelProps {
  session: ContextPanelSession;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  maxHeightRows?: number;
  columns?: number;
  instanceKey?: number;
  estimate?: string;
  actions?: Partial<Record<"compact" | "fork" | "clear", () => void>>;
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

export type GridCell = "used" | "threshold" | "free";

export function contextPanelUsageColor(
  percent: number,
  colorMode: ReturnType<typeof useTheme>["colorMode"],
  semantic?: ReturnType<typeof useTheme>["semantic"],
): string | undefined {
  const level = percent >= 95 ? 3 : percent >= 80 ? 1 : 0;
  return contextLevelColor(level, colorMode, semantic);
}

const GRID_GLYPHS: Record<GridCell, string> = {
  used: "█",
  threshold: "┆",
  free: "░",
};

export function buildOccupancyGrid(
  used: number,
  size: number,
  autoCompactWindow: number,
  cols: number = DEFAULT_GRID_COLS,
  rows: number = DEFAULT_GRID_ROWS,
): GridCell[][] {
  const safeCols = Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : DEFAULT_GRID_COLS;
  const safeRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : DEFAULT_GRID_ROWS;
  const totalCells = safeCols * safeRows;
  const cells = Array.from<GridCell>({ length: totalCells }).fill("free");

  if (Number.isFinite(size) && size > 0) {
    const safeUsed = Number.isFinite(used) ? Math.max(0, used) : 0;
    const rawUsed = Math.round((safeUsed / size) * totalCells);
    const usedCells = safeUsed > 0 ? Math.max(1, Math.min(totalCells, rawUsed)) : 0;
    for (let i = 0; i < usedCells; i += 1) {
      cells[i] = "used";
    }
    if (Number.isFinite(autoCompactWindow) && autoCompactWindow > 0 && autoCompactWindow < size) {
      const thresholdIdx = Math.min(totalCells - 1, Math.max(0, Math.round((autoCompactWindow / size) * totalCells)));
      cells[thresholdIdx] = "threshold";
    }
  }

  const lines: GridCell[][] = [];
  for (let r = 0; r < safeRows; r += 1) {
    lines.push(cells.slice(r * safeCols, (r + 1) * safeCols));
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

  return fitLayout(
    candidates,
    (candidate) => estimateContextPanelRows(candidate, { hasContextUsage, isWide }),
    maxHeightRows,
  );
}

function OccupancyGridRow({
  line,
  usedColor,
  colorMode,
  semantic,
}: {
  line: readonly GridCell[];
  usedColor: string | undefined;
  colorMode: ReturnType<typeof useTheme>["colorMode"];
  semantic: ReturnType<typeof useTheme>["semantic"];
}): React.JSX.Element {
  const segments = groupRuns(line, (cell) => cell).map(({ key, items }) => ({
    kind: key,
    text: GRID_GLYPHS[key].repeat(items.length),
  }));

  return (
    <Box flexDirection="row" flexShrink={0}>
      {segments.map((seg, idx) => (
        <Text
          key={idx}
          color={
            seg.kind === "used"
              ? usedColor
              : seg.kind === "threshold"
                ? contextLevelColor(1, colorMode, semantic)
                : undefined
          }
          dimColor={seg.kind === "free"}
        >
          {seg.text}
        </Text>
      ))}
    </Box>
  );
}

const CONTEXT_PANEL_HINTS: readonly KeyHint[] = [{ keys: KEYS.esc, action: "close" }];

export function ContextPanel({
  session,
  launchAutoCompact,
  maxHeightRows,
  columns,
  instanceKey,
  estimate,
  actions,
  onClose,
}: ContextPanelProps): React.JSX.Element {
  const safeColumns = useTerminalColumns(columns);
  const isWide = safeColumns >= WIDE_LAYOUT_MIN_COLUMNS;

  useSafeInput(
    (input, key, controls) => {
      if ((key.escape && !key.ctrl && !key.shift) || (key.return && isPlainKey(key))) {
        controls.consume();
        onClose();
        return;
      }
      if (!isPlainKey(key)) return;
      const action =
        input === KEYS.compact
          ? actions?.compact
          : input === KEYS.fork
            ? actions?.fork
            : input === KEYS.clear
              ? actions?.clear
              : undefined;
      if (action) {
        controls.consume();
        onClose();
        action();
      }
    },
    { onPaste: "ignore", singleShot: { instanceKey } },
  );

  const rawModelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ?? (session.modelId || "default");
  const modelName = collapseWhitespace(rawModelName) || session.modelId || "default";

  const contextUsage = session.contextUsage && session.contextUsage.size > 0 ? session.contextUsage : null;
  const hasContextUsage = contextUsage !== null;
  const hasSessionTotals = Boolean(session.sessionUsage && session.sessionUsage.turns > 0);

  const layout = resolveContextPanelLayout({
    hasContextUsage,
    hasSessionTotals,
    isWide,
    maxHeightRows,
  });

  const showHints = useShowHints();
  const { accent, colorMode, semantic } = useTheme();
  const hints = [...CONTEXT_PANEL_HINTS];
  for (const name of ["compact", "fork", "clear"] as const)
    if (actions?.[name]) hints.push({ keys: KEYS[name], action: name });
  const showEstimate =
    estimate && estimateContextPanelRows(layout, { hasContextUsage, isWide }) < (maxHeightRows ?? Infinity);
  if ((maxHeightRows !== undefined && maxHeightRows <= 0) || columns === 0) return <></>;
  let gridLines: GridCell[][] = [];
  let usedLine = "";
  let freeLine = "";
  let autoCompactLine = "";
  let compactSummaryLine = "";
  let usedColor: string | undefined = accent;
  let autoCompactColor: string | undefined;

  if (contextUsage) {
    const used = Math.max(0, contextUsage.used);
    const size = contextUsage.size;
    const free = Math.max(0, size - used);
    const usedPct = formatContextPercent(used, size);
    const freePct = formatContextPercent(free, size);
    const autoCompact = resolveAutoCompactWindow(size, launchAutoCompact);
    const autoPct = computeAutoCompactPercent(contextUsage.used, autoCompact.windowTokens);

    gridLines = buildOccupancyGrid(used, size, autoCompact.windowTokens, DEFAULT_GRID_COLS, layout.gridRows);
    usedLine = `Used: ${formatExactTokens(used)} / ${formatExactTokens(size)} tokens (${usedPct}%)`;
    freeLine = `Free: ${formatExactTokens(free)} tokens (${freePct}%)`;
    autoCompactLine = formatAutoCompactLine(autoPct, autoCompact, size);
    autoCompactColor = contextPanelUsageColor(autoPct, colorMode, semantic);
    usedColor = autoCompactColor ?? accent;
    compactSummaryLine = layout.showAutoCompact
      ? `Used: ${formatExactTokens(used)} / ${formatExactTokens(size)} (${usedPct}%) · Free: ${formatExactTokens(free)} (${freePct}%)`
      : `Used: ${formatExactTokens(used)} / ${formatExactTokens(size)} (${usedPct}%) · ${autoCompactLine}`;
  }

  const lastTurnLine = formatLastTurnLine(session.turnUsage);
  const sessionTotalsLine =
    hasSessionTotals && session.sessionUsage ? formatSessionTotalsLine(session.sessionUsage) : null;

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder ? { borderStyle: "round" as const, borderColor: accent } : {})}
      paddingX={1}
      paddingY={0}
    >
      {layout.showTitle ? (
        <Box flexDirection="row" justifyContent="space-between" gap={2} overflow="hidden">
          <Box flexShrink={1} overflow="hidden">
            <Text bold color={accent} wrap="truncate">
              {`Context usage — ${modelName}`}
            </Text>
          </Box>
          {showHints ? (
            <Box flexShrink={0}>
              <KeyHints
                hints={hints}
                maxWidth={Math.max(
                  0,
                  safeColumns - (layout.showBorder ? 4 : 2) - cellWidth(`Context usage — ${modelName}`) - 2,
                )}
              />
            </Box>
          ) : null}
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
                <OccupancyGridRow
                  line={gridLines[0] ?? []}
                  usedColor={usedColor}
                  colorMode={colorMode}
                  semantic={semantic}
                />
                <Box flexShrink={1} overflow="hidden">
                  <Text wrap="truncate">{compactSummaryLine}</Text>
                </Box>
              </Box>
            ) : (
              <>
                <OccupancyGridRow
                  line={gridLines[0] ?? []}
                  usedColor={usedColor}
                  colorMode={colorMode}
                  semantic={semantic}
                />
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
                <OccupancyGridRow
                  key={idx}
                  line={line}
                  usedColor={usedColor}
                  colorMode={colorMode}
                  semantic={semantic}
                />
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
              <OccupancyGridRow key={idx} line={line} usedColor={usedColor} colorMode={colorMode} semantic={semantic} />
            ))}
            <Text wrap="truncate">{usedLine}</Text>
            <Text wrap="truncate">{freeLine}</Text>
            <Text color={autoCompactColor} wrap="truncate">
              {autoCompactLine}
            </Text>
          </Box>
        )}
      </Box>

      {showEstimate ? (
        <Text wrap="truncate" dimColor>
          {estimate}
        </Text>
      ) : null}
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
