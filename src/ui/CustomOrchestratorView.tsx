import React, { useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import {
  isValidEffortLevel,
  resolveModelDisplayName,
  type EffortLevel,
} from "../domain/models.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { AvailableModel, SessionState } from "../types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
} from "./effort-catalog.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";
import { PickerFrame } from "./use-windowed-list.js";

export interface CustomOrchestratorSelection {
  plannerModelId: string;
  plannerEffort?: EffortLevel;
  builderModelId: string;
  builderEffort?: EffortLevel;
}

export interface CustomOrchestratorViewProps {
  session: SessionState;
  models: readonly AvailableModel[];
  orchestratorConfig?: OrchestratorConfig;
  initialSelection?: CustomOrchestratorSelection;
  defaultOnly?: boolean;
  maxHeightRows?: number;
  columns?: number;
  onApply: (
    selection: CustomOrchestratorSelection,
    options: { saveAsDefault: boolean },
  ) => void;
  onBack: () => void;
}

const FAST_BUILDER_RE = /hydrogen|flash|haiku/i;
const ROW_COUNT = 4;

function getValidEffortLevels(
  session: SessionState,
  modelId: string,
): EffortLevel[] {
  return getEffortLevelsForModel(session, modelId)
    .map((level) => level.value)
    .filter(isValidEffortLevel);
}

function pickInitialPlannerModel(
  models: readonly AvailableModel[],
  sessionModelId: string,
  configuredModelId?: string,
): string {
  if (configuredModelId && models.some((m) => m.modelId === configuredModelId)) {
    return configuredModelId;
  }
  if (models.some((m) => m.modelId === sessionModelId)) {
    return sessionModelId;
  }
  return models[0]?.modelId ?? "";
}

function pickInitialBuilderModel(
  models: readonly AvailableModel[],
  configuredModelId?: string,
): string {
  if (configuredModelId && models.some((m) => m.modelId === configuredModelId)) {
    return configuredModelId;
  }
  const fast = models.find(
    (m) => FAST_BUILDER_RE.test(m.modelId) || FAST_BUILDER_RE.test(m.name),
  );
  return fast?.modelId ?? models[0]?.modelId ?? "";
}

function clampEffort(
  levels: readonly EffortLevel[],
  preferred: EffortLevel | undefined,
  fallback: EffortLevel | null,
): EffortLevel | undefined {
  if (levels.length === 0) {
    return undefined;
  }
  if (preferred && levels.includes(preferred)) {
    return preferred;
  }
  if (fallback && levels.includes(fallback)) {
    return fallback;
  }
  return levels[0];
}

function cycleIndex(current: number, length: number, delta: -1 | 1): number {
  if (length <= 0) return 0;
  const safeCurrent = current >= 0 && current < length ? current : 0;
  return (safeCurrent + delta + length) % length;
}

