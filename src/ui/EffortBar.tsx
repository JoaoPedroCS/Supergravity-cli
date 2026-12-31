import React, { useMemo } from "react";
import { Box, Text } from "ink";
import { isValidEffortLevel } from "../domain/models.js";
import type { AvailableThoughtLevel } from "../types/acp.js";
import { getEffortDescription } from "./effort-catalog.js";
import { resolveModelTheme, useTheme } from "./theme.js";
import { cellWidth, graphemes, truncateCells, useTerminalColumns } from "./text-layout.js";
import { sharedAnimationClock, useAnimationTick, type AnimationClock } from "./animation-clock.js";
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

function buildCompactSegments(
  count: number,
  selectedIndex: number,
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
  for (let index = 0; index < count; index += 1) {
    if (index > 0 && connectorWidth > 0) {
      const filled = index <= selectedIndex;
      segments.push({
        kind: "connector",
        filled,
        selected: false,
        text: (filled ? "━" : "─").repeat(connectorWidth),
        levelIndex: index,
      });
    }
    const selected = index === selectedIndex;
    const filled = index <= selectedIndex;
    segments.push({
      kind: "dot",
      filled,
      selected,
      text: selected ? "◉" : filled ? "●" : "○",
      levelIndex: index,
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

export function buildEffortSliderLayout(
  labels: readonly string[],
  selectedIndex: number,
  maxWidth: number,
  forceCompact = false,
): EffortSliderLayout {
  if (labels.length === 0) {
    return { mode: "compact", trackSegments: [], selectedLabel: "" };
  }
  const selected = Math.max(0, Math.min(selectedIndex, labels.length - 1));
  const width = Number.isFinite(maxWidth) ? Math.max(1, Math.floor(maxWidth)) : 80;
  const labelWidths = labels.map((label) => cellWidth(label));
  if (!forceCompact) {
    const minLabelGap = 2;
    const dotCols: number[] = [];
    const labelStarts: number[] = [];
    for (let index = 0; index < labels.length; index += 1) {
      const half = Math.floor(labelWidths[index]! / 2);
      if (index === 0) {
        const dot = Math.max(2, half);
        dotCols.push(dot);
        labelStarts.push(dot - half);
      } else {
        const prevEnd = labelStarts[index - 1]! + labelWidths[index - 1]!;
        const fromLabel = prevEnd + minLabelGap + half;
        const fromTrack = dotCols[index - 1]! + 2;
        const dot = Math.max(fromLabel, fromTrack);
        dotCols.push(dot);
        labelStarts.push(dot - half);
      }
    }
    const lastDot = dotCols.at(-1)!;
    const lastLabelEnd = labelStarts.at(-1)! + labelWidths.at(-1)!;
    if (Math.max(lastDot + 3, lastLabelEnd) <= width) {
      const trackSegments: EffortTrackSegment[] = [
        {
          kind: "arrow_left",
          filled: false,
          selected: false,
          text: `${" ".repeat(Math.max(0, dotCols[0]! - 2))}◂ `,
          levelIndex: -1,
        },
      ];
      for (let index = 0; index < labels.length; index += 1) {
        if (index > 0) {
          const gap = dotCols[index]! - dotCols[index - 1]! - 1;
          const filled = index <= selected;
          trackSegments.push({
            kind: "connector",
            filled,
            selected: false,
            text: (filled ? "━" : "─").repeat(gap),
            levelIndex: index,
          });
        }
        const isSelected = index === selected;
        const filled = index <= selected;
        trackSegments.push({
          kind: "dot",
          filled,
          selected: isSelected,
          text: isSelected ? "◉" : filled ? "●" : "○",
          levelIndex: index,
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
      for (let index = 0; index < labels.length; index += 1) {
        const start = labelStarts[index]!;
        if (start > cursor) {
          labelCells.push({
            text: " ".repeat(start - cursor),
            filled: false,
            selected: false,
            levelIndex: -1,
          });
        }
        labelCells.push({
          text: labels[index]!,
          filled: index <= selected,
          selected: index === selected,
          levelIndex: index,
        });
        cursor = start + labelWidths[index]!;
      }
      return { mode: "track", trackSegments, labelCells };
    }
  }

  const selectedLabel = labels[selected] ?? "";
  let trackSegments = buildCompactSegments(labels.length, selected, 2, true);
  const measureWidth = (segments: EffortTrackSegment[], label: string) =>
    segments.reduce((sum, segment) => sum + cellWidth(segment.text), 0) + (label ? 1 + cellWidth(label) : 0);
  if (measureWidth(trackSegments, selectedLabel) > width) {
    trackSegments = buildCompactSegments(labels.length, selected, 1, true);
  }
  if (measureWidth(trackSegments, selectedLabel) > width) {
    trackSegments = buildCompactSegments(labels.length, selected, 1, false);
  }
  const trackOnlyWidth = trackSegments.reduce((sum, segment) => sum + cellWidth(segment.text), 0);
  const labelBudget = width - trackOnlyWidth - 1;
  const fittedLabel =
    labelBudget <= 0
      ? ""
      : cellWidth(selectedLabel) <= labelBudget
        ? selectedLabel
        : truncateCells(selectedLabel, labelBudget);
  if (trackOnlyWidth > width) {
    let remaining = width;
    trackSegments = trackSegments.flatMap((segment) => {
      if (remaining <= 0) return [];
      let text = "";
      for (const part of graphemes(segment.text)) {
        const w = cellWidth(part);
        if (w > remaining) break;
        text += part;
        remaining -= w;
      }
      return text.length > 0 ? [{ ...segment, text }] : [];
    });
  }
  return { mode: "compact", trackSegments, selectedLabel: fittedLabel };
}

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
  const width = useTerminalColumns(maxWidth);
  const index = levels.length ? Math.max(0, Math.min(selectedIndex, levels.length - 1)) : 0;
  const selected = levels[index];
  const levelTheme = useMemo(
    () =>
      resolveModelTheme(modelId, selected?.value, {
        colorMode: contextTheme.colorMode,
        background: contextTheme.background,
        colorblind: contextTheme.colorblind,
      }),
    [modelId, selected?.value, contextTheme.colorMode, contextTheme.background, contextTheme.colorblind],
  );
  const strength = shimmerStrengthForEffort(selected?.value);
  const animate =
    Boolean(selected) && isFocused && strength !== "none" && levelTheme.shimmerPalette.length > 1 && clock.isEnabled();
  const tick = useAnimationTick(animate, clock);
  const labels = useMemo(
    () =>
      levels.map((level) => {
        const label = getEffortDescription(level.value, modelId).label;
        return isValidEffortLevel(level.value.trim().toLowerCase()) ? label : level.name || label;
      }),
    [levels, modelId],
  );
  const layout = useMemo(() => buildEffortSliderLayout(labels, index, width, compact), [labels, index, width, compact]);
  if (!selected) return <Box />;

  const renderSegment = (segment: EffortTrackSegment, index: number) => {
    const color =
      isFocused && segment.filled
        ? animate
          ? (shimmerColorAt(levelTheme.shimmerPalette, tick, index, strength) ?? levelTheme.accent)
          : levelTheme.accent
        : undefined;
    return (
      <Text key={`track-${index}`} color={color} dimColor={!isFocused || !segment.filled}>
        {segment.text}
      </Text>
    );
  };
  if (layout.mode === "compact") {
    const arrowRightIndex = layout.trackSegments.findIndex((segment) => segment.kind === "arrow_right");
    const beforeArrow = arrowRightIndex >= 0 ? layout.trackSegments.slice(0, arrowRightIndex) : layout.trackSegments;
    const arrowRight = arrowRightIndex >= 0 ? layout.trackSegments.slice(arrowRightIndex) : [];
    const labelColor = isFocused
      ? animate
        ? (shimmerColorAt(levelTheme.shimmerPalette, tick, beforeArrow.length, strength) ?? levelTheme.accent)
        : levelTheme.accent
      : undefined;
    return (
      <Box flexDirection="row" flexShrink={0}>
        {beforeArrow.map(renderSegment)}
        {layout.selectedLabel ? (
          <Text color={labelColor} bold={isFocused} underline={currentValue === selected.value} dimColor={!isFocused}>
            {" "}
            {layout.selectedLabel}
          </Text>
        ) : null}
        {arrowRight.map((segment, index) => renderSegment(segment, beforeArrow.length + index))}
      </Box>
    );
  }
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box flexDirection="row">{layout.trackSegments.map(renderSegment)}</Box>
      <Box flexDirection="row">
        {layout.labelCells.map((cell, cellIndex) => (
          <Text
            key={`label-${cellIndex}`}
            color={cell.selected && isFocused ? levelTheme.accent : undefined}
            bold={cell.selected && isFocused}
            underline={cell.levelIndex >= 0 && currentValue === levels[cell.levelIndex]?.value}
            dimColor={!isFocused || !cell.filled}
          >
            {cell.text}
          </Text>
        ))}
      </Box>
    </Box>
  );
}
