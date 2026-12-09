import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";
import {
  computeEffortMultiplier,
  type EffortMultiplierEstimate,
  type LocalStatsStore,
  type TurnStatRecord,
} from "../store/local-stats.js";
import type { AvailableThoughtLevel, SessionState } from "../types/acp.js";
import { useStatsTurns } from "./app/use-store-snapshots.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
} from "./effort-catalog.js";
import { fitLayout } from "./fit-layout.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { useTerminalColumns } from "./text-layout.js";
import { resolveModelTheme, useTheme } from "./theme.js";
import {
  sharedAnimationClock,
  useAnimationTick,
  type AnimationClock,
} from "./animation-clock.js";
import { shimmerColorAt, shimmerStrengthForEffort } from "./EffortShimmer.js";

export interface EffortTrackSegment {
  kind: "arrow_left" | "arrow_right" | "dot" | "connector";
  filled: boolean;
  selected: boolean;
  text: string;
  levelIndex: number;
}

export interface EffortLabelCell {
  text: string;
  filled: boolean;
  selected: boolean;
  levelIndex: number;
}

export type EffortSliderLayout =
  | { mode: "track"; trackSegments: EffortTrackSegment[]; labelCells: EffortLabelCell[] }
  | { mode: "compact"; trackSegments: EffortTrackSegment[]; selectedLabel: string };

export interface EffortBarProps {
  levels: readonly AvailableThoughtLevel[];
  selectedIndex: number;
  currentValue?: string;
  modelId: string;
  isFocused?: boolean;
  maxWidth?: number;
  compact?: boolean;
  clock?: AnimationClock;
}

export interface EffortPickerProps {
  session: SessionState;
  savedDefaultEffort?: EffortLevel;
  /** Optional recorded turn stats used to compute the measured effort multiplier. */
  statsTurns?: readonly TurnStatRecord[];
  /** Stats store subscribed to directly when `statsTurns` is not supplied. */
  statsStore?: LocalStatsStore | undefined;
  /** Optional vertical height budget in terminal rows; condenses chrome when tight. */
  maxHeightRows?: number;
  columns?: number;
  onSelect: (level: string, options: { saveAsDefault: boolean }) => void;
  onClose: () => void;
}

interface EffortPickerLayout {
  showBorder: boolean;
  showTitle: boolean;
  showSpacers: boolean;
  showDescription: boolean;
  showMultiplier: boolean;
  showSavedDefault: boolean;
  compactBar: boolean;
}

function measureEffortPickerRows(
  layout: EffortPickerLayout,
  isFixedEffort: boolean,
): number {
  const spacer = layout.showSpacers ? 1 : 0;
  let rows = 0;
  if (layout.showBorder) {
    rows += 2;
  }
  if (layout.showTitle) {
    rows += 1;
  }
  if (isFixedEffort) {
    rows += spacer + 1;
  } else {
    rows += spacer + (layout.compactBar ? 1 : 2);
    if (layout.showDescription) {
      rows += spacer + 1;
    }
    if (layout.showMultiplier) {
      rows += 1;
    }
  }
  if (layout.showSavedDefault) {
    rows += (isFixedEffort ? spacer : 0) + 1;
  }
  return rows;
}

function resolveEffortPickerLayout(options: {
  isFixedEffort: boolean;
  hasMultiplier: boolean;
  hasSavedDefault: boolean;
  maxHeightRows?: number;
}): EffortPickerLayout {
  const { isFixedEffort, hasMultiplier, hasSavedDefault, maxHeightRows } = options;
  const full: EffortPickerLayout = {
    showBorder: true,
    showTitle: true,
    showSpacers: true,
    showDescription: !isFixedEffort,
    showMultiplier: hasMultiplier,
    showSavedDefault: hasSavedDefault,
    compactBar: false,
  };
  const noSpacers = { ...full, showSpacers: false };
  const borderless = { ...noSpacers, showBorder: false };
  const noMultiplier = { ...borderless, showMultiplier: false };
  const noSavedDefault = { ...noMultiplier, showSavedDefault: false };
  const noTitle = { ...noSavedDefault, showTitle: false };
  const compactNoTitle = { ...noTitle, compactBar: true };
  const bareMinimum: EffortPickerLayout = {
    showBorder: false,
    showTitle: false,
    showSpacers: false,
    showDescription: false,
    showMultiplier: false,
    showSavedDefault: false,
    compactBar: true,
  };

  return fitLayout(
    [
      full,
      noSpacers,
      borderless,
      noMultiplier,
      noSavedDefault,
      noTitle,
      compactNoTitle,
      bareMinimum,
    ],
    (layout) => measureEffortPickerRows(layout, isFixedEffort),
    maxHeightRows,
  );
}

