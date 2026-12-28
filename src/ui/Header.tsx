import path from "node:path";
import React from "react";
import { Box, Text } from "ink";
import { accountLabel } from "../acp/agent-info.js";
import { MODEL_ART_NORMAL_MIN_COLS, ModelArt, type OrchestratorArtPair } from "../mascot/ModelArt.js";
import { MODEL_NORMAL_COLS, MODEL_NORMAL_ROWS, MODEL_SMALL_COLS } from "../mascot/model-art.generated.js";
import type { Chrome } from "../store/local-config.js";
import { getFirstUserPrompt, resolveSessionDisplayTitle } from "../store/session-title.js";
import type { SessionState, SessionStatus } from "../types/acp.js";
import { formatOrchestratorPairLabel } from "./orchestrator-display.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { MASCOT_MIN_COLUMNS } from "./layout-rect.js";
import { noteRender } from "./app/render-observer.js";
import { SessionLabel } from "./SessionLabel.js";
import { cellWidth } from "./text-layout.js";
import { mapStatusToMascot, useTheme, type SemanticPalette } from "./theme.js";

export const MIN_CHAT_ROWS = 8;
export const HEADER_COMPACT_ROWS = 4;
export const HEADER_LINE_ROWS = 1;

export type HeaderMode = "full" | "compact" | "line";

export type HeaderSession = Pick<
  SessionState,
  | "sessionId"
  | "cwd"
  | "title"
  | "firstPrompt"
  | "status"
  | "modelId"
  | "thoughtLevel"
  | "availableModels"
  | "additionalDirectories"
  | "errorMessage"
> & {
  readonly entries?: SessionState["entries"];
};

export interface HeaderProps {
  session: HeaderSession;
  agyVersion?: string;
  overrideTitle?: string;
  accentColor?: string;
  showMascot?: boolean;
  mode?: HeaderMode;
  columns?: number;
  mouseEnabled?: boolean;
  orchestratorPair?: OrchestratorArtPair;
  branch?: string;
  chrome?: Chrome;
}

const SEPARATOR_COLS = 3;

