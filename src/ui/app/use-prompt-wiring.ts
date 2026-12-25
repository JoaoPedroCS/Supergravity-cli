import { useCallback, useMemo, useRef, useState } from "react";
import { writeClipboardText as defaultWriteClipboardText } from "../../input/clipboard.js";
import { historyReadKeys, type LocalHistoryStore, mergePromptHistory } from "../../store/local-history.js";
import type { PromptImage, SessionState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import { type ClipboardTextWriter, type CopyTarget, copyNotice } from "../copy-targets.js";
import type { PendingDraft } from "../PromptInput.js";

export interface UsePromptWiringOptions {
  activeSession: SessionState | null;
  launchFolder: string;
  workspaceRoot: string;
  localHistoryStore: LocalHistoryStore | undefined;
  writeClipboardText: ClipboardTextWriter | undefined;
  closeOverlay: () => void;
  showStatusNotice: (message: string) => void;
  setBannerError: (message: string | null) => void;
}

export interface PromptWiring {
  pendingDraft: PendingDraft | null;
  restoreDraft: (draft: Omit<PendingDraft, "id">) => void;
  restorePrompt: (text: string, images?: PromptImage[]) => void;
  clearPendingDraft: (id: number) => void;
  bumpHistoryRevision: () => void;
  historyEntries: readonly string[];
  handleCopyTarget: (target: CopyTarget) => void;
  handleCopySelection: (text: string) => void;
}

export function usePromptWiring({
  activeSession,
  launchFolder,
  workspaceRoot,
  localHistoryStore,
  writeClipboardText,
  closeOverlay,
  showStatusNotice,
  setBannerError,
}: UsePromptWiringOptions): PromptWiring {
  const [pendingDraft, setPendingDraft] = useState<PendingDraft | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const bumpHistoryRevision = useCallback(() => setHistoryRevision((n) => n + 1), []);
  const nextDraftIdRef = useRef(0);

  const restoreDraft = useCallback((draft: Omit<PendingDraft, "id">) => {
    nextDraftIdRef.current += 1;
    setPendingDraft({ id: nextDraftIdRef.current, ...draft });
  }, []);

  const restorePrompt = useCallback(
    (text: string, images?: PromptImage[]) => {
      restoreDraft(images ? { text, images } : { text });
    },
    [restoreDraft],
  );

  const clearPendingDraft = useCallback((id: number) => {
    setPendingDraft((prev) => (prev?.id === id ? null : prev));
  }, []);

  const activeSessionCwd = activeSession?.cwd;
  const activeSessionEntries = activeSession?.entries;
  const historyEntriesRef = useRef<{ revision: number; entries: string[] }>({ revision: -1, entries: [] });
  const historyEntries = useMemo(() => {
    const persisted = localHistoryStore?.list(historyReadKeys(activeSessionCwd || launchFolder, workspaceRoot)) ?? [];
    const sessionPrompts: string[] = [];
    if (activeSessionEntries) {
      for (const entry of activeSessionEntries) {
        if (entry.role === "user" && !entry.hidden) {
          sessionPrompts.push(entry.text);
        }
      }
    }
    const next = mergePromptHistory(persisted, sessionPrompts);
    const prev = historyEntriesRef.current.entries;
    // Streaming replaces `entries` on every chunk; keep the identity so the memoized prompt skips it.
    if (next.length !== prev.length || next.some((entry, i) => entry !== prev[i])) {
      historyEntriesRef.current = { revision: historyRevision, entries: next };
    } else {
      historyEntriesRef.current.revision = historyRevision;
    }
    return historyEntriesRef.current.entries;
  }, [activeSessionCwd, activeSessionEntries, localHistoryStore, workspaceRoot, launchFolder, historyRevision]);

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

  return {
    pendingDraft,
    restoreDraft,
    restorePrompt,
    clearPendingDraft,
    bumpHistoryRevision,
    historyEntries,
    handleCopyTarget,
    handleCopySelection,
  };
}
