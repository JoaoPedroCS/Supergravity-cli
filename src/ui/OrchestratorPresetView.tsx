import React, { useEffect } from "react";
import { Box, Text } from "ink";
import { isValidEffortLevel } from "../domain/models.js";
import type { AvailableModel } from "../types/acp.js";
import {
  getEffortDescription,
  getEffortLevelColor,
  getOrchestratorPresetInfo,
  type OrchestratorPresetInfo,
  type OrchestratorRoleSpec,
} from "./effort-catalog.js";
import { PickerFrame, ScrollIndicators, useWindowedList } from "./use-windowed-list.js";

export interface OrchestratorPresetEntry {
  model: AvailableModel;
  info: OrchestratorPresetInfo;
}

interface PresetLayout {
  showBorder: boolean;
  showTitle: boolean;
  showListSpacer: boolean;
  showFooterSpacer: boolean;
  breakdownMode: "full" | "compact" | "none";
  showIndicators: boolean;
  combineIndicators: boolean;
  maxVisibleItems: number;
}

function resolvePresetLayout(
  presetCount: number,
  maxVisible: number,
  maxHeightRows?: number,
): PresetLayout {
  if (maxHeightRows === undefined || !Number.isFinite(maxHeightRows)) {
    return {
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: true,
      breakdownMode: "full",
      showIndicators: true,
      combineIndicators: false,
      maxVisibleItems: maxVisible,
    };
  }
  const budget = Math.max(1, Math.floor(maxHeightRows));
  const candidates: Array<Omit<PresetLayout, "maxVisibleItems">> = [
    { showBorder: true, showTitle: true, showListSpacer: true, showFooterSpacer: true, breakdownMode: "full", showIndicators: true, combineIndicators: false },
    { showBorder: true, showTitle: true, showListSpacer: false, showFooterSpacer: false, breakdownMode: "full", showIndicators: true, combineIndicators: false },
    { showBorder: false, showTitle: true, showListSpacer: false, showFooterSpacer: false, breakdownMode: "full", showIndicators: true, combineIndicators: false },
    { showBorder: false, showTitle: true, showListSpacer: false, showFooterSpacer: false, breakdownMode: "compact", showIndicators: true, combineIndicators: false },
    { showBorder: false, showTitle: true, showListSpacer: false, showFooterSpacer: false, breakdownMode: "compact", showIndicators: true, combineIndicators: true },
    { showBorder: false, showTitle: false, showListSpacer: false, showFooterSpacer: false, breakdownMode: "compact", showIndicators: true, combineIndicators: true },
    { showBorder: false, showTitle: false, showListSpacer: false, showFooterSpacer: false, breakdownMode: "compact", showIndicators: false, combineIndicators: false },
  ];
  for (const candidate of candidates) {
    const breakdown = candidate.breakdownMode === "full" ? 2 : 1;
    const chrome =
      (candidate.showBorder ? 2 : 0) +
      (candidate.showTitle ? 1 : 0) +
      (candidate.showListSpacer ? 1 : 0) +
      (candidate.showFooterSpacer ? 1 : 0) +
      breakdown;
    const remaining = budget - chrome;
    if (remaining < 1) continue;
    if (presetCount <= remaining || !candidate.showIndicators) {
      return { ...candidate, maxVisibleItems: remaining };
    }
    const indicatorRows = candidate.combineIndicators ? 1 : 2;
    if (remaining >= indicatorRows + 1) {
      return { ...candidate, maxVisibleItems: remaining - indicatorRows };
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

function RoleEffort({ role }: { role: OrchestratorRoleSpec }): React.JSX.Element {
  const color = getEffortLevelColor(role.effort, role.modelId);
  if (!isValidEffortLevel(role.effort)) {
    return <Text color={color} dimColor>○ preset</Text>;
  }
  const label = getEffortDescription(role.effort, role.modelId).label;
  return (
    <>
      <Text color={color}>●</Text>
      <Text> </Text>
      <Text color={color} bold>{label}</Text>
    </>
  );
}

function RoleSegment({
  label,
  role,
}: {
  label: string;
  role: OrchestratorRoleSpec;
}): React.JSX.Element {
  return (
    <>
      <Text dimColor>{label}</Text>
      <Text>{role.modelName}</Text>
      <Text dimColor> · </Text>
      <RoleEffort role={role} />
    </>
  );
}

function PresetBreakdown({
  preset,
  mode,
  spacer,
}: {
  preset: OrchestratorPresetEntry;
  mode: PresetLayout["breakdownMode"];
  spacer: boolean;
}): React.JSX.Element | null {
  if (mode === "none") return null;
  const { planner, executor } = preset.info;
  if (mode === "compact") {
    return (
      <Box flexDirection="row" marginTop={spacer ? 1 : 0}>
        <Box flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <RoleSegment label="Planner: " role={planner} />
            <Text dimColor> | </Text>
            <RoleSegment label="Executor: " role={executor} />
          </Text>
        </Box>
        <Box flexShrink={0}><Text dimColor> (read-only)</Text></Box>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" marginTop={spacer ? 1 : 0}>
      <Text wrap="truncate">
        <RoleSegment label="Planner:  " role={planner} />
        <Text dimColor> (read-only)</Text>
      </Text>
      <Text wrap="truncate">
        <RoleSegment label="Executor: " role={executor} />
        <Text dimColor> (read-only)</Text>
      </Text>
    </Box>
  );
}

export function createOrchestratorPresets(
  models: readonly AvailableModel[],
): OrchestratorPresetEntry[] {
  return models.map((model) => ({
    model,
    info: getOrchestratorPresetInfo(model.modelId, model.name),
  }));
}

export function OrchestratorPresetView({
  presets,
  currentModelId,
  initialIndex,
  maxVisible,
  maxHeightRows,
  onSelect,
  onBack,
  onIndexChange,
}: {
  presets: readonly OrchestratorPresetEntry[];
  currentModelId: string;
  initialIndex: number;
  maxVisible: number;
  maxHeightRows?: number;
  onSelect: (preset: OrchestratorPresetEntry) => void;
  onBack: () => void;
  onIndexChange?: (index: number) => void;
}): React.JSX.Element {
  const layout = resolvePresetLayout(presets.length, maxVisible, maxHeightRows);
  const nav = useWindowedList({
    itemCount: presets.length,
    maxVisible: layout.maxVisibleItems,
    initialIndex,
    onSelect: (index) => {
      const preset = presets[index];
      if (preset) onSelect(preset);
    },
    onCancel: onBack,
  });
  const focused = presets[nav.selectedIndex];
  useEffect(() => onIndexChange?.(nav.selectedIndex), [nav.selectedIndex, onIndexChange]);
  return (
    <PickerFrame
      title="Orchestrator Presets"
      hint="↑/↓ Preset · Enter Select · ← / Esc Back"
      condensed={!layout.showBorder}
    >
      {presets.length === 0 ? (
        <Text dimColor wrap="truncate">No Orchestrator presets available.</Text>
      ) : (
        <>
          <Box flexDirection="column" marginTop={layout.showListSpacer ? 1 : 0}>
            {layout.showIndicators ? (
              <ScrollIndicators above={nav.above} below={nav.below} />
            ) : null}
            {presets
              .slice(nav.windowStart, nav.windowStart + layout.maxVisibleItems)
              .map((preset, index) => {
                const selected = nav.windowStart + index === nav.selectedIndex;
                const current = preset.model.modelId === currentModelId;
                return (
                  <Box key={preset.model.modelId} flexDirection="row" gap={1}>
                    <Text bold={selected}>{`${selected ? "❯" : " "} ${preset.info.shortName}`}</Text>
                    {current ? <Text color="green">(current)</Text> : null}
                  </Box>
                );
              })}
          </Box>
          {focused ? (
            <PresetBreakdown
              preset={focused}
              mode={layout.breakdownMode}
              spacer={layout.showFooterSpacer}
            />
          ) : null}
        </>
      )}
    </PickerFrame>
  );
}