export function CustomOrchestratorView({
  session,
  models,
  orchestratorConfig,
  initialSelection,
  defaultOnly = false,
  maxHeightRows,
  onApply,
  onBack,
}: CustomOrchestratorViewProps): React.JSX.Element {
  const { accent, semantic } = useTheme();

  const initialPlannerModel = pickInitialPlannerModel(
    models,
    session.modelId,
    initialSelection?.plannerModelId ?? orchestratorConfig?.planner.model,
  );
  const initialBuilderModel = pickInitialBuilderModel(
    models,
    initialSelection?.builderModelId ?? orchestratorConfig?.builder.model,
  );

  const [plannerModelId, setPlannerModelId] = useState<string>(initialPlannerModel);
  const [plannerEffort, setPlannerEffort] = useState<EffortLevel | undefined>(() =>
    clampEffort(
      getValidEffortLevels(session, initialPlannerModel),
      initialSelection?.plannerEffort ?? orchestratorConfig?.planner.effort,
      getDefaultEffortForModel(initialPlannerModel),
    ),
  );
  const [builderModelId, setBuilderModelId] = useState<string>(initialBuilderModel);
  const [builderEffort, setBuilderEffort] = useState<EffortLevel | undefined>(() =>
    clampEffort(
      getValidEffortLevels(session, initialBuilderModel),
      initialSelection?.builderEffort ?? orchestratorConfig?.builder.effort ?? "medium",
      "medium",
    ),
  );
  const [selectedRow, setSelectedRow] = useState(0);

  const plannerLevels = useMemo(
    () => getValidEffortLevels(session, plannerModelId),
    [session, plannerModelId],
  );
  const builderLevels = useMemo(
    () => getValidEffortLevels(session, builderModelId),
    [session, builderModelId],
  );

  const effectivePlannerEffort = clampEffort(
    plannerLevels,
    plannerEffort,
    getDefaultEffortForModel(plannerModelId),
  );
  const effectiveBuilderEffort = clampEffort(
    builderLevels,
    builderEffort,
    "medium",
  );

  const buildSelection = (): CustomOrchestratorSelection => ({
    plannerModelId,
    ...(effectivePlannerEffort ? { plannerEffort: effectivePlannerEffort } : {}),
    builderModelId,
    ...(effectiveBuilderEffort ? { builderEffort: effectiveBuilderEffort } : {}),
  });

  useInput((input, key) => {
    if (key.escape) {
      onBack();
      return;
    }
    if (key.upArrow) {
      setSelectedRow((row) => (row - 1 + ROW_COUNT) % ROW_COUNT);
      return;
    }
    if (key.downArrow) {
      setSelectedRow((row) => (row + 1) % ROW_COUNT);
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      const delta: -1 | 1 = key.leftArrow ? -1 : 1;
      if (selectedRow === 0 && models.length > 1) {
        const idx = models.findIndex((m) => m.modelId === plannerModelId);
        const nextModel = models[cycleIndex(idx, models.length, delta)]!;
        setPlannerModelId(nextModel.modelId);
        const nextLevels = getValidEffortLevels(session, nextModel.modelId);
        setPlannerEffort((prev) =>
          clampEffort(
            nextLevels,
            prev,
            getDefaultEffortForModel(nextModel.modelId),
          ),
        );
      } else if (selectedRow === 1 && plannerLevels.length > 1) {
        const idx = effectivePlannerEffort
          ? plannerLevels.indexOf(effectivePlannerEffort)
          : 0;
        setPlannerEffort(plannerLevels[cycleIndex(idx, plannerLevels.length, delta)]);
      } else if (selectedRow === 2 && models.length > 1) {
        const idx = models.findIndex((m) => m.modelId === builderModelId);
        const nextModel = models[cycleIndex(idx, models.length, delta)]!;
        setBuilderModelId(nextModel.modelId);
        const nextLevels = getValidEffortLevels(session, nextModel.modelId);
        setBuilderEffort((prev) => clampEffort(nextLevels, prev, "medium"));
      } else if (selectedRow === 3 && builderLevels.length > 1) {
        const idx = effectiveBuilderEffort
          ? builderLevels.indexOf(effectiveBuilderEffort)
          : 0;
        setBuilderEffort(builderLevels[cycleIndex(idx, builderLevels.length, delta)]);
      }
      return;
    }
    if (key.return) {
      onApply(buildSelection(), { saveAsDefault: defaultOnly });
      return;
    }
    if (!defaultOnly && !key.ctrl && !key.meta && input.toLowerCase() === "d") {
      onApply(buildSelection(), { saveAsDefault: true });
    }
  });

  const plannerName =
    collapseWhitespace(resolveModelDisplayName(plannerModelId, models)) ||
    plannerModelId;
  const builderName =
    collapseWhitespace(resolveModelDisplayName(builderModelId, models)) ||
    builderModelId;
  const plannerEffortLabel = effectivePlannerEffort
    ? getEffortDescription(effectivePlannerEffort, plannerModelId).label
    : "default";
  const builderEffortLabel = effectiveBuilderEffort
    ? getEffortDescription(effectiveBuilderEffort, builderModelId).label
    : "default";

  const footerHint = defaultOnly
    ? "↑↓ row · ←→ change · Enter save as default · Esc back"
    : "↑↓ row · ←→ change · Enter apply · d apply & set default · Esc back";

  const budget =
    maxHeightRows !== undefined && Number.isFinite(maxHeightRows)
      ? Math.max(1, Math.floor(maxHeightRows))
      : null;
  const condensed = budget !== null && budget < 9;
  const showFooterRow = budget === null || budget >= 7;

  const rows: Array<{
    label: string;
    value: string;
    valueColor?: string;
    warning?: string;
    canCycle: boolean;
  }> = [
    {
      label: "Planner model ",
      value: plannerName,
      canCycle: models.length > 1,
    },
    {
      label: "Planner effort",
      value: plannerEffortLabel,
      valueColor: effectivePlannerEffort
        ? getEffortLevelColor(effectivePlannerEffort, plannerModelId)
        : undefined,
      canCycle: plannerLevels.length > 1,
    },
    {
      label: "Builder model ",
      value: builderName,
      canCycle: models.length > 1,
    },
    {
      label: "Builder effort",
      value: builderEffortLabel,
      valueColor: effectiveBuilderEffort
        ? getEffortLevelColor(effectiveBuilderEffort, builderModelId)
        : undefined,
      warning:
        effectiveBuilderEffort === "xhigh"
          ? "⚠ xhigh on builders can erase tier-spread savings"
          : undefined,
      canCycle: builderLevels.length > 1,
    },
  ];

  return (
    <PickerFrame
      title="Custom Orchestrator"
      {...(!showFooterRow ? { hint: footerHint } : {})}
      condensed={condensed}
      showSpacer={!condensed}
    >
      <Box flexDirection="column">
        {rows.map((row, index) => {
          const isSelected = index === selectedRow;
          const arrows = isSelected && row.canCycle ? ["◂ ", " ▸"] : ["  ", "  "];
          return (
            <Box key={row.label} flexDirection="row" gap={1} overflow="hidden">
              <Box flexShrink={0}>
                <Text color={isSelected ? accent : undefined} bold={isSelected}>
                  {`${isSelected ? "❯" : " "} ${row.label}: `}
                </Text>
                <Text dimColor={!isSelected} color={isSelected ? accent : undefined}>
                  {arrows[0]}
                </Text>
                <Text
                  bold={isSelected}
                  color={row.valueColor ?? (isSelected ? accent : undefined)}
                >
                  {row.value}
                </Text>
                <Text dimColor={!isSelected} color={isSelected ? accent : undefined}>
                  {arrows[1]}
                </Text>
              </Box>
              {row.warning ? (
                <Box flexShrink={1} overflow="hidden">
                  <Text color={semantic.statusWarning} wrap="truncate">
                    {row.warning}
                  </Text>
                </Box>
              ) : null}
            </Box>
          );
        })}
      </Box>
      {showFooterRow ? (
        <Box marginTop={condensed ? 0 : 1} overflow="hidden">
          <Text dimColor wrap="truncate">
            {footerHint}
          </Text>
        </Box>
      ) : null}
    </PickerFrame>
  );
}
