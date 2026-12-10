import React from "react";
import { Box, Text } from "ink";
import type { AccountTier } from "../acp/agent-info.js";
import { ModelArt } from "../mascot/ModelArt.js";
import type { BadgeSummary, MascotState, AvailableModel } from "../types/acp.js";
import { formatWorkspaceFolderName } from "./Header.js";
import { resolveModelDisplayName } from "../domain/models.js";
import { resolveSessionColorInk } from "./session-colors.js";
import { resolveModelTheme, useTheme } from "./theme.js";

export interface SessionPreviewInfo {
  modelId: string;
  modelName?: string;
  availableModels?: readonly AvailableModel[];
  effort?: string;
  modeId: string;
  modeName?: string;
  cwd: string;
  accentColor?: string;
}

export interface AgentsHeaderProps {
  badges: readonly BadgeSummary[];
  preview: SessionPreviewInfo;
  mascotState: MascotState;
  mouseEnabled?: boolean;
  columns: number;
  agyVersion?: string;
  accountTier?: AccountTier | null;
}

export function formatAgentsSessionCounts(
  badges: readonly BadgeSummary[],
): string {
  const total = badges.length;
  const parts = [`${total} ${total === 1 ? "session" : "sessions"}`];
  let working = 0;
  let needsInput = 0;
  for (const badge of badges) {
    if (badge.badge === "Working") {
      working++;
    } else if (
      badge.badge === "Needs Input" ||
      badge.badge === "Needs Approval" ||
      badge.badge === "Error"
    ) {
      needsInput++;
    }
  }
  if (working > 0) parts.push(`${working} working`);
  if (needsInput > 0) parts.push(`${needsInput} needs input`);
  return parts.join(" · ");
}

export const AgentsHeader = React.memo(function AgentsHeader({
  badges,
  preview,
  mascotState,
  mouseEnabled,
  columns,
  agyVersion,
  accountTier,
}: AgentsHeaderProps): React.JSX.Element {
  const currentTheme = useTheme();
  const hoveredTheme = React.useMemo(
    () =>
      resolveModelTheme(preview.modelId, preview.effort, {
        colorMode: currentTheme.colorMode,
      }),
    [preview.modelId, preview.effort, currentTheme.colorMode],
  );
  const headerTint =
    resolveSessionColorInk(preview.accentColor, currentTheme.colorMode) ??
    hoveredTheme.accent;
  const folderName = formatWorkspaceFolderName(preview.cwd);
  const tierName = accountTier?.name?.replace(/\s+/g, " ").trim();
  const versionTierText = [
    agyVersion ? `agy ${agyVersion}` : null,
    tierName || null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const modelLabel =
    preview.modelName ??
    resolveModelDisplayName(preview.modelId, preview.availableModels ?? []) ??
    (preview.modelId || "default");
  const modeLabel = preview.modeName ?? (preview.modeId || "default");
  const effortLabel = preview.effort || "default";

  const { semantic } = currentTheme;

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      height={5}
      borderStyle="round"
      borderColor={headerTint ?? semantic.borderSubtle}
      paddingX={1}
      gap={2}
    >
      {columns >= 56 ? (
        <ModelArt
          modelId={preview.modelId}
          effort={preview.effort}
          state={mascotState}
          size="normal"
          mouseEnabled={mouseEnabled}
        />
      ) : null}
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Box
          flexDirection="row"
          justifyContent="space-between"
          gap={1}
          flexShrink={0}
        >
          <Box flexShrink={1}>
            <Text wrap="truncate">
              <Text bold color={headerTint}>
                Supergravity
              </Text>
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
              <Text color={semantic.textMuted}>Agents</Text>
              {folderName ? (
                <>
                  <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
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
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
          <Text color={hoveredTheme.dimAccent ?? hoveredTheme.accent}>{effortLabel}</Text>
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
          <Text color={semantic.textMuted}>{modeLabel}</Text>
        </Text>
        <Text color={semantic.textMuted} wrap="truncate">
          {formatAgentsSessionCounts(badges)}
        </Text>
      </Box>
    </Box>
  );
});