function fittingCount(fixed: number, optional: readonly string[], width: number | undefined): number {
  if (width === undefined) return optional.length;
  let used = fixed;
  let count = 0;
  for (const text of optional) {
    used += SEPARATOR_COLS + cellWidth(text);
    if (used > width) break;
    count += 1;
  }
  return count;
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

function HeaderTitleRow({
  displayTitle,
  accentColor,
  statusMeta,
  showBrand,
  details = [],
}: {
  displayTitle: { text: string; isPlaceholder: boolean };
  accentColor: string | undefined;
  statusMeta: { icon: string; label: string; color?: string };
  showBrand: boolean;
  details?: readonly string[];
}): React.JSX.Element {
  const { accent, semantic } = useTheme();
  return (
    <Box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
      <Box flexShrink={1}>
        <Text wrap="truncate">
          {showBrand ? (
            <>
              <Text bold>Supergravity</Text>
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                {" "}
                ·{" "}
              </Text>
            </>
          ) : null}
          <SessionLabel text={displayTitle.text} color={accentColor} isPlaceholder={displayTitle.isPlaceholder} />
          {details.map((text, i) => (
            <Text key={i} color={semantic.textMuted}>
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                {" "}
                ·{" "}
              </Text>
              {text}
            </Text>
          ))}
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

export function formatWorkspaceFolderName(cwd: string): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/\/+$/, "") || "/";
  return path.basename(trimmed) || trimmed;
}

export function computeFullHeaderRows(showMascot: boolean, hasErrorMessage: boolean): number {
  const textRows = hasErrorMessage ? 4 : 3;
  const contentRows = showMascot ? Math.max(textRows, MODEL_NORMAL_ROWS) : textRows;
  return contentRows + 2;
}

export const Header = React.memo(function Header({
  session,
  agyVersion,
  overrideTitle,
  accentColor,
  showMascot = true,
  mode = "full",
  columns,
  mouseEnabled,
  orchestratorPair,
  branch,
  chrome = "standard",
}: HeaderProps): React.JSX.Element {
  noteRender("header");
  const { accent, dimAccent, semantic, colorMode } = useTheme();
  const tileAllowed = colorMode !== "none";
  const validAccentColor = resolveValidSessionColor(accentColor);
  const modelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ?? (session.modelId || "default");
  const folderName = formatWorkspaceFolderName(session.cwd);

  const statusMeta = resolveStatusMeta(session.status, semantic);
  const showBrand = mode === "full" && (columns === undefined || columns >= MASCOT_MIN_COLUMNS);
  const displayTitle = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: session.firstPrompt ?? (session.entries ? getFirstUserPrompt(session.entries) : undefined),
    overrideTitle,
  });

  const orchestratorPairLabel = orchestratorPair
    ? formatOrchestratorPairLabel(orchestratorPair, session.availableModels)
    : null;

  const modelIdentity = orchestratorPairLabel ? (
    <>
      <Text color={accent} bold>
        Orchestrator
      </Text>
      <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
        {" "}
        ·{" "}
      </Text>
      <Text color={dimAccent ?? accent}>{orchestratorPairLabel}</Text>
    </>
  ) : (
    <>
      <Text color={accent}>{modelName}</Text>
      {session.thoughtLevel ? (
        <>
          <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
            {" "}
            ·{" "}
          </Text>
          <Text color={dimAccent ?? accent}>{session.thoughtLevel}</Text>
        </>
      ) : null}
    </>
  );

  const artModelId = orchestratorPair ? "orchestrator" : session.modelId;
  const artEffort = orchestratorPair ? undefined : session.thoughtLevel;
  const identityParts = orchestratorPairLabel
    ? [`Orchestrator · ${orchestratorPairLabel}`]
    : [modelName, ...(session.thoughtLevel ? [session.thoughtLevel] : [])];
  const textColumns = (inset: number) => (columns === undefined ? undefined : columns - inset);

  if (mode === "line") {
    let details: string[] = [];
    if (chrome === "compact") {
      const optional = [...identityParts, ...(branch ? [branch] : [])];
      const titleCols = cellWidth(displayTitle.text) + (validAccentColor ? 2 : 0);
      const statusCols = cellWidth(`${statusMeta.icon} ${statusMeta.label}`) + 1;
      const kept = optional.slice(0, fittingCount(titleCols, optional, textColumns(2 + statusCols)));
      const keptBranch = branch !== undefined && kept.length === optional.length;
      details = keptBranch ? [branch, ...kept.slice(0, -1)] : kept;
    }
    return (
      <Box flexDirection="column" flexShrink={0} height={HEADER_LINE_ROWS} paddingX={1}>
        <HeaderTitleRow
          displayTitle={displayTitle}
          accentColor={validAccentColor}
          statusMeta={statusMeta}
          showBrand={showBrand}
          details={details}
        />
      </Box>
    );
  }

  const branchFits = (fixedCols: number, inset: number): boolean =>
    branch !== undefined && fittingCount(fixedCols, [branch], textColumns(inset)) === 1;
  const branchText = <Text color={semantic.textMuted}>{` · ${branch}`}</Text>;

  if (mode === "compact") {
    const showCompactTile = tileAllowed && (columns === undefined || columns >= MODEL_ART_NORMAL_MIN_COLS);
    const identityCols = cellWidth(identityParts.join(" · "));
    const showBranch = branchFits(
      identityCols + SEPARATOR_COLS + cellWidth(folderName),
      4 + (showCompactTile ? MODEL_SMALL_COLS + 1 : 0),
    );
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
              <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                {" "}
                ·{" "}
              </Text>
              <Text color={semantic.textMuted}>{folderName}</Text>
              {showBranch ? branchText : null}
            </Text>
          )}
        </Box>
      </Box>
    );
  }

  const showTile = showMascot && tileAllowed;
  const minHeight = computeFullHeaderRows(showTile, Boolean(session.errorMessage));
  const extraDirs = session.additionalDirectories?.length ?? 0;
  const extraDirsText = extraDirs > 0 ? `  +${extraDirs} dirs` : "";
  const inset = 4 + (showTile ? MODEL_NORMAL_COLS + 2 : 0);
  const showBranch = branchFits(cellWidth(folderName + extraDirsText), inset);
  const version = accountLabel(agyVersion);
  const versionText = `agy ${version}`;
  const showVersion =
    version &&
    columns !== undefined &&
    cellWidth(identityParts.join(" · ")) + 1 + cellWidth(versionText) <= columns - inset;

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
      {showTile ? (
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

        <Box justifyContent="space-between" flexShrink={0}>
          <Text wrap="truncate">{modelIdentity}</Text>
          {showVersion ? <Text color={semantic.textMuted}>{versionText}</Text> : null}
        </Box>

        <Text wrap="truncate-middle">
          <Text color={semantic.textMuted}>{folderName}</Text>
          {showBranch ? branchText : null}
          {extraDirsText ? (
            <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
              {extraDirsText}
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
