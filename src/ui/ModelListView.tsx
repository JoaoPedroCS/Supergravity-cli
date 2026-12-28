import React from "react";
import { Box, Text } from "ink";
import { useShowHints } from "./hint-preference.js";
import { resolveModelSpec } from "../domain/models.js";
import type { AvailableModel, AvailableThoughtLevel, SessionState } from "../types/acp.js";
import { EffortBar } from "./EffortBar.js";
import { getModelUseCase } from "./effort-catalog.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { ansi16ForLight, type ThemeBackground } from "./semantic-colors.js";
import { useTheme, type ColorMode } from "./theme.js";
import type { OrchestratorPresetEntry } from "./OrchestratorPresetView.js";

export type ModelPickerItem =
  { kind: "model"; model: AvailableModel } | { kind: "orchestrator"; presets: OrchestratorPresetEntry[] };

export interface ModelPickerListLayout {
  showListSpacer: boolean;
  showIndicators: boolean;
  combineIndicators: boolean;
  showFooter: boolean;
  showFooterSpacer: boolean;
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
  if (!showIndicators) return null;
  if (position === "above") {
    return !combineIndicators && aboveCount > 0 ? <Text dimColor wrap="truncate">{`↑ ${aboveCount} more`}</Text> : null;
  }
  const text = combineIndicators
    ? [aboveCount > 0 ? `↑ ${aboveCount} more` : null, belowCount > 0 ? `↓ ${belowCount} more` : null]
        .filter(Boolean)
        .join(" · ")
    : belowCount > 0
      ? `↓ ${belowCount} more`
      : "";
  return text ? (
    <Text dimColor wrap="truncate">
      {text}
    </Text>
  ) : null;
}

function ElementBadge({
  modelId,
  symbolOverride,
  colorMode,
  background,
}: {
  modelId: string;
  symbolOverride?: string;
  colorMode: ColorMode;
  background: ThemeBackground;
}): React.JSX.Element {
  const spec = resolveModelSpec(modelId);
  const sym = (symbolOverride ?? spec.tileSymbol).slice(0, 2).padStart(2, " ");
  const fg =
    colorMode === "none"
      ? undefined
      : colorMode === "truecolor"
        ? (spec.symbolHex ?? spec.accentHex)
        : background === "light"
          ? ansi16ForLight(spec.ansi16)
          : spec.ansi16;
  const bg = colorMode === "truecolor" ? spec.bgHex : undefined;
  return (
    <Text color={fg} backgroundColor={bg} bold={colorMode !== "none"}>
      {`[${sym}]`}
    </Text>
  );
}

