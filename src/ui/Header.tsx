import path from "node:path";
import React from "react";
import { Box, Text } from "ink";
import {
  MODEL_ART_NORMAL_MIN_COLS,
  ModelArt,
  type OrchestratorArtPair,
} from "../mascot/ModelArt.js";
import { MODEL_NORMAL_ROWS } from "../mascot/model-art.generated.js";
import {
  getFirstUserPrompt,
  resolveSessionDisplayTitle,
} from "../store/session-title.js";
import type { SessionState, SessionStatus } from "../types/acp.js";
import { formatOrchestratorPairLabel } from "./orchestrator-display.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import { mapStatusToMascot, useTheme, type SemanticPalette } from "./theme.js";

/** Minimum chat rows required before switching to the compact header. */
export const MIN_CHAT_ROWS = 8;
/** Compact header height (2 text lines + top/bottom border). */
export const HEADER_COMPACT_ROWS = 4;
/** One borderless title line for very short terminals. */
export const HEADER_LINE_ROWS = 1;

export type HeaderMode = "full" | "compact" | "line";

export interface HeaderProps {
  session: SessionState;
  /** Local title override (e.g. from `/rename`), taking precedence over ACP/prompt titles. */
  overrideTitle?: string;
  /** Local accent color override (e.g. from `/color`) applied to the session title. */
  accentColor?: string;
  /** Show the header mascot (hidden on the welcome screen, narrow terminals, and compact mode). */
  showMascot?: boolean;
  /** How much of the header fits: compact is two text lines, line is the title row alone. */
  mode?: HeaderMode;
  /** Terminal column width, used to hide the small tile in compact mode on narrow terminals. */
  columns?: number;
  /** Whether SGR mouse clicks on the mascot trigger the flowing-gas burst. */
  mouseEnabled?: boolean;
  /** Planner/Builder pair when the session is running in Custom Orchestrator mode. */
  orchestratorPair?: OrchestratorArtPair;
}

function resolveStatusMeta(
  status: SessionStatus,
  semantic: SemanticPalette,
): { icon: string; label: string; color?: string } {
  switch (status) {
    case "idle":
      return { icon: "○", label: "Idle", color: semantic.textFaint };
    case "thinking":
      return { icon: "◐", label: "Thinking" };
    case "working":
      return { icon: "●", label: "Working", color: semantic.statusWorking };
    case "waiting_approval":
      return { icon: "◆", label: "Needs Approval", color: semantic.statusWarning };
    case "waiting_input":
      return { icon: "◈", label: "Needs Input", color: semantic.statusInput };
    case "done":
      return { icon: "✓", label: "Done", color: semantic.statusSuccess };
    case "interrupted":
      return { icon: "■", label: "Interrupted", color: semantic.statusWarning };
    case "error":
      return { icon: "✕", label: "Error", color: semantic.statusError };
  }
}

/** Below this width, and outside the full header, the brand gives its room to the title. */
const BRAND_MIN_COLUMNS = 70;

/** Title ("Supergravity · session") on the left and the status label on the right. */
function HeaderTitleRow({
  displayTitle,
  accentColor,
  statusMeta,
  showBrand,
}: {
  displayTitle: { text: string; isPlaceholder: boolean };
  accentColor: string | undefined;
  statusMeta: { icon: string; label: string; color?: string };
  showBrand: boolean;
}): React.JSX.Element {
  const { accent, semantic } = useTheme();
  return (
    <Box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
      <Box flexShrink={1}>
        <Text wrap="truncate">
          {showBrand ? (
            <>
              <Text bold>Supergravity</Text>
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
            </>
          ) : null}
          <SessionLabel
            text={displayTitle.text}
            color={accentColor}
            isPlaceholder={displayTitle.isPlaceholder}
          />
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text color={statusMeta.color ?? accent} bold>
          {`${statusMeta.icon} ${statusMeta.label}`}
        </Text>
      </Box>
    </Box>
  );
}

/**
 * Return the workspace folder basename for display in headers and switchers.
 * Trailing slashes are stripped except for the root path `"/"`.
 */
export function formatWorkspaceFolderName(cwd: string): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/\/+$/, "") || "/";
  return path.basename(trimmed) || trimmed;
}

/**
 * Compute the exact full header height (including top/bottom borders) so the
 * layout never shrinks the header or crops the mascot.
 */
export function computeFullHeaderRows(
  showMascot: boolean,
  hasErrorMessage: boolean,
): number {
  const textRows = hasErrorMessage ? 4 : 3;
  const contentRows = showMascot ? Math.max(textRows, MODEL_NORMAL_ROWS) : textRows;
  return contentRows + 2;
}

