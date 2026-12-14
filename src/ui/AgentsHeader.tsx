import React from "react";
import { Box, Text } from "ink";
import type { AccountTier } from "../acp/agent-info.js";
import { ModelArt, type OrchestratorArtPair } from "../mascot/ModelArt.js";
import type { BadgeSummary, MascotState, AvailableModel } from "../types/acp.js";
import { formatWorkspaceFolderName } from "./Header.js";
import { resolveModelDisplayName } from "../domain/models.js";
import { resolveSessionColorInk } from "./session-colors.js";
import { resolveModelTheme, useTheme } from "./theme.js";

export interface SessionPreviewInfo {
  modelId: string;
  modelName?: string;
  modelIsDefault?: boolean;
  activity?: string;
  availableModels?: readonly AvailableModel[];
  effort?: string;
  modeId: string;
  modeName?: string;
  cwd: string;
  accentColor?: string;
  isCustomOrchestrator?: boolean;
  orchestratorPair?: OrchestratorArtPair;
}

export interface AgentsHeaderProps {
  compact?: boolean;
  badges: readonly BadgeSummary[];
  preview: SessionPreviewInfo;
  mascotState: MascotState;
  mouseEnabled?: boolean;
  columns: number;
  agyVersion?: string;
  accountTier?: AccountTier | null;
  /** The selected row's shared-checkout line; adds one row to the header. */
  sharedLine?: string | null;
}

export function formatAgentsSessionCounts(badges: readonly BadgeSummary[]): string {
  const total = badges.length;
  const parts = [`${total} ${total === 1 ? "session" : "sessions"}`];
  let working = 0;
  let needsInput = 0;
  for (const badge of badges) {
    if (badge.badge === "Working") {
      working++;
    } else if (badge.badge === "Needs Input" || badge.badge === "Needs Approval" || badge.badge === "Error") {
      needsInput++;
    }
  }
  if (working > 0) parts.push(`${working} working`);
  if (needsInput > 0) parts.push(`${needsInput} needs input`);
  return parts.join(" · ");
}

export const AgentsHeader = React.memo(function AgentsHeader({
  compact,
  badges,
  preview,
  mascotState,
  mouseEnabled,
  columns,
  agyVersion,
  accountTier,
  sharedLine,
}: AgentsHeaderProps): React.JSX.Element {
  const currentTheme = useTheme();
  const isOrchestratorPreview = Boolean(preview.isCustomOrchestrator || preview.orchestratorPair);
  const themeModelId = isOrchestratorPreview ? "orchestrator" : preview.modelId;
  const themeEffort = isOrchestratorPreview ? undefined : preview.effort;
  const hoveredTheme = React.useMemo(
    () =>
      resolveModelTheme(themeModelId, themeEffort, {
        colorMode: currentTheme.colorMode,
        background: currentTheme.background,
        colorblind: currentTheme.colorblind,
      }),
    [themeModelId, themeEffort, currentTheme.colorMode, currentTheme.background, currentTheme.colorblind],
  );
  const headerTint =
    resolveSessionColorInk(preview.accentColor, currentTheme.colorMode, currentTheme.background) ?? hoveredTheme.accent;
  const folderName = formatWorkspaceFolderName(preview.cwd);
  const tierName = accountTier?.name?.replace(/\s+/g, " ").trim();
  const versionTierText = [agyVersion ? `agy ${agyVersion}` : null, tierName || null]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const modelLabel =
    preview.modelName ??
    resolveModelDisplayName(preview.modelId, preview.availableModels ?? []) ??
    (preview.modelId || "default");
  const modeLabel = preview.modeName ?? (preview.modeId || "default");
  const effortLabel = preview.effort || "default";

  const { semantic } = currentTheme;

  if (compact) {
    return (
      <Box flexDirection="column" flexShrink={0}>
        <Text color={headerTint} wrap="truncate">
          {[versionTierText, modelLabel, effortLabel].filter(Boolean).join(" · ")}
        </Text>
        {sharedLine ? (
          <Text color={semantic.statusWarning} wrap="truncate">
            ⚠ {sharedLine}
          </Text>
        ) : null}
      </Box>
    );
  }

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      height={sharedLine ? 6 : 5}
      borderStyle="round"
      borderColor={headerTint ?? semantic.borderSubtle}
      paddingX={1}
      gap={2}
    >
      {columns >= 56 ? (
        <ModelArt
          modelId={themeModelId}
          effort={themeEffort}
          {...(preview.orchestratorPair ? { orchestratorPair: preview.orchestratorPair } : {})}
          state={mascotState}
          size="normal"
          mouseEnabled={mouseEnabled}
        />
      ) : null}
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
          <Box flexShrink={1}>
            <Text wrap="truncate">
              <Text bold color={headerTint}>
                Supergravity
              </Text>
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                {" "}
                ·{" "}
              </Text>
              <Text color={semantic.textMuted}>Agents</Text>
              {folderName ? (
                <>
                  <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                    {" "}
                    ·{" "}
                  </Text>
                  <Text color={semantic.textMuted}>{folderName}</Text>
                </>
              ) : null}
            </Text>
          </Box>
          {versionTierText ? (
            <Box flexShrink={0}>
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint} wrap="truncate">
                {versionTierText}
              </Text>
            </Box>
          ) : null}
        </Box>
        <Text wrap="truncate">
          <Text color={hoveredTheme.accent}>{modelLabel}</Text>
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
            {" "}
            ·{" "}
          </Text>
          <Text color={hoveredTheme.dimAccent ?? hoveredTheme.accent}>{effortLabel}</Text>
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
            {" "}
            ·{" "}
          </Text>
          <Text color={semantic.textMuted}>{modeLabel}</Text>
        </Text>
        <Text color={semantic.textMuted} wrap="truncate">
          {formatAgentsSessionCounts(badges)}
        </Text>
        {sharedLine ? (
          <Text color={semantic.statusWarning} wrap="truncate">
            {`⚠ ${sharedLine}`}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
});
