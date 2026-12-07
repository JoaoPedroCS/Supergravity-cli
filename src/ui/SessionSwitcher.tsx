import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import {
  Mascot,
  MASCOT_MIN_COLUMNS,
  type MascotVariant,
} from "../mascot/Mascot.js";
import {
  MASCOT_FULL_ROWS,
  MASCOT_SMALL_ROWS,
} from "../mascot/sprites.generated.js";
import type { QuotaViewState } from "../acp/quota.js";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import type { BadgeSummary, MascotState, SessionBadge } from "../types/acp.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { formatQuotaSummaryLine } from "./quota-format.js";
import { SessionLabel } from "./SessionLabel.js";
import { isSgrMouseSequence } from "./terminal.js";
import { adjustScrollWindow, truncateText } from "./slash-menu-layout.js";
import { useTheme } from "./theme.js";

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
  /**
   * Row after `+ New Session` showing the in-memory defaults for new sessions.
   * Omit to hide the row; `enabled: false` renders it dim and inert.
   */
  newSessionDefaults?: { label: string; enabled: boolean };
  onOpenDefaults?: () => void;
  /** First Ctrl+X: cancel the running turn (`session/cancel`); the session stays open. */
  onCancelSession: (sessionId: string) => void;
  /** Second Ctrl+X within 2s: `session/close` and remove the session from the menu. */
  onCloseSession: (sessionId: string) => void;
  /** Optional initial selected item key (used to restore selection across sub-pickers). */
  initialSelectedKey?: string;
  /** Called whenever the resolved selected key changes. */
  onSelectedKeyChange?: (key: string) => void;
  onClose: () => void;
}

export type HomeMascotVariant = MascotVariant | "none";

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

const MIN_HOME_LIST_ROWS = 8;
const HOME_BORDER_ROWS = 2;
const HOME_MASCOT_GAP_ROWS = 1;
const HOME_FOOTER_ROWS = 2;
const HOME_CHROME_ROWS =
  HOME_BORDER_ROWS + HOME_MASCOT_GAP_ROWS + HOME_FOOTER_ROWS;

/**
 * Choose the mascot for the Agents view. With no open sessions the large genie
 * is allowed when it fits; with open sessions only the small genie is, so the
 * list keeps its room.
 */
export function selectAgentsMascotVariant({
  columns,
  rows,
  openCount,
  listRows,
}: {
  columns: number;
  rows: number;
  openCount: number;
  listRows: number;
}): HomeMascotVariant {
  if (columns < MASCOT_MIN_COLUMNS) {
    return "none";
  }
  if (openCount > 0) {
    return rows >= MASCOT_SMALL_ROWS + HOME_CHROME_ROWS + MIN_HOME_LIST_ROWS
      ? "small"
      : "none";
  }
  const needed = HOME_CHROME_ROWS + Math.max(MIN_HOME_LIST_ROWS, listRows);
  if (rows >= needed + MASCOT_FULL_ROWS) {
    return "full";
  }
  if (rows >= needed + MASCOT_SMALL_ROWS) {
    return "small";
  }
  return "none";
}

type ListLine =
  | { kind: "heading"; label: string }
  | { kind: "open"; badge: BadgeSummary }
  | { kind: "pending" }
  | { kind: "new" }
  | { kind: "defaults" };

const NEW_KEY = "new";
const DEFAULTS_KEY = "defaults";

const BADGE_COLORS: Partial<Record<SessionBadge, string>> = {
  "Needs Approval": "yellow",
  "Needs Input": "magenta",
  Idle: "green",
  Interrupted: "gray",
  Error: "red",
};

