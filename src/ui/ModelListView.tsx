import React from "react";
import { Box, Text } from "ink";
import type {
  AvailableModel,
  AvailableThoughtLevel,
  SessionState,
} from "../types/acp.js";
import { EffortBar } from "./EffortBar.js";
import { getModelUseCase } from "./effort-catalog.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";
import type { OrchestratorPresetEntry } from "./OrchestratorPresetView.js";

export type ModelPickerItem =
  | { kind: "model"; model: AvailableModel }
  | { kind: "orchestrator"; presets: OrchestratorPresetEntry[] };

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
    return !combineIndicators && aboveCount > 0 ? (
      <Text dimColor wrap="truncate">{`↑ ${aboveCount} more`}</Text>
    ) : null;
  }
  const text = combineIndicators
    ? [
        aboveCount > 0 ? `↑ ${aboveCount} more` : null,
        belowCount > 0 ? `↓ ${belowCount} more` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : belowCount > 0
      ? `↓ ${belowCount} more`
      : "";
  return text ? <Text dimColor wrap="truncate">{text}</Text> : null;
}

export function ModelListView({
  items,
  session,
  currentOrchestratorBadge,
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
  session: SessionState;
  currentOrchestratorBadge: string | null;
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
  const { accent } = useTheme();
  const focused = items[selectedIndex];
  const focusedModel = focused?.kind === "model" ? focused.model : undefined;
  return (
    <>
      {items.length === 0 ? (
        <Text dimColor wrap="truncate">No models available.</Text>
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
            {items
              .slice(windowStart, windowStart + layout.maxVisibleItems)
              .map((item, index) => {
                const selected = windowStart + index === selectedIndex;
                if (item.kind === "orchestrator") {
                  return (
                    <Box key="__orchestrator__" flexDirection="row" gap={1}>
                      <Box flexShrink={0}>
                        <Text bold={selected} color={selected ? accent : undefined}>
                          {`${selected ? "❯" : " "} Orchestrator`}
                        </Text>
                      </Box>
                      {currentOrchestratorBadge ? (
                        <Box flexShrink={0}>
                          <Text color="green">{currentOrchestratorBadge}</Text>
                        </Box>
                      ) : null}
                      <Box flexShrink={1} overflow="hidden">
                        <Text dimColor wrap="truncate">— Planner + Executor presets</Text>
                      </Box>
                      <Text color={selected ? accent : undefined} dimColor={!selected}>→</Text>
                    </Box>
                  );
                }
                const modelName = collapseWhitespace(item.model.name) || item.model.modelId;
                const useCase = collapseWhitespace(
                  getModelUseCase(item.model.modelId) ?? item.model.description ?? "",
                );
                return (
                  <Box key={item.model.modelId} flexDirection="row" gap={1}>
                    <Box flexShrink={0}>
                      <Text bold={selected} color={selected ? accent : undefined}>
                        {`${selected ? "❯" : " "} ${modelName}`}
                      </Text>
                    </Box>
                    {item.model.modelId === session.modelId ? (
                      <Box flexShrink={0}>
                        <Text color="green">(current)</Text>
                      </Box>
                    ) : null}
                    {useCase ? (
                      <Box flexShrink={1} overflow="hidden">
                        <Text dimColor wrap="truncate">— {useCase}</Text>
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
                  Enter / → Choose Orchestrator preset (fixed effort)
                </Text>
              </Box>
            ) : focusedModel && levels.length ? (
              <Box
                marginTop={layout.showFooterSpacer ? 1 : 0}
                flexDirection="row"
                gap={1}
                overflow="hidden"
              >
                <Text dimColor>Effort:</Text>
                <EffortBar
                  levels={levels}
                  selectedIndex={effortIndex}
                  currentValue={
                    focusedModel.modelId === session.modelId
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
                <Text dimColor wrap="truncate">Effort: configured after selecting</Text>
              </Box>
            )
          ) : null}
        </>
      )}
    </>
  );
}
