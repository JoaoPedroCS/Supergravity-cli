import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { AccountTier } from "../acp/agent-info.js";
import type { QuotaViewState } from "../acp/quota.js";
import { ModelArt } from "../mascot/ModelArt.js";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import type { BadgeSummary, MascotState, SessionBadge } from "../types/acp.js";
import { formatWorkspaceFolderName } from "./Header.js";
import { formatModeDisplay } from "./ModeBar.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { formatAgentsGeminiQuotaLine } from "./quota-format.js";
import { usageColor } from "./usage-color.js";
import { SessionLabel } from "./SessionLabel.js";
import { isSgrMouseSequence } from "./terminal.js";
import { adjustScrollWindow, truncateText } from "./slash-menu-layout.js";
import { resolveModelTheme, ThemeProvider, useTheme } from "./theme.js";

export interface SessionPreviewInfo {
  modelId: string;
  modelName?: string;
  effort?: string;
  modeId: string;
  modeName?: string;
  cwd: string;
  accentColor?: string;
}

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
  /** Text typed in the pinned prompt row (owned by the parent). */
  draft: string;
  onDraftChange: (draft: string) => void;
  /** Enter with a non-blank draft. */
  onSubmitPrompt: (text: string) => void;
  /** Yellow hint shown below the prompt row. */
  draftHint?: string | null;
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

export type AgentGroupKey = "needsInput" | "working" | "idle";

export const AGENT_GROUP_LABELS: Record<AgentGroupKey, string> = {
  needsInput: "Needs input",
  working: "Working",
  idle: "Idle",
};

const AGENT_GROUP_ORDER: readonly AgentGroupKey[] = [
  "needsInput",
  "working",
  "idle",
];

const BADGE_GROUP: Record<SessionBadge, AgentGroupKey> = {
  "Needs Input": "needsInput",
  "Needs Approval": "needsInput",
  Error: "needsInput",
  Working: "working",
  Idle: "idle",
  Interrupted: "idle",
};

/** Bucket badges by state: needs input, working, idle (empty groups omitted, store order kept). */
export function groupAgentBadges(
  badges: readonly BadgeSummary[],
): Array<{ key: AgentGroupKey; badges: BadgeSummary[] }> {
  return AGENT_GROUP_ORDER.map((key) => ({
    key,
    badges: badges.filter((b) => BADGE_GROUP[b.badge] === key),
  })).filter((g) => g.badges.length > 0);
}

/** Agents header bar height (3 content rows + top/bottom border). */
export const AGENTS_HEADER_ROWS = 5;
const AGENTS_TILE_MIN_COLUMNS = 56;
const HOME_BORDER_ROWS = 2;

/** Format a concise summary of open sessions (e.g. `"3 sessions · 1 working · 1 needs input"`). */
export function formatAgentsSessionCounts(
  badges: readonly BadgeSummary[],
): string {
  const total = badges.length;
  const parts = [`${total} ${total === 1 ? "session" : "sessions"}`];
  let working = 0;
  let needsInput = 0;
  for (const badge of badges) {
    const group = BADGE_GROUP[badge.badge];
    if (group === "working") {
      working++;
    } else if (group === "needsInput") {
      needsInput++;
    }
  }
  if (working > 0) {
    parts.push(`${working} working`);
  }
  if (needsInput > 0) {
    parts.push(`${needsInput} needs input`);
  }
  return parts.join(" · ");
}

type ListLine =
  | { kind: "heading"; label: string }
  | { kind: "open"; badge: BadgeSummary }
  | { kind: "pending" };

const NEW_KEY = "new";

const BADGE_COLORS: Partial<Record<SessionBadge, string>> = {
  "Needs Approval": "yellow",
  "Needs Input": "magenta",
  Interrupted: "gray",
  Error: "red",
};

