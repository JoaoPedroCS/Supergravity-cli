import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionId } from "../../domain/ids.js";
import { writeClipboardText as defaultWriteClipboardText } from "../../input/clipboard.js";
import { historyReadKeys, type LocalHistoryStore, mergePromptHistory } from "../../store/local-history.js";
import type { SessionStore } from "../../store/session-store.js";
import type { PromptImage } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import { type ClipboardTextWriter, type CopyTarget, copyNotice } from "../copy-targets.js";
import type { PendingDraft, PromptInputHandle } from "../PromptInput.js";
import type { DraftSnapshot } from "../prompt-editing.js";
import { formatToolCallDocument, resolveViewTarget, type ToolViewTarget } from "../tool-call-view.js";

export type ScopedPendingDraft = Omit<PendingDraft, "id" | "sessionId"> & { sessionId: SessionId };

export interface UsePromptWiringOptions {
  store: SessionStore;
  activeSessionId: SessionId | null;
  activeSessionCwd: string | undefined;
  activeSessionPrompts: readonly string[] | undefined;
  launchFolder: string;
  workspaceRoot: string;
  localHistoryStore: LocalHistoryStore | undefined;
  writeClipboardText: ClipboardTextWriter | undefined;
  promptInputRef: React.RefObject<PromptInputHandle | null>;
  closeOverlay: () => void;
  showStatusNotice: (message: string) => void;
  setBannerError: (message: string | null) => void;
}

export interface PromptWiring {
  pendingDraft: PendingDraft | null;
  restoreDraft: (draft: ScopedPendingDraft) => void;
  restorePrompt: (sessionId: SessionId, text: string, images?: PromptImage[], snapshot?: DraftSnapshot) => void;
  clearPendingDraft: (id: number) => void;
  bumpHistoryRevision: () => void;
  historyEntries: readonly string[];
  handleCopyTarget: (target: CopyTarget) => void;
  handleCopySelection: (text: string) => void;
  handleCopyToolView: (target: ToolViewTarget) => void;
  handleQuoteToolView: (target: ToolViewTarget) => boolean;
}

