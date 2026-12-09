import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInput } from "ink";
import type { BadgeSummary } from "../../types/acp.js";
import {
  groupAgentBadges,
  type AgentGroupKey,
} from "../AgentsSessionList.js";
import type { SessionPreviewInfo } from "../AgentsHeader.js";

const NEW_KEY = "new";
const REMOVE_CONFIRM_MS = 2000;

export interface AgentsSelectionDeps {
  badges: BadgeSummary[];
  initialSelectedKey?: string;
  sessionPreviews?: Readonly<Record<string, SessionPreviewInfo>>;
  fallbackDefaultPreview: SessionPreviewInfo;
  onSelectedKeyChange?: (key: string) => void;
  onHoveredPreviewChange?: (preview: SessionPreviewInfo) => void;
  onCancelSession: (sessionId: string) => void;
  onCloseSession: (sessionId: string) => void;
}

export function useAgentsSelection({
  badges,
  initialSelectedKey,
  sessionPreviews,
  fallbackDefaultPreview,
  onSelectedKeyChange,
  onHoveredPreviewChange,
  onCancelSession,
  onCloseSession,
}: AgentsSelectionDeps): {
  groups: Array<{ key: AgentGroupKey; badges: BadgeSummary[] }>;
  resolvedKey: string;
  pendingRemoveSessionId: string | null;
  hoveredPreview: SessionPreviewInfo;
  clearConfirm: () => void;
  handleDraftEscape: () => boolean;
} {
  const groups = useMemo(() => groupAgentBadges(badges), [badges]);
  const itemKeys = useMemo(
    () => [
      ...groups.flatMap((group) => group.badges.map((badge) => badge.sessionId)),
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
  const [lastIndex, setLastIndex] = useState(0);
  const lastHoveredPreviewRef = useRef<SessionPreviewInfo | null>(null);
  const [userMoved, setUserMoved] = useState(false);
  const [mountedEmpty, setMountedEmpty] = useState(
    groups.length === 0 && initialSelectedKey === undefined,
  );
  const shouldAdvanceToFirstSession =
    mountedEmpty &&
    groups.length > 0 &&
    selectedKey === NEW_KEY &&
    !userMoved;
  const foundIndex = itemKeys.indexOf(selectedKey);
  const selectedIndex = shouldAdvanceToFirstSession
    ? 0
    : foundIndex >= 0
      ? foundIndex
      : Math.min(lastIndex, itemKeys.length - 1);
  const resolvedKey = itemKeys[selectedIndex] ?? NEW_KEY;

  useEffect(() => {
    if (lastIndex !== selectedIndex) {
      setLastIndex(selectedIndex);
    }
    if (groups.length > 0 && mountedEmpty) {
      setMountedEmpty(false);
    }
    if (selectedKey !== resolvedKey) {
      setSelectedKey(resolvedKey);
    }
  }, [selectedKey, resolvedKey, selectedIndex, groups.length, lastIndex, mountedEmpty]);

  useEffect(() => {
    onSelectedKeyChange?.(resolvedKey);
  }, [resolvedKey, onSelectedKeyChange]);

  const hoveredPreview = useMemo<SessionPreviewInfo>(
    () =>
      resolvedKey === NEW_KEY
        ? fallbackDefaultPreview
        : (sessionPreviews?.[resolvedKey] ?? fallbackDefaultPreview),
    [resolvedKey, sessionPreviews, fallbackDefaultPreview],
  );
  useEffect(() => {
    if (lastHoveredPreviewRef.current === hoveredPreview) {
      return;
    }
    lastHoveredPreviewRef.current = hoveredPreview;
    onHoveredPreviewChange?.(hoveredPreview);
  }, [hoveredPreview, onHoveredPreviewChange]);

  const clearConfirm = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setPendingRemoveSessionId(null);
  }, []);

  const handleDraftEscape = useCallback(() => {
    if (pendingRemoveSessionId !== null) {
      clearConfirm();
      return true;
    }
    return false;
  }, [clearConfirm, pendingRemoveSessionId]);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    };
  }, []);

  useInput((input, key) => {
    if (key.upArrow || key.downArrow) {
      clearConfirm();
      setUserMoved(true);
      const delta = key.upArrow ? -1 : 1;
      const next = (selectedIndex + delta + itemKeys.length) % itemKeys.length;
      const nextKey = itemKeys[next] ?? NEW_KEY;
      setSelectedKey(nextKey);
      setLastIndex(next);
      const nextPreview =
        nextKey === NEW_KEY
          ? fallbackDefaultPreview
          : (sessionPreviews?.[nextKey] ?? fallbackDefaultPreview);
      lastHoveredPreviewRef.current = nextPreview;
      onHoveredPreviewChange?.(nextPreview);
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
    }
  });

  return {
    groups,
    resolvedKey,
    pendingRemoveSessionId,
    hoveredPreview,
    clearConfirm,
    handleDraftEscape,
  };
}
