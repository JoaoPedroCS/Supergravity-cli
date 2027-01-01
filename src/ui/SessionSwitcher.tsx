import { useShowHints } from "./hint-preference.js";
import { promptRestRows } from "./app/use-layout-budget.js";
import type { EditDraft } from "./use-external-editor.js";
import type { SessionId } from "../domain/ids.js";
import type { Chrome } from "../store/local-config.js";
import React, { useEffect, useMemo, useState } from "react";
import { Box, Text } from "ink";
import type { AccountTier } from "../acp/agent-info.js";
import type { QuotaViewState } from "../acp/quota.js";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import type { BadgeSummary, MascotState } from "../types/acp.js";
import { formatAgentsGeminiQuotaLine } from "./quota-format.js";
import { usageColor } from "./usage-color.js";
import { adjustScrollWindow } from "./slash-menu-layout.js";
import { useTerminalSize } from "./text-layout.js";
import { resolveModelTheme, ThemeProvider, useTheme } from "./theme.js";
import { AgentsDraftBar, type AgentsDraftSubmit } from "./AgentsDraftBar.js";
import { isEmptyDraft, type DraftBinding, type DraftSnapshot } from "./prompt-editing.js";
import {
  AgentsSessionList,
  type AgentListLine,
  AGENT_GROUP_LABELS,
  isNestedBuilder,
  resolveBadgeRole,
} from "./AgentsSessionList.js";
import { AgentsHeader, type SessionPreviewInfo } from "./AgentsHeader.js";
import { useAgentsSelection } from "./app/use-agents-selection.js";
import { computeCheckoutSharing } from "./checkout-sharing.js";
import { formatScrollIndicators } from "./use-windowed-list.js";
import { KeyHints } from "./KeyHints.js";
import { shortcutHints } from "./shortcuts.js";

export { formatAgentsSessionCounts } from "./AgentsHeader.js";
export type { SessionPreviewInfo } from "./AgentsHeader.js";
export {
  AGENT_GROUP_LABELS,
  groupAgentBadges,
  type AgentGroupKey,
} from "./AgentsSessionList.js";

export interface SessionSwitcherProps {
  chrome?: Chrome;
  sharedCheckoutWarning?: boolean;
  badges: BadgeSummary[];
  activeSessionId: string | null;
  localMeta?: SessionLocalMetaMap;
  mascotState?: MascotState;
  mouseEnabled?: boolean;
  columns?: number;
  rows?: number;
  workspaceRoot?: string;
  agyVersion?: string;
  accountTier?: AccountTier | null;
  modelId?: string;
  effort?: string;
  quotaState?: QuotaViewState | null;
  stepProgress?: Record<string, { done: number; total: number }>;
  builderTtl?: Readonly<Record<string, string>>;
  draft?: string;
  draftBinding?: DraftBinding;
  stashRef?: React.RefObject<DraftSnapshot | null>;
  onDraftChange?: (draft: string) => void;
  onSubmitPrompt: AgentsDraftSubmit;
  historyEntries?: readonly string[];
  imagesSupported?: boolean;
  editDraft?: EditDraft;
  onAttachError?: (message: string) => void;
  slashFilter?: (name: string) => boolean;
  draftHint?: string | null;
  draftNotice?: string | null;
  onSelectSession: (sessionId: SessionId) => void;
  onNewSession: () => void;
  onCancelSession: (sessionId: SessionId) => void;
  onCloseSession: (sessionId: SessionId) => void;
  initialSelectedKey?: string;
  onSelectedKeyChange?: (key: string) => void;
  sessionPreviews?: Readonly<Record<string, SessionPreviewInfo>>;
  defaultSessionPreview?: SessionPreviewInfo;
  onHoveredPreviewChange?: (preview: SessionPreviewInfo) => void;
  onClose: () => void;
}

export const AGENTS_HEADER_ROWS = 5;
const HOME_BORDER_ROWS = 2;

const NEW_KEY = "new";

const PINNED_NEW_SESSION_ROWS = 1;
const FOOTER_MIN_ROWS = 1;
const DEFAULTS_STRIP_ROWS = 1;
const MIN_COMFORT_LIST_ROWS = 4;