export function ModelListView({
  items,
  session,
  isCustomOrchestratorActive,
  currentOrchestratorBadge,
  customOrchestratorSummary,
  selectedIndex,
  windowStart,
  above,
  below,
  layout,
  levels,
  effortIndex,
  effortBarMaxWidth,
  compactEffortBar,
}: {
  items: readonly ModelPickerItem[];
  session: Pick<SessionState, "modelId" | "thoughtLevel" | "availableModels">;
  isCustomOrchestratorActive: boolean;
  currentOrchestratorBadge: string | null;
  customOrchestratorSummary?: string;
  selectedIndex: number;
  windowStart: number;
  above: number;
  below: number;
  layout: ModelPickerListLayout & { maxVisibleItems: number };
  levels: readonly AvailableThoughtLevel[];
  effortIndex: number;
  effortBarMaxWidth: number;
  compactEffortBar: boolean;
}): React.JSX.Element {
  const { accent, colorMode, background, semantic } = useTheme();
  const showHints = useShowHints();
  const focused = items[selectedIndex];
  const focusedModel = focused?.kind === "model" ? focused.model : undefined;
  return (
    <>
      {items.length === 0 ? (
        <Text dimColor wrap="truncate">
          No models available.
        </Text>
      ) : (
        <>
          <Box flexDirection="column" marginTop={layout.showListSpacer ? 1 : 0}>
            <ScrollIndicators
              position="above"
              showIndicators={layout.showIndicators}
              combineIndicators={layout.combineIndicators}
              aboveCount={above}
              belowCount={below}
            />
            {items.slice(windowStart, windowStart + layout.maxVisibleItems).map((item, index) => {
              const selected = windowStart + index === selectedIndex;
              const rail = selected ? "▎" : " ";
              if (item.kind === "orchestrator") {
                return (
                  <Box key="__orchestrator__" flexDirection="row" gap={1}>
                    <Box flexShrink={0}>
                      <Text color={selected ? accent : undefined}>{`${rail} `}</Text>
                      <ElementBadge
                        modelId="orchestrator"
                        symbolOverride="OR"
                        colorMode={colorMode}
                        background={background}
                      />
                      <Text bold={selected} color={selected ? accent : undefined}>
                        {" Orchestrator"}
                      </Text>
                    </Box>
                    {currentOrchestratorBadge ? (
                      <Box flexShrink={0}>
                        <Text color={semantic.statusSuccess}>{currentOrchestratorBadge}</Text>
                      </Box>
                    ) : null}
                    <Box flexShrink={1} overflow="hidden">
                      <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate">
                        {isCustomOrchestratorActive && customOrchestratorSummary
                          ? `— ${customOrchestratorSummary}`
                          : item.presets.length === 0
                            ? "— Configure custom Planner & Executor"
                            : "— Planner + Executor presets"}
                      </Text>
                    </Box>
                    <Text color={selected ? accent : semantic.textFaint} dimColor={!selected}>
                      ▸
                    </Text>
                  </Box>
                );
              }
              const modelName = collapseWhitespace(item.model.name) || item.model.modelId;
              const useCase = collapseWhitespace(getModelUseCase(item.model.modelId) ?? item.model.description ?? "");
              return (
                <Box key={item.model.modelId} flexDirection="row" gap={1}>
                  <Box flexShrink={0}>
                    <Text color={selected ? accent : undefined}>{`${rail} `}</Text>
                    <ElementBadge modelId={item.model.modelId} colorMode={colorMode} background={background} />
                    <Text bold={selected} color={selected ? accent : undefined}>
                      {` ${modelName}`}
                    </Text>
                  </Box>
                  {!isCustomOrchestratorActive && item.model.modelId === session.modelId ? (
                    <Box flexShrink={0}>
                      <Text color={semantic.statusSuccess}>● active</Text>
                    </Box>
                  ) : null}
                  {useCase ? (
                    <Box flexShrink={1} overflow="hidden">
                      <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate">
                        — {useCase}
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              );
            })}
            <ScrollIndicators
              position="below"
              showIndicators={layout.showIndicators}
              combineIndicators={layout.combineIndicators}
              aboveCount={above}
              belowCount={below}
            />
          </Box>
          {layout.showFooter && focused ? (
            focused.kind === "orchestrator" ? (
              <Box marginTop={layout.showFooterSpacer ? 1 : 0}>
                <Text dimColor wrap="truncate">
                  {showHints ? "Enter / → " : ""}
                  {focused.presets.length === 0
                    ? "Configure custom Orchestrator"
                    : "Choose Orchestrator preset (fixed effort)"}
                </Text>
              </Box>
            ) : focusedModel && levels.length ? (
              <Box marginTop={layout.showFooterSpacer ? 1 : 0} flexDirection="row" gap={1} overflow="hidden">
                <Text dimColor>Effort:</Text>
                <EffortBar
                  levels={levels}
                  selectedIndex={effortIndex}
                  currentValue={
                    !isCustomOrchestratorActive && focusedModel.modelId === session.modelId
                      ? session.thoughtLevel
                      : undefined
                  }
                  modelId={focusedModel.modelId}
                  maxWidth={effortBarMaxWidth}
                  compact={compactEffortBar}
                />
              </Box>
            ) : (
              <Box marginTop={layout.showFooterSpacer ? 1 : 0}>
                <Text dimColor wrap="truncate">
                  Effort: configured after selecting
                </Text>
              </Box>
            )
          ) : null}
        </>
      )}
    </>
  );
}
