import React, { useEffect, useMemo, useState } from "react";
import { useInput } from "ink";
import { isOrchestratorModel } from "../domain/models.js";
import type { AvailableModel, AvailableThoughtLevel, SessionState } from "../types/acp.js";
import {
  createOrchestratorPresets,
  OrchestratorPresetView,
  type OrchestratorPresetEntry,
} from "./OrchestratorPresetView.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelsForModel,
} from "./effort-catalog.js";
import { collapseWhitespace, resolvePickerChromeLayout } from "./slash-menu-layout.js";
import { useTerminalSize } from "./text-layout.js";
import { ConfirmPrompt } from "./ConfirmPrompt.js";
import { PickerFrame, useWindowedList } from "./use-windowed-list.js";
import { ModelListView, type ModelPickerItem } from "./ModelListView.js";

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

type PickerView = "list" | "orchestrator";

interface PendingConfirmation {
  model: NonNullable<SessionState["availableModels"]>[number];
  effort?: string;
  returnView: PickerView;
}

function buildModelPickerItems(models: readonly AvailableModel[]): {
  topLevelItems: ModelPickerItem[];
  orchestratorPresets: OrchestratorPresetEntry[];
} {
  const orchestratorPresets = createOrchestratorPresets(
    models.filter((model) => isOrchestratorModel(model.modelId)),
  );

  const topLevelItems: ModelPickerItem[] = [];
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
  const { columns: safeColumns } = useTerminalSize(columns);
  const effortBarMaxWidth = Math.max(12, safeColumns - 8 - (listLayout.showBorder ? 4 : 2));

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
  const [selectedPresetIndex, setSelectedPresetIndex] = useState(initialPresetIndex);
  const [effortIndexByModel, setEffortIndexByModel] = useState<Record<string, number>>({});
  const [confirmState, setConfirmState] = useState<PendingConfirmation | null>(null);

  const nav = useWindowedList({
    itemCount: topLevelItems.length,
    maxVisible: listLayout.maxVisibleItems,
    initialIndex: initialTopIndex,
    enabled: view === "list" && confirmState === null,
    resetKey: session.sessionId,
    onCancel: onClose,
    onSelect: (index) => {
      const item = topLevelItems[index];
      if (!item) {
        onClose();
        return;
      }
      if (item.kind === "orchestrator") {
        setSelectedPresetIndex(initialPresetIndex);
        setView("orchestrator");
        return;
      }
      const levelsForModel = getEffortLevelsForModel(session, item.model.modelId);
      const rawIndex =
        effortIndexByModel[item.model.modelId] ??
        resolveInitialEffortIndex(session, item.model.modelId, levelsForModel);
      const effortIndex = Math.max(
        0,
        Math.min(rawIndex, Math.max(0, levelsForModel.length - 1)),
      );
      const effort = levelsForModel[effortIndex]?.value;
      if (hasHistory && item.model.modelId !== session.modelId) {
        setConfirmState({
          model: item.model,
          effort,
          returnView: "list",
        });
      } else {
        onSelect(item.model.modelId, effort);
      }
    },
  });

  useEffect(() => {
    setView("list");
    setSelectedPresetIndex(initialPresetIndex);
    setEffortIndexByModel({});
    setConfirmState(null);
  }, [session.sessionId]);

  const focusedItem = topLevelItems[nav.selectedIndex];
  const focusedModel = focusedItem?.kind === "model" ? focusedItem.model : undefined;

  const levels = useMemo(
    () => (focusedModel ? getEffortLevelsForModel(session, focusedModel.modelId) : []),
    [
      session.modelId,
      session.availableThoughtLevels,
      session.modelThoughtLevels,
      focusedModel?.modelId,
    ],
  );
  const rawEffortIndex = focusedModel
    ? (effortIndexByModel[focusedModel.modelId] ??
      resolveInitialEffortIndex(session, focusedModel.modelId, levels))
    : 0;
  const clampedEffortIndex =
    levels.length > 0 ? Math.max(0, Math.min(rawEffortIndex, levels.length - 1)) : 0;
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
    setView("orchestrator");
  };

  useInput(
    (_input, key) => {
      if (view === "orchestrator") {
        if (key.leftArrow) {
          setView("list");
        }
        return;
      }

      if (focusedItem?.kind === "orchestrator") {
        if (key.rightArrow) {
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
      }
    },
    { isActive: !confirmState },
  );

  const confirmEffortLabel =
    confirmState?.effort
      ? getEffortDescription(confirmState.effort, confirmState.model.modelId).label
      : null;

  const showOuterBorder = confirmState ? false : listLayout.showBorder;
  const showHeaderRow = confirmState ? false : listLayout.showTitle;
  const headerTitle = title ?? "Select Model";
  const headerHint = "↑/↓ Model · ←/→ Effort · Enter Select · Esc Close";

  if (view === "orchestrator" && !confirmState) {
    return (
      <OrchestratorPresetView
        presets={orchestratorPresets}
        currentModelId={session.modelId}
        initialIndex={selectedPresetIndex}
        maxVisible={safeMaxVisibleModels}
        maxHeightRows={maxHeightRows}
        onIndexChange={setSelectedPresetIndex}
        onSelect={(preset) => {
          if (hasHistory && preset.model.modelId !== session.modelId) {
            setConfirmState({
              model: preset.model,
              effort: undefined,
              returnView: "orchestrator",
            });
          } else {
            onSelect(preset.model.modelId, undefined);
          }
        }}
        onBack={() => setView("list")}
      />
    );
  }

  return (
    <PickerFrame
      title={headerTitle}
      hint={headerHint}
      condensed={!showOuterBorder}
      showTitle={showHeaderRow}
      showSpacer={false}
    >
      {confirmState ? (
        <ConfirmPrompt
          title={`Switch to ${collapseWhitespace(confirmState.model.name) || confirmState.model.modelId}${confirmEffortLabel ? ` (${confirmEffortLabel} effort)` : ""}?`}
          detail={"Next reply re-reads history uncached and may consume more quota.\nEnter / y Confirm · Esc / n Back"}
          confirmHint="y"
          confirmOnEnter
          onConfirm={() => onSelect(confirmState.model.modelId, confirmState.effort)}
          onCancel={() => {
            setView(confirmState.returnView);
            setConfirmState(null);
          }}
        />
      ) : (
        <ModelListView
          items={topLevelItems}
          session={session}
          currentOrchestratorBadge={currentOrchestratorBadge}
          selectedIndex={nav.selectedIndex}
          windowStart={nav.windowStart}
          above={nav.above}
          below={nav.below}
          layout={listLayout}
          levels={levels}
          effortIndex={clampedEffortIndex}
          effortBarMaxWidth={effortBarMaxWidth}
          compactEffortBar={compactEffortBar}
        />
      )}
    </PickerFrame>
  );
}
