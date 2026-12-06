import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import {
  isValidEffortLevel,
  type EffortLevel,
} from "../store/local-config.js";
import type { AvailableThoughtLevel, SessionState } from "../types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
} from "./effort-catalog.js";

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
  onSelect: (level: string, options: { saveAsDefault: boolean }) => void;
  onClose: () => void;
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
  onSelect,
  onClose,
}: EffortPickerProps): React.JSX.Element {
  const levels = session.availableThoughtLevels;
  const modelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
    (session.modelId || "default");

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
  const descriptionText =
    info?.description || selectedLevel?.description || "";
  const isCurrentSelected =
    selectedLevel !== undefined && selectedLevel.value === session.thoughtLevel;

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
      paddingY={0}
    >
      <Box flexDirection="row" justifyContent="space-between" gap={2}>
        <Box flexShrink={0}>
          <Text bold color="cyan">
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

      {isFixedEffort ? (
        <Box marginTop={1}>
          <Text>
            Effort can't be changed for {modelName}. Use /model to switch models.
          </Text>
        </Box>
      ) : (
        <>
          <Box marginTop={1}>
            <EffortBar
              levels={levels}
              selectedIndex={clampedIndex}
              currentValue={session.thoughtLevel}
              modelId={session.modelId}
            />
          </Box>

          <Box marginTop={1}>
            <Text>
              <Text bold color={selectedColor}>
                {selectedLabel}
              </Text>
              {info?.isDefault ? <Text dimColor> (default)</Text> : null}
              {isCurrentSelected ? <Text color="green"> (current)</Text> : null}
              {descriptionText ? <Text> — {descriptionText}</Text> : null}
            </Text>
          </Box>
        </>
      )}

      {savedDefaultEffort ? (
        <Box marginTop={isFixedEffort ? 1 : 0}>
          <Text dimColor>Saved default: {savedDefaultEffort}</Text>
        </Box>
      ) : null}
    </Box>
  );
}
