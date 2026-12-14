import { useCallback, useEffect, useRef } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import type { RemoteControl } from "../../acp/remote-control.js";
import { parseAutoCompactOverride, type ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import {
  CHAT_DETAIL_CYCLE,
  type ChatDetail,
  type LocalConfig,
  type LocalConfigPatch,
} from "../../store/local-config.js";
import type { LocalHistoryStore } from "../../store/local-history.js";
import type { SessionStore } from "../../store/session-store.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import type { ContextUsage, PromptAttachments, SessionState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import type { NewSessionDefaults } from "../new-session.js";
import type { PendingDraft, PromptInputHandle } from "../PromptInput.js";
import {
  formatCompactFeedback,
  INIT_PROMPT,
  isAdvertisedCommand,
  parseSlashCommand,
  type ParsedSlashCommand,
} from "../slash-commands.js";
import type { Overlay } from "./overlay.js";
import type { ClipboardTextWriter } from "../copy-targets.js";
import { dispatchSlash, type SessionlessSlashContext } from "./slash-dispatch.js";
import { hasActiveBackgroundTasks } from "./use-background-task-notices.js";
import { usePromptQueue, type QueuedPrompt, type PromptQueues } from "./use-prompt-queue.js";

/**
 * Record a submitted prompt in the local history (trimmed copy; the sent text is unchanged).
 * Both composers use it: the main prompt and the Agents draft.
 */
export function recordPromptHistory(
  store: LocalHistoryStore | undefined,
  text: string,
  cwd: string,
  onRecorded?: () => void,
): void {
  const historyText = text.trim();
  if (historyText.length === 0 || !store) return;
  store.record(historyText, cwd);
  onRecorded?.();
}

export interface PromptSubmissionDeps {
  store: SessionStore;
  client: AcpClientLike;
  activeSessionRef: React.RefObject<SessionState | null>;
  localConfigRef: React.RefObject<LocalConfig>;
  newSessionDefaultsRef: React.RefObject<NewSessionDefaults>;
  workspaceRoot: string;
  /** The folder new sessions open in; also the fallback cwd of a session without one. */
  launchFolder: string;
  /** How the transcript shows tool rows now (`/view` picks a call it hides content of). */
  transcriptViewRef?: React.RefObject<{ columns: number; expanded: boolean }>;
  quotaManager?: QuotaManager | undefined;
  remoteControl?: RemoteControl | undefined;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  hasLocalConfigStore?: boolean;
  onAutoCompactApplied?: (next: ParsedAutoCompactOverride | null) => void;
  writeClipboardText?: ClipboardTextWriter | undefined;
  setOverlay: React.Dispatch<React.SetStateAction<Overlay | null>>;
  setBannerError: (message: string | null) => void;
  toggleQuota: (enabled: boolean) => void;
  updateConfig: (patch: LocalConfigPatch) => void;
  showStatusNotice: (message: string) => void;
  promptInputRef: React.RefObject<PromptInputHandle | null>;
  onRestoreDraft: (draft: Omit<PendingDraft, "id">) => void;
  onRemovePersistedSession?: (sessionId: string) => void;
  localHistoryStore?: LocalHistoryStore | undefined;
  onHistoryRecorded?: () => void;
}

export interface PromptSubmissionActions {
  queues: PromptQueues;
  isQueuePaused: (sessionId: string) => boolean;
  sendInitPrompt: () => void;
  restartBackend: () => void;
  handleSubmitPrompt: (text: string, attachments?: PromptAttachments) => void;
  handleForceSend: (text: string, attachments?: PromptAttachments) => void;
  handleSubmitEmpty: () => void;
  handleRecallQueued: () => boolean;
  handleCancelTurn: () => void;
  /** Cancel active background Builders while the Planner is idle; returns true when handled. */
  handleCancelBackgroundTasks: () => boolean;
  handleOpenHelp: () => void;
  runSessionlessSlash: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
}

/**
 * Prompt dispatch, slash command routing, `/compact` delta feedback, and per-session
 * queue wiring for `<App />`. Reads `activeSessionRef` so callbacks stay stable
 * across streaming updates.
 */
export function usePromptSubmission({
  store,
  client,
  activeSessionRef,
  localConfigRef,
  newSessionDefaultsRef,
  workspaceRoot,
  launchFolder,
  transcriptViewRef,
  quotaManager,
  remoteControl,
  launchAutoCompact,
  hasLocalConfigStore = false,
  onAutoCompactApplied,
  writeClipboardText,
  setOverlay,
  setBannerError,
  toggleQuota,
  updateConfig,
  showStatusNotice,
  promptInputRef,
  onRestoreDraft,
  onRemovePersistedSession,
  localHistoryStore,
  onHistoryRecorded,
}: PromptSubmissionDeps): PromptSubmissionActions {
  const mountedRef = useRef(true);
  const pendingCompactRef = useRef<Map<string, { before: ContextUsage | null }>>(new Map());
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sendInitPrompt = useCallback(() => {
    const session = activeSessionRef.current;
    if (!session) {
      return;
    }
    if (isSessionTurnRunning(session.status)) {
      setBannerError("Wait for the turn to finish before /init");
      return;
    }
    void client.sendPrompt(session.sessionId, INIT_PROMPT).catch((error) => {
      if (mountedRef.current) {
        setBannerError(`Failed to send /init: ${errorMessage(error)}`);
      }
    });
  }, [activeSessionRef, client, setBannerError]);

  const restartBackend = useCallback(() => {
    if (!client.restart) {
      setBannerError("Restart is unavailable");
      return;
    }
    const nextAutoCompact = hasLocalConfigStore
      ? parseAutoCompactOverride(localConfigRef.current.autoCompactOverride)
      : launchAutoCompact;
    setBannerError(null);
    showStatusNotice("Restarting agy acp…");
    void client
      .restart({ autoCompactOverride: nextAutoCompact })
      .then(() => {
        if (!mountedRef.current) return;
        onAutoCompactApplied?.(nextAutoCompact);
        showStatusNotice("Restarted agy acp");
        const activeId = activeSessionRef.current?.sessionId;
        if (activeId) {
          store.appendSystemMessage(activeId, "Restarted agy acp.");
        }
      })
      .catch((error) => {
        if (mountedRef.current) {
          setBannerError(`Failed to restart agy acp: ${errorMessage(error)}`);
        }
      });
  }, [
    activeSessionRef,
    client,
    hasLocalConfigStore,
    launchAutoCompact,
    localConfigRef,
    onAutoCompactApplied,
    setBannerError,
    showStatusNotice,
    store,
  ]);

  /** Sends one prompt verbatim; resolves false when it never reached agy. */
  const sendPromptNow = useCallback(
    (
      sessionId: string,
      text: string,
      attachments: PromptAttachments | undefined,
      restoreOnFail: boolean,
    ): Promise<boolean> => {
      const isCompact = (attachments?.images?.length ?? 0) === 0 && parseSlashCommand(text)?.name === "compact";
      const pendingCompactEntry = isCompact ? { before: store.getSession(sessionId)?.contextUsage ?? null } : null;
      if (pendingCompactEntry) {
        pendingCompactRef.current.set(sessionId, pendingCompactEntry);
      }
      const sending = attachments
        ? client.sendPrompt(sessionId, text, attachments)
        : client.sendPrompt(sessionId, text);
      return sending
        .then((): boolean => {
          if (
            !pendingCompactEntry ||
            !mountedRef.current ||
            pendingCompactRef.current.get(sessionId) !== pendingCompactEntry
          ) {
            return true;
          }
          pendingCompactRef.current.delete(sessionId);
          const latest = store.getSession(sessionId);
          if (latest && latest.status === "done") {
            store.appendSystemMessage(
              sessionId,
              formatCompactFeedback(pendingCompactEntry.before, latest.contextUsage, launchAutoCompact),
            );
          }
          return true;
        })
        .catch((error): boolean => {
          if (!mountedRef.current) return false;
          if (restoreOnFail) {
            onRestoreDraft({
              text: attachments?.displayText ?? text,
              ...(attachments?.images ? { images: attachments.images } : {}),
            });
            setBannerError(`Failed to send prompt: ${errorMessage(error)}`);
          } else {
            setBannerError(`Failed to send queued prompt: ${errorMessage(error)}`);
          }
          return false;
        })
        .finally(() => {
          if (pendingCompactEntry && pendingCompactRef.current.get(sessionId) === pendingCompactEntry) {
            pendingCompactRef.current.delete(sessionId);
          }
        });
    },
    [client, store, launchAutoCompact, onRestoreDraft, setBannerError],
  );

  const promptQueue = usePromptQueue({
    store,
    send: useCallback(
      (sessionId, prompt) => sendPromptNow(sessionId, prompt.text, prompt.attachments, false),
      [sendPromptNow],
    ),
    cancelTurn: useCallback(
      (sessionId) => {
        pendingCompactRef.current.delete(sessionId);
        return client.cancelTurn(sessionId).catch(() => {});
      },
      [client],
    ),
  });

  const buildSlashContext = useCallback(
    <S extends SessionState | null>(session: S): SessionlessSlashContext & { session: S } => ({
      session,
      store,
      client,
      ...(quotaManager ? { quotaManager } : {}),
      ...(remoteControl ? { remoteControl } : {}),
      workspaceRoot,
      launchFolder,
      openOverlay: setOverlay,
      setBannerError,
      setQuotaEnabled: toggleQuota,
      toggleChatDetail: (explicit?: ChatDetail) => {
        const next: ChatDetail =
          explicit ??
          CHAT_DETAIL_CYCLE[
            (CHAT_DETAIL_CYCLE.indexOf(localConfigRef.current.chatDetail) + 1) % CHAT_DETAIL_CYCLE.length
          ]!;
        updateConfig({ chatDetail: next });
        return next;
      },
      showStatusNotice,
      ...(writeClipboardText ? { writeClipboardText } : {}),
      newSessionDefaults: newSessionDefaultsRef.current,
      sendInitPrompt,
      restartBackend,
      ...(onRemovePersistedSession ? { onRemovePersistedSession } : {}),
      localConfig: localConfigRef.current,
      updateConfig,
      ...(transcriptViewRef ? { transcriptView: transcriptViewRef.current } : {}),
    }),
    [
      transcriptViewRef,
      store,
      client,
      quotaManager,
      remoteControl,
      workspaceRoot,
      launchFolder,
      setOverlay,
      setBannerError,
      toggleQuota,
      localConfigRef,
      updateConfig,
      showStatusNotice,
      writeClipboardText,
      newSessionDefaultsRef,
      sendInitPrompt,
      restartBackend,
      onRemovePersistedSession,
    ],
  );

  /** The last interrupt: the turn it cancelled and the queue head at the time. */
  const interruptRef = useRef<{ sessionId: string; turnId: string | null; head: QueuedPrompt | undefined } | null>(
    null,
  );

  const dispatchUserPrompt = useCallback(
    (text: string, attachments: PromptAttachments | undefined, force: boolean) => {
      const session = activeSessionRef.current;
      const sessionId = session?.sessionId ?? null;
      // A force-send right after an interrupt of this turn reuses that cancel instead of another.
      const interrupt = force ? interruptRef.current : null;
      if (force) interruptRef.current = null;
      const interrupted =
        interrupt !== null &&
        interrupt.sessionId === sessionId &&
        (session?.activeTurn?.id === interrupt.turnId || !isSessionTurnRunning(session?.status ?? "idle"));

      if (force && !text && !attachments?.images?.length) {
        if (sessionId) {
          setBannerError(null);
          if (!interrupted) promptQueue.forceSend(sessionId);
          // Only the head queued at the interrupt, never one that moved up after a natural end.
          else if (interrupt.head && promptQueue.peekHead(sessionId) === interrupt.head) {
            promptQueue.forceSend(sessionId, undefined, true);
          }
        }
        return;
      }

      const hasImages = (attachments?.images?.length ?? 0) > 0;
      // With images, classify by what the user saw (`[Image #1] /etc/hosts` is not a command).
      const slash = parseSlashCommand(hasImages ? (attachments?.displayText ?? text) : text);
      // agy 1.5.25 still runs an advertised command from a text block that follows an image
      // (`[Image #1] /compact`), so that is a slash command with an image too.
      const textSlash = hasImages ? parseSlashCommand(text) : null;
      const imageLedCommand =
        textSlash !== null && isAdvertisedCommand(textSlash.name, session?.availableCommands ?? []);
      if ((slash !== null && hasImages) || imageLedCommand) {
        setBannerError("Images can't be attached to slash commands.");
        return;
      }
      if (!sessionId || !session) {
        if (slash !== null) {
          setBannerError(null);
          const outcome = dispatchSlash(buildSlashContext(null), slash);
          if (outcome === "handled") {
            return;
          }
        }
        setBannerError("No active session");
        return;
      }
      setBannerError(null);

      if (slash !== null) {
        const outcome = dispatchSlash(buildSlashContext(session), slash);
        if (outcome === "handled") {
          return;
        }
        if (outcome === "unknown") {
          store.appendSystemMessage(sessionId, `Unknown command: /${slash.name}`);
          // Keep the text reachable with ↑ so a typo does not lose the prompt.
          if (text.trim().length > 1) {
            recordPromptHistory(localHistoryStore, text, session.cwd || launchFolder, onHistoryRecorded);
          }
          return;
        }
      }

      const prompt = {
        text,
        ...(attachments ? { attachments } : {}),
      };
      recordPromptHistory(localHistoryStore, text, session.cwd || launchFolder, onHistoryRecorded);
      if (force) {
        promptQueue.forceSend(sessionId, prompt, interrupted);
        return;
      }
      if (isSessionTurnRunning(session.status)) {
        // The first real prompt goes ahead of a hidden Planner keepalive instead of behind it.
        if (!session.activeTurn?.hidden || !promptQueue.sendFirst(sessionId, prompt)) {
          promptQueue.enqueue(sessionId, prompt);
        }
        return;
      }
      void sendPromptNow(sessionId, text, attachments, true);
    },
    [
      activeSessionRef,
      store,
      setOverlay,
      setBannerError,
      buildSlashContext,
      sendPromptNow,
      promptQueue.enqueue,
      promptQueue.sendFirst,
      promptQueue.peekHead,
      promptQueue.forceSend,
      localHistoryStore,
      onHistoryRecorded,
      launchFolder,
    ],
  );

  const handleSubmitPrompt = useCallback(
    (text: string, attachments?: PromptAttachments) => {
      dispatchUserPrompt(text, attachments, false);
    },
    [dispatchUserPrompt],
  );

  const handleForceSend = useCallback(
    (text: string, attachments?: PromptAttachments) => {
      dispatchUserPrompt(text, attachments, true);
    },
    [dispatchUserPrompt],
  );

  const handleSubmitEmpty = useCallback(() => {
    const sessionId = activeSessionRef.current?.sessionId;
    if (sessionId) promptQueue.resume(sessionId);
  }, [activeSessionRef, promptQueue.resume]);

  const handleRecallQueued = useCallback((): boolean => {
    const sessionId = activeSessionRef.current?.sessionId;
    if (!sessionId) return false;
    const last = promptQueue.popLast(sessionId);
    if (!last) return false;
    const restored = promptInputRef.current?.restore({
      text: last.attachments?.displayText ?? last.text,
      ...(last.attachments?.images ? { images: last.attachments.images } : {}),
    });
    if (!restored) promptQueue.enqueue(sessionId, last);
    return true;
  }, [activeSessionRef, promptInputRef, promptQueue.popLast, promptQueue.enqueue]);

  const handleCancelTurn = useCallback(() => {
    const session = activeSessionRef.current;
    const sessionId = session?.sessionId;
    if (!sessionId) {
      return;
    }
    interruptRef.current = { sessionId, turnId: session.activeTurn?.id ?? null, head: promptQueue.peekHead(sessionId) };
    promptQueue.clearPendingForceSend(sessionId);
    pendingCompactRef.current.delete(sessionId);
    setBannerError(null);
    showStatusNotice("Interrupting…");
    void client.cancelTurn(sessionId).catch(() => {});
    // A hidden keepalive's `cancelTurn` intentionally preserves Builders during prompt preemption;
    // an explicit user Esc/Ctrl+X during a hidden refresh still cancels active background Builders.
    if (session.activeTurn?.hidden && hasActiveBackgroundTasks(session)) {
      void client.orchestrator?.cancelChildrenOf(sessionId).catch(() => {});
    }
  }, [
    activeSessionRef,
    client,
    promptQueue.clearPendingForceSend,
    promptQueue.peekHead,
    setBannerError,
    showStatusNotice,
  ]);

  const handleCancelBackgroundTasks = useCallback((): boolean => {
    const session = activeSessionRef.current;
    if (!session || isSessionTurnRunning(session.status) || !hasActiveBackgroundTasks(session)) {
      return false;
    }
    setBannerError(null);
    showStatusNotice("Cancelling background builders…");
    void client.orchestrator?.cancelChildrenOf(session.sessionId).catch(() => {});
    return true;
  }, [activeSessionRef, client, setBannerError, showStatusNotice]);

  const handleOpenHelp = useCallback(() => {
    const slash: ParsedSlashCommand = { name: "help", args: "", raw: "/help" };
    setBannerError(null);
    const session = activeSessionRef.current;
    dispatchSlash(buildSlashContext(session), slash);
  }, [activeSessionRef, setBannerError, buildSlashContext]);

  const runSessionlessSlash = useCallback(
    (slash: ParsedSlashCommand) => {
      const outcome = dispatchSlash(buildSlashContext(null), slash);
      return outcome === "forward" ? "unknown" : outcome;
    },
    [buildSlashContext],
  );

  return {
    queues: promptQueue.queues,
    isQueuePaused: promptQueue.isPaused,
    sendInitPrompt,
    restartBackend,
    handleSubmitPrompt,
    handleForceSend,
    handleSubmitEmpty,
    handleRecallQueued,
    handleCancelTurn,
    handleCancelBackgroundTasks,
    handleOpenHelp,
    runSessionlessSlash,
  };
}
