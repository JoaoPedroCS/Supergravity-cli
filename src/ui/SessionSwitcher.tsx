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
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import type { BadgeSummary, MascotState, SessionBadge } from "../types/acp.js";
import { resolveValidSessionColor } from "./session-colors.js";

export interface PastSessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  overrideTitle?: string;
  updatedAt?: string;
}

export interface SessionSwitcherProps {
  badges: BadgeSummary[];
  activeSessionId: string | null;
  pastSessions: PastSessionSummary[];
  /** Optional local per-session metadata overrides (`sessions.json`). */
  localMeta?: SessionLocalMetaMap;
  /** Mascot mood/animation state (defaults to `"idle"`). */
  mascotState?: MascotState;
  /** Optional terminal columns override (defaults to `useWindowSize().columns`). */
  columns?: number;
  /** Optional terminal rows override (defaults to `useWindowSize().rows`). */
  rows?: number;
  /** Optional initial focus target (`"open"` by default, or `"resume"` for `/resume`). */
  initialFocus?: "open" | "resume";
  /** Optional case-insensitive title filter for Resume Past Session (`/resume <text>`). */
  resumeFilter?: string;
  /** Whether past sessions are still loading asynchronously. */
  loadingPast?: boolean;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onResumeSession: (sessionId: string, cwd: string) => void;
  /** First Ctrl+X: cancel the running turn (`session/cancel`); the session stays open. */
  onCancelSession: (sessionId: string) => void;
  /** Second Ctrl+X within 2s: `session/close` and remove the session from the menu. */
  onCloseSession: (sessionId: string) => void;
  onClose: () => void;
}

export type HomeMascotVariant = MascotVariant | "none";

const MIN_HOME_LIST_ROWS = 8;
const HOME_BORDER_ROWS = 2;
const HOME_MASCOT_GAP_ROWS = 1;
const HOME_FOOTER_ROWS = 2;

/**
 * Choose the largest uncropped mascot variant (`"full"`, `"small"`, or `"none"`)
 * that fits above the session list, chrome, and pinned footer on the Home Screen.
 */
export function selectHomeMascotVariant({
  columns,
  rows,
  badgeCount,
  pastCount,
}: {
  columns: number;
  rows: number;
  badgeCount: number;
  pastCount: number;
}): HomeMascotVariant {
  if (columns < MASCOT_MIN_COLUMNS) {
    return "none";
  }

  const openRows = badgeCount > 0 ? 2 + badgeCount : 0;
  const newRows = 2;
  const pastRows = pastCount > 0 ? 2 + pastCount : 0;
  const actualListRows = 1 + openRows + newRows + pastRows;
  const usableListRows = Math.max(MIN_HOME_LIST_ROWS, actualListRows);
  const listAndChromeRows =
    HOME_BORDER_ROWS + HOME_MASCOT_GAP_ROWS + usableListRows + HOME_FOOTER_ROWS;

  if (rows >= listAndChromeRows + MASCOT_FULL_ROWS) {
    return "full";
  }
  if (rows >= listAndChromeRows + MASCOT_SMALL_ROWS) {
    return "small";
  }
  return "none";
}

type SwitcherItem =
  | { kind: "open"; badge: BadgeSummary }
  | { kind: "new" }
  | { kind: "past"; session: PastSessionSummary };

const BADGE_COLORS: Record<SessionBadge, string> = {
  Working: "cyan",
  "Needs Approval": "yellow",
  "Needs Input": "magenta",
  Idle: "green",
  Interrupted: "gray",
  Error: "red",
};

const REMOVE_CONFIRM_MS = 2000;

/**
 * Render the full-screen Home Screen / multi-session switcher with adaptive mascot
 * placement, live status badges, New Session action, past session resume list,
 * pinned key hints footer, and Ctrl+X two-step teardown
 * (1st press cancels the turn, 2nd press within 2s closes and removes the session).
 */
