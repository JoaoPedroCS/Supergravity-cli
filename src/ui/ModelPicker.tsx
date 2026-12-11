import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInput } from "ink";
import { isOrchestratorModel, resolveModelDisplayName } from "../domain/models.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { AvailableModel, AvailableThoughtLevel, SessionState } from "../types/acp.js";
import {
  CustomOrchestratorView,
  pickInitialBuilderModel,
  pickInitialPlannerModel,
  type CustomOrchestratorSelection,
} from "./CustomOrchestratorView.js";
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
import { formatModelWithEffort } from "./orchestrator-display.js";
import { collapseWhitespace, resolvePickerChromeLayout } from "./slash-menu-layout.js";
import { useTerminalColumns } from "./text-layout.js";
import { ConfirmPrompt } from "./ConfirmPrompt.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { PickerFrame, useWindowedList } from "./use-windowed-list.js";
import { ModelListView, type ModelPickerItem } from "./ModelListView.js";

export type { CustomOrchestratorSelection };
export const DEFAULT_MAX_VISIBLE_MODELS = 6;

export interface ModelPickerProps {
  session: SessionState;
  hasHistory: boolean;
  /** Optional header title override for list view (defaults to `"Select Model"`). */
  title?: string;
  orchestratorConfig?: OrchestratorConfig;
  /** True when opened from `/config` Default model (only saves defaults, no mid-session confirm). */
  defaultOnly?: boolean;
  maxVisibleModels?: number;
  /** Optional vertical height budget in terminal rows; condenses chrome when tight. */
  maxHeightRows?: number;
  columns?: number;
  onSelect: (modelId: string, effort?: string) => void;
  onSelectCustomOrchestrator?: (
    selection: CustomOrchestratorSelection,
    options: { saveAsDefault: boolean },
  ) => void;
  onClose: () => void;
}

type PickerView = "list" | "orchestrator" | "custom_orchestrator";

type PendingConfirmation =
  | {
      kind: "model";
      model: NonNullable<SessionState["availableModels"]>[number];
      effort?: string;
      returnView: PickerView;
    }
  | {
      kind: "custom_orchestrator";
      selection: CustomOrchestratorSelection;
      saveAsDefault: boolean;
      plannerModelName: string;
      returnView: "custom_orchestrator";
    };