export function usePromptWiring({
  store,
  activeSessionId,
  activeSessionCwd,
  activeSessionPrompts,
  launchFolder,
  workspaceRoot,
  localHistoryStore,
  writeClipboardText,
  promptInputRef,
  closeOverlay,
  showStatusNotice,
  setBannerError,
}: UsePromptWiringOptions): PromptWiring {
  const [pendingDrafts, setPendingDrafts] = useState<ReadonlyMap<SessionId, PendingDraft>>(() => new Map());
  const [historyRevision, setHistoryRevision] = useState(0);
  const bumpHistoryRevision = useCallback(() => setHistoryRevision((n) => n + 1), []);
  const nextDraftIdRef = useRef(0);

  useEffect(() => {
    const pruneClosed = () => {
      setPendingDrafts((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        for (const sessionId of prev.keys()) {
          if (!store.getSession(sessionId)) {
            changed = true;
            break;
          }
        }
        if (!changed) return prev;
        const next = new Map(prev);
        for (const sessionId of next.keys()) {
          if (!store.getSession(sessionId)) {
            next.delete(sessionId);
          }
        }
        return next;
      });
    };
    const unsubActive = store.subscribeActive(pruneClosed);
    const unsubBadges = store.subscribeBadges(pruneClosed);
    const unsubDrops = store.subscribeTranscriptDrops((sessionId) => {
      queueMicrotask(() => {
        if (!store.getSession(sessionId)) {
          setPendingDrafts((prev) => {
            if (!prev.has(sessionId)) return prev;
            const next = new Map(prev);
            next.delete(sessionId);
            return next;
          });
        }
      });
    });
    return () => {
      unsubActive();
      unsubBadges();
      unsubDrops();
    };
  }, [store]);

  const restoreDraft = useCallback(
    (draft: ScopedPendingDraft) => {
      if (!store.getSession(draft.sessionId)) {
        return;
      }
      nextDraftIdRef.current += 1;
      const entry: PendingDraft = { id: nextDraftIdRef.current, ...draft };
      setPendingDrafts((prev) => {
        const next = new Map(prev);
        next.set(draft.sessionId, entry);
        return next;
      });
    },
    [store],
  );

  const restorePrompt = useCallback(
    (sessionId: SessionId, text: string, images?: PromptImage[], snapshot?: DraftSnapshot) => {
      restoreDraft({
        sessionId,
        text,
        ...(images ? { images } : {}),
        ...(snapshot ? { snapshot } : {}),
      });
    },
    [restoreDraft],
  );

  const clearPendingDraft = useCallback((id: number) => {
    setPendingDrafts((prev) => {
      let target: SessionId | null = null;
      for (const [sessionId, draft] of prev) {
        if (draft.id === id) {
          target = sessionId;
          break;
        }
      }
      if (target === null) return prev;
      const next = new Map(prev);
      next.delete(target);
      return next;
    });
  }, []);

  const pendingDraft = activeSessionId !== null ? (pendingDrafts.get(activeSessionId) ?? null) : null;

  const historyEntriesRef = useRef<string[]>([]);
  const historyEntries = useMemo(() => {
    const persisted =
      historyRevision >= 0 && localHistoryStore
        ? localHistoryStore.list(historyReadKeys(activeSessionCwd || launchFolder, workspaceRoot))
        : [];
    const next = mergePromptHistory(persisted, activeSessionPrompts ?? []);
    const prev = historyEntriesRef.current;
    if (next.length !== prev.length || next.some((entry, i) => entry !== prev[i])) {
      historyEntriesRef.current = next;
    }
    return historyEntriesRef.current;
  }, [activeSessionCwd, activeSessionPrompts, localHistoryStore, workspaceRoot, launchFolder, historyRevision]);

  const copyTextWithNotice = useCallback(
    (text: string, notice: string) => {
      const write = writeClipboardText ?? defaultWriteClipboardText;
      void write(text)
        .then((osc52Only) => showStatusNotice(copyNotice(osc52Only, notice)))
        .catch((error) => setBannerError(errorMessage(error)));
    },
    [setBannerError, showStatusNotice, writeClipboardText],
  );

  const handleCopyTarget = useCallback(
    (target: CopyTarget) => {
      closeOverlay();
      copyTextWithNotice(target.text, "Copied to clipboard");
    },
    [closeOverlay, copyTextWithNotice],
  );

  const handleCopySelection = useCallback(
    (text: string) => {
      copyTextWithNotice(text, "Copied selection");
    },
    [copyTextWithNotice],
  );

  const handleCopyToolView = useCallback(
    (target: ToolViewTarget) => {
      const liveSession = store.getActiveSession();
      if (!liveSession || liveSession.sessionId !== target.sessionId) {
        setBannerError("Tool call is no longer available to copy");
        return;
      }
      const resolved = resolveViewTarget(liveSession, target);
      if (!resolved) {
        setBannerError("Tool call is no longer available to copy");
        return;
      }
      const text = formatToolCallDocument(resolved.toolCall, liveSession.cwd || launchFolder);
      copyTextWithNotice(text, "Copied tool output");
    },
    [store, launchFolder, copyTextWithNotice, setBannerError],
  );

  const handleQuoteToolView = useCallback(
    (target: ToolViewTarget): boolean => {
      const liveSession = store.getActiveSession();
      if (!liveSession || liveSession.sessionId !== target.sessionId) {
        return false;
      }
      const resolved = resolveViewTarget(liveSession, target);
      if (!resolved) {
        return false;
      }
      const activeCall = resolved.calls[resolved.index];
      if (resolved.toolCall.local || activeCall?.entry.local) {
        return false;
      }
      const text = formatToolCallDocument(resolved.toolCall, liveSession.cwd || launchFolder);
      const appended = promptInputRef.current?.appendQuotedPaste(text) ?? false;
      if (appended) {
        showStatusNotice("Appended tool output to prompt");
      }
      return appended;
    },
    [store, launchFolder, promptInputRef, showStatusNotice],
  );

  return {
    pendingDraft,
    restoreDraft,
    restorePrompt,
    clearPendingDraft,
    bumpHistoryRevision,
    historyEntries,
    handleCopyTarget,
    handleCopySelection,
    handleCopyToolView,
    handleQuoteToolView,
  };
}
