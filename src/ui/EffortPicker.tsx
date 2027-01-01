import React, { useEffect, useMemo } from "react";
import { Box, Text } from "ink";
import { useSafeInput } from "./input-adapter.js";
import {
  isCatalogVersionMatch,
  isValidEffortLevel,
  resolveModelDisplayName,
  type EffortLevel,
} from "../domain/models.js";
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
import { useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { EffortBar } from "./EffortBar.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { PickerFrame } from "./use-windowed-list.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export type EffortPickerSession = Pick<
  SessionState,
  "modelId" | "thoughtLevel" | "availableModels" | "availableThoughtLevels" | "modelThoughtLevels"
>;

export interface EffortPickerProps {
  session: EffortPickerSession;
  savedDefaultEffort?: EffortLevel;
  statsTurns?: readonly TurnStatRecord[];
  statsStore?: LocalStatsStore | undefined;
  agyVersion?: string | undefined;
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
  agyVersion,
  maxHeightRows,
  columns,
  onSelect,
  onClose,
}: EffortPickerProps): React.JSX.Element {
  const theme = useTheme();
  const storeTurns = useStatsTurns(statsTurns ? undefined : statsStore);
  const turns = statsTurns ?? storeTurns;
  const { modelId, availableThoughtLevels, modelThoughtLevels, thoughtLevel, availableModels } = session;
  const levels = useMemo(
    () => getEffortLevelsForModel({ modelId, availableThoughtLevels, modelThoughtLevels }, modelId),
    [modelId, availableThoughtLevels, modelThoughtLevels],
  );
  const modelName = collapseWhitespace(resolveModelDisplayName(modelId, availableModels)) || modelId || "default";
  const initialIndex = useMemo(() => {
    const current = levels.findIndex((level) => level.value === thoughtLevel);
    if (current >= 0) return current;
    const fallback = getDefaultEffortForModel(modelId);
    const defaultIndex = levels.findIndex((level) => level.value === fallback);
    return defaultIndex >= 0 ? defaultIndex : 0;
  }, [levels, thoughtLevel, modelId]);
  const clampIndex = (value: number): number => (levels.length ? Math.max(0, Math.min(value, levels.length - 1)) : 0);
  const [selectedIndex, readSelectedIndex, setSelectedIndexState] = useChunkSafeState(initialIndex);
  const setSelectedIndex = (value: number): void => setSelectedIndexState(clampIndex(value));
  useEffect(() => setSelectedIndexState(initialIndex), [initialIndex, setSelectedIndexState]);
  const index = clampIndex(selectedIndex);
  const selected = levels[index];
  const selectedValue = selected?.value;
  const defaultLevel = getDefaultEffortForModel(modelId);
  const estimate = useMemo(
    () =>
      selectedValue !== undefined && turns.length
        ? computeEffortMultiplier(turns, modelId, selectedValue, defaultLevel)
        : null,
    [turns, modelId, selectedValue, defaultLevel],
  );
  const layout = resolveLayout(levels.length === 0, estimate !== null, Boolean(savedDefaultEffort), maxHeightRows);
  const safeColumns = useTerminalColumns(columns);
  const barWidth = Math.max(12, safeColumns - (layout.showBorder ? 4 : 2));
  const info = selected ? getEffortDescription(selected.value, session.modelId) : null;
  const selectedLabel =
    selected && info
      ? isValidEffortLevel(selected.value.trim().toLowerCase())
        ? info.label
        : selected.name || info.label
      : "";
  const showCatalogDefault = isCatalogVersionMatch(agyVersion);
  const effortTags = [
    ...(showCatalogDefault && info?.isDefault ? ["default"] : []),
    ...(selected?.value === session.thoughtLevel ? ["current"] : []),
  ];
  const selectedColor = selected ? getEffortLevelColor(selected.value, session.modelId, theme) : undefined;

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onClose();
        return;
      }
      if (levels.length === 0) {
        if (key.return && key.eventType !== "repeat") onClose();
        return;
      }
      if (key.leftArrow || key.upArrow || key.rightArrow || key.downArrow) {
        const step = key.leftArrow || key.upArrow ? -1 : 1;
        setSelectedIndex(readSelectedIndex() + step);
        return;
      }
      const chosen = levels[readSelectedIndex()];
      if (!chosen) return;
      if (key.return && key.eventType !== "repeat") {
        onSelect(chosen.value, { saveAsDefault: false });
      } else if (!key.ctrl && !key.meta && key.eventType !== "repeat" && (input === "s" || input === "S")) {
        onSelect(chosen.value, { saveAsDefault: true });
      }
    },
    { onPaste: "ignore", allowRepeat: true },
  );

  const effortHints: readonly KeyHint[] =
    levels.length === 0
      ? [{ keys: `${KEYS.enter}/${KEYS.esc}`, action: "close" }]
      : [
          { keys: `${KEYS.leftRight} ${KEYS.upDown}`, action: "select" },
          { keys: KEYS.enter, action: "apply" },
          { keys: "s", action: "save default" },
          { keys: KEYS.esc, action: "close" },
        ];

  return (
    <PickerFrame
      title={`Effort — ${modelName}`}
      hint={effortHints}
      columns={safeColumns}
      condensed={!layout.showBorder}
      showTitle={layout.showTitle}
      showSpacer={false}
    >
      {levels.length === 0 ? (
        <Box marginTop={layout.showSpacers ? 1 : 0}>
          <Text wrap="truncate">Effort can't be changed for {modelName}. Use /model to switch models.</Text>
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
                <Text bold color={selectedColor}>
                  {selectedLabel}
                </Text>
                {effortTags.length > 0 ? <Text dimColor>{` · ${effortTags.join(", ")}`}</Text> : null}
                {info?.description ? <Text> — {collapseWhitespace(info.description)}</Text> : null}
              </Text>
            </Box>
          ) : null}
          {estimate && layout.showMultiplier ? (
            <Text dimColor wrap="truncate">
              {formatMultiplier(estimate)}
            </Text>
          ) : null}
        </>
      )}
      {savedDefaultEffort && layout.showSavedDefault ? (
        <Box marginTop={levels.length === 0 && layout.showSpacers ? 1 : 0}>
          <Text dimColor wrap="truncate">
            Saved default: {savedDefaultEffort}
          </Text>
        </Box>
      ) : null}
    </PickerFrame>
  );
}
