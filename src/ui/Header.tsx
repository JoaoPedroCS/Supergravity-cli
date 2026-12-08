import React from "react";
import { Box, Text } from "ink";
import { MODEL_ART_NORMAL_MIN_COLS, ModelArt } from "../mascot/ModelArt.js";
import { MODEL_NORMAL_ROWS } from "../mascot/model-art.generated.js";
import { mapStatusToMascot } from "../store/session-store.js";
import {
  getFirstUserPrompt,
  resolveSessionDisplayTitle,
} from "../store/session-title.js";
import type { SessionState, SessionStatus } from "../types/acp.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import { useTheme } from "./theme.js";

/** Minimum chat rows required before switching to the compact header. */
export const MIN_CHAT_ROWS = 8;
/** Compact header height (2 text lines + top/bottom border). */
export const HEADER_COMPACT_ROWS = 4;

export interface HeaderProps {
  session: SessionState;
  /** Local title override (e.g. from `/rename`), taking precedence over ACP/prompt titles. */
  overrideTitle?: string;
  /** Local accent color override (e.g. from `/color`) applied to the session title. */
  accentColor?: string;
  /** Show the header mascot (hidden on the welcome screen, narrow terminals, and compact mode). */
  showMascot?: boolean;
  /** Render a compact 2-line text-only header when vertical space is tight. */
  compact?: boolean;
  /** Terminal column width, used to hide the small tile in compact mode on narrow terminals. */
  columns?: number;
  /** Whether SGR mouse clicks on the mascot trigger the flowing-gas burst. */
  mouseEnabled?: boolean;
}

const STATUS_META: Record<SessionStatus, { label: string; color?: string }> = {
  idle: { label: "Idle", color: "gray" },
  thinking: { label: "Thinking..." },
  working: { label: "Working...", color: "blue" },
  waiting_approval: { label: "Needs Approval", color: "yellow" },
  waiting_input: { label: "Needs Input", color: "magenta" },
  done: { label: "Done", color: "green" },
  interrupted: { label: "Interrupted", color: "yellow" },
  error: { label: "Error", color: "red" },
};

/** Title ("Supergravity · session") on the left and the status label on the right. */
function HeaderTitleRow({
  displayTitle,
  accentColor,
  statusMeta,
}: {
  displayTitle: { text: string; isPlaceholder: boolean };
  accentColor: string | undefined;
  statusMeta: { label: string; color?: string };
}): React.JSX.Element {
  const { accent } = useTheme();
  return (
    <Box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
      <Box flexShrink={1}>
        <Text wrap="truncate">
          <Text bold color={accent}>
            Supergravity
          </Text>
          <Text dimColor> · </Text>
          <SessionLabel
            text={displayTitle.text}
            color={accentColor}
            isPlaceholder={displayTitle.isPlaceholder}
          />
        </Text>
      </Box>
      <Box flexShrink={0}>
        <Text color={statusMeta.color ?? accent} bold>
          {statusMeta.label}
        </Text>
      </Box>
    </Box>
  );
}

/**
 * Compute the exact full header height (including top/bottom borders) so the
 * layout never shrinks the header or crops the mascot.
 */
export function computeFullHeaderRows(
  showMascot: boolean,
  hasErrorMessage: boolean,
): number {
  const textRows = hasErrorMessage ? 6 : 5;
  const contentRows = showMascot ? Math.max(textRows, MODEL_NORMAL_ROWS) : textRows;
  return contentRows + 2;
}

/**
 * Render the top header with the mascot (when it fits) and active session metadata.
 */
export function Header({
  session,
  overrideTitle,
  accentColor,
  showMascot = true,
  compact = false,
  columns,
  mouseEnabled,
}: HeaderProps): React.JSX.Element {
  const validAccentColor = resolveValidSessionColor(accentColor);
  const modelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
    (session.modelId || "default");
  const modeName =
    session.availableModes.find((m) => m.id === session.modeId)?.name ??
    (session.modeId || "default");
  const thoughtName =
    session.availableThoughtLevels.find((t) => t.value === session.thoughtLevel)
      ?.name ?? (session.thoughtLevel || "default");

  const statusMeta = STATUS_META[session.status];
  const displayTitle = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: getFirstUserPrompt(session.entries),
    overrideTitle,
  });

  if (compact) {
    const showCompactTile = columns === undefined || columns >= MODEL_ART_NORMAL_MIN_COLS;
    return (
      <Box
        flexDirection="row"
        flexShrink={0}
        height={HEADER_COMPACT_ROWS}
        borderStyle="round"
        borderColor="gray"
        paddingX={1}
        gap={1}
      >
        {showCompactTile ? (
          <ModelArt
            modelId={session.modelId}
            effort={session.thoughtLevel}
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
          />
          {session.errorMessage ? (
            <Text color="red" wrap="truncate">
              {session.errorMessage}
            </Text>
          ) : (
            <Text wrap="truncate">
              <Text dimColor>Model: </Text>
              <Text>{modelName}</Text>
              <Text dimColor> · Mode: </Text>
              <Text>{modeName}</Text>
              <Text dimColor> · Thinking: </Text>
              <Text>{thoughtName}</Text>
            </Text>
          )}
        </Box>
      </Box>
    );
  }

  const minHeight = computeFullHeaderRows(showMascot, Boolean(session.errorMessage));

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      minHeight={minHeight}
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
      gap={2}
    >
      {showMascot ? (
        <ModelArt
          modelId={session.modelId}
          effort={session.thoughtLevel}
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
        />

        <Text wrap="truncate">
          <Text dimColor>Model: </Text>
          <Text>{modelName}</Text>
        </Text>

        <Text wrap="truncate">
          <Text dimColor>Mode: </Text>
          <Text>{modeName}</Text>
          <Text dimColor>  |  Thinking: </Text>
          <Text>{thoughtName}</Text>
        </Text>

        <Text wrap="truncate-middle">
          <Text dimColor>CWD: </Text>
          <Text>{session.cwd}</Text>
          {(session.additionalDirectories?.length ?? 0) > 0 ? (
            <Text dimColor>{`  +${session.additionalDirectories.length} dirs`}</Text>
          ) : null}
        </Text>

        {session.errorMessage ? (
          <Text color="red" wrap="truncate">
            {session.errorMessage}
          </Text>
        ) : null}

        <Text dimColor wrap="truncate">
          ← Sessions  /model  /permissions-mode  /thought  PgUp/PgDn Scroll  Esc Cancel
        </Text>
      </Box>
    </Box>
  );
}
