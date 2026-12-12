import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useInput } from "ink";
import type { SessionLocalMetaMap } from "../../store/local-session-meta.js";
import type { BadgeSummary } from "../../types/acp.js";
import { isSessionBusy } from "../../store/session-transitions.js";
import {
  groupAgentBadges,
  type AgentGroupKey,
} from "../AgentsSessionList.js";
import type { SessionPreviewInfo } from "../AgentsHeader.js";

const NEW_KEY = "new";
const REMOVE_CONFIRM_MS = 2000;

export interface AgentsSelectionDeps {
  badges: BadgeSummary[];
  localMeta?: SessionLocalMetaMap;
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
  localMeta,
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
  /** Whether the pending session had a running turn when the first Ctrl+X cancelled it. */
  pendingRemoveWasBusy: boolean;
  hoveredPreview: SessionPreviewInfo;
  getSelectedKey: () => string;
  clearConfirm: () => void;
  handleDraftEscape: () => boolean;
  /** ↑/↓ from the draft: only an empty draft moves the selection, so the draft decides. */
  moveSelection: (delta: -1 | 1) => void;
} {
  const groups = useMemo(() => groupAgentBadges(badges, localMeta), [badges, localMeta]);
  const itemKeys = useMemo(
    () => [
      ...groups.flatMap((group) => group.badges.map((badge) => badge.sessionId)),
      NEW_KEY,
    ],
    [groups],
  );
  const [selection, setSelection] = useState(() => ({
    key: initialSelectedKey ?? itemKeys[0] ?? NEW_KEY,
    lastIndex: 0,
    userMoved: false,
    mountedEmpty: groups.length === 0 && initialSelectedKey === undefined,
  }));
  const [pendingRemoveSessionId, setPendingRemoveSessionId] = useState<
    string | null
  >(null);
  const [pendingRemoveWasBusy, setPendingRemoveWasBusy] = useState(false);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHoveredPreviewRef = useRef<SessionPreviewInfo | null>(null);
  const shouldAdvanceToFirstSession =
    selection.mountedEmpty &&
    groups.length > 0 &&
    selection.key === NEW_KEY &&
    !selection.userMoved;
  const foundIndex = itemKeys.indexOf(selection.key);
  const selectedIndex = shouldAdvanceToFirstSession
    ? 0
    : foundIndex >= 0
      ? foundIndex
      : Math.min(selection.lastIndex, itemKeys.length - 1);
  const resolvedKey = itemKeys[selectedIndex] ?? NEW_KEY;
  // Ink delivers every key of one stdin chunk before re-rendering, so key
  // handlers read and advance the selection through this ref.
  const selectedIndexRef = useRef(selectedIndex);
  useLayoutEffect(() => {
    selectedIndexRef.current = selectedIndex;
  }, [selectedIndex]);
  const getSelectedKey = useCallback(
    () => itemKeys[selectedIndexRef.current] ?? NEW_KEY,
    [itemKeys],
  );

  useEffect(() => {
    const nextMountedEmpty = groups.length > 0 ? false : selection.mountedEmpty;
    if (
      selection.key !== resolvedKey ||
      selection.lastIndex !== selectedIndex ||
      selection.mountedEmpty !== nextMountedEmpty
    ) {
      setSelection((prev) => ({
        ...prev,
        key: resolvedKey,
        lastIndex: selectedIndex,
        mountedEmpty: nextMountedEmpty,
      }));
    }
  }, [selection.key, selection.lastIndex, selection.mountedEmpty, resolvedKey, selectedIndex, groups.length]);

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

  const moveSelection = (delta: -1 | 1): void => {
    clearConfirm();
    const next =
      (selectedIndexRef.current + delta + itemKeys.length) % itemKeys.length;
    selectedIndexRef.current = next;
    const nextKey = itemKeys[next] ?? NEW_KEY;
    setSelection({
      key: nextKey,
      lastIndex: next,
      userMoved: true,
      mountedEmpty: false,
    });
    const nextPreview =
      nextKey === NEW_KEY
        ? fallbackDefaultPreview
        : (sessionPreviews?.[nextKey] ?? fallbackDefaultPreview);
    lastHoveredPreviewRef.current = nextPreview;
    onHoveredPreviewChange?.(nextPreview);
  };

  useInput((input, key) => {
    if (input === "x" && key.ctrl) {
      const targetId = getSelectedKey();
      if (targetId === NEW_KEY) {
        return;
      }
      if (pendingRemoveSessionId === targetId) {
        clearConfirm();
        onCloseSession(targetId);
        return;
      }

      clearConfirm();
      const target = badges.find((badge) => badge.sessionId === targetId);
      setPendingRemoveWasBusy(target ? isSessionBusy(target.status) : false);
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
    pendingRemoveWasBusy,
    hoveredPreview,
    getSelectedKey,
    clearConfirm,
    handleDraftEscape,
    moveSelection,
  };
}
