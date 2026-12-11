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
import { AgentsDraftBar } from "./AgentsDraftBar.js";
import {
  AgentsSessionList,
  type AgentListLine,
  AGENT_GROUP_LABELS,
  isNestedBuilder,
  resolveBadgeRole,
} from "./AgentsSessionList.js";
import {
  AgentsHeader,
  type SessionPreviewInfo,
} from "./AgentsHeader.js";
import { useAgentsSelection } from "./app/use-agents-selection.js";
import { formatScrollIndicators } from "./use-windowed-list.js";

export { formatAgentsSessionCounts } from "./AgentsHeader.js";
export type { SessionPreviewInfo } from "./AgentsHeader.js";
export {
  AGENT_GROUP_LABELS,
  groupAgentBadges,
  type AgentGroupKey,
} from "./AgentsSessionList.js";

export interface SessionSwitcherProps {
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
  /** Workspace root path displayed in the Agents header bar. */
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
  /** Enter with a non-blank draft. */
  onSubmitPrompt: (text: string) => boolean | void | Promise<boolean | void>;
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
const DRAFT_BOX_ROWS = 3;
const DEFAULTS_STRIP_ROWS = 1;

/**
 * Render the full-screen Agents view: open sessions grouped by state with live
 * badges, a quota summary line, a windowed list that always keeps the selected
 * row and the pinned `+ New session` / key hints footer on screen, and
 * Ctrl+X two-step teardown (1st press cancels the turn, 2nd press within 2s
 * closes and removes the session).
 */
export function SessionSwitcher({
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
  const currentTheme = useTheme();
  const { columns: effectiveColumns, rows: effectiveRows } = useTerminalSize(
    columns,
    rows,
  );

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

  const isOrchestratorPreview = Boolean(
    hoveredPreview.isCustomOrchestrator || hoveredPreview.orchestratorPair,
  );
  const hoveredThemeModelId = isOrchestratorPreview
    ? "orchestrator"
    : hoveredPreview.modelId;
  const hoveredThemeEffort = isOrchestratorPreview ? undefined : hoveredPreview.effort;
  const hoveredTheme = useMemo(
    () =>
      resolveModelTheme(hoveredThemeModelId, hoveredThemeEffort, {
        colorMode: currentTheme.colorMode,
      }),
    [hoveredThemeModelId, hoveredThemeEffort, currentTheme.colorMode],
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

  const quotaLine = formatAgentsGeminiQuotaLine(quotaState);
  const quotaRows = quotaLine ? 1 : 0;
  const promptRows =
    quotaRows + DRAFT_BOX_ROWS + DEFAULTS_STRIP_ROWS + (draftHint || draftNotice ? 1 : 0);
  const fixedChromeMin =
    HOME_BORDER_ROWS +
    AGENTS_HEADER_ROWS +
    PINNED_NEW_SESSION_ROWS +
    promptRows +
    FOOTER_MIN_ROWS;
  const minListRows = lines.length > 0 ? 1 : 0;
  const remainingForOptional = effectiveRows - fixedChromeMin - minListRows;
  const showPinnedDivider = remainingForOptional >= 1;
  const showFooterSpacer = remainingForOptional >= 2;
  const optionalRows = (showPinnedDivider ? 1 : 0) + (showFooterSpacer ? 1 : 0);
  const listBudget = Math.max(1, effectiveRows - fixedChromeMin - optionalRows);
  const showMoreRow = lines.length > listBudget && listBudget >= 2;
  const windowRows = showMoreRow ? listBudget - 1 : listBudget;

  const selectedLine = lines.findIndex(
    (line) => line.kind === "open" && line.badge.sessionId === resolvedKey,
  );
  const maxStart = Math.max(0, lines.length - windowRows);
  const start =
    selectedLine >= 0
      ? adjustScrollWindow(
          windowStart,
          selectedLine,
          lines.length,
          windowRows,
        )
      : Math.min(windowStart, maxStart);
  useEffect(() => {
    if (windowStart !== start) {
      setWindowStart(start);
    }
  }, [start, windowStart]);
  const visible = lines.slice(start, start + windowRows);
  const countSessions = (part: AgentListLine[]) =>
    part.filter((line) => line.kind === "open").length;
  const above = countSessions(lines.slice(0, start));
  const below = countSessions(lines.slice(start + windowRows));

  return (
    <ThemeProvider
      modelId={hoveredThemeModelId}
      effort={hoveredThemeEffort}
      colorMode={currentTheme.colorMode}
    >
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        borderStyle="round"
        borderColor={accent}
        paddingX={1}
      >
      <AgentsHeader
        badges={badges}
        preview={hoveredPreview}
        mascotState={mascotState}
        mouseEnabled={mouseEnabled}
        columns={effectiveColumns}
        agyVersion={agyVersion}
        accountTier={accountTier}
      />

      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
      >
        <AgentsSessionList
          lines={visible}
          start={start}
          resolvedKey={resolvedKey}
          activeSessionId={activeSessionId}
          localMeta={localMeta}
          stepProgress={stepProgress}
          sessionPreviews={sessionPreviews}
          builderTtl={builderTtl}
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
            {"─".repeat(Math.max(1, effectiveColumns - 4))}
          </Text>
        ) : null}
        <Box flexDirection="row" gap={1}>
          <Text color={resolvedKey === NEW_KEY ? accent : undefined}>
            {resolvedKey === NEW_KEY ? "›" : " "}
          </Text>
          <Text
            bold={resolvedKey === NEW_KEY}
            color={resolvedKey === NEW_KEY ? currentTheme.semantic.statusSuccess : undefined}
          >
            + New session
          </Text>
        </Box>
      </Box>

      <Box flexDirection="column" flexShrink={0}>
        {quotaLine ? (
          <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
            <Text
              wrap="truncate"
              color={usageColor(quotaLine.percent, currentTheme.colorMode)}
              dimColor={quotaLine.dim}
            >
              {quotaLine.text}
            </Text>
          </Box>
        ) : null}
        <AgentsDraftBar
          defaultPreview={fallbackDefaultPreview}
          columns={effectiveColumns}
          hint={draftHint}
          notice={draftNotice}
          draft={draft}
          onDraftChange={onDraftChange}
          onSubmitPrompt={onSubmitPrompt}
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

      <Box flexShrink={0} marginTop={showFooterSpacer ? 1 : 0}>
        <Text dimColor wrap="truncate">
          ↑/↓ navigate · →/Enter open · Ctrl+X cancel/close · Esc back
        </Text>
      </Box>
      </Box>
    </ThemeProvider>
  );
}