/**
 * Render the top header with the mascot (when it fits) and active session metadata.
 */
export const Header = React.memo(function Header({
  session,
  overrideTitle,
  accentColor,
  showMascot = true,
  mode = "full",
  columns,
  mouseEnabled,
  orchestratorPair,
}: HeaderProps): React.JSX.Element {
  const { accent, dimAccent, semantic, colorMode } = useTheme();
  // Tiles are color blocks; without color they read as noise.
  const tileAllowed = colorMode !== "none";
  const validAccentColor = resolveValidSessionColor(accentColor);
  const modelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
    (session.modelId || "default");
  const folderName = formatWorkspaceFolderName(session.cwd);

  const statusMeta = resolveStatusMeta(session.status, semantic);
  const showBrand = mode === "full" && (columns === undefined || columns >= BRAND_MIN_COLUMNS);
  const displayTitle = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: session.firstPrompt ?? getFirstUserPrompt(session.entries),
    overrideTitle,
  });

  const orchestratorPairLabel = orchestratorPair
    ? formatOrchestratorPairLabel(orchestratorPair, session.availableModels)
    : null;

  const modelIdentity = orchestratorPairLabel ? (
    <>
      <Text color={accent} bold>Orchestrator</Text>
      <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
      <Text color={dimAccent ?? accent}>{orchestratorPairLabel}</Text>
    </>
  ) : (
    <>
      <Text color={accent}>{modelName}</Text>
      {session.thoughtLevel ? (
        <>
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
          <Text color={dimAccent ?? accent}>{session.thoughtLevel}</Text>
        </>
      ) : null}
    </>
  );

  const artModelId = orchestratorPair ? "orchestrator" : session.modelId;
  const artEffort = orchestratorPair ? undefined : session.thoughtLevel;

  if (mode === "line") {
    return (
      <Box flexShrink={0} height={HEADER_LINE_ROWS} paddingX={1}>
        <Box flexGrow={1}>
          <HeaderTitleRow
            displayTitle={displayTitle}
            accentColor={validAccentColor}
            statusMeta={statusMeta}
            showBrand={showBrand}
          />
        </Box>
      </Box>
    );
  }

  if (mode === "compact") {
    const showCompactTile =
      tileAllowed && (columns === undefined || columns >= MODEL_ART_NORMAL_MIN_COLS);
    return (
      <Box
        flexDirection="row"
        flexShrink={0}
        height={HEADER_COMPACT_ROWS}
        borderStyle="round"
        borderColor={semantic.borderSubtle}
        paddingX={1}
        gap={1}
      >
        {showCompactTile ? (
          <ModelArt
            modelId={artModelId}
            effort={artEffort}
            state={mapStatusToMascot(session.status)}
            size="small"
            mouseEnabled={mouseEnabled}
          />
        ) : null}
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          <HeaderTitleRow
            displayTitle={displayTitle}
            accentColor={validAccentColor}
            statusMeta={statusMeta}
            showBrand={showBrand}
          />
          {session.errorMessage ? (
            <Text color={semantic.statusError} wrap="truncate">
              {session.errorMessage}
            </Text>
          ) : (
            <Text wrap="truncate">
              {modelIdentity}
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}> · </Text>
              <Text color={semantic.textMuted}>{folderName}</Text>
            </Text>
          )}
        </Box>
      </Box>
    );
  }

  const minHeight = computeFullHeaderRows(showMascot && tileAllowed, Boolean(session.errorMessage));

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      minHeight={minHeight}
      borderStyle="round"
      borderColor={semantic.borderSubtle}
      paddingX={1}
      gap={2}
    >
      {showMascot && tileAllowed ? (
        <ModelArt
          modelId={artModelId}
          effort={artEffort}
          state={mapStatusToMascot(session.status)}
          size="normal"
          mouseEnabled={mouseEnabled}
        />
      ) : null}
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <HeaderTitleRow
          displayTitle={displayTitle}
          accentColor={validAccentColor}
          statusMeta={statusMeta}
          showBrand={showBrand}
        />

        <Text wrap="truncate">{modelIdentity}</Text>

        <Text wrap="truncate-middle">
          <Text color={semantic.textMuted}>{folderName}</Text>
          {(session.additionalDirectories?.length ?? 0) > 0 ? (
            <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
              {`  +${session.additionalDirectories.length} dirs`}
            </Text>
          ) : null}
        </Text>

        {session.errorMessage ? (
          <Text color={semantic.statusError} wrap="truncate">
            {session.errorMessage}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
});