function resolveEffortLabel(
  level: AvailableThoughtLevel,
  infoLabel: string,
): string {
  return isValidEffortLevel(level.value.trim().toLowerCase())
    ? infoLabel
    : level.name || infoLabel;
}

function buildCompactSegments(
  count: number,
  clampedIndex: number,
  connectorWidth: number,
  includeArrows: boolean,
): EffortTrackSegment[] {
  const segments: EffortTrackSegment[] = [];
  if (includeArrows) {
    segments.push({
      kind: "arrow_left",
      filled: false,
      selected: false,
      text: "◂ ",
      levelIndex: -1,
    });
  }
  for (let i = 0; i < count; i += 1) {
    if (i > 0 && connectorWidth > 0) {
      const connFilled = i <= clampedIndex;
      segments.push({
        kind: "connector",
        filled: connFilled,
        selected: false,
        text: (connFilled ? "━" : "─").repeat(connectorWidth),
        levelIndex: i,
      });
    }
    const isSelected = i === clampedIndex;
    const isFilled = i <= clampedIndex;
    segments.push({
      kind: "dot",
      filled: isFilled,
      selected: isSelected,
      text: isSelected ? "◉" : isFilled ? "●" : "○",
      levelIndex: i,
    });
  }
  if (includeArrows) {
    segments.push({
      kind: "arrow_right",
      filled: false,
      selected: false,
      text: " ▸",
      levelIndex: -1,
    });
  }
  return segments;
}

/**
 * Compute the 2-row continuous slider layout or 1-row compact fallback for `<EffortBar />`.
 */
export function buildEffortSliderLayout(
  labels: readonly string[],
  selectedIndex: number,
  maxWidth: number,
  forceCompact = false,
): EffortSliderLayout {
  if (labels.length === 0) {
    return { mode: "compact", trackSegments: [], selectedLabel: "" };
  }

  const clampedIndex = Math.max(0, Math.min(selectedIndex, labels.length - 1));
  const effectiveMaxWidth = Number.isFinite(maxWidth)
    ? Math.max(1, Math.floor(maxWidth))
    : 80;

  if (!forceCompact) {
    const minLabelGap = 2;
    const dotCols: number[] = [];
    const labelStarts: number[] = [];

    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i]!;
      const half = Math.floor(label.length / 2);
      if (i === 0) {
        const dot0 = Math.max(2, half);
        dotCols.push(dot0);
        labelStarts.push(dot0 - half);
      } else {
        const prevEnd = labelStarts[i - 1]! + labels[i - 1]!.length;
        const dotFromLabel = prevEnd + minLabelGap + half;
        const dotFromTrack = dotCols[i - 1]! + 2;
        const dotI = Math.max(dotFromLabel, dotFromTrack);
        dotCols.push(dotI);
        labelStarts.push(dotI - half);
      }
    }

    const lastDot = dotCols[labels.length - 1]!;
    const lastLabelEnd =
      labelStarts[labels.length - 1]! + labels[labels.length - 1]!.length;
    const totalWidth = Math.max(lastDot + 3, lastLabelEnd);

    if (totalWidth <= effectiveMaxWidth) {
      const trackSegments: EffortTrackSegment[] = [
        {
          kind: "arrow_left",
          filled: false,
          selected: false,
          text: `${" ".repeat(Math.max(0, dotCols[0]! - 2))}◂ `,
          levelIndex: -1,
        },
      ];

      for (let i = 0; i < labels.length; i += 1) {
        if (i > 0) {
          const gap = dotCols[i]! - dotCols[i - 1]! - 1;
          const connFilled = i <= clampedIndex;
          trackSegments.push({
            kind: "connector",
            filled: connFilled,
            selected: false,
            text: (connFilled ? "━" : "─").repeat(gap),
            levelIndex: i,
          });
        }
        const isSelected = i === clampedIndex;
        const isFilled = i <= clampedIndex;
        trackSegments.push({
          kind: "dot",
          filled: isFilled,
          selected: isSelected,
          text: isSelected ? "◉" : isFilled ? "●" : "○",
          levelIndex: i,
        });
      }

      trackSegments.push({
        kind: "arrow_right",
        filled: false,
        selected: false,
        text: " ▸",
        levelIndex: -1,
      });

      const labelCells: EffortLabelCell[] = [];
      let cursor = 0;
      for (let i = 0; i < labels.length; i += 1) {
        const start = labelStarts[i]!;
        if (start > cursor) {
          labelCells.push({
            text: " ".repeat(start - cursor),
            filled: false,
            selected: false,
            levelIndex: -1,
          });
        }
        const label = labels[i]!;
        labelCells.push({
          text: label,
          filled: i <= clampedIndex,
          selected: i === clampedIndex,
          levelIndex: i,
        });
        cursor = start + label.length;
      }

      return { mode: "track", trackSegments, labelCells };
    }
  }

  let selectedLabel = labels[clampedIndex] ?? "";
  let trackSegments = buildCompactSegments(labels.length, clampedIndex, 2, true);
  const measureWidth = (segs: EffortTrackSegment[], lbl: string): number =>
    segs.reduce((acc, s) => acc + s.text.length, 0) + (lbl ? 1 + lbl.length : 0);

  if (measureWidth(trackSegments, selectedLabel) > effectiveMaxWidth) {
    trackSegments = buildCompactSegments(labels.length, clampedIndex, 1, true);
  }
  if (measureWidth(trackSegments, selectedLabel) > effectiveMaxWidth) {
    trackSegments = buildCompactSegments(labels.length, clampedIndex, 1, false);
  }
  const trackOnlyWidth = trackSegments.reduce((acc, s) => acc + s.text.length, 0);
  const labelBudget = effectiveMaxWidth - trackOnlyWidth - 1;
  if (labelBudget <= 0) {
    selectedLabel = "";
  } else if (selectedLabel.length > labelBudget) {
    selectedLabel =
      labelBudget >= 2 ? `${selectedLabel.slice(0, labelBudget - 1)}…` : selectedLabel.slice(0, labelBudget);
  }

  if (trackOnlyWidth > effectiveMaxWidth) {
    let remaining = effectiveMaxWidth;
    const clipped: EffortTrackSegment[] = [];
    for (const seg of trackSegments) {
      if (remaining <= 0) break;
      if (seg.text.length <= remaining) {
        clipped.push(seg);
        remaining -= seg.text.length;
      } else {
        clipped.push({ ...seg, text: seg.text.slice(0, remaining) });
        remaining = 0;
      }
    }
    trackSegments = clipped;
  }

  return { mode: "compact", trackSegments, selectedLabel };
}

