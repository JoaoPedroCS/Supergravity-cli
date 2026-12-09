import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";
import {
  computeEffortMultiplier,
  type EffortMultiplierEstimate,
  type LocalStatsStore,
  type TurnStatRecord,
} from "../store/local-stats.js";
import type { SessionState } from "../types/acp.js";
import { useStatsTurns } from "./app/use-store-snapshots.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
} from "./effort-catalog.js";
import { fitLayout } from "./fit-layout.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { useTerminalSize } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { EffortBar } from "./EffortBar.js";
import { PickerFrame } from "./use-windowed-list.js";
import { resolveModelDisplayName } from "./use-windowed-list.js";

export interface EffortPickerProps {
  session: SessionState;
  savedDefaultEffort?: EffortLevel;
  statsTurns?: readonly TurnStatRecord[];
  statsStore?: LocalStatsStore | undefined;
  maxHeightRows?: number;
  columns?: number;
  onSelect: (level: string, options: { saveAsDefault: boolean }) => void;
  onClose: () => void;
}

interface PickerLayout {
  showBorder: boolean;
  showTitle: boolean;
  showSpacers: boolean;
  showDescription: boolean;
  showMultiplier: boolean;
  showSavedDefault: boolean;
  compactBar: boolean;
}

function resolveLayout(
  fixed: boolean,
  multiplier: boolean,
  savedDefault: boolean,
  maxHeightRows?: number,
): PickerLayout {
  const full: PickerLayout = {
    showBorder: true,
    showTitle: true,
    showSpacers: true,
    showDescription: !fixed,
    showMultiplier: multiplier,
    showSavedDefault: savedDefault,
    compactBar: false,
  };
  const noSpacers = { ...full, showSpacers: false };
  const borderless = { ...noSpacers, showBorder: false };
  const noMultiplier = { ...borderless, showMultiplier: false };
  const noSaved = { ...noMultiplier, showSavedDefault: false };
  const noTitle = { ...noSaved, showTitle: false };
  const compact = { ...noTitle, compactBar: true };
  const minimum: PickerLayout = {
    showBorder: false,
    showTitle: false,
    showSpacers: false,
    showDescription: false,
    showMultiplier: false,
    showSavedDefault: false,
    compactBar: true,
  };
  const rows = (layout: PickerLayout): number => {
    const spacer = layout.showSpacers ? 1 : 0;
    let count = (layout.showBorder ? 2 : 0) + (layout.showTitle ? 1 : 0);
    if (fixed) count += spacer + 1;
    else {
      count += spacer + (layout.compactBar ? 1 : 2);
      if (layout.showDescription) count += spacer + 1;
      if (layout.showMultiplier) count += 1;
    }
    if (layout.showSavedDefault) count += (fixed ? spacer : 0) + 1;
    return count;
  };
  return fitLayout(
    [full, noSpacers, borderless, noMultiplier, noSaved, noTitle, compact, minimum],
    rows,
    maxHeightRows,
  );
}

function formatMultiplier(estimate: EffortMultiplierEstimate): string {
  const ratio = estimate.ratio.toFixed(1).replace(/\.0$/, "");
  return `≈${ratio}× vs ${estimate.defaultLevel} · your last ${estimate.targetCount} turns`;
}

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
  const turns = statsTurns ?? storeTurns;
  const levels = useMemo(
    () => getEffortLevelsForModel(session, session.modelId),
    [
      session.modelId,
      session.availableThoughtLevels,
      session.modelThoughtLevels,
    ],
  );
  const modelName =
    collapseWhitespace(
      resolveModelDisplayName(session.modelId, session.availableModels),
    ) || session.modelId || "default";
  const initialIndex = useMemo(() => {
    const current = levels.findIndex((level) => level.value === session.thoughtLevel);
    if (current >= 0) return current;
    const fallback = getDefaultEffortForModel(session.modelId);
    const defaultIndex = levels.findIndex((level) => level.value === fallback);
    return defaultIndex >= 0 ? defaultIndex : 0;
  }, [levels, session.thoughtLevel, session.modelId]);
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);
  useEffect(() => setSelectedIndex(initialIndex), [initialIndex]);
  const index = levels.length
    ? Math.max(0, Math.min(selectedIndex, levels.length - 1))
    : 0;
  const selected = levels[index];
  const defaultLevel = getDefaultEffortForModel(session.modelId);
  const estimate = useMemo(
    () =>
      selected && turns.length
        ? computeEffortMultiplier(
            turns,
            session.modelId,
            selected.value,
            defaultLevel,
          )
        : null,
    [turns, session.modelId, selected?.value, defaultLevel],
  );
  const layout = resolveLayout(
    levels.length === 0,
    estimate !== null,
    Boolean(savedDefaultEffort),
    maxHeightRows,
  );
  const { columns: safeColumns } = useTerminalSize(columns);
  const barWidth = Math.max(
    12,
    safeColumns - (layout.showBorder ? 4 : 2),
  );
  const info = selected
    ? getEffortDescription(selected.value, session.modelId)
    : null;
  const selectedLabel =
    selected && info
      ? isValidEffortLevel(selected.value.trim().toLowerCase())
        ? info.label
        : selected.name || info.label
      : "";
  const selectedColor = selected
    ? getEffortLevelColor(selected.value, session.modelId)
    : undefined;

  useInput((input, key) => {
    if (key.escape) {
      onClose();
      return;
    }
    if (levels.length === 0) {
      if (key.return) onClose();
      return;
    }
    if (key.leftArrow) {
      setSelectedIndex((value) => Math.max(0, Math.min(value, levels.length - 1) - 1));
      return;
    }
    if (key.rightArrow) {
      setSelectedIndex((value) => Math.min(levels.length - 1, Math.max(0, value) + 1));
      return;
    }
    const chosen = levels[index];
    if (!chosen) return;
    if (key.return) {
      onSelect(chosen.value, { saveAsDefault: false });
    } else if (!key.ctrl && !key.meta && (input === "s" || input === "S")) {
      onSelect(chosen.value, { saveAsDefault: true });
    }
  });

  return (
    <PickerFrame
      title={`Effort — ${modelName}`}
      hint={
        levels.length === 0
          ? "Enter / Esc Close"
          : "←/→ · Enter Apply · s Save default · Esc Close"
      }
      condensed={!layout.showBorder}
      showTitle={layout.showTitle}
      showSpacer={false}
    >
      {levels.length === 0 ? (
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
              selectedIndex={index}
              currentValue={session.thoughtLevel}
              modelId={session.modelId}
              maxWidth={barWidth}
              compact={layout.compactBar}
            />
          </Box>
          {layout.showDescription && selected ? (
            <Box marginTop={layout.showSpacers ? 1 : 0}>
              <Text wrap="truncate">
                <Text bold color={selectedColor}>{selectedLabel}</Text>
                {info?.isDefault ? <Text dimColor> (default)</Text> : null}
                {selected.value === session.thoughtLevel ? (
                  <Text color="green"> (current)</Text>
                ) : null}
                {info?.description
                  ? <Text> — {collapseWhitespace(info.description)}</Text>
                  : null}
              </Text>
            </Box>
          ) : null}
          {estimate && layout.showMultiplier ? (
            <Text dimColor wrap="truncate">{formatMultiplier(estimate)}</Text>
          ) : null}
        </>
      )}
      {savedDefaultEffort && layout.showSavedDefault ? (
        <Box marginTop={levels.length === 0 && layout.showSpacers ? 1 : 0}>
          <Text dimColor wrap="truncate">Saved default: {savedDefaultEffort}</Text>
        </Box>
      ) : null}
    </PickerFrame>
  );
}
