import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";
import {
  computeEffortMultiplier,
  type TurnStatRecord,
} from "../store/local-stats.js";
import type { AvailableThoughtLevel, SessionState } from "../types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
} from "./effort-catalog.js";
import { fitLayout } from "./fit-layout.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";

export interface EffortBarProps {
  levels: readonly AvailableThoughtLevel[];
  selectedIndex: number;
  currentValue?: string;
  modelId: string;
  isFocused?: boolean;
}

export interface EffortPickerProps {
  session: SessionState;
  savedDefaultEffort?: EffortLevel;
  /** Optional recorded turn stats used to compute the measured effort multiplier. */
  statsTurns?: readonly TurnStatRecord[];
  /** Optional vertical height budget in terminal rows; condenses chrome when tight. */
  maxHeightRows?: number;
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
    rows += spacer + 1;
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
  };
  const noSpacers = { ...full, showSpacers: false };
  const borderless = { ...noSpacers, showBorder: false };
  const noMultiplier = { ...borderless, showMultiplier: false };
  const noSavedDefault = { ...noMultiplier, showSavedDefault: false };
  const noTitle = { ...noSavedDefault, showTitle: false };
  const bareMinimum: EffortPickerLayout = {
    showBorder: false,
    showTitle: false,
    showSpacers: false,
    showDescription: false,
    showMultiplier: false,
    showSavedDefault: false,
  };

  return fitLayout(
    [
      full,
      noSpacers,
      borderless,
      noMultiplier,
      noSavedDefault,
      noTitle,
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

/**
 * Horizontal painted effort bar shared by `<EffortPicker />` and `<ModelPicker />`.
 */
export function EffortBar({
  levels,
  selectedIndex,
  currentValue,
  modelId,
  isFocused = true,
}: EffortBarProps): React.JSX.Element {
  if (levels.length === 0) {
    return <Box />;
  }

  const clampedIndex = Math.max(0, Math.min(selectedIndex, levels.length - 1));

  return (
    <Box flexDirection="row" flexShrink={0}>
      {levels.map((level, index) => {
        const info = getEffortDescription(level.value, modelId);
        const label = resolveEffortLabel(level, info.label);
        const levelColor = getEffortLevelColor(level.value, modelId);
        const isPainted = index <= clampedIndex;
        const isSelected = index === clampedIndex;
        const isCurrent = currentValue !== undefined && level.value === currentValue;
        const activeColor = isFocused && isPainted ? levelColor : undefined;

        return (
          <Box key={level.value} flexDirection="row" flexShrink={0}>
            {index > 0 ? (
              <Text color={activeColor} dimColor={!isFocused || !isPainted}>
                {isPainted ? " ━━ " : " ── "}
              </Text>
            ) : null}
            <Text color={activeColor} dimColor={!isFocused || !isPainted}>
              {isPainted ? "●" : "○"}
            </Text>
            <Text> </Text>
            <Text
              color={isFocused && isSelected ? levelColor : undefined}
              bold={isFocused && isSelected}
              underline={isCurrent}
              dimColor={!isFocused || !isPainted}
            >
              {label}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

/**
 * Standalone horizontal effort picker overlay for `/effort` and `/thought`.
 */
export function EffortPicker({
  session,
  savedDefaultEffort,
  statsTurns,
  maxHeightRows,
  onSelect,
  onClose,
}: EffortPickerProps): React.JSX.Element {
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
    if (!selectedLevel || !statsTurns || statsTurns.length === 0) {
      return null;
    }
    return computeEffortMultiplier(
      statsTurns,
      session.modelId,
      selectedLevel.value,
      defaultLevel,
    );
  }, [statsTurns, session.modelId, selectedLevel, defaultLevel]);
  const { accent } = useTheme();
  const layout = resolveEffortPickerLayout({
    isFixedEffort,
    hasMultiplier: multiplierEstimate !== null,
    hasSavedDefault: Boolean(savedDefaultEffort),
    maxHeightRows,
  });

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
                {multiplierEstimate.formatted}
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
