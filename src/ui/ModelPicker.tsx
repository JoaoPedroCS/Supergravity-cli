import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AvailableThoughtLevel, SessionState } from "../types/acp.js";
import { EffortBar } from "./EffortPicker.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelsForModel,
  getModelUseCase,
  isOrchestratorModel,
} from "./effort-catalog.js";
import {
  adjustScrollWindow,
  collapseWhitespace,
  resolvePickerChromeLayout,
} from "./slash-menu-layout.js";

export const DEFAULT_MAX_VISIBLE_MODELS = 6;

export interface ModelPickerProps {
  session: SessionState;
  hasHistory: boolean;
  maxVisibleModels?: number;
  /** Optional vertical height budget in terminal rows; condenses chrome when tight. */
  maxHeightRows?: number;
  onSelect: (modelId: string, effort?: string) => void;
  onClose: () => void;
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
 * Windowed `/model` picker with official model use-cases, inline `<EffortBar />`,
 * and an inline cache-invalidation confirmation when switching models mid-session.
 */
export function ModelPicker({
  session,
  hasHistory,
  maxVisibleModels = DEFAULT_MAX_VISIBLE_MODELS,
  maxHeightRows,
  onSelect,
  onClose,
}: ModelPickerProps): React.JSX.Element {
  const models = session.availableModels;
  const safeMaxVisibleModels = Number.isFinite(maxVisibleModels)
    ? Math.max(1, Math.floor(maxVisibleModels))
    : DEFAULT_MAX_VISIBLE_MODELS;
  const layout = resolvePickerChromeLayout({
    itemCount: models.length,
    fallbackMaxVisible: safeMaxVisibleModels,
    maxHeightRows,
    hasFooter: true,
  });
  const effectiveMaxVisible = layout.maxVisibleItems;

  const initialModelIndex = useMemo(() => {
    const idx = models.findIndex((m) => m.modelId === session.modelId);
    return idx >= 0 ? idx : 0;
  }, [models, session.modelId]);

  const [nav, setNav] = useState<{ selectedIndex: number; windowStart: number }>(() => ({
    selectedIndex: initialModelIndex,
    windowStart: adjustScrollWindow(0, initialModelIndex, models.length, effectiveMaxVisible),
  }));
  const [effortIndexByModel, setEffortIndexByModel] = useState<Record<string, number>>({});
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    setNav({
      selectedIndex: initialModelIndex,
      windowStart: adjustScrollWindow(0, initialModelIndex, models.length, effectiveMaxVisible),
    });
    setEffortIndexByModel({});
    setConfirming(false);
  }, [session.sessionId]);

  const clampedModelIndex =
    models.length > 0
      ? ((nav.selectedIndex % models.length) + models.length) % models.length
      : 0;
  const effectiveWindowStart = adjustScrollWindow(
    nav.windowStart,
    clampedModelIndex,
    models.length,
    effectiveMaxVisible,
  );
  const visibleModels = models.slice(
    effectiveWindowStart,
    effectiveWindowStart + effectiveMaxVisible,
  );
  const aboveCount = effectiveWindowStart;
  const belowCount = Math.max(
    0,
    models.length - (effectiveWindowStart + visibleModels.length),
  );

  const focusedModel = models[clampedModelIndex];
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

  useInput((input, key) => {
    if (confirming) {
      if (key.escape || (!key.ctrl && !key.meta && (input === "n" || input === "N"))) {
        setConfirming(false);
        return;
      }
      if (key.return || (!key.ctrl && !key.meta && (input === "y" || input === "Y"))) {
        if (focusedModel) {
          onSelect(focusedModel.modelId, chosenEffort);
        }
      }
      return;
    }

    if (key.escape) {
      onClose();
      return;
    }

    if (models.length === 0) {
      if (key.return) {
        onClose();
      }
      return;
    }

    if (key.upArrow || key.downArrow) {
      const delta = key.upArrow ? -1 : 1;
      setNav((prev) => {
        const clampedPrev = ((prev.selectedIndex % models.length) + models.length) % models.length;
        const nextIndex = (clampedPrev + delta + models.length) % models.length;
        const currentStart = adjustScrollWindow(
          prev.windowStart,
          clampedPrev,
          models.length,
          effectiveMaxVisible,
        );
        return {
          selectedIndex: nextIndex,
          windowStart: adjustScrollWindow(
            currentStart,
            nextIndex,
            models.length,
            effectiveMaxVisible,
          ),
        };
      });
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
        setConfirming(true);
        return;
      }
      onSelect(focusedModel.modelId, chosenEffort);
    }
  });

  const chosenEffortLabel =
    focusedModel && chosenEffort
      ? getEffortDescription(chosenEffort, focusedModel.modelId).label
      : null;

  const confirmBudget =
    maxHeightRows === undefined || !Number.isFinite(maxHeightRows)
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.floor(maxHeightRows));
  const showConfirmBorder = confirmBudget >= 6;
  const showConfirmTitle = confirmBudget >= 4;
  const showConfirmSpacers = confirmBudget >= 8;

  const showOuterBorder = confirming ? showConfirmBorder : layout.showBorder;
  const showHeaderRow = confirming ? showConfirmTitle : layout.showTitle;

  const combinedIndicatorText = [
    aboveCount > 0 ? `↑ ${aboveCount} more` : null,
    belowCount > 0 ? `↓ ${belowCount} more` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(showOuterBorder
        ? { borderStyle: "round" as const, borderColor: confirming ? "yellow" : "cyan" }
        : {})}
      paddingX={1}
      paddingY={0}
    >
      {showHeaderRow ? (
        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          <Box flexShrink={0}>
            <Text bold color={confirming ? "yellow" : "cyan"}>
              {confirming ? "Switch Model?" : "Select Model"}
            </Text>
          </Box>
          <Box flexShrink={1}>
            <Text dimColor wrap="truncate">
              {confirming
                ? "Enter / y Confirm · Esc / n Back"
                : "↑/↓ Model · ←/→ Effort · Enter Select · Esc Close"}
            </Text>
          </Box>
        </Box>
      ) : null}

      {confirming && focusedModel ? (
        <Box flexDirection="column" marginTop={showConfirmSpacers ? 1 : 0}>
          {confirmBudget >= 3 ? (
            <Text color="yellow" bold wrap="truncate">
              Switch to {collapseWhitespace(focusedModel.name) || focusedModel.modelId}
              {chosenEffortLabel ? ` (${chosenEffortLabel} effort)` : ""}?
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
      ) : models.length === 0 ? (
        <Text dimColor wrap="truncate">
          No models available.
        </Text>
      ) : (
        <>
          <Box flexDirection="column" marginTop={layout.showListSpacer ? 1 : 0}>
            {layout.showIndicators && !layout.combineIndicators && aboveCount > 0 ? (
              <Text dimColor wrap="truncate">{`↑ ${aboveCount} more`}</Text>
            ) : null}
            {visibleModels.map((model, index) => {
              const actualIndex = effectiveWindowStart + index;
              const isSelected = actualIndex === clampedModelIndex;
              const isCurrent = model.modelId === session.modelId;
              const modelName = collapseWhitespace(model.name) || model.modelId;
              const rawUseCase = getModelUseCase(model.modelId) ?? model.description;
              const useCase = rawUseCase ? collapseWhitespace(rawUseCase) : "";

              return (
                <Box key={model.modelId} flexDirection="row" gap={1}>
                  <Box flexShrink={0}>
                    <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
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
            {layout.showIndicators && !layout.combineIndicators && belowCount > 0 ? (
              <Text dimColor wrap="truncate">{`↓ ${belowCount} more`}</Text>
            ) : null}
            {layout.showIndicators && layout.combineIndicators && combinedIndicatorText ? (
              <Text dimColor wrap="truncate">
                {combinedIndicatorText}
              </Text>
            ) : null}
          </Box>

          {layout.showFooter && focusedModel ? (
            levels.length > 0 ? (
              <Box
                marginTop={layout.showFooterSpacer ? 1 : 0}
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
                />
              </Box>
            ) : (
              <Box marginTop={layout.showFooterSpacer ? 1 : 0}>
                <Text dimColor wrap="truncate">
                  {isOrchestratorModel(focusedModel.modelId)
                    ? "Effort: fixed by model"
                    : "Effort: configured after selecting"}
                </Text>
              </Box>
            )
          ) : null}
        </>
      )}
    </Box>
  );
}