export function SessionSwitcher({
  chrome = "standard",
  sharedCheckoutWarning = true,
  badges,
  activeSessionId,
  localMeta,
  mascotState = "idle",
  mouseEnabled,
  columns,
  rows,
  workspaceRoot,
  agyVersion,
  accountTier,
  modelId = "",
  effort,
  quotaState,
  stepProgress,
  builderTtl,
  draft,
  draftBinding,
  stashRef,
  onDraftChange,
  onSubmitPrompt,
  historyEntries,
  imagesSupported,
  editDraft,
  onAttachError,
  slashFilter,
  draftHint,
  draftNotice,
  onSelectSession,
  onNewSession,
  onCancelSession,
  onCloseSession,
  initialSelectedKey,
  onSelectedKeyChange,
  sessionPreviews,
  defaultSessionPreview,
  onHoveredPreviewChange,
  onClose,
}: SessionSwitcherProps): React.JSX.Element {
  const showHints = useShowHints();
  const currentTheme = useTheme();
  const { columns: effectiveColumns, rows: effectiveRows } = useTerminalSize(columns, rows);

  const fallbackDefaultPreview = useMemo<SessionPreviewInfo>(
    () =>
      defaultSessionPreview ?? {
        modelId: modelId ?? "",
        ...(effort !== undefined ? { effort } : {}),
        modeId: "default",
        cwd: workspaceRoot ?? "",
      },
    [defaultSessionPreview, modelId, effort, workspaceRoot],
  );

  const {
    groups,
    resolvedKey,
    pendingRemoveSessionId,
    pendingRemoveWasBusy,
    hoveredPreview,
    getSelectedKey,
    clearConfirm,
    handleDraftEscape,
    moveSelection,
  } = useAgentsSelection({
    badges,
    localMeta,
    initialSelectedKey,
    sessionPreviews,
    fallbackDefaultPreview,
    onSelectedKeyChange,
    onHoveredPreviewChange,
    onCancelSession,
    onCloseSession,
  });
  const [windowStart, setWindowStart] = useState(0);
  const [dismissedHint, setDismissedHint] = useState<string | null>(null);
  const compact = chrome === "compact";
  const innerColumns = Math.max(1, effectiveColumns - (compact ? 2 : 4));
  const [editingDraft, setEditingDraft] = useState(Boolean(draft || !isEmptyDraft(draftBinding?.read())));
  const [draftBoxRows, setDraftBoxRows] = useState(promptRestRows(chrome));
  const hintShown = Boolean(draftNotice || (draftHint && draftHint !== dismissedHint));

  const isOrchestratorPreview = Boolean(hoveredPreview.isCustomOrchestrator || hoveredPreview.orchestratorPair);
  const hoveredThemeModelId = isOrchestratorPreview ? "orchestrator" : hoveredPreview.modelId;
  const hoveredThemeEffort = isOrchestratorPreview ? undefined : hoveredPreview.effort;
  const hoveredTheme = useMemo(
    () =>
      resolveModelTheme(hoveredThemeModelId, hoveredThemeEffort, {
        colorMode: currentTheme.colorMode,
        background: currentTheme.background,
        colorblind: currentTheme.colorblind,
      }),
    [hoveredThemeModelId, hoveredThemeEffort, currentTheme.colorMode, currentTheme.background, currentTheme.colorblind],
  );
  const accent = hoveredTheme.accent;

  const lines = useMemo<AgentListLine[]>(() => {
    const openIds = new Set(badges.map((b) => b.sessionId));
    const list: AgentListLine[] = [];
    for (const group of groups) {
      list.push({ kind: "heading", label: AGENT_GROUP_LABELS[group.key] });
      for (const badge of group.badges) {
        const isBuilder = resolveBadgeRole(badge, localMeta) === "builder";
        const nested = isNestedBuilder(badge, openIds, localMeta);
        list.push({
          kind: "open",
          badge,
          ...(nested ? { nested: true } : {}),
          ...(isBuilder ? { isBuilder: true } : {}),
        });
        if (pendingRemoveSessionId === badge.sessionId) {
          list.push({ kind: "pending", badge, wasBusy: pendingRemoveWasBusy });
        }
      }
    }
    return list;
  }, [badges, groups, localMeta, pendingRemoveSessionId, pendingRemoveWasBusy]);

  const sharing = useMemo(
    () => computeCheckoutSharing(badges, localMeta, { warn: sharedCheckoutWarning }),
    [badges, localMeta, sharedCheckoutWarning],
  );
  const sharedLine = sharing.describe(resolvedKey);
  const quotaLine = formatAgentsGeminiQuotaLine(quotaState);
  const pendingLine = lines.findIndex((line) => line.kind === "pending");
  const sessionLines = lines.length - (pendingLine >= 0 ? 1 : 0);
  const minListRows = sessionLines > 0 ? 1 : 0;
  const rowsBesideDraft =
    (compact ? 0 : HOME_BORDER_ROWS) +
    PINNED_NEW_SESSION_ROWS +
    (hintShown ? 1 : 0) +
    (showHints ? FOOTER_MIN_ROWS : 0);
  const draftMaxRows = Math.max(promptRestRows(chrome), effectiveRows - rowsBesideDraft - minListRows);
  const coreRows = rowsBesideDraft + Math.min(draftBoxRows, draftMaxRows);
  let spareRows = effectiveRows - coreRows - minListRows;
  const pendingRows = pendingLine >= 0 && spareRows >= 1 ? 1 : 0;
  spareRows -= pendingRows;
  let stillFitting = true;
  const fits = (wanted: boolean, rowCount: number): boolean => {
    if (!wanted) return false;
    if (!stillFitting || spareRows < rowCount) {
      stillFitting = false;
      return false;
    }
    spareRows -= rowCount;
    return true;
  };
  const showHeader = fits(true, compact ? 1 : AGENTS_HEADER_ROWS);
  const showSharedLine = fits(showHeader && sharedLine !== null, 1);
  const showQuota = fits(quotaLine !== null, 1);
  const showDefaults = fits(true, DEFAULTS_STRIP_ROWS);
  const extraListRows = Math.max(0, Math.min(sessionLines, MIN_COMFORT_LIST_ROWS) - minListRows);
  const reservedList = fits(extraListRows > 0, extraListRows) ? extraListRows : 0;
  const showPinnedDivider = fits(true, 1);
  const showFooterSpacer = fits(showHints, 1);
  const listBudget = Math.max(1, minListRows + pendingRows + reservedList + spareRows);
  const showMoreRow = lines.length > listBudget && listBudget >= 2 + pendingRows;
  const windowRows = showMoreRow ? listBudget - 1 : listBudget;

  const selectedLine = lines.findIndex((line) => line.kind === "open" && line.badge.sessionId === resolvedKey);
  const maxStart = Math.max(0, lines.length - windowRows);
  let start =
    selectedLine >= 0
      ? adjustScrollWindow(windowStart, pendingLine >= 0 ? pendingLine : selectedLine, lines.length, windowRows)
      : Math.min(windowStart, maxStart);
  if (selectedLine >= 0 && selectedLine < start) start = selectedLine;
  useEffect(() => {
    if (windowStart !== start) {
      setWindowStart(start);
    }
  }, [start, windowStart]);
  const visible = lines.slice(start, start + windowRows);
  const countSessions = (part: AgentListLine[]) => part.filter((line) => line.kind === "open").length;
  const above = countSessions(lines.slice(0, start));
  const below = countSessions(lines.slice(start + windowRows));

  return (
    <ThemeProvider
      modelId={hoveredThemeModelId}
      effort={hoveredThemeEffort}
      colorMode={currentTheme.colorMode}
      background={currentTheme.background}
      colorblind={currentTheme.colorblind}
    >
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        borderStyle={compact ? undefined : "round"}
        borderColor={accent}
        paddingX={1}
      >
        {showHeader ? (
          <AgentsHeader
            compact={compact}
            badges={badges}
            preview={hoveredPreview}
            mascotState={mascotState}
            mouseEnabled={mouseEnabled}
            columns={effectiveColumns}
            agyVersion={agyVersion}
            accountTier={accountTier}
            sharedLine={showSharedLine ? sharedLine : null}
          />
        ) : null}

        <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
          <AgentsSessionList
            lines={visible}
            start={start}
            resolvedKey={resolvedKey}
            activeSessionId={activeSessionId}
            localMeta={localMeta}
            stepProgress={stepProgress}
            sessionPreviews={sessionPreviews}
            builderTtl={builderTtl}
            checkoutMarks={sharing.marks}
            effectiveColumns={effectiveColumns}
            accent={accent}
          />
          {showMoreRow ? (
            <Text dimColor wrap="truncate">
              {formatScrollIndicators(above, below)}
            </Text>
          ) : null}
        </Box>

        <Box flexDirection="column" flexShrink={0}>
          {showPinnedDivider ? (
            <Text dimColor wrap="truncate">
              {"─".repeat(innerColumns)}
            </Text>
          ) : null}
          <Box flexDirection="row" gap={1}>
            <Text color={resolvedKey === NEW_KEY ? accent : undefined}>{resolvedKey === NEW_KEY ? "›" : " "}</Text>
            <Text
              bold={resolvedKey === NEW_KEY}
              color={resolvedKey === NEW_KEY ? currentTheme.semantic.statusSuccess : undefined}
            >
              + New session
            </Text>
          </Box>
        </Box>

        <Box flexDirection="column" flexShrink={0}>
          {quotaLine && showQuota ? (
            <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
              <Text
                wrap="truncate"
                color={usageColor(quotaLine.percent, currentTheme.colorMode, currentTheme.semantic)}
                dimColor={quotaLine.dim}
              >
                {quotaLine.text}
              </Text>
            </Box>
          ) : null}
          <AgentsDraftBar
            defaultPreview={fallbackDefaultPreview}
            columns={innerColumns}
            chrome={chrome}
            hint={draftHint}
            notice={draftNotice}
            dismissedHint={dismissedHint}
            onDismissedHintChange={setDismissedHint}
            showDefaults={showDefaults}
            draft={draft}
            {...(draftBinding ? { draftBinding } : {})}
            {...(stashRef ? { stashRef } : {})}
            onAttachError={onAttachError}
            onDraftChange={(value) => {
              setEditingDraft(value.length > 0);
              onDraftChange?.(value);
            }}
            onSubmitPrompt={onSubmitPrompt}
            onMoveSelection={moveSelection}
            maxRows={draftMaxRows}
            terminalRows={effectiveRows}
            onBoxRowsChange={setDraftBoxRows}
            {...(workspaceRoot !== undefined ? { workspaceRoot } : {})}
            {...(historyEntries !== undefined ? { historyEntries } : {})}
            {...(imagesSupported !== undefined ? { imagesSupported } : {})}
            {...(editDraft ? { editDraft } : {})}
            {...(mouseEnabled !== undefined ? { mouseEnabled } : {})}
            {...(slashFilter ? { slashFilter } : {})}
            onActivateSelectedRow={() => {
              clearConfirm();
              const key = getSelectedKey();
              if (key === NEW_KEY) {
                onNewSession();
              } else {
                const target = badges.find((badge) => badge.sessionId === key);
                if (target) onSelectSession(target.sessionId);
              }
            }}
            onClose={onClose}
            onEscape={handleDraftEscape}
            onActivity={clearConfirm}
          />
        </Box>

        {showHints ? (
          <Box flexShrink={0} marginTop={showFooterSpacer ? 1 : 0}>
            <KeyHints
              hints={
                editingDraft
                  ? shortcutHints("historySearch", "agentsBack", "agentsCancel")
                  : shortcutHints("agentsNavigate", "agentsOpen", "agentsBack", "agentsCancel")
              }
              maxWidth={Math.max(0, effectiveColumns - 2)}
            />
          </Box>
        ) : null}
      </Box>
    </ThemeProvider>
  );
}
