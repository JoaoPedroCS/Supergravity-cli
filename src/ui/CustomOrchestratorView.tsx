import React from "react";
import { Box, Text } from "ink";
import { useSafeInput } from "./input-adapter.js";
import { useShowHints } from "./hint-preference.js";
import { isValidEffortLevel, resolveModelDisplayName, type EffortLevel } from "../domain/models.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { AvailableModel, SessionState } from "../types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
} from "./effort-catalog.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { PickerFrame } from "./use-windowed-list.js";

export interface CustomOrchestratorSelection {
  plannerModelId: string;
  plannerEffort?: EffortLevel;
  builderModelId: string;
  builderEffort?: EffortLevel;
}

export type CustomOrchestratorSession = Pick<
  SessionState,
  "modelId" | "thoughtLevel" | "availableModels" | "availableThoughtLevels" | "modelThoughtLevels"
>;

export interface CustomOrchestratorViewProps {
  session: CustomOrchestratorSession;
  models: readonly AvailableModel[];
  orchestratorConfig?: OrchestratorConfig;
  initialSelection?: CustomOrchestratorSelection;
  defaultOnly?: boolean;
  maxHeightRows?: number;
  columns?: number;
  onApply: (selection: CustomOrchestratorSelection, options: { saveAsDefault: boolean }) => void;
  onBack: () => void;
}

const FAST_BUILDER_RE = /hydrogen|flash|haiku/i;
const NARROW_TERMINAL_COLUMNS = 76;

interface Draft {
  plannerModelId: string;
  plannerEffort: EffortLevel | undefined;
  builderModelId: string;
  builderEffort: EffortLevel | undefined;
  row: 0 | 1;
  column: "model" | "effort";
}

function getValidEffortLevels(session: CustomOrchestratorSession, modelId: string): EffortLevel[] {
  return getEffortLevelsForModel(session, modelId)
    .map((level) => level.value)
    .filter(isValidEffortLevel);
}

