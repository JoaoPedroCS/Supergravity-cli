import { useShowHints } from "./hint-preference.js";
import { promptRestRows } from "./app/use-layout-budget.js";
import type { EditDraft } from "./use-external-editor.js";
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
  badges: BadgeSummary[];
  activeSessionId: string | null;
  /** Optional local per-session metadata overrides (`sessions.json`). */
  localMeta?: SessionLocalMetaMap;
  /** Mascot mood/animation state (defaults to `"idle"`). */
  mascotState?: MascotState;
  /** Whether SGR mouse clicks on the mascot trigger the flowing-gas burst. */
  mouseEnabled?: boolean;
  /** Optional terminal columns override (defaults to `useWindowSize().columns`). */
  columns?: number;
  /** Optional terminal rows override (defaults to `useWindowSize().rows`). */
  rows?: number;
  /** The folder a new session opens in (the default preview's cwd). */
  workspaceRoot?: string;
  /** Connected agy CLI version displayed in the Agents header bar. */
  agyVersion?: string;
  /** Connected account plan tier displayed in the Agents header bar. */
  accountTier?: AccountTier | null;
  /** Active or default model ID used for the Normal model tile. */
  modelId?: string;
  /** Active or default effort level used for the Normal model tile. */
  effort?: string;
  /** Existing quota state only; the Agents view never starts a probe. */
  quotaState?: QuotaViewState | null;
  /** Per-session checklist progress (`done/total`), rendered after the badge. */
  stepProgress?: Record<string, { done: number; total: number }>;
  /** Remaining warm TTL label per Builder session (e.g. "4m left" or "cold"). */
  builderTtl?: Readonly<Record<string, string>>;
  /** Optional controlled draft, used by focused component tests. */
  draft?: string;
  onDraftChange?: (draft: string) => void;
  /** Enter with a non-blank draft; `false` puts the draft back. */
  onSubmitPrompt: AgentsDraftSubmit;
  /** Prompt history for the draft's Ctrl+R (the launch folder's). */
  historyEntries?: readonly string[];
  /** Whether the draft may attach images (`promptCapabilities.image`). */
  imagesSupported?: boolean;
  editDraft?: EditDraft;
  onAttachError?: (message: string) => void;
  /** The slash commands the draft offers (the ones that work without a session). */
  slashFilter?: (name: string) => boolean;
  /** Yellow hint shown below the prompt row. */
  draftHint?: string | null;
  /** Non-dismissible notice shown in the hint row, e.g. while a session loads. */
  draftNotice?: string | null;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  /** First Ctrl+X: cancel the running turn (`session/cancel`); the session stays open. */
  onCancelSession: (sessionId: string) => void;
  /** Second Ctrl+X within 2s: `session/close` and remove the session from the menu. */
  onCloseSession: (sessionId: string) => void;
  /** Optional initial selected item key (used to restore selection across sub-pickers). */
  initialSelectedKey?: string;
  /** Called whenever the resolved selected key changes. */
  onSelectedKeyChange?: (key: string) => void;
  /** Per-session metadata for dynamic hover preview in the Agents header. */
  sessionPreviews?: Readonly<Record<string, SessionPreviewInfo>>;
  /** Fallback metadata previewed when `+ New session` is highlighted or no sessions are open. */
  defaultSessionPreview?: SessionPreviewInfo;
  /** Called whenever the hovered session preview changes. */
  onHoveredPreviewChange?: (preview: SessionPreviewInfo) => void;
  onClose: () => void;
}

/** Agents header bar height (3 content rows + top/bottom border). */
export const AGENTS_HEADER_ROWS = 5;
const HOME_BORDER_ROWS = 2;

const NEW_KEY = "new";

const PINNED_NEW_SESSION_ROWS = 1;
const FOOTER_MIN_ROWS = 1;
const DEFAULTS_STRIP_ROWS = 1;
/**
 * List rows given before the divider and footer spacer take any: a group
 * heading, two sessions and the "n more" row of an overflowing list.
 */
const MIN_COMFORT_LIST_ROWS = 4;

/**
 * Render the full-screen Agents view: open sessions grouped by state with live
 * badges, a quota summary line, a windowed list that always keeps the selected
 * row and the pinned `+ New session` / key hints footer on screen, and
 * Ctrl+X two-step teardown (1st press cancels the turn, 2nd press within 2s
 * closes and removes the session).
 */
export function SessionSwitcher({
  chrome = "standard",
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
  const [editingDraft, setEditingDraft] = useState(Boolean(draft));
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

  const sharing = useMemo(() => computeCheckoutSharing(badges, localMeta), [badges, localMeta]);
  const sharedLine = sharing.describe(resolvedKey);
  const quotaLine = formatAgentsGeminiQuotaLine(quotaState);
  // Rows that always stay: the selected list row (and its Ctrl+X confirmation
  // while one is pending), + New session, the draft box, its notice and any
  // enabled key hints. The optional rows are added in a fixed order and stop at the first
  // that does not fit, so growing the terminal never removes a row: the header
  // comes first (and is dropped last), then quota, the mode/effort strip, a few
  // list rows, the divider and the footer spacer. The list gets the rest.
  const pendingLine = lines.findIndex((line) => line.kind === "pending");
  const sessionLines = lines.length - (pendingLine >= 0 ? 1 : 0);
  const minListRows = sessionLines > 0 ? 1 : 0;
  const rowsBesideDraft =
    (compact ? 0 : HOME_BORDER_ROWS) +
    PINNED_NEW_SESSION_ROWS +
    (hintShown ? 1 : 0) +
    (showHints ? FOOTER_MIN_ROWS : 0);
  // The draft (and its completion list) may grow into everything but the selected row.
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
  // The selected row's shared-checkout line sits inside the header, one row taller.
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
                onSelectSession(key);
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