export function SessionSwitcher({
  badges,
  activeSessionId,
  pastSessions,
  localMeta,
  mascotState = "idle",
  columns,
  rows,
  initialFocus = "open",
  resumeFilter,
  loadingPast = false,
  onSelectSession,
  onNewSession,
  onResumeSession,
  onCancelSession,
  onCloseSession,
  onClose,
}: SessionSwitcherProps): React.JSX.Element {
  const windowSize = useWindowSize();
  const effectiveColumns = columns ?? windowSize.columns;
  const effectiveRows = rows ?? windowSize.rows;
  const normalizedFilter = resumeFilter?.trim() ?? "";
  const filterNeedle = normalizedFilter.toLowerCase();
  const visiblePastSessions = useMemo(() => {
    const openIds = new Set(badges.map((badge) => badge.sessionId));
    const nonOpen = pastSessions.filter((session) => !openIds.has(session.sessionId));
    if (!filterNeedle) {
      return nonOpen;
    }
    return nonOpen.filter((session) => {
      const displayTitle = resolveSessionDisplayTitle({
        sessionId: session.sessionId,
        title: session.title,
        overrideTitle:
          localMeta?.[session.sessionId]?.title ?? session.overrideTitle,
      });
      return displayTitle.text.toLowerCase().includes(filterNeedle);
    });
  }, [badges, pastSessions, filterNeedle, localMeta]);
  const mascotVariant = selectHomeMascotVariant({
    columns: effectiveColumns,
    rows: effectiveRows,
    badgeCount: badges.length,
    pastCount:
      visiblePastSessions.length > 0
        ? visiblePastSessions.length
        : normalizedFilter.length > 0
          ? 1
          : 0,
  });
  const items = useMemo<SwitcherItem[]>(() => {
    const list: SwitcherItem[] = badges.map((badge) => ({
      kind: "open",
      badge,
    }));
    list.push({ kind: "new" });
    for (const session of visiblePastSessions) {
      list.push({ kind: "past", session });
    }
    return list;
  }, [badges, visiblePastSessions]);

  const firstPastIndex = items.findIndex((item) => item.kind === "past");
  const [selectedIndex, setSelectedIndex] = useState<number>(() => {
    if (initialFocus === "resume") {
      return firstPastIndex >= 0 ? firstPastIndex : badges.length;
    }
    return 0;
  });
  const pendingResumeFocusRef = useRef(
    initialFocus === "resume" && firstPastIndex === -1,
  );
  const prevLoadingPastRef = useRef(loadingPast);
  const [pendingRemoveSessionId, setPendingRemoveSessionId] = useState<
    string | null
  >(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const wasLoading = prevLoadingPastRef.current;
    prevLoadingPastRef.current = loadingPast;
    if (!pendingResumeFocusRef.current) {
      return;
    }
    if (firstPastIndex >= 0) {
      pendingResumeFocusRef.current = false;
      setSelectedIndex(firstPastIndex);
    } else if (wasLoading && !loadingPast) {
      pendingResumeFocusRef.current = false;
    }
  }, [firstPastIndex, loadingPast]);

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

  const clampedIndex =
    items.length > 0
      ? ((selectedIndex % items.length) + items.length) % items.length
      : 0;

  useInput((input, key) => {
    if (key.escape) {
      if (pendingRemoveSessionId !== null) {
        clearConfirm();
        return;
      }
      onClose();
      return;
    }

    if (items.length === 0) {
      return;
    }

    if (key.upArrow) {
      pendingResumeFocusRef.current = false;
      clearConfirm();
      setSelectedIndex((prev) => (prev - 1 + items.length) % items.length);
      return;
    }

    if (key.downArrow) {
      pendingResumeFocusRef.current = false;
      clearConfirm();
      setSelectedIndex((prev) => (prev + 1) % items.length);
      return;
    }

    const current = items[clampedIndex];
    if (!current) {
      return;
    }

    if (input === "x" && key.ctrl) {
      if (current.kind !== "open") {
        return;
      }
      const targetId = current.badge.sessionId;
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
      if (current.kind === "open") {
        onSelectSession(current.badge.sessionId);
      } else if (current.kind === "new") {
        onNewSession();
      } else {
        onResumeSession(current.session.sessionId, current.session.cwd);
      }
    }
  });

  const newItemIndex = badges.length;
  const pastStartIndex = badges.length + 1;

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
    >
      {mascotVariant !== "none" ? (
        <Box
          flexDirection="column"
          alignItems="center"
          flexShrink={0}
          marginBottom={1}
        >
          <Mascot state={mascotState} variant={mascotVariant} />
        </Box>
      ) : null}

      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        overflow="hidden"
      >
        <Text bold color="cyan">
          Sessions
        </Text>

        {badges.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold dimColor>
              Open Sessions
            </Text>
            {badges.map((badge, idx) => {
              const isSelected = idx === clampedIndex;
              const isActive =
                badge.isActive || badge.sessionId === activeSessionId;
              const displayTitle = resolveSessionDisplayTitle({
                sessionId: badge.sessionId,
                title: badge.title,
                firstPrompt: badge.firstPrompt,
                overrideTitle: localMeta?.[badge.sessionId]?.title ?? badge.overrideTitle,
              });
              const isPendingRemove =
                pendingRemoveSessionId === badge.sessionId;
              const accentColor = resolveValidSessionColor(
                localMeta?.[badge.sessionId]?.color,
              );

              return (
                <Box key={badge.sessionId} flexDirection="column">
                  <Box flexDirection="row" gap={1}>
                    <Text color={isSelected ? "cyan" : undefined}>
                      {isSelected ? "›" : " "}
                    </Text>
                    <Text
                      bold={isSelected}
                      color={accentColor ?? (isSelected ? "cyan" : undefined)}
                      dimColor={displayTitle.isPlaceholder}
                    >
                      {displayTitle.text}
                    </Text>
                    <Text color={accentColor ?? BADGE_COLORS[badge.badge]}>
                      [{badge.badge}]
                    </Text>
                    {accentColor ? <Text color={accentColor}>●</Text> : null}
                    {isActive && <Text color="green">(active)</Text>}
                  </Box>
                  {isPendingRemove && (
                    <Box marginLeft={2}>
                      <Text color="yellow">
                        Turn cancelled. Ctrl+X again within 2s closes and removes the session; Esc keeps it
                      </Text>
                    </Box>
                  )}
                </Box>
              );
            })}
          </Box>
        )}

        <Box flexDirection="row" gap={1} marginTop={1}>
          <Text color={clampedIndex === newItemIndex ? "cyan" : undefined}>
            {clampedIndex === newItemIndex ? "›" : " "}
          </Text>
          <Text
            bold={clampedIndex === newItemIndex}
            color={clampedIndex === newItemIndex ? "green" : undefined}
          >
            + New Session
          </Text>
        </Box>

        {(visiblePastSessions.length > 0 || normalizedFilter.length > 0) && (
          <Box flexDirection="column" marginTop={1}>
            <Text bold dimColor>
              {normalizedFilter.length > 0
                ? `Resume Past Session (filter: "${normalizedFilter}")`
                : "Resume Past Session"}
            </Text>
            {visiblePastSessions.length === 0 ? (
              <Box marginLeft={2}>
                <Text dimColor>
                  {loadingPast
                    ? "Loading past sessions…"
                    : `No past sessions matching "${normalizedFilter}"`}
                </Text>
              </Box>
            ) : (
              visiblePastSessions.map((session, idx) => {
                const itemIndex = pastStartIndex + idx;
                const isSelected = itemIndex === clampedIndex;
                const displayTitle = resolveSessionDisplayTitle({
                  sessionId: session.sessionId,
                  title: session.title,
                  overrideTitle:
                    localMeta?.[session.sessionId]?.title ??
                    session.overrideTitle,
                });
                const accentColor = resolveValidSessionColor(
                  localMeta?.[session.sessionId]?.color,
                );

                return (
                  <Box key={session.sessionId} flexDirection="row" gap={1}>
                    <Text color={isSelected ? "cyan" : undefined}>
                      {isSelected ? "›" : " "}
                    </Text>
                    <Text
                      bold={isSelected}
                      color={accentColor ?? (isSelected ? "cyan" : undefined)}
                      dimColor={displayTitle.isPlaceholder}
                    >
                      {displayTitle.text}
                    </Text>
                    {accentColor ? <Text color={accentColor}>●</Text> : null}
                    <Text dimColor>{session.cwd}</Text>
                  </Box>
                );
              })
            )}
          </Box>
        )}
      </Box>

      <Box flexShrink={0} marginTop={1}>
        <Text dimColor wrap="truncate">
          ↑/↓ navigate · Enter select · Ctrl+X cancel/close · Esc back
        </Text>
      </Box>
    </Box>
  );
}