export function pickInitialPlannerModel(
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

export function pickInitialBuilderModel(models: readonly AvailableModel[], configuredModelId?: string): string {
  if (configuredModelId && models.some((m) => m.modelId === configuredModelId)) {
    return configuredModelId;
  }
  const fast = models.find((m) => FAST_BUILDER_RE.test(m.modelId) || FAST_BUILDER_RE.test(m.name));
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

function plannerEffortOf(session: CustomOrchestratorSession, draft: Draft): EffortLevel | undefined {
  return clampEffort(
    getValidEffortLevels(session, draft.plannerModelId),
    draft.plannerEffort,
    getDefaultEffortForModel(draft.plannerModelId),
  );
}

function builderEffortOf(session: CustomOrchestratorSession, draft: Draft): EffortLevel | undefined {
  return clampEffort(getValidEffortLevels(session, draft.builderModelId), draft.builderEffort, "medium");
}

function cycleIndex(current: number, length: number, delta: -1 | 1): number {
  if (length <= 0) return 0;
  const safeCurrent = current >= 0 && current < length ? current : 0;
  return (safeCurrent + delta + length) % length;
}

function InlineEffortSlider({
  levels,
  selectedEffort,
  modelId,
  focused,
  accent,
}: {
  levels: readonly EffortLevel[];
  selectedEffort: EffortLevel | undefined;
  modelId: string;
  focused: boolean;
  accent: string | undefined;
}): React.JSX.Element {
  const theme = useTheme();
  if (levels.length === 0 || !selectedEffort) {
    return (
      <Box flexDirection="row" flexShrink={0}>
        <Text color={focused ? accent : undefined} bold={focused} dimColor={!focused}>
          Effort
        </Text>
        <Text>{"   "}</Text>
        <Text dimColor={!focused} color={focused ? accent : undefined}>
          default
        </Text>
      </Box>
    );
  }

  const selectedIdx = Math.max(0, levels.indexOf(selectedEffort));
  const effortLabel = getEffortDescription(selectedEffort, modelId).label;
  const selectedColor = getEffortLevelColor(selectedEffort, modelId, theme);

  return (
    <Box flexDirection="row" flexShrink={0}>
      <Text color={focused ? accent : undefined} bold={focused} dimColor={!focused}>
        Effort
      </Text>
      <Text>{"   "}</Text>
      {levels.map((level, index) => {
        const filled = index <= selectedIdx;
        const isSelected = index === selectedIdx;
        const color = filled ? getEffortLevelColor(level, modelId, theme) : undefined;
        const dot = isSelected ? "◉" : filled ? "●" : "○";
        return (
          <React.Fragment key={level}>
            {index > 0 ? (
              <Text color={color} dimColor={!filled}>
                ───
              </Text>
            ) : null}
            <Text color={color} bold={isSelected} dimColor={!filled}>
              {dot}
            </Text>
          </React.Fragment>
        );
      })}
      <Text>{"   "}</Text>
      {focused ? (
        <>
          <Text color={accent}>{levels.length > 1 ? "◂ [" : "["}</Text>
          <Text bold color={selectedColor ?? accent}>
            {effortLabel}
          </Text>
          <Text color={accent}>{levels.length > 1 ? "] ▸" : "]"}</Text>
        </>
      ) : (
        <Text color={selectedColor}>{effortLabel}</Text>
      )}
    </Box>
  );
}

export function CustomOrchestratorView({
  session,
  models,
  orchestratorConfig,
  initialSelection,
  defaultOnly = false,
  maxHeightRows,
  columns,
  onApply,
  onBack,
}: CustomOrchestratorViewProps): React.JSX.Element {
  const { accent, semantic } = useTheme();
  const safeColumns = useTerminalColumns(columns);
  const narrow = safeColumns < NARROW_TERMINAL_COLUMNS;

  const initialPlannerModel = pickInitialPlannerModel(
    models,
    session.modelId,
    initialSelection?.plannerModelId ?? orchestratorConfig?.planner.model,
  );
  const initialBuilderModel = pickInitialBuilderModel(
    models,
    initialSelection?.builderModelId ?? orchestratorConfig?.builder.model,
  );

  const [draft, readDraft, setDraft] = useChunkSafeState<Draft>({
    plannerModelId: initialPlannerModel,
    plannerEffort: clampEffort(
      getValidEffortLevels(session, initialPlannerModel),
      initialSelection?.plannerEffort ?? orchestratorConfig?.planner.effort,
      getDefaultEffortForModel(initialPlannerModel),
    ),
    builderModelId: initialBuilderModel,
    builderEffort: clampEffort(
      getValidEffortLevels(session, initialBuilderModel),
      initialSelection?.builderEffort ?? orchestratorConfig?.builder.effort ?? "medium",
      "medium",
    ),
    row: 0,
    column: "model",
  });
  const { plannerModelId, builderModelId, row: activeRow, column: activeColumn } = draft;
  const plannerLevels = getValidEffortLevels(session, plannerModelId);
  const builderLevels = getValidEffortLevels(session, builderModelId);
  const effectivePlannerEffort = plannerEffortOf(session, draft);
  const effectiveBuilderEffort = builderEffortOf(session, draft);

  const cycleModel = (current: Draft, delta: -1 | 1): Draft => {
    if (models.length <= 1) return current;
    const key = current.row === 0 ? "plannerModelId" : "builderModelId";
    const idx = models.findIndex((m) => m.modelId === current[key]);
    const nextModelId = models[cycleIndex(idx, models.length, delta)]!.modelId;
    const nextLevels = getValidEffortLevels(session, nextModelId);
    return current.row === 0
      ? {
          ...current,
          plannerModelId: nextModelId,
          plannerEffort: clampEffort(nextLevels, current.plannerEffort, getDefaultEffortForModel(nextModelId)),
        }
      : {
          ...current,
          builderModelId: nextModelId,
          builderEffort: clampEffort(nextLevels, current.builderEffort, "medium"),
        };
  };

  const cycleEffort = (current: Draft, delta: -1 | 1): Draft => {
    const planner = current.row === 0;
    const levels = getValidEffortLevels(session, planner ? current.plannerModelId : current.builderModelId);
    if (levels.length <= 1) return current;
    const effort = planner ? plannerEffortOf(session, current) : builderEffortOf(session, current);
    const next = levels[cycleIndex(effort ? levels.indexOf(effort) : 0, levels.length, delta)];
    return planner ? { ...current, plannerEffort: next } : { ...current, builderEffort: next };
  };

  const apply = (saveAsDefault: boolean): void => {
    const current = readDraft();
    const plannerEffort = plannerEffortOf(session, current);
    const builderEffort = builderEffortOf(session, current);
    onApply(
      {
        plannerModelId: current.plannerModelId,
        ...(plannerEffort ? { plannerEffort } : {}),
        builderModelId: current.builderModelId,
        ...(builderEffort ? { builderEffort } : {}),
      },
      { saveAsDefault },
    );
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (key.upArrow || key.downArrow) {
        setDraft((current) => ({ ...current, row: current.row === 0 ? 1 : 0 }));
        return;
      }
      if (key.tab) {
        setDraft((current) => ({
          ...current,
          column: current.column === "model" ? "effort" : "model",
        }));
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        const delta: -1 | 1 = key.leftArrow ? -1 : 1;
        setDraft((current) => (current.column === "model" ? cycleModel(current, delta) : cycleEffort(current, delta)));
        return;
      }
      if (!key.ctrl && !key.meta && (input === "[" || input === "]")) {
        setDraft((current) => cycleEffort(current, input === "[" ? -1 : 1));
        return;
      }
      if (key.return && key.eventType !== "repeat") {
        apply(defaultOnly);
        return;
      }
      if (!defaultOnly && !key.ctrl && !key.meta && key.eventType !== "repeat" && /^[sd]$/i.test(input)) {
        apply(true);
      }
    },
    { onPaste: "ignore", allowRepeat: true },
  );

  const plannerName = collapseWhitespace(resolveModelDisplayName(plannerModelId, models)) || plannerModelId;
  const builderName = collapseWhitespace(resolveModelDisplayName(builderModelId, models)) || builderModelId;
  const plannerModelIdx = Math.max(
    0,
    models.findIndex((m) => m.modelId === plannerModelId),
  );
  const builderModelIdx = Math.max(
    0,
    models.findIndex((m) => m.modelId === builderModelId),
  );
  const plannerPos = `${plannerModelIdx + 1} of ${Math.max(1, models.length)}`;
  const builderPos = `${builderModelIdx + 1} of ${Math.max(1, models.length)}`;
  const nameWidth = Math.max(plannerName.length, builderName.length);
  const posWidth = Math.max(plannerPos.length, builderPos.length);

  const footerHints: readonly KeyHint[] = defaultOnly
    ? [
        { keys: KEYS.upDown, action: "role" },
        { keys: KEYS.tab, action: "model/effort" },
        { keys: KEYS.leftRight, action: "change" },
        { keys: KEYS.enter, action: "save default" },
        { keys: KEYS.esc, action: "back" },
      ]
    : [
        { keys: KEYS.upDown, action: "role" },
        { keys: KEYS.tab, action: "model/effort" },
        { keys: KEYS.leftRight, action: "change" },
        { keys: KEYS.enter, action: "apply" },
        { keys: "s", action: "save default" },
        { keys: KEYS.esc, action: "back" },
      ];

  const showXhighWarning = effectiveBuilderEffort === "xhigh";
  const contentRows = (narrow ? 4 : 2) + (showXhighWarning ? 1 : 0);
  const budget =
    maxHeightRows !== undefined && Number.isFinite(maxHeightRows) ? Math.max(1, Math.floor(maxHeightRows)) : null;
  const extraRows = budget === null ? Number.POSITIVE_INFINITY : budget - contentRows;
  const fullSpacerRows = 6 + (showXhighWarning ? 1 : 0);
  const condensed = extraRows < 4;
  const showTitle = extraRows >= 1;
  const showFooterRow = useShowHints() && (condensed ? extraRows >= 2 : extraRows >= 5);
  const showSpacers = !condensed && extraRows >= fullSpacerRows;

  const rows: Array<{
    key: string;
    label: string;
    modelId: string;
    modelName: string;
    posText: string;
    levels: readonly EffortLevel[];
    effort: EffortLevel | undefined;
  }> = [
    {
      key: "planner",
      label: "Planner ",
      modelId: plannerModelId,
      modelName: plannerName,
      posText: plannerPos,
      levels: plannerLevels,
      effort: effectivePlannerEffort,
    },
    {
      key: "executor",
      label: "Executor",
      modelId: builderModelId,
      modelName: builderName,
      posText: builderPos,
      levels: builderLevels,
      effort: effectiveBuilderEffort,
    },
  ];

  return (
    <PickerFrame
      title="Custom Orchestrator"
      {...(!showFooterRow ? { hint: footerHints } : {})}
      columns={safeColumns}
      condensed={condensed}
      showTitle={showTitle}
      showSpacer={!condensed}
    >
      <Box flexDirection="column">
        {rows.map((row, index) => {
          const isRowActive = index === activeRow;
          const isModelFocused = isRowActive && activeColumn === "model";
          const isEffortFocused = isRowActive && activeColumn === "effort";
          const modelPad = " ".repeat(Math.max(0, nameWidth - row.modelName.length));
          const effortSlider = (
            <InlineEffortSlider
              levels={row.levels}
              selectedEffort={row.effort}
              modelId={row.modelId}
              focused={isEffortFocused}
              accent={accent}
            />
          );
          return (
            <Box key={row.key} flexDirection="column">
              <Box flexDirection="row" overflow="hidden">
                <Box flexShrink={0}>
                  <Text color={isRowActive ? accent : undefined} bold={isRowActive}>
                    {`${isRowActive ? "▸" : " "} ${row.label}   `}
                  </Text>
                  {isModelFocused ? (
                    <>
                      <Text color={accent}>{models.length > 1 ? "◂ [" : "  ["}</Text>
                      <Text color={accent} bold>
                        {row.modelName}
                      </Text>
                      <Text color={accent}>{models.length > 1 ? "] ▸" : "]  "}</Text>
                      <Text>{modelPad}</Text>
                    </>
                  ) : (
                    <Text dimColor={!isRowActive}>{`   ${row.modelName}   ${modelPad}`}</Text>
                  )}
                  <Text>{"   "}</Text>
                  <Text dimColor>{row.posText.padEnd(posWidth)}</Text>
                </Box>
                {!narrow ? (
                  <>
                    <Text>{"    "}</Text>
                    {effortSlider}
                  </>
                ) : null}
              </Box>
              {narrow ? (
                <Box paddingLeft={4} overflow="hidden">
                  {effortSlider}
                </Box>
              ) : null}
            </Box>
          );
        })}
        {showXhighWarning ? (
          <Box marginTop={showSpacers ? 1 : 0} overflow="hidden">
            <Text color={semantic.statusWarning} wrap="truncate">
              {"  ⚠ xhigh on executors can erase tier-spread savings"}
            </Text>
          </Box>
        ) : null}
      </Box>
      {showFooterRow ? (
        <Box marginTop={showSpacers ? 1 : 0} overflow="hidden">
          <KeyHints hints={footerHints} maxWidth={Math.max(0, safeColumns - (condensed ? 2 : 4))} />
        </Box>
      ) : null}
    </PickerFrame>
  );
}