const REMOVE_CONFIRM_MS = 2000;
const PINNED_NEW_SESSION_ROWS = 1;
const FOOTER_MIN_ROWS = 1;
const DRAFT_BOX_ROWS = 3;
const DEFAULTS_STRIP_ROWS = 1;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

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
  draft,
  onDraftChange,
  onSubmitPrompt,
  draftHint,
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
  const windowSize = useWindowSize();
  const effectiveColumns = columns ?? windowSize.columns;
  const effectiveRows = rows ?? windowSize.rows;

  const groups = useMemo(() => groupAgentBadges(badges), [badges]);
  const itemKeys = useMemo(
    () => [
      ...groups.flatMap((g) => g.badges.map((b) => b.sessionId)),
      NEW_KEY,
    ],
    [groups],
  );

  const [selectedKey, setSelectedKey] = useState<string>(
    () => initialSelectedKey ?? itemKeys[0] ?? NEW_KEY,
  );
  const [pendingRemoveSessionId, setPendingRemoveSessionId] = useState<
    string | null
  >(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastIndexRef = useRef(0);
  const windowStartRef = useRef(0);
  const userMovedRef = useRef(false);
  const mountedEmptyRef = useRef(
    groups.length === 0 && initialSelectedKey === undefined,
  );

  // If mounted with 0 open sessions (selectedKey === NEW_KEY) and the user hasn't
  // moved the selection yet, advance to the first grouped session when sessions arrive.
  const shouldAdvanceToFirstSession =
    mountedEmptyRef.current &&
    groups.length > 0 &&
    selectedKey === NEW_KEY &&
    !userMovedRef.current;

  // Selection is keyed by item; when the selected item disappears, the item now
  // at its old index (clamped) is selected.
  const foundIndex = itemKeys.indexOf(selectedKey);
  const selectedIndex = shouldAdvanceToFirstSession
    ? 0
    : foundIndex >= 0
      ? foundIndex
      : Math.min(lastIndexRef.current, itemKeys.length - 1);
  const resolvedKey = itemKeys[selectedIndex] ?? NEW_KEY;

  useEffect(() => {
    lastIndexRef.current = selectedIndex;
    if (groups.length > 0) {
      mountedEmptyRef.current = false;
    }
    if (selectedKey !== resolvedKey) {
      setSelectedKey(resolvedKey);
    }
  }, [selectedKey, resolvedKey, selectedIndex, groups.length]);

  useEffect(() => {
    onSelectedKeyChange?.(resolvedKey);
  }, [resolvedKey, onSelectedKeyChange]);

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

  const hoveredPreview = useMemo<SessionPreviewInfo>(
    () =>
      resolvedKey === NEW_KEY
        ? fallbackDefaultPreview
        : (sessionPreviews?.[resolvedKey] ?? fallbackDefaultPreview),
    [resolvedKey, sessionPreviews, fallbackDefaultPreview],
  );

  useEffect(() => {
    onHoveredPreviewChange?.(hoveredPreview);
  }, [
    hoveredPreview.modelId,
    hoveredPreview.modelName,
    hoveredPreview.effort,
    hoveredPreview.modeId,
    hoveredPreview.modeName,
    hoveredPreview.cwd,
    hoveredPreview.accentColor,
    onHoveredPreviewChange,
  ]);

  const hoveredTheme = useMemo(
    () =>
      resolveModelTheme(hoveredPreview.modelId, hoveredPreview.effort, {
        colorMode: currentTheme.colorMode,
      }),
    [hoveredPreview.modelId, hoveredPreview.effort, currentTheme.colorMode],
  );
  const defaultTheme = useMemo(
    () =>
      resolveModelTheme(
        fallbackDefaultPreview.modelId,
        fallbackDefaultPreview.effort,
        { colorMode: currentTheme.colorMode },
      ),
    [
      fallbackDefaultPreview.modelId,
      fallbackDefaultPreview.effort,
      currentTheme.colorMode,
    ],
  );
  const accent = hoveredTheme.accent;
  const headerTint =
    resolveValidSessionColor(hoveredPreview.accentColor) ?? accent;

  const clearConfirm = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setPendingRemoveSessionId(null);
  }, []);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    };
  }, []);

  useInput((input, key) => {
    if (key.escape) {
      if (pendingRemoveSessionId !== null) {
        clearConfirm();
        return;
      }
      if (draft.length > 0) {
        onDraftChange("");
        return;
      }
      onClose();
      return;
    }

    if (key.upArrow || key.downArrow) {
      clearConfirm();
      userMovedRef.current = true;
      const delta = key.upArrow ? -1 : 1;
      const next =
        (selectedIndex + delta + itemKeys.length) % itemKeys.length;
      setSelectedKey(itemKeys[next] ?? NEW_KEY);
      return;
    }

    const activateSelectedRow = (): void => {
      if (resolvedKey === NEW_KEY) {
        onNewSession();
      } else {
        onSelectSession(resolvedKey);
      }
    };

    if (key.rightArrow) {
      if (draft.length === 0) {
        clearConfirm();
        activateSelectedRow();
      }
      return;
    }

    if (input === "x" && key.ctrl) {
      if (resolvedKey === NEW_KEY) {
        return;
      }
      const targetId = resolvedKey;
      if (pendingRemoveSessionId === targetId) {
        clearConfirm();
        onCloseSession(targetId);
        return;
      }

      clearConfirm();
      onCancelSession(targetId);
      setPendingRemoveSessionId(targetId);
      confirmTimerRef.current = setTimeout(() => {
        confirmTimerRef.current = null;
        setPendingRemoveSessionId(null);
      }, REMOVE_CONFIRM_MS);
      return;
    }

    if (key.return) {
      clearConfirm();
      if (draft.trim().length > 0) {
        onSubmitPrompt(draft);
        return;
      }
      activateSelectedRow();
      return;
    }

    if (key.backspace || key.delete) {
      if (draft.length > 0) {
        onDraftChange(Array.from(draft).slice(0, -1).join(""));
      }
      return;
    }

    // Ink strips the leading ESC from unresolved sequences, so mouse reports
    // (one or several per chunk) must be dropped here, not typed into the draft.
    if (
      !key.ctrl &&
      !key.meta &&
      !key.tab &&
      !key.escape &&
      !input.includes("\u001b") &&
      !isSgrMouseSequence(input)
    ) {
      const text = input.replace(CONTROL_CHARS, "");
      if (text.length > 0) {
        clearConfirm();
        onDraftChange(draft + text);
      }
    }
  });

  const lines = useMemo<ListLine[]>(() => {
    const list: ListLine[] = [];
    for (const group of groups) {
      list.push({ kind: "heading", label: AGENT_GROUP_LABELS[group.key] });
      for (const badge of group.badges) {
        list.push({ kind: "open", badge });
        if (pendingRemoveSessionId === badge.sessionId) {
          list.push({ kind: "pending" });
        }
      }
    }
    return list;
  }, [groups, pendingRemoveSessionId]);

  const quotaLine = formatAgentsGeminiQuotaLine(quotaState);
  const quotaRows = quotaLine ? 1 : 0;
  const promptRows =
    quotaRows + DRAFT_BOX_ROWS + DEFAULTS_STRIP_ROWS + (draftHint ? 1 : 0);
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
  const showTile = effectiveColumns >= AGENTS_TILE_MIN_COLUMNS;
  const tierName = accountTier?.name?.replace(/\s+/g, " ").trim();
  const versionTierText = [
    agyVersion ? `agy ${agyVersion}` : null,
    tierName || null,
  ]
    .filter((p): p is string => Boolean(p))
    .join(" · ");
  const sessionCountsText = formatAgentsSessionCounts(badges);

  const selectedLine = lines.findIndex(
    (line) => line.kind === "open" && line.badge.sessionId === resolvedKey,
  );
  const maxStart = Math.max(0, lines.length - listBudget);
  const start =
    selectedLine >= 0
      ? adjustScrollWindow(
          windowStartRef.current,
          selectedLine,
          lines.length,
          listBudget,
        )
      : Math.min(windowStartRef.current, maxStart);
  windowStartRef.current = start;
  const visible = lines.slice(start, start + listBudget);

  const hoveredFolderName = formatWorkspaceFolderName(hoveredPreview.cwd);
  const hoveredModelLabel =
    hoveredPreview.modelName ?? (hoveredPreview.modelId || "default");
  const hoveredModeLabel =
    hoveredPreview.modeName ?? (hoveredPreview.modeId || "default");
  const hoveredEffortLabel = hoveredPreview.effort || "default";

  const defaultModelLabel =
    fallbackDefaultPreview.modelName ??
    (fallbackDefaultPreview.modelId || "agy default");
  const defaultDraftPlaceholder = `New chat with ${defaultModelLabel}… · /commands to see available commands`;
  const defaultModeDisplay = formatModeDisplay(
    fallbackDefaultPreview.modeId,
    fallbackDefaultPreview.modeName
      ? [{ id: fallbackDefaultPreview.modeId, name: fallbackDefaultPreview.modeName }]
      : [],
    { customColor: defaultTheme.accent, colorMode: defaultTheme.colorMode },
  );
  const defaultEffortLabel =
    fallbackDefaultPreview.effort?.trim().toLowerCase() || "default";

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      borderStyle="round"
      borderColor={accent}
      paddingX={1}
    >
      <Box
        flexDirection="row"
        flexShrink={0}
        height={AGENTS_HEADER_ROWS}
        borderStyle="round"
        borderColor={headerTint ?? "gray"}
        paddingX={1}
        gap={2}
      >
        {showTile ? (
          <ThemeProvider
            modelId={hoveredPreview.modelId}
            effort={hoveredPreview.effort}
            colorMode={currentTheme.colorMode}
          >
            <ModelArt
              modelId={hoveredPreview.modelId}
              effort={hoveredPreview.effort}
              state={mascotState}
              size="normal"
              mouseEnabled={mouseEnabled}
            />
          </ThemeProvider>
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
                <Text dimColor> · Agents</Text>
                {hoveredFolderName ? (
                  <Text dimColor>{` · ${hoveredFolderName}`}</Text>
                ) : null}
              </Text>
            </Box>
            {versionTierText ? (
              <Box flexShrink={0}>
                <Text dimColor wrap="truncate">
                  {versionTierText}
                </Text>
              </Box>
            ) : null}
          </Box>
          <Text wrap="truncate">
            <Text dimColor>Model: </Text>
            <Text>{hoveredModelLabel}</Text>
            <Text dimColor> · Mode: </Text>
            <Text>{hoveredModeLabel}</Text>
            <Text dimColor> · Effort: </Text>
            <Text>{hoveredEffortLabel}</Text>
          </Text>
          <Text wrap="truncate">{sessionCountsText}</Text>
        </Box>
      </Box>

      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
      >

        {visible.map((line, idx) => {
          switch (line.kind) {
            case "heading":
              return (
                <Text key={`h-${line.label}`} bold dimColor wrap="truncate">
                  {line.label}
                </Text>
              );
            case "pending":
              return (
                <Box key={`p-${start + idx}`} marginLeft={2}>
                  <Text color="yellow" wrap="truncate">
                    Turn cancelled. Ctrl+X again within 2s closes and removes the session; Esc keeps it
                  </Text>
                </Box>
              );
            case "open": {
              const { badge } = line;
              const isSelected = badge.sessionId === resolvedKey;
              const isActive =
                badge.isActive || badge.sessionId === activeSessionId;
              const displayTitle = resolveSessionDisplayTitle({
                sessionId: badge.sessionId,
                title: badge.title,
                firstPrompt: badge.firstPrompt,
                overrideTitle:
                  localMeta?.[badge.sessionId]?.title ?? badge.overrideTitle,
              });
              const accentColor = resolveValidSessionColor(
                localMeta?.[badge.sessionId]?.color,
              );
              const progress = stepProgress?.[badge.sessionId];
              const progressText = progress
                ? `${progress.done}/${progress.total}`
                : "";
              const showBadge =
                badge.badge !== "Working" && badge.badge !== "Idle";
              const reserved =
                2 +
                (showBadge ? badge.badge.length + 3 : 0) +
                (isActive ? 10 : 0) +
                (progressText ? progressText.length + 1 : 0) +
                2;
              const titleText = truncateText(
                displayTitle.text,
                Math.max(8, effectiveColumns - 4 - reserved),
              );
              return (
                <Box key={badge.sessionId} flexDirection="row" gap={1}>
                  <Text color={isSelected ? accent : undefined}>
                    {isSelected ? "›" : " "}
                  </Text>
                  <SessionLabel
                    text={titleText}
                    color={accentColor}
                    isPlaceholder={displayTitle.isPlaceholder}
                    selected={isSelected}
                  />
                  {showBadge ? (
                    <Text color={BADGE_COLORS[badge.badge] ?? accent}>
                      [{badge.badge}]
                    </Text>
                  ) : null}
                  {progressText ? <Text dimColor>{progressText}</Text> : null}
                  {isActive ? <Text dimColor>· current</Text> : null}
                </Box>
              );
            }
          }
        })}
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
            color={resolvedKey === NEW_KEY ? "green" : undefined}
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
        <Box
          flexDirection="row"
          gap={1}
          borderStyle="round"
          borderColor={defaultTheme.accent}
          paddingX={1}
        >
          <Text color={defaultTheme.accent}>›</Text>
          {draft.length > 0 ? (
            <Text wrap="truncate-start">{draft}</Text>
          ) : (
            <Text dimColor wrap="truncate">
              {defaultDraftPlaceholder}
            </Text>
          )}
        </Box>
        {draftHint ? (
          <Text color="yellow" wrap="truncate">
            {draftHint}
          </Text>
        ) : null}
        <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
          <Text
            color={defaultModeDisplay.color}
            dimColor={defaultModeDisplay.dim}
            bold={!defaultModeDisplay.dim}
            wrap="truncate"
          >
            {`${defaultModeDisplay.prefix} ${defaultModeDisplay.label}`}
          </Text>
          <Text dimColor wrap="truncate">
            {` · effort: ${defaultEffortLabel}`}
          </Text>
        </Box>
      </Box>

      <Box flexShrink={0} marginTop={showFooterSpacer ? 1 : 0}>
        <Text dimColor wrap="truncate">
          ↑/↓ navigate · →/Enter open · Ctrl+X cancel/close · Esc back
        </Text>
      </Box>
    </Box>
  );
}
