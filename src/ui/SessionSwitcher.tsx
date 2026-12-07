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
import { SessionLabel } from "./SessionLabel.js";

export interface SessionSwitcherProps {
  badges: BadgeSummary[];
  activeSessionId: string | null;
  /** Optional local per-session metadata overrides (`sessions.json`). */
  localMeta?: SessionLocalMetaMap;
  /** Mascot mood/animation state (defaults to `"idle"`). */
  mascotState?: MascotState;
  /** Optional terminal columns override (defaults to `useWindowSize().columns`). */
  columns?: number;
  /** Optional terminal rows override (defaults to `useWindowSize().rows`). */
  rows?: number;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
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
}: {
  columns: number;
  rows: number;
  badgeCount: number;
}): HomeMascotVariant {
  if (columns < MASCOT_MIN_COLUMNS) {
    return "none";
  }

  const openRows = badgeCount > 0 ? 2 + badgeCount : 0;
  const newRows = 2;
  const actualListRows = 1 + openRows + newRows;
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
  | { kind: "new" };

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
 * placement, live status badges, New Session action,  * pinned key hints footer, and Ctrl+X two-step teardown
 * (1st press cancels the turn, 2nd press within 2s closes and removes the session).
 */
export function SessionSwitcher({
  badges,
  activeSessionId,
  localMeta,
  mascotState = "idle",
  columns,
  rows,
  onSelectSession,
  onNewSession,
  onCancelSession,
  onCloseSession,
  onClose,
}: SessionSwitcherProps): React.JSX.Element {
  const windowSize = useWindowSize();
  const effectiveColumns = columns ?? windowSize.columns;
  const effectiveRows = rows ?? windowSize.rows;
  const mascotVariant = selectHomeMascotVariant({
    columns: effectiveColumns,
    rows: effectiveRows,
    badgeCount: badges.length,
  });
  const items = useMemo<SwitcherItem[]>(() => {
    const list: SwitcherItem[] = badges.map((badge) => ({
      kind: "open",
      badge,
    }));
    list.push({ kind: "new" });
    return list;
  }, [badges]);

  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [pendingRemoveSessionId, setPendingRemoveSessionId] = useState<
    string | null
  >(null);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      clearConfirm();
      setSelectedIndex((prev) => (prev - 1 + items.length) % items.length);
      return;
    }

    if (key.downArrow) {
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
      } else {
        onNewSession();
      }
    }
  });

  const newItemIndex = badges.length;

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
                    <SessionLabel
                      text={displayTitle.text}
                      color={accentColor}
                      isPlaceholder={displayTitle.isPlaceholder}
                      selected={isSelected}
                    />
                    <Text color={BADGE_COLORS[badge.badge]}>
                      [{badge.badge}]
                    </Text>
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
      </Box>

      <Box flexShrink={0} marginTop={1}>
        <Text dimColor wrap="truncate">
          ↑/↓ navigate · Enter select · Ctrl+X cancel/close · Esc back
        </Text>
      </Box>
    </Box>
  );
}