/**
 * Horizontal continuous effort slider shared by `<EffortPicker />` and `<ModelPicker />`.
 */
export function EffortBar({
  levels,
  selectedIndex,
  currentValue,
  modelId,
  isFocused = true,
  maxWidth,
  compact = false,
  clock = sharedAnimationClock,
}: EffortBarProps): React.JSX.Element {
  const contextTheme = useTheme();
  const effectiveMaxWidth = useTerminalColumns(maxWidth);
  const clampedIndex =
    levels.length > 0 ? Math.max(0, Math.min(selectedIndex, levels.length - 1)) : 0;
  const selectedLevel = levels[clampedIndex];
  const levelTheme = resolveModelTheme(modelId, selectedLevel?.value, {
    colorMode: contextTheme.colorMode,
  });
  const strength = shimmerStrengthForEffort(selectedLevel?.value);
  const shimmerActive =
    levels.length > 0 &&
    isFocused &&
    strength !== "none" &&
    levelTheme.shimmerPalette.length > 1;
  const tick = useAnimationTick(shimmerActive, clock);

  if (!selectedLevel) {
    return <Box />;
  }

  const animateShimmer = shimmerActive && clock.isEnabled();
  const selectedAccent = levelTheme.accent;
  const labels = levels.map((level) => {
    const info = getEffortDescription(level.value, modelId);
    return resolveEffortLabel(level, info.label);
  });
  const slider = buildEffortSliderLayout(labels, clampedIndex, effectiveMaxWidth, compact);

  const renderTrackSegment = (seg: EffortTrackSegment, idx: number): React.JSX.Element => {
    if (seg.kind === "arrow_left" || seg.kind === "arrow_right") {
      return (
        <Text key={`seg-${idx}`} dimColor={true}>
          {seg.text}
        </Text>
      );
    }
    const useAccent = isFocused && seg.filled;
    const color = useAccent
      ? animateShimmer
        ? (shimmerColorAt(levelTheme.shimmerPalette, tick, idx, strength) ?? selectedAccent)
        : selectedAccent
      : undefined;
    return (
      <Text
        key={`seg-${idx}`}
        color={color}
        dimColor={!isFocused || !seg.filled}
      >
        {seg.text}
      </Text>
    );
  };

  if (slider.mode === "compact") {
    const arrowRightIdx = slider.trackSegments.findIndex((s) => s.kind === "arrow_right");
    const beforeArrow =
      arrowRightIdx >= 0 ? slider.trackSegments.slice(0, arrowRightIdx) : slider.trackSegments;
    const arrowRight =
      arrowRightIdx >= 0 ? slider.trackSegments.slice(arrowRightIdx) : [];
    const isCurrent = currentValue !== undefined && selectedLevel.value === currentValue;
    const compactLabelColor = isFocused
      ? animateShimmer
        ? (shimmerColorAt(levelTheme.shimmerPalette, tick, beforeArrow.length, strength) ??
            selectedAccent)
        : selectedAccent
      : undefined;

    return (
      <Box flexDirection="row" flexShrink={0}>
        {beforeArrow.map(renderTrackSegment)}
        {slider.selectedLabel ? (
          <>
            <Text> </Text>
            <Text
              color={compactLabelColor}
              bold={isFocused}
              underline={isCurrent}
              dimColor={!isFocused}
            >
              {slider.selectedLabel}
            </Text>
          </>
        ) : null}
        {arrowRight.map((seg, idx) => renderTrackSegment(seg, beforeArrow.length + idx))}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box flexDirection="row" flexShrink={0}>
        {slider.trackSegments.map(renderTrackSegment)}
      </Box>
      <Box flexDirection="row" flexShrink={0}>
        {slider.labelCells.map((cell, idx) => {
          if (cell.levelIndex < 0) {
            return <Text key={`lbl-${idx}`}>{cell.text}</Text>;
          }
          const level = levels[cell.levelIndex]!;
          const isCurrent = currentValue !== undefined && level.value === currentValue;
          const labelColor =
            isFocused && cell.selected
              ? animateShimmer
                ? (shimmerColorAt(
                    levelTheme.shimmerPalette,
                    tick,
                    slider.trackSegments.length + idx,
                    strength,
                  ) ?? selectedAccent)
                : selectedAccent
              : undefined;
          return (
            <Text
              key={`lbl-${idx}`}
              color={labelColor}
              bold={isFocused && cell.selected}
              underline={isCurrent}
              dimColor={!isFocused || !cell.filled}
            >
              {cell.text}
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}

function formatEffortMultiplier(estimate: EffortMultiplierEstimate): string {
  const ratioText = estimate.ratio.toFixed(1).replace(/\.0$/, "");
  return `≈${ratioText}× vs ${estimate.defaultLevel} · your last ${estimate.targetCount} turns`;
}

/**
 * Standalone horizontal effort picker overlay for `/effort` and `/thought`.
 */
export function EffortPicker({
  session,
  savedDefaultEffort,
  statsTurns,
  statsStore,
  maxHeightRows,
  columns,
  onSelect,
  onClose,
}: EffortPickerProps): React.JSX.Element {
  const storeTurns = useStatsTurns(statsTurns ? undefined : statsStore);
  const effectiveStatsTurns = statsTurns ?? storeTurns;
  const levels = useMemo(
    () => getEffortLevelsForModel(session, session.modelId),
    [session],
  );
  const rawModelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
    (session.modelId || "default");
  const modelName = collapseWhitespace(rawModelName) || session.modelId || "default";

  const initialIndex = useMemo(() => {
    const currentIdx = levels.findIndex((l) => l.value === session.thoughtLevel);
    if (currentIdx >= 0) {
      return currentIdx;
    }
    const defaultLevel = getDefaultEffortForModel(session.modelId);
    if (defaultLevel) {
      const defaultIdx = levels.findIndex((l) => l.value === defaultLevel);
      if (defaultIdx >= 0) {
        return defaultIdx;
      }
    }
    return 0;
  }, [levels, session.thoughtLevel, session.modelId]);

  const [selectedIndex, setSelectedIndex] = useState<number>(initialIndex);

  useEffect(() => {
    setSelectedIndex(initialIndex);
  }, [initialIndex]);

  const clampedIndex =
    levels.length > 0 ? Math.max(0, Math.min(selectedIndex, levels.length - 1)) : 0;

  useInput((input, key) => {
    if (key.escape) {
      onClose();
      return;
    }

    if (levels.length === 0) {
      if (key.return) {
        onClose();
      }
      return;
    }

    if (key.leftArrow) {
      setSelectedIndex((prev) =>
        Math.max(0, Math.min(prev, levels.length - 1) - 1),
      );
      return;
    }

    if (key.rightArrow) {
      setSelectedIndex((prev) =>
        Math.min(levels.length - 1, Math.max(0, prev) + 1),
      );
      return;
    }

    const chosen = levels[clampedIndex];
    if (!chosen) {
      return;
    }

    if (key.return) {
      onSelect(chosen.value, { saveAsDefault: false });
      return;
    }

    if (!key.ctrl && !key.meta && (input === "s" || input === "S")) {
      onSelect(chosen.value, { saveAsDefault: true });
    }
  });

  const isFixedEffort = levels.length === 0;
  const selectedLevel = !isFixedEffort ? levels[clampedIndex] : undefined;
  const info = selectedLevel
    ? getEffortDescription(selectedLevel.value, session.modelId)
    : null;
  const selectedLabel =
    selectedLevel && info
      ? resolveEffortLabel(selectedLevel, info.label)
      : "";
  const selectedColor = selectedLevel
    ? getEffortLevelColor(selectedLevel.value, session.modelId)
    : undefined;
  const rawDescription = info?.description || selectedLevel?.description || "";
  const descriptionText = rawDescription ? collapseWhitespace(rawDescription) : "";
  const isCurrentSelected =
    selectedLevel !== undefined && selectedLevel.value === session.thoughtLevel;
  const defaultLevel = getDefaultEffortForModel(session.modelId);
  const multiplierEstimate = useMemo(() => {
    if (!selectedLevel || effectiveStatsTurns.length === 0) {
      return null;
    }
    return computeEffortMultiplier(
      effectiveStatsTurns,
      session.modelId,
      selectedLevel.value,
      defaultLevel,
    );
  }, [effectiveStatsTurns, session.modelId, selectedLevel, defaultLevel]);
  const { accent } = useTheme();
  const safeColumns = useTerminalColumns(columns);
  const layout = resolveEffortPickerLayout({
    isFixedEffort,
    hasMultiplier: multiplierEstimate !== null,
    hasSavedDefault: Boolean(savedDefaultEffort),
    maxHeightRows,
  });
  const barMaxWidth = Math.max(12, safeColumns - (layout.showBorder ? 4 : 2));

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder
        ? { borderStyle: "round" as const, borderColor: accent }
        : {})}
      paddingX={1}
      paddingY={0}
    >
      {layout.showTitle ? (
        <Box flexDirection="row" justifyContent="space-between" gap={2} overflow="hidden">
          <Box flexShrink={0}>
            <Text bold color={accent} wrap="truncate">
              Effort — {modelName}
            </Text>
          </Box>
          <Box flexShrink={1}>
            <Text dimColor wrap="truncate">
              {isFixedEffort
                ? "Enter / Esc Close"
                : "←/→ · Enter Apply · s Save default · Esc Close"}
            </Text>
          </Box>
        </Box>
      ) : null}

      {isFixedEffort ? (
        <Box marginTop={layout.showSpacers ? 1 : 0}>
          <Text wrap="truncate">
            Effort can't be changed for {modelName}. Use /model to switch models.
          </Text>
        </Box>
      ) : (
        <>
          <Box marginTop={layout.showSpacers ? 1 : 0} overflow="hidden">
            <EffortBar
              levels={levels}
              selectedIndex={clampedIndex}
              currentValue={session.thoughtLevel}
              modelId={session.modelId}
              maxWidth={barMaxWidth}
              compact={layout.compactBar}
            />
          </Box>

          {layout.showDescription ? (
            <Box marginTop={layout.showSpacers ? 1 : 0}>
              <Text wrap="truncate">
                <Text bold color={selectedColor}>
                  {selectedLabel}
                </Text>
                {info?.isDefault ? <Text dimColor> (default)</Text> : null}
                {isCurrentSelected ? <Text color="green"> (current)</Text> : null}
                {descriptionText ? <Text> — {descriptionText}</Text> : null}
              </Text>
            </Box>
          ) : null}

          {multiplierEstimate && layout.showMultiplier ? (
            <Box>
              <Text dimColor wrap="truncate">
                {formatEffortMultiplier(multiplierEstimate)}
              </Text>
            </Box>
          ) : null}
        </>
      )}

      {savedDefaultEffort && layout.showSavedDefault ? (
        <Box marginTop={isFixedEffort && layout.showSpacers ? 1 : 0}>
          <Text dimColor wrap="truncate">
            Saved default: {savedDefaultEffort}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}