const REMOVE_CONFIRM_MS = 2000;
const TITLE_ROWS = 1;
const FOOTER_BLOCK_ROWS = 2;
const PROMPT_ROW_PLACEHOLDER =
  "Type a prompt and press Enter to start a new session";
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * Render the full-screen Agents view: open sessions grouped by state with live
 * badges, a quota summary line, a windowed list that always keeps the selected
 * row and the pinned key hints footer on screen, the New Session action, and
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
  quotaState,
  stepProgress,
  draft,
  onDraftChange,
  onSubmitPrompt,
  draftHint,
  onSelectSession,
  onNewSession,
  newSessionDefaults,
  onOpenDefaults,
  onCancelSession,
  onCloseSession,
  initialSelectedKey,
  onSelectedKeyChange,
  onClose,
}: SessionSwitcherProps): React.JSX.Element {
  const { accent } = useTheme();
  const windowSize = useWindowSize();
  const effectiveColumns = columns ?? windowSize.columns;
  const effectiveRows = rows ?? windowSize.rows;

  const groups = useMemo(() => groupAgentBadges(badges), [badges]);
  const hasDefaultsRow = newSessionDefaults !== undefined;
  const itemKeys = useMemo(
    () => [
      ...groups.flatMap((g) => g.badges.map((b) => b.sessionId)),
      NEW_KEY,
      ...(hasDefaultsRow ? [DEFAULTS_KEY] : []),
    ],
    [groups, hasDefaultsRow],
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

  // If mounted with 0 open sessions (selectedKey === NEW_KEY) and the user hasn't
  // moved the selection yet, advance to the first grouped session when sessions arrive.
  const shouldAdvanceToFirstSession =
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
    if (selectedKey !== resolvedKey) {
      setSelectedKey(resolvedKey);
    }
  }, [selectedKey, resolvedKey, selectedIndex]);

  useEffect(() => {
    onSelectedKeyChange?.(resolvedKey);
  }, [resolvedKey, onSelectedKeyChange]);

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

    if (input === "x" && key.ctrl) {
      if (resolvedKey === NEW_KEY || resolvedKey === DEFAULTS_KEY) {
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
      if (resolvedKey === NEW_KEY) {
        onNewSession();
      } else if (resolvedKey === DEFAULTS_KEY) {
        if (newSessionDefaults?.enabled) {
          onOpenDefaults?.();
        }
      } else {
        onSelectSession(resolvedKey);
      }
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
    list.push({ kind: "new" });
    if (hasDefaultsRow) {
      list.push({ kind: "defaults" });
    }
    return list;
  }, [groups, pendingRemoveSessionId, hasDefaultsRow]);

  const quotaLine = formatQuotaSummaryLine(quotaState);
  const quotaRows = quotaLine ? 1 : 0;
  const promptRows = 1 + (draftHint ? 1 : 0);
  const mascotVariant = selectAgentsMascotVariant({
    columns: effectiveColumns,
    rows: effectiveRows,
    openCount: badges.length,
    listRows: lines.length + TITLE_ROWS + quotaRows,
  });
  const mascotRows =
    mascotVariant === "none"
      ? 0
      : (mascotVariant === "full" ? MASCOT_FULL_ROWS : MASCOT_SMALL_ROWS) +
        HOME_MASCOT_GAP_ROWS;
  const listBudget = Math.max(
    1,
    effectiveRows -
      HOME_BORDER_ROWS -
      mascotRows -
      TITLE_ROWS -
      quotaRows -
      promptRows -
      FOOTER_BLOCK_ROWS,
  );

  const selectedLine = lines.findIndex((line) =>
    line.kind === "new"
      ? resolvedKey === NEW_KEY
      : line.kind === "defaults"
        ? resolvedKey === DEFAULTS_KEY
        : line.kind === "open" && line.badge.sessionId === resolvedKey,
  );
  const start = adjustScrollWindow(
    windowStartRef.current,
    Math.max(0, selectedLine),
    lines.length,
    listBudget,
  );
  windowStartRef.current = start;
  const visible = lines.slice(start, start + listBudget);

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
      {mascotVariant !== "none" ? (
        <Box
          flexDirection="column"
          alignItems="center"
          flexShrink={0}
          marginBottom={1}
        >
          <Mascot
            state={mascotState}
            variant={mascotVariant}
            mouseEnabled={mouseEnabled}
          />
        </Box>
      ) : null}

      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
      >
        <Text bold color={accent}>
          Sessions
        </Text>
        {quotaLine ? (
          <Text
            wrap="truncate"
            color={quotaLine.color}
            dimColor={quotaLine.dim}
          >
            {quotaLine.text}
          </Text>
        ) : null}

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
            case "new": {
              const isSelected = resolvedKey === NEW_KEY;
              return (
                <Box key="new" flexDirection="row" gap={1}>
                  <Text color={isSelected ? accent : undefined}>
                    {isSelected ? "›" : " "}
                  </Text>
                  <Text
                    bold={isSelected}
                    color={isSelected ? "green" : undefined}
                  >
                    + New Session
                  </Text>
                </Box>
              );
            }
            case "defaults": {
              const isSelected = resolvedKey === DEFAULTS_KEY;
              const enabled = newSessionDefaults?.enabled ?? false;
              return (
                <Box key="defaults" flexDirection="row" gap={1}>
                  <Text color={isSelected ? accent : undefined}>
                    {isSelected ? "›" : " "}
                  </Text>
                  <Text
                    wrap="truncate"
                    dimColor={!enabled}
                    bold={isSelected && enabled}
                  >
                    {enabled
                      ? `New sessions use: ${newSessionDefaults?.label ?? ""}`
                      : "New sessions use: Open a session to choose defaults"}
                  </Text>
                </Box>
              );
            }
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
              const reserved =
                2 +
                (badge.badge.length + 3) +
                (isActive ? 9 : 0) +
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
                  <Text color={BADGE_COLORS[badge.badge] ?? accent}>[{badge.badge}]</Text>
                  {progressText ? <Text dimColor>{progressText}</Text> : null}
                  {isActive && <Text color="green">(active)</Text>}
                </Box>
              );
            }
          }
        })}
      </Box>

      <Box flexDirection="column" flexShrink={0}>
        <Box flexDirection="row" gap={1}>
          <Text color={accent}>›</Text>
          {draft.length > 0 ? (
            <Text wrap="truncate-start">{draft}</Text>
          ) : (
            <Text dimColor wrap="truncate">
              {PROMPT_ROW_PLACEHOLDER}
            </Text>
          )}
        </Box>
        {draftHint ? (
          <Text color="yellow" wrap="truncate">
            {draftHint}
          </Text>
        ) : null}
      </Box>

      <Box flexShrink={0} marginTop={1}>
        <Text dimColor wrap="truncate">
          ↑/↓ navigate · Enter select/start · Ctrl+X cancel/close · Esc back
        </Text>
      </Box>
    </Box>
  );
}