function buildModelPickerItems(
  models: readonly AvailableModel[],
  includeCustomOrchestrator: boolean,
): {
  topLevelItems: ModelPickerItem[];
  orchestratorPresets: OrchestratorPresetEntry[];
  nonOrchestratorModels: AvailableModel[];
} {
  const orchestratorPresets = createOrchestratorPresets(
    models.filter((model) => isOrchestratorModel(model.modelId)),
  );
  const nonOrchestratorModels = models.filter(
    (model) => !isOrchestratorModel(model.modelId),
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
  if (!insertedOrchestrator && includeCustomOrchestrator && nonOrchestratorModels.length > 0) {
    topLevelItems.push({ kind: "orchestrator", presets: [] });
  }

  return { topLevelItems, orchestratorPresets, nonOrchestratorModels };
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
  orchestratorConfig,
  defaultOnly = false,
  maxVisibleModels = DEFAULT_MAX_VISIBLE_MODELS,
  maxHeightRows,
  columns,
  onSelect,
  onSelectCustomOrchestrator,
  onClose,
}: ModelPickerProps): React.JSX.Element {
  const models = session.availableModels;
  const { topLevelItems, orchestratorPresets, nonOrchestratorModels } = useMemo(
    () => buildModelPickerItems(models, Boolean(onSelectCustomOrchestrator)),
    [models, onSelectCustomOrchestrator],
  );
  const canConfigureCustom = Boolean(
    onSelectCustomOrchestrator && nonOrchestratorModels.length > 0,
  );
  const hasCustomInPresetView =
    canConfigureCustom && orchestratorPresets.length > 0;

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

  const isCustomOrchestratorActive = session.role === "planner";

  const initialTopIndex = useMemo(() => {
    if (isCustomOrchestratorActive || isOrchestratorModel(session.modelId)) {
      const groupIdx = topLevelItems.findIndex((item) => item.kind === "orchestrator");
      if (groupIdx >= 0) {
        return groupIdx;
      }
    }
    const idx = topLevelItems.findIndex(
      (item) => item.kind === "model" && item.model.modelId === session.modelId,
    );
    return idx >= 0 ? idx : 0;
  }, [topLevelItems, session.modelId, isCustomOrchestratorActive]);

  const initialPresetIndex = useMemo(() => {
    if (isCustomOrchestratorActive && hasCustomInPresetView) {
      return 0;
    }
    const idx = orchestratorPresets.findIndex(
      (preset) => preset.model.modelId === session.modelId,
    );
    if (idx >= 0) {
      return hasCustomInPresetView ? idx + 1 : idx;
    }
    return 0;
  }, [orchestratorPresets, session.modelId, hasCustomInPresetView, isCustomOrchestratorActive]);

  const [view, setView] = useState<PickerView>("list");
  const [presetInitialIndex, setPresetInitialIndex] = useState(initialPresetIndex);
  const lastPresetIndexRef = useRef(initialPresetIndex);
  const handlePresetIndexChange = useCallback((index: number) => {
    lastPresetIndexRef.current = index;
  }, []);
  const [effortIndexByModel, readEffortIndexByModel, setEffortIndexByModel] =
    useChunkSafeState<Record<string, number>>({});
  const [customDraft, setCustomDraft] = useState<CustomOrchestratorSelection | undefined>(
    undefined,
  );
  const [confirmState, setConfirmState] = useState<PendingConfirmation | null>(null);

  const openOrchestratorSubView = () => {
    if (orchestratorPresets.length === 0 && canConfigureCustom) {
      setView("custom_orchestrator");
      return;
    }
    lastPresetIndexRef.current = initialPresetIndex;
    setPresetInitialIndex(initialPresetIndex);
    setView("orchestrator");
  };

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
        openOrchestratorSubView();
        return;
      }
      const levelsForModel = getEffortLevelsForModel(session, item.model.modelId);
      const rawIndex =
        readEffortIndexByModel()[item.model.modelId] ??
        resolveInitialEffortIndex(session, item.model.modelId, levelsForModel);
      const effortIndex = Math.max(
        0,
        Math.min(rawIndex, Math.max(0, levelsForModel.length - 1)),
      );
      const effort = levelsForModel[effortIndex]?.value;
      if (hasHistory && !defaultOnly && item.model.modelId !== session.modelId) {
        setConfirmState({
          kind: "model",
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
    lastPresetIndexRef.current = initialPresetIndex;
    setPresetInitialIndex(initialPresetIndex);
    setEffortIndexByModel({});
    setCustomDraft(undefined);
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
    if (isOrchestratorModel(session.modelId)) {
      const shortName = activeOrchestratorPreset?.info.shortName;
      return shortName && shortName !== session.modelId
        ? `(current · ${shortName})`
        : "(current)";
    }
    if (isCustomOrchestratorActive) {
      return "● active";
    }
    return null;
  }, [activeOrchestratorPreset, session.modelId, isCustomOrchestratorActive]);

  const customSummary = useMemo(() => {
    if (!canConfigureCustom) return undefined;
    const plannerId = pickInitialPlannerModel(
      nonOrchestratorModels,
      session.modelId,
      orchestratorConfig?.planner.model,
    );
    const plannerEffort = orchestratorConfig?.planner.effort;
    const builderId = pickInitialBuilderModel(
      nonOrchestratorModels,
      orchestratorConfig?.builder.model,
    );
    const builderEffort = orchestratorConfig?.builder.effort ?? "medium";
    const plannerLabel = formatModelWithEffort(plannerId, plannerEffort, models);
    const builderLabel = formatModelWithEffort(builderId, builderEffort, models);
    return `${plannerLabel} → ${builderLabel}`;
  }, [canConfigureCustom, orchestratorConfig, session.modelId, nonOrchestratorModels, models]);

  useInput(
    (_input, key) => {
      if (view === "custom_orchestrator") {
        return;
      }
      if (view === "orchestrator") {
        if (key.leftArrow) {
          setView("list");
        }
        return;
      }

      const item = topLevelItems[nav.currentIndex()];
      if (item?.kind === "orchestrator") {
        if (key.rightArrow) {
          openOrchestratorSubView();
        }
        return;
      }

      if (key.leftArrow || key.rightArrow) {
        const modelId = item?.model.modelId;
        const itemLevels = modelId ? getEffortLevelsForModel(session, modelId) : [];
        if (!modelId || itemLevels.length === 0) {
          return;
        }
        const delta = key.leftArrow ? -1 : 1;
        setEffortIndexByModel((prev) => {
          const current =
            prev[modelId] ?? resolveInitialEffortIndex(session, modelId, itemLevels);
          const clampedCurrent = Math.max(0, Math.min(current, itemLevels.length - 1));
          const next = Math.max(0, Math.min(itemLevels.length - 1, clampedCurrent + delta));
          if (next === clampedCurrent && prev[modelId] === next) {
            return prev;
          }
          return { ...prev, [modelId]: next };
        });
      }
    },
    { isActive: !confirmState },
  );

  const confirmTitle = useMemo(() => {
    if (!confirmState) return "";
    if (confirmState.kind === "model") {
      const effortLabel = confirmState.effort
        ? getEffortDescription(confirmState.effort, confirmState.model.modelId).label
        : null;
      return `Switch to ${collapseWhitespace(confirmState.model.name) || confirmState.model.modelId}${effortLabel ? ` (${effortLabel} effort)` : ""}?`;
    }
    const effortLabel = confirmState.selection.plannerEffort
      ? getEffortDescription(
          confirmState.selection.plannerEffort,
          confirmState.selection.plannerModelId,
        ).label
      : null;
    return `Switch Planner to ${confirmState.plannerModelName}${effortLabel ? ` (${effortLabel} effort)` : ""}?`;
  }, [confirmState]);

  const showOuterBorder = confirmState ? false : listLayout.showBorder;
  const showHeaderRow = confirmState ? false : listLayout.showTitle;
  const headerTitle = title ?? "Select Model";
  const headerHint = "↑/↓ Model · ←/→ Effort · Enter Select · Esc Close";

  if (view === "custom_orchestrator" && !confirmState && canConfigureCustom) {
    return (
      <CustomOrchestratorView
        session={session}
        models={nonOrchestratorModels}
        orchestratorConfig={orchestratorConfig}
        initialSelection={customDraft}
        defaultOnly={defaultOnly}
        maxHeightRows={maxHeightRows}
        columns={safeColumns}
        onApply={(selection, options) => {
          if (hasHistory && !defaultOnly && selection.plannerModelId !== session.modelId) {
            const plannerModelName =
              collapseWhitespace(
                resolveModelDisplayName(selection.plannerModelId, nonOrchestratorModels),
              ) || selection.plannerModelId;
            setCustomDraft(selection);
            setConfirmState({
              kind: "custom_orchestrator",
              selection,
              saveAsDefault: options.saveAsDefault,
              plannerModelName,
              returnView: "custom_orchestrator",
            });
            return;
          }
          setCustomDraft(undefined);
          onSelectCustomOrchestrator?.(selection, options);
        }}
        onBack={() => {
          setCustomDraft(undefined);
          if (orchestratorPresets.length > 0) {
            setPresetInitialIndex(lastPresetIndexRef.current);
            setView("orchestrator");
          } else {
            setView("list");
          }
        }}
      />
    );
  }

  if (view === "orchestrator" && !confirmState) {
    return (
      <OrchestratorPresetView
        presets={orchestratorPresets}
        currentModelId={session.modelId}
        initialIndex={presetInitialIndex}
        maxVisible={safeMaxVisibleModels}
        maxHeightRows={maxHeightRows}
        {...(hasCustomInPresetView
          ? {
              customSummary,
              customActive: isCustomOrchestratorActive,
              onSelectCustom: () => setView("custom_orchestrator"),
            }
          : {})}
        onIndexChange={handlePresetIndexChange}
        onSelect={(preset) => {
          if (hasHistory && !defaultOnly && preset.model.modelId !== session.modelId) {
            setConfirmState({
              kind: "model",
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
          title={confirmTitle}
          detail="Next reply re-reads history uncached and may consume more quota."
          confirmLabel="Switch"
          focusConfirm
          onConfirm={() => {
            if (confirmState.kind === "model") {
              onSelect(confirmState.model.modelId, confirmState.effort);
            } else {
              onSelectCustomOrchestrator?.(confirmState.selection, {
                saveAsDefault: confirmState.saveAsDefault,
              });
            }
          }}
          onCancel={() => {
            if (confirmState.returnView === "orchestrator") {
              setPresetInitialIndex(lastPresetIndexRef.current);
            }
            setView(confirmState.returnView);
            setConfirmState(null);
          }}
        />
      ) : (
        <ModelListView
          items={topLevelItems}
          session={session}
          isCustomOrchestratorActive={isCustomOrchestratorActive}
          currentOrchestratorBadge={currentOrchestratorBadge}
          {...(customSummary ? { customOrchestratorSummary: customSummary } : {})}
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
