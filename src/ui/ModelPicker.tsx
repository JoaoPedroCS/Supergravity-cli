import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { isOrchestratorModel, isValidEffortLevel } from "../domain/models.js";
import type {
  AvailableModel,
  AvailableThoughtLevel,
  SessionState,
} from "../types/acp.js";
import { EffortBar } from "./EffortPicker.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
  getModelUseCase,
  getOrchestratorPresetInfo,
  type OrchestratorPresetInfo,
  type OrchestratorRoleSpec,
} from "./effort-catalog.js";
import {
  adjustScrollWindow,
  collapseWhitespace,
  resolvePickerChromeLayout,
} from "./slash-menu-layout.js";
import { useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";

export const DEFAULT_MAX_VISIBLE_MODELS = 6;

export interface ModelPickerProps {
  session: SessionState;
  hasHistory: boolean;
  /** Optional header title override for list view (defaults to `"Select Model"`). */
  title?: string;
  maxVisibleModels?: number;
  /** Optional vertical height budget in terminal rows; condenses chrome when tight. */
  maxHeightRows?: number;
  columns?: number;
  onSelect: (modelId: string, effort?: string) => void;
  onClose: () => void;
}

interface OrchestratorPresetEntry {
  model: AvailableModel;
  info: OrchestratorPresetInfo;
}

type TopLevelItem =
  | { kind: "model"; model: AvailableModel }
  | { kind: "orchestrator"; presets: OrchestratorPresetEntry[] };

type PickerView = "list" | "orchestrator";
type BreakdownMode = "full" | "compact" | "none";

interface NavState {
  selectedIndex: number;
  windowStart: number;
}

interface PendingConfirmation {
  model: AvailableModel;
  effort?: string;
  returnView: PickerView;
}

interface OrchestratorSubViewLayout {
  showBorder: boolean;
  showTitle: boolean;
  showListSpacer: boolean;
  showFooterSpacer: boolean;
  breakdownMode: BreakdownMode;
  showIndicators: boolean;
  combineIndicators: boolean;
  maxVisibleItems: number;
}

function buildModelPickerItems(models: readonly AvailableModel[]): {
  topLevelItems: TopLevelItem[];
  orchestratorPresets: OrchestratorPresetEntry[];
} {
  const orchestratorPresets: OrchestratorPresetEntry[] = models
    .filter((m) => isOrchestratorModel(m.modelId))
    .map((model) => ({
      model,
      info: getOrchestratorPresetInfo(model.modelId, model.name),
    }));

  const topLevelItems: TopLevelItem[] = [];
  let insertedOrchestrator = false;
  for (const model of models) {
    if (isOrchestratorModel(model.modelId)) {
      if (!insertedOrchestrator) {
        topLevelItems.push({ kind: "orchestrator", presets: orchestratorPresets });
        insertedOrchestrator = true;
      }
      continue;
    }
    topLevelItems.push({ kind: "model", model });
  }

  return { topLevelItems, orchestratorPresets };
}

function fitOrchestratorCandidate(
  presetCount: number,
  budget: number,
  candidate: Omit<OrchestratorSubViewLayout, "maxVisibleItems">,
): OrchestratorSubViewLayout | null {
  const breakdownRows =
    candidate.breakdownMode === "full"
      ? 2
      : candidate.breakdownMode === "compact"
        ? 1
        : 0;
  const chromeRows =
    (candidate.showBorder ? 2 : 0) +
    (candidate.showTitle ? 1 : 0) +
    (candidate.showListSpacer ? 1 : 0) +
    (candidate.showFooterSpacer ? 1 : 0) +
    breakdownRows;
  const remaining = budget - chromeRows;
  if (remaining < 1) {
    return null;
  }
  if (presetCount <= remaining || !candidate.showIndicators) {
    return { ...candidate, maxVisibleItems: remaining };
  }
  const indicatorRows = candidate.combineIndicators ? 1 : 2;
  if (remaining >= indicatorRows + 1) {
    return { ...candidate, maxVisibleItems: remaining - indicatorRows };
  }
  return null;
}

/**
 * Progressively condense the Orchestrator preset sub-view chrome and Planner/Executor
 * breakdown so the preset list stays usable even inside tight 12-row terminal budgets.
 */
function resolveOrchestratorSubViewLayout(options: {
  presetCount: number;
  fallbackMaxVisible: number;
  maxHeightRows?: number;
}): OrchestratorSubViewLayout {
  const { presetCount, fallbackMaxVisible, maxHeightRows } = options;
  if (maxHeightRows === undefined || !Number.isFinite(maxHeightRows)) {
    return {
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: true,
      breakdownMode: "full",
      showIndicators: true,
      combineIndicators: false,
      maxVisibleItems: fallbackMaxVisible,
    };
  }

  const budget = Math.max(1, Math.floor(maxHeightRows));
  const candidates: Array<Omit<OrchestratorSubViewLayout, "maxVisibleItems">> = [
    {
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: true,
      breakdownMode: "full",
      showIndicators: true,
      combineIndicators: false,
    },
    {
      showBorder: true,
      showTitle: true,
      showListSpacer: false,
      showFooterSpacer: false,
      breakdownMode: "full",
      showIndicators: true,
      combineIndicators: false,
    },
    {
      showBorder: false,
      showTitle: true,
      showListSpacer: false,
      showFooterSpacer: false,
      breakdownMode: "full",
      showIndicators: true,
      combineIndicators: false,
    },
    {
      showBorder: false,
      showTitle: true,
      showListSpacer: false,
      showFooterSpacer: false,
      breakdownMode: "compact",
      showIndicators: true,
      combineIndicators: false,
    },
    {
      showBorder: false,
      showTitle: true,
      showListSpacer: false,
      showFooterSpacer: false,
      breakdownMode: "compact",
      showIndicators: true,
      combineIndicators: true,
    },
    {
      showBorder: false,
      showTitle: false,
      showListSpacer: false,
      showFooterSpacer: false,
      breakdownMode: "compact",
      showIndicators: true,
      combineIndicators: true,
    },
    {
      showBorder: false,
      showTitle: false,
      showListSpacer: false,
      showFooterSpacer: false,
      breakdownMode: "compact",
      showIndicators: false,
      combineIndicators: false,
    },
  ];

  for (const candidate of candidates) {
    const fitted = fitOrchestratorCandidate(presetCount, budget, candidate);
    if (fitted) {
      return fitted;
    }
  }

  return {
    showBorder: false,
    showTitle: false,
    showListSpacer: false,
    showFooterSpacer: false,
    breakdownMode: "none",
    showIndicators: false,
    combineIndicators: false,
    maxVisibleItems: 1,
  };
}

function computeWindowSlice<T>(
  items: readonly T[],
  nav: NavState,
  maxVisible: number,
): {
  clampedIndex: number;
  windowStart: number;
  visibleItems: readonly T[];
  aboveCount: number;
  belowCount: number;
} {
  if (items.length === 0) {
    return {
      clampedIndex: 0,
      windowStart: 0,
      visibleItems: [],
      aboveCount: 0,
      belowCount: 0,
    };
  }
  const clampedIndex =
    ((nav.selectedIndex % items.length) + items.length) % items.length;
  const windowStart = adjustScrollWindow(
    nav.windowStart,
    clampedIndex,
    items.length,
    maxVisible,
  );
  const visibleItems = items.slice(windowStart, windowStart + maxVisible);
  return {
    clampedIndex,
    windowStart,
    visibleItems,
    aboveCount: windowStart,
    belowCount: Math.max(0, items.length - (windowStart + visibleItems.length)),
  };
}

function initNav(
  selectedIndex: number,
  itemCount: number,
  maxVisible: number,
): NavState {
  return {
    selectedIndex,
    windowStart: adjustScrollWindow(0, selectedIndex, itemCount, maxVisible),
  };
}

function stepNav(
  prev: NavState,
  delta: number,
  itemCount: number,
  maxVisible: number,
): NavState {
  if (itemCount === 0) {
    return { selectedIndex: 0, windowStart: 0 };
  }
  const clampedPrev =
    ((prev.selectedIndex % itemCount) + itemCount) % itemCount;
  const nextIndex = (clampedPrev + delta + itemCount) % itemCount;
  const currentStart = adjustScrollWindow(
    prev.windowStart,
    clampedPrev,
    itemCount,
    maxVisible,
  );
  return {
    selectedIndex: nextIndex,
    windowStart: adjustScrollWindow(currentStart, nextIndex, itemCount, maxVisible),
  };
}

function renderRoleEffort(role: OrchestratorRoleSpec): React.JSX.Element {
  if (isValidEffortLevel(role.effort)) {
    const label = getEffortDescription(role.effort, role.modelId).label;
    const color = getEffortLevelColor(role.effort, role.modelId);
    return (
      <>
        <Text color={color}>●</Text>
        <Text> </Text>
        <Text color={color} bold>
          {label}
        </Text>
      </>
    );
  }
  const fallbackColor = getEffortLevelColor(role.effort, role.modelId);
  return (
    <Text color={fallbackColor} dimColor>
      ○ preset
    </Text>
  );
}

function ScrollIndicators({
  position,
  showIndicators,
  combineIndicators,
  aboveCount,
  belowCount,
}: {
  position: "above" | "below";
  showIndicators: boolean;
  combineIndicators: boolean;
  aboveCount: number;
  belowCount: number;
}): React.JSX.Element | null {
  if (!showIndicators) {
    return null;
  }
  if (position === "above") {
    if (!combineIndicators && aboveCount > 0) {
      return <Text dimColor wrap="truncate">{`↑ ${aboveCount} more`}</Text>;
    }
    return null;
  }
  if (!combineIndicators) {
    return belowCount > 0 ? (
      <Text dimColor wrap="truncate">{`↓ ${belowCount} more`}</Text>
    ) : null;
  }
  const combined = [
    aboveCount > 0 ? `↑ ${aboveCount} more` : null,
    belowCount > 0 ? `↓ ${belowCount} more` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return combined ? (
    <Text dimColor wrap="truncate">
      {combined}
    </Text>
  ) : null;
}

function renderRoleSegment(
  label: string,
  role: OrchestratorRoleSpec,
): React.JSX.Element {
  return (
    <>
      <Text dimColor>{label}</Text>
      <Text>{role.modelName}</Text>
      <Text dimColor> · </Text>
      {renderRoleEffort(role)}
    </>
  );
}

function OrchestratorBreakdown({
  preset,
  mode,
  showSpacer,
}: {
  preset: OrchestratorPresetEntry;
  mode: BreakdownMode;
  showSpacer: boolean;
}): React.JSX.Element | null {
  if (mode === "none") {
    return null;
  }
  const { planner, executor } = preset.info;
  if (mode === "compact") {
    return (
      <Box flexDirection="row" marginTop={showSpacer ? 1 : 0}>
        <Box flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            {renderRoleSegment("Planner: ", planner)}
            <Text dimColor> | </Text>
            {renderRoleSegment("Executor: ", executor)}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text dimColor> (read-only)</Text>
        </Box>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" marginTop={showSpacer ? 1 : 0}>
      <Text wrap="truncate">
        {renderRoleSegment("Planner:  ", planner)}
        <Text dimColor> (read-only)</Text>
      </Text>
      <Text wrap="truncate">
        {renderRoleSegment("Executor: ", executor)}
        <Text dimColor> (read-only)</Text>
      </Text>
    </Box>
  );
}

function resolveInitialEffortIndex(
  session: SessionState,
  modelId: string,
  levels: readonly AvailableThoughtLevel[],
): number {
  if (levels.length === 0) {
    return 0;
  }
  if (modelId === session.modelId && session.thoughtLevel) {
    const currentIdx = levels.findIndex((level) => level.value === session.thoughtLevel);
    if (currentIdx >= 0) {
      return currentIdx;
    }
  }
  const defaultLevel = getDefaultEffortForModel(modelId);
  if (defaultLevel) {
    const defaultIdx = levels.findIndex((level) => level.value === defaultLevel);
    if (defaultIdx >= 0) {
      return defaultIdx;
    }
  }
  return 0;
}

/**
 * Windowed `/model` picker with grouped Orchestrator preset sub-view, official model
 * use-cases, inline `<EffortBar />`, and mid-session cache-invalidation confirmation.
 */
export function ModelPicker({
  session,
  hasHistory,
  title,
  maxVisibleModels = DEFAULT_MAX_VISIBLE_MODELS,
  maxHeightRows,
  columns,
  onSelect,
  onClose,
}: ModelPickerProps): React.JSX.Element {
  const { accent } = useTheme();
  const models = session.availableModels;
  const { topLevelItems, orchestratorPresets } = useMemo(
    () => buildModelPickerItems(models),
    [models],
  );

  const safeMaxVisibleModels = Number.isFinite(maxVisibleModels)
    ? Math.max(1, Math.floor(maxVisibleModels))
    : DEFAULT_MAX_VISIBLE_MODELS;
  const compactEffortBar =
    maxHeightRows !== undefined && Number.isFinite(maxHeightRows) && Math.floor(maxHeightRows) < 8;
  const listBudgetRows =
    maxHeightRows !== undefined && Number.isFinite(maxHeightRows) && !compactEffortBar
      ? Math.max(1, Math.floor(maxHeightRows) - 1)
      : maxHeightRows;
  const listLayout = resolvePickerChromeLayout({
    itemCount: topLevelItems.length,
    fallbackMaxVisible: safeMaxVisibleModels,
    maxHeightRows: listBudgetRows,
    hasFooter: true,
  });
  const safeColumns = useTerminalColumns(columns);
  const effortBarMaxWidth = Math.max(12, safeColumns - 8 - (listLayout.showBorder ? 4 : 2));
  const subLayout = resolveOrchestratorSubViewLayout({
    presetCount: orchestratorPresets.length,
    fallbackMaxVisible: safeMaxVisibleModels,
    maxHeightRows,
  });

  const initialTopIndex = useMemo(() => {
    if (isOrchestratorModel(session.modelId)) {
      const groupIdx = topLevelItems.findIndex((item) => item.kind === "orchestrator");
      if (groupIdx >= 0) {
        return groupIdx;
      }
    }
    const idx = topLevelItems.findIndex(
      (item) => item.kind === "model" && item.model.modelId === session.modelId,
    );
    return idx >= 0 ? idx : 0;
  }, [topLevelItems, session.modelId]);

  const initialPresetIndex = useMemo(() => {
    const idx = orchestratorPresets.findIndex(
      (preset) => preset.model.modelId === session.modelId,
    );
    return idx >= 0 ? idx : 0;
  }, [orchestratorPresets, session.modelId]);

  const [view, setView] = useState<PickerView>("list");
  const [nav, setNav] = useState<NavState>(() =>
    initNav(initialTopIndex, topLevelItems.length, listLayout.maxVisibleItems),
  );
  const [presetNav, setPresetNav] = useState<NavState>(() =>
    initNav(initialPresetIndex, orchestratorPresets.length, subLayout.maxVisibleItems),
  );
  const [effortIndexByModel, setEffortIndexByModel] = useState<Record<string, number>>({});
  const [confirmState, setConfirmState] = useState<PendingConfirmation | null>(null);

  useEffect(() => {
    setView("list");
    setNav(initNav(initialTopIndex, topLevelItems.length, listLayout.maxVisibleItems));
    setPresetNav(
      initNav(initialPresetIndex, orchestratorPresets.length, subLayout.maxVisibleItems),
    );
    setEffortIndexByModel({});
    setConfirmState(null);
  }, [session.sessionId]);

  const topSlice = computeWindowSlice(
    topLevelItems,
    nav,
    listLayout.maxVisibleItems,
  );
  const presetSlice = computeWindowSlice(
    orchestratorPresets,
    presetNav,
    subLayout.maxVisibleItems,
  );

  const focusedItem = topLevelItems[topSlice.clampedIndex];
  const focusedModel = focusedItem?.kind === "model" ? focusedItem.model : undefined;
  const focusedPreset = orchestratorPresets[presetSlice.clampedIndex];

  const levels = useMemo(
    () => (focusedModel ? getEffortLevelsForModel(session, focusedModel.modelId) : []),
    [session, focusedModel],
  );
  const rawEffortIndex = focusedModel
    ? (effortIndexByModel[focusedModel.modelId] ??
      resolveInitialEffortIndex(session, focusedModel.modelId, levels))
    : 0;
  const clampedEffortIndex =
    levels.length > 0 ? Math.max(0, Math.min(rawEffortIndex, levels.length - 1)) : 0;
  const chosenEffort =
    levels.length > 0 ? levels[clampedEffortIndex]?.value : undefined;

  const activeOrchestratorPreset = useMemo(() => {
    if (!isOrchestratorModel(session.modelId)) {
      return null;
    }
    return (
      orchestratorPresets.find((preset) => preset.model.modelId === session.modelId) ??
      null
    );
  }, [orchestratorPresets, session.modelId]);

  const currentOrchestratorBadge = useMemo(() => {
    if (!isOrchestratorModel(session.modelId)) {
      return null;
    }
    const shortName = activeOrchestratorPreset?.info.shortName;
    return shortName && shortName !== session.modelId
      ? `(current · ${shortName})`
      : "(current)";
  }, [activeOrchestratorPreset, session.modelId]);

  const openOrchestratorSubView = () => {
    setPresetNav(
      initNav(initialPresetIndex, orchestratorPresets.length, subLayout.maxVisibleItems),
    );
    setView("orchestrator");
  };

  useInput((input, key) => {
    if (confirmState) {
      if (key.escape || (!key.ctrl && !key.meta && (input === "n" || input === "N"))) {
        setView(confirmState.returnView);
        setConfirmState(null);
        return;
      }
      if (key.return || (!key.ctrl && !key.meta && (input === "y" || input === "Y"))) {
        onSelect(confirmState.model.modelId, confirmState.effort);
      }
      return;
    }

    if (view === "orchestrator") {
      if (key.escape || key.leftArrow) {
        setView("list");
        return;
      }
      if (orchestratorPresets.length === 0) {
        if (key.return) {
          setView("list");
        }
        return;
      }
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        setPresetNav((prev) =>
          stepNav(prev, delta, orchestratorPresets.length, subLayout.maxVisibleItems),
        );
        return;
      }
      if (key.return && focusedPreset) {
        if (hasHistory && focusedPreset.model.modelId !== session.modelId) {
          setConfirmState({
            model: focusedPreset.model,
            effort: undefined,
            returnView: "orchestrator",
          });
          return;
        }
        onSelect(focusedPreset.model.modelId, undefined);
      }
      return;
    }

    if (key.escape) {
      onClose();
      return;
    }

    if (topLevelItems.length === 0) {
      if (key.return) {
        onClose();
      }
      return;
    }

    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      setNav((prev) =>
        stepNav(prev, delta, topLevelItems.length, listLayout.maxVisibleItems),
      );
      return;
    }

    if (focusedItem?.kind === "orchestrator") {
      if (key.rightArrow || key.return) {
        openOrchestratorSubView();
      }
      return;
    }

    if (key.leftArrow || key.rightArrow) {
      if (!focusedModel || levels.length === 0) {
        return;
      }
      const delta = key.leftArrow ? -1 : 1;
      setEffortIndexByModel((prev) => {
        const current =
          prev[focusedModel.modelId] ??
          resolveInitialEffortIndex(session, focusedModel.modelId, levels);
        const clampedCurrent = Math.max(0, Math.min(current, levels.length - 1));
        const next = Math.max(0, Math.min(levels.length - 1, clampedCurrent + delta));
        if (next === clampedCurrent && prev[focusedModel.modelId] === next) {
          return prev;
        }
        return { ...prev, [focusedModel.modelId]: next };
      });
      return;
    }

    if (key.return && focusedModel) {
      if (hasHistory && focusedModel.modelId !== session.modelId) {
        setConfirmState({
          model: focusedModel,
          effort: chosenEffort,
          returnView: "list",
        });
        return;
      }
      onSelect(focusedModel.modelId, chosenEffort);
    }
  });

  const confirmEffortLabel =
    confirmState?.effort
      ? getEffortDescription(confirmState.effort, confirmState.model.modelId).label
      : null;

  const confirmBudget =
    maxHeightRows === undefined || !Number.isFinite(maxHeightRows)
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(maxHeightRows));
  const showConfirmBorder = confirmBudget >= 6;
  const showConfirmTitle = confirmBudget >= 4;
  const showConfirmSpacers = confirmBudget >= 8;

  const activeLayout = view === "orchestrator" ? subLayout : listLayout;
  const showOuterBorder = confirmState ? showConfirmBorder : activeLayout.showBorder;
  const showHeaderRow = confirmState ? showConfirmTitle : activeLayout.showTitle;
  const headerTitle = confirmState
    ? "Switch Model?"
    : view === "orchestrator"
      ? "Orchestrator Presets"
      : (title ?? "Select Model");
  const headerHint = confirmState
    ? "Enter / y Confirm · Esc / n Back"
    : view === "orchestrator"
      ? "↑/↓ Preset · Enter Select · ← / Esc Back"
      : "↑/↓ Model · ←/→ Effort · Enter Select · Esc Close";

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(showOuterBorder
        ? { borderStyle: "round" as const, borderColor: confirmState ? "yellow" : accent }
        : {})}
      paddingX={1}
      paddingY={0}
    >
      {showHeaderRow ? (
        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          <Box flexShrink={0}>
            <Text bold color={confirmState ? "yellow" : accent}>
              {headerTitle}
            </Text>
          </Box>
          <Box flexShrink={1}>
            <Text dimColor wrap="truncate">
              {headerHint}
            </Text>
          </Box>
        </Box>
      ) : null}

      {confirmState ? (
        <Box flexDirection="column" marginTop={showConfirmSpacers ? 1 : 0}>
          {confirmBudget >= 3 ? (
            <Text color="yellow" bold wrap="truncate">
              Switch to{" "}
              {collapseWhitespace(confirmState.model.name) || confirmState.model.modelId}
              {confirmEffortLabel ? ` (${confirmEffortLabel} effort)` : ""}?
            </Text>
          ) : null}
          {confirmBudget >= 2 ? (
            <Text wrap="truncate">
              Next reply re-reads history uncached and may consume more quota.
            </Text>
          ) : null}
          <Box marginTop={showConfirmSpacers ? 1 : 0}>
            <Text dimColor wrap="truncate">
              Enter / y Confirm · Esc / n Back
            </Text>
          </Box>
        </Box>
      ) : view === "orchestrator" ? (
        orchestratorPresets.length === 0 ? (
          <Text dimColor wrap="truncate">
            No Orchestrator presets available.
          </Text>
        ) : (
          <>
            <Box flexDirection="column" marginTop={subLayout.showListSpacer ? 1 : 0}>
              <ScrollIndicators
                position="above"
                showIndicators={subLayout.showIndicators}
                combineIndicators={subLayout.combineIndicators}
                aboveCount={presetSlice.aboveCount}
                belowCount={presetSlice.belowCount}
              />
              {presetSlice.visibleItems.map((preset, index) => {
                const actualIndex = presetSlice.windowStart + index;
                const isSelected = actualIndex === presetSlice.clampedIndex;
                const isCurrent = preset.model.modelId === session.modelId;

                return (
                  <Box key={preset.model.modelId} flexDirection="row" gap={1}>
                    <Box flexShrink={0}>
                      <Text color={isSelected ? accent : undefined} bold={isSelected}>
                        {isSelected ? "❯" : " "} {preset.info.shortName}
                      </Text>
                    </Box>
                    {isCurrent ? (
                      <Box flexShrink={0}>
                        <Text color="green">(current)</Text>
                      </Box>
                    ) : null}
                  </Box>
                );
              })}
              <ScrollIndicators
                position="below"
                showIndicators={subLayout.showIndicators}
                combineIndicators={subLayout.combineIndicators}
                aboveCount={presetSlice.aboveCount}
                belowCount={presetSlice.belowCount}
              />
            </Box>
            {focusedPreset ? (
              <OrchestratorBreakdown
                preset={focusedPreset}
                mode={subLayout.breakdownMode}
                showSpacer={subLayout.showFooterSpacer}
              />
            ) : null}
          </>
        )
      ) : topLevelItems.length === 0 ? (
        <Text dimColor wrap="truncate">
          No models available.
        </Text>
      ) : (
        <>
          <Box flexDirection="column" marginTop={listLayout.showListSpacer ? 1 : 0}>
            <ScrollIndicators
              position="above"
              showIndicators={listLayout.showIndicators}
              combineIndicators={listLayout.combineIndicators}
              aboveCount={topSlice.aboveCount}
              belowCount={topSlice.belowCount}
            />
            {topSlice.visibleItems.map((item, index) => {
              const actualIndex = topSlice.windowStart + index;
              const isSelected = actualIndex === topSlice.clampedIndex;

              if (item.kind === "orchestrator") {
                return (
                  <Box key="__orchestrator__" flexDirection="row" gap={1}>
                    <Box flexShrink={0}>
                      <Text color={isSelected ? accent : undefined} bold={isSelected}>
                        {isSelected ? "❯" : " "} Orchestrator
                      </Text>
                    </Box>
                    {currentOrchestratorBadge ? (
                      <Box flexShrink={0}>
                        <Text color="green">{currentOrchestratorBadge}</Text>
                      </Box>
                    ) : null}
                    <Box flexShrink={1} overflow="hidden">
                      <Text dimColor wrap="truncate">
                        — Planner + Executor presets
                      </Text>
                    </Box>
                    <Box flexShrink={0}>
                      <Text color={isSelected ? accent : undefined} dimColor={!isSelected}>
                        →
                      </Text>
                    </Box>
                  </Box>
                );
              }

              const { model } = item;
              const isCurrent = model.modelId === session.modelId;
              const modelName = collapseWhitespace(model.name) || model.modelId;
              const rawUseCase = getModelUseCase(model.modelId) ?? model.description;
              const useCase = rawUseCase ? collapseWhitespace(rawUseCase) : "";

              return (
                <Box key={model.modelId} flexDirection="row" gap={1}>
                  <Box flexShrink={0}>
                    <Text color={isSelected ? accent : undefined} bold={isSelected}>
                      {isSelected ? "❯" : " "} {modelName}
                    </Text>
                  </Box>
                  {isCurrent ? (
                    <Box flexShrink={0}>
                      <Text color="green">(current)</Text>
                    </Box>
                  ) : null}
                  {useCase ? (
                    <Box flexShrink={1} overflow="hidden">
                      <Text dimColor wrap="truncate">
                        — {useCase}
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              );
            })}
            <ScrollIndicators
              position="below"
              showIndicators={listLayout.showIndicators}
              combineIndicators={listLayout.combineIndicators}
              aboveCount={topSlice.aboveCount}
              belowCount={topSlice.belowCount}
            />
          </Box>

          {listLayout.showFooter && focusedItem ? (
            focusedItem.kind === "orchestrator" ? (
              <Box marginTop={listLayout.showFooterSpacer ? 1 : 0}>
                <Text dimColor wrap="truncate">
                  Enter / → Choose Orchestrator preset (fixed effort)
                </Text>
              </Box>
            ) : focusedModel && levels.length > 0 ? (
              <Box
                marginTop={listLayout.showFooterSpacer ? 1 : 0}
                flexDirection="row"
                gap={1}
                overflow="hidden"
              >
                <Box flexShrink={0}>
                  <Text dimColor>Effort:</Text>
                </Box>
                <EffortBar
                  levels={levels}
                  selectedIndex={clampedEffortIndex}
                  currentValue={
                    focusedModel.modelId === session.modelId
                      ? session.thoughtLevel
                      : undefined
                  }
                  modelId={focusedModel.modelId}
                  isFocused={true}
                  maxWidth={effortBarMaxWidth}
                  compact={compactEffortBar}
                />
              </Box>
            ) : (
              <Box marginTop={listLayout.showFooterSpacer ? 1 : 0}>
                <Text dimColor wrap="truncate">
                  Effort: configured after selecting
                </Text>
              </Box>
            )
          ) : null}
        </>
      )}
    </Box>
  );
}
