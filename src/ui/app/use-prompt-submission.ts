import { useCallback, useEffect, useRef } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import type { RemoteControl } from "../../acp/remote-control.js";
import type { DoctorReport } from "../../engine/doctor.js";
import type { AbsolutePath, SessionId, WorkspaceRoot } from "../../domain/ids.js";
import { type ParsedAutoCompactOverride, parseAutoCompactOverride } from "../../store/auto-compact.js";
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
import type { ClipboardTextWriter } from "../copy-targets.js";
import type { NewSessionDefaults } from "../new-session.js";
import type { PromptInputHandle, PromptSubmission } from "../PromptInput.js";
import {
  expandPastes,
  hasLeadingQuotedSlash,
  unfoldLeadingQuotedPaste,
  type DraftSnapshot,
} from "../prompt-editing.js";
import type { ScopedPendingDraft } from "./use-prompt-wiring.js";
import {
  formatCompactFeedback,
  INIT_PROMPT,
  isAdvertisedCommand,
  isLocalSlashCommand,
  isValidSlashCommandName,
  LOCAL_SLASH_COMMANDS,
  type HelpItem,
  type ParsedSlashCommand,
  parseSlashCommand,
} from "../slash-commands.js";
import type { Overlay } from "./overlay.js";
import type { TranscriptViewState } from "./use-prompt-controller.js";
import { dispatchSlash, isSessionlessSlashCommand, type SessionlessSlashContext } from "./slash-dispatch.js";
import { hasActiveBackgroundTasks } from "./use-background-task-notices.js";
import { type PromptQueues, type QueuedPrompt, usePromptQueue } from "./use-prompt-queue.js";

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
  localConfigRef: React.RefObject<LocalConfig>;
  newSessionDefaultsRef: React.RefObject<NewSessionDefaults>;
  workspaceRoot: WorkspaceRoot;
  launchFolder: AbsolutePath;
  transcriptViewRef?: React.RefObject<TranscriptViewState>;
  quotaManager?: QuotaManager | undefined;
  remoteControl?: RemoteControl | undefined;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  hasLocalConfigStore?: boolean;
  onAutoCompactApplied?: (next: ParsedAutoCompactOverride | null) => void;
  writeClipboardText?: ClipboardTextWriter | undefined;
  openScrollback?: ((text: string) => void) | undefined;
  runDoctor?: (() => Promise<DoctorReport>) | undefined;
  readOverlayKind?: (() => Overlay["kind"] | null) | undefined;
  setOverlay: React.Dispatch<React.SetStateAction<Overlay | null>>;
  setBannerError: (message: string | null) => void;
  toggleQuota: (enabled: boolean) => void;
  updateConfig: (patch: LocalConfigPatch) => void;
  showStatusNotice: (message: string) => void;
  promptInputRef: React.RefObject<PromptInputHandle | null>;
  onRestoreDraft: (draft: ScopedPendingDraft) => void;
  onFocusQueue?: () => boolean;
  onBlurQueue?: () => void;
  onRemovePersistedSession?: (sessionId: SessionId) => void;
  localHistoryStore?: LocalHistoryStore | undefined;
  onHistoryRecorded?: () => void;
}

export interface PromptSubmissionActions {
  queues: PromptQueues;
  readQueue: (sessionId: SessionId) => readonly QueuedPrompt[];
  isQueuePaused: (sessionId: SessionId) => boolean;
  sendInitPrompt: () => void;
  restartBackend: () => void;
  handleSubmitPrompt: (text: string, attachments?: PromptAttachments) => void;
  handleForceSend: (text: string, attachments?: PromptAttachments) => void;
  handleSubmitDraft: (submission: PromptSubmission) => void;
  handleSubmitEmpty: () => void;
  handleRecallQueued: () => boolean;
  handleFocusQueue: () => boolean;
  handleQueueEdit: (index: number, item: QueuedPrompt) => void;
  handleQueueRemove: (index: number, item: QueuedPrompt) => void;
  handleQueueMove: (from: number, to: number, item: QueuedPrompt) => void;
  handleQueueTogglePause: () => void;
  handleQueueForceSend: (index: number, item: QueuedPrompt) => void;
  handleQueueClear: () => void;
  handleCancelTurn: (targetSessionId?: SessionId) => void;
  handleCancelBackgroundTasks: (targetSessionId?: SessionId) => boolean;
  handleOpenHelp: () => void;
  handleRunPaletteCommand: (item: HelpItem) => void;
  runSessionlessSlash: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
}

export function usePromptSubmission({
  store,
  client,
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
  openScrollback,
  runDoctor,
  readOverlayKind,
  setOverlay,
  setBannerError,
  toggleQuota,
  updateConfig,
  showStatusNotice,
  promptInputRef,
  onRestoreDraft,
  onFocusQueue,
  onBlurQueue,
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
    const session = store.getActiveSession();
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
  }, [store, client, setBannerError]);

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
        const activeId = store.getActiveSession()?.sessionId;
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
    client,
    hasLocalConfigStore,
    launchAutoCompact,
    localConfigRef,
    onAutoCompactApplied,
    setBannerError,
    showStatusNotice,
    store,
  ]);

  const sendPromptNow = useCallback(
    (
      sessionId: SessionId,
      text: string,
      attachments: PromptAttachments | undefined,
      restoreOnFail: boolean,
      snapshot?: DraftSnapshot,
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
          if (!mountedRef.current || !store.getSession(sessionId)) return false;
          if (restoreOnFail) {
            onRestoreDraft({
              sessionId,
              text: attachments?.displayText ?? text,
              ...(attachments?.images ? { images: attachments.images } : {}),
              ...(snapshot ? { snapshot } : {}),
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

  const validateQueuedPrompt = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt): boolean => {
      const session = store.getSession(sessionId);
      if (!session) {
        return false;
      }
      const hasImages = (prompt.attachments?.images?.length ?? 0) > 0;
      const slash = parseSlashCommand(hasImages ? (prompt.attachments?.displayText ?? prompt.text) : prompt.text);
      const textSlash = hasImages ? parseSlashCommand(prompt.text) : null;
      const imageLedCommand = textSlash !== null && isAdvertisedCommand(textSlash.name, session.availableCommands);
      if ((slash !== null && hasImages) || imageLedCommand) {
        setBannerError("Images can't be attached to slash commands.");
        return false;
      }
      if (slash !== null && hasLeadingQuotedSlash(prompt.snapshot)) {
        setBannerError(`Quoted text starts with /${slash.name} — recall to review before running`);
        return false;
      }
      if (slash !== null && !isAdvertisedCommand(slash.name, session.availableCommands)) {
        setBannerError(`Command /${slash.name} is no longer available in this session`);
        return false;
      }
      return true;
    },
    [store, setBannerError],
  );

  const sendQueuedPrompt = useCallback(
    (sessionId: SessionId, prompt: QueuedPrompt): Promise<boolean> => {
      if (!validateQueuedPrompt(sessionId, prompt)) {
        return Promise.resolve(false);
      }
      return sendPromptNow(sessionId, prompt.text, prompt.attachments, false);
    },
    [validateQueuedPrompt, sendPromptNow],
  );

  const promptQueue = usePromptQueue({
    store,
    send: sendQueuedPrompt,
    validate: validateQueuedPrompt,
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
      isMounted: () => mountedRef.current,
      appendText: (text) => promptInputRef.current?.appendText?.(text) ?? false,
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
      ...(openScrollback ? { openScrollback } : {}),
      ...(runDoctor ? { runDoctor } : {}),
      ...(readOverlayKind ? { readOverlayKind } : {}),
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
      promptInputRef,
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
      openScrollback,
      runDoctor,
      readOverlayKind,
      newSessionDefaultsRef,
      sendInitPrompt,
      restartBackend,
      onRemovePersistedSession,
    ],
  );

  const interruptRef = useRef<{ sessionId: string; turnId: string | null; head: QueuedPrompt | undefined } | null>(
    null,
  );

  const dispatchUserPrompt = useCallback(
    (text: string, attachments: PromptAttachments | undefined, force: boolean, snapshot?: DraftSnapshot) => {
      const session = store.getActiveSession();
      const sessionId = session?.sessionId ?? null;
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
          else if (interrupt.head && promptQueue.peekHead(sessionId) === interrupt.head) {
            promptQueue.forceSend(sessionId, undefined, true);
          }
        }
        return;
      }

      const hasImages = (attachments?.images?.length ?? 0) > 0;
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
      if (slash !== null && snapshot && hasLeadingQuotedSlash(snapshot)) {
        const expanded = unfoldLeadingQuotedPaste(snapshot);
        if (expanded) {
          const restoredText = expandPastes(expanded.value, expanded.pastes);
          const restored = promptInputRef.current?.restore({
            text: restoredText,
            ...(attachments?.images ? { images: attachments.images } : {}),
            snapshot: expanded,
          });
          if (!restored && sessionId) {
            onRestoreDraft({
              sessionId,
              text: restoredText,
              ...(attachments?.images ? { images: attachments.images } : {}),
              snapshot: expanded,
            });
          }
        }
        setBannerError(`Quoted text starts with /${slash.name} — review the expanded command and press Enter again`);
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
          if (text.trim().length > 1) {
            recordPromptHistory(localHistoryStore, text, session.cwd || launchFolder, onHistoryRecorded);
          }
          return;
        }
      }

      const prompt: QueuedPrompt = {
        text,
        ...(attachments ? { attachments } : {}),
        ...(snapshot ? { snapshot } : {}),
      };
      recordPromptHistory(localHistoryStore, text, session.cwd || launchFolder, onHistoryRecorded);
      if (force) {
        promptQueue.forceSend(sessionId, prompt, interrupted);
        return;
      }
      if (isSessionTurnRunning(session.status)) {
        if (!session.activeTurn?.hidden || !promptQueue.sendFirst(sessionId, prompt)) {
          promptQueue.enqueue(sessionId, prompt);
        }
        return;
      }
      void sendPromptNow(sessionId, text, attachments, true, snapshot);
    },
    [
      store,
      setBannerError,
      promptInputRef,
      onRestoreDraft,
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

  const handleSubmitDraft = useCallback(
    (submission: PromptSubmission) => {
      dispatchUserPrompt(submission.text, submission.attachments, submission.force, submission.snapshot);
    },
    [dispatchUserPrompt],
  );

  const handleSubmitEmpty = useCallback(() => {
    const sessionId = store.getActiveSession()?.sessionId;
    if (sessionId) promptQueue.resume(sessionId);
  }, [store, promptQueue.resume]);

  const handleRecallQueued = useCallback((): boolean => {
    const sessionId = store.getActiveSession()?.sessionId;
    if (!sessionId) return false;
    const items = promptQueue.readQueue(sessionId);
    if (items.length === 0) return false;
    if (items.length > 1) {
      return onFocusQueue?.() ?? false;
    }
    const only = items[0]!;
    const restored = promptInputRef.current?.restore({
      text: only.attachments?.displayText ?? only.text,
      ...(only.attachments?.images ? { images: only.attachments.images } : {}),
      ...(only.snapshot ? { snapshot: only.snapshot } : {}),
    });
    if (!restored) return false;
    promptQueue.removeAt(sessionId, 0, only);
    return true;
  }, [store, promptInputRef, promptQueue.readQueue, promptQueue.removeAt, onFocusQueue]);

  const handleFocusQueue = useCallback((): boolean => {
    const sessionId = store.getActiveSession()?.sessionId;
    if (!sessionId || promptQueue.readQueue(sessionId).length === 0) return false;
    return onFocusQueue?.() ?? false;
  }, [store, promptQueue.readQueue, onFocusQueue]);

  const handleQueueEdit = useCallback(
    (index: number, item: QueuedPrompt) => {
      const sessionId = store.getActiveSession()?.sessionId;
      if (!sessionId) {
        onBlurQueue?.();
        return;
      }
      const live = promptQueue.readQueue(sessionId);
      const liveIdx =
        live.indexOf(item) !== -1
          ? live.indexOf(item)
          : live.findIndex((q) => item.id !== undefined && q.id === item.id);
      if (liveIdx === -1) {
        if (live.length === 0) onBlurQueue?.();
        return;
      }
      const liveItem = live[liveIdx]!;
      const restored = promptInputRef.current?.restore({
        text: liveItem.attachments?.displayText ?? liveItem.text,
        ...(liveItem.attachments?.images ? { images: liveItem.attachments.images } : {}),
        ...(liveItem.snapshot ? { snapshot: liveItem.snapshot } : {}),
      });
      if (!restored) {
        onBlurQueue?.();
        return;
      }
      promptQueue.removeAt(sessionId, liveIdx, liveItem);
      onBlurQueue?.();
    },
    [store, promptInputRef, promptQueue.readQueue, promptQueue.removeAt, onBlurQueue],
  );

  const handleQueueRemove = useCallback(
    (index: number, item: QueuedPrompt) => {
      const sessionId = store.getActiveSession()?.sessionId;
      if (!sessionId) return;
      promptQueue.removeAt(sessionId, index, item);
      if (promptQueue.readQueue(sessionId).length === 0) {
        onBlurQueue?.();
      }
    },
    [store, promptQueue.removeAt, promptQueue.readQueue, onBlurQueue],
  );

  const handleQueueMove = useCallback(
    (from: number, to: number, item: QueuedPrompt) => {
      const sessionId = store.getActiveSession()?.sessionId;
      if (!sessionId) return;
      promptQueue.move(sessionId, from, to, item);
    },
    [store, promptQueue.move],
  );

  const handleQueueTogglePause = useCallback(() => {
    const sessionId = store.getActiveSession()?.sessionId;
    if (!sessionId) return;
    const paused = promptQueue.isPaused(sessionId);
    promptQueue.setPaused(sessionId, !paused);
    if (promptQueue.readQueue(sessionId).length === 0) {
      onBlurQueue?.();
    }
  }, [store, promptQueue.isPaused, promptQueue.setPaused, promptQueue.readQueue, onBlurQueue]);

  const handleQueueForceSend = useCallback(
    (index: number, item: QueuedPrompt) => {
      const sessionId = store.getActiveSession()?.sessionId;
      if (!sessionId) {
        onBlurQueue?.();
        return;
      }
      setBannerError(null);
      promptQueue.forceSendAt(sessionId, index, item);
      onBlurQueue?.();
    },
    [store, setBannerError, promptQueue.forceSendAt, onBlurQueue],
  );

  const handleQueueClear = useCallback(() => {
    const sessionId = store.getActiveSession()?.sessionId;
    if (!sessionId) {
      onBlurQueue?.();
      return;
    }
    promptQueue.clear(sessionId);
    onBlurQueue?.();
  }, [store, promptQueue.clear, onBlurQueue]);

  const handleCancelTurn = useCallback(
    (targetSessionId?: SessionId) => {
      const session =
        targetSessionId !== undefined ? (store.getSession(targetSessionId) ?? null) : store.getActiveSession();
      if (!session || !isSessionTurnRunning(session.status)) {
        return;
      }
      const sessionId = session.sessionId;
      interruptRef.current = {
        sessionId,
        turnId: session.activeTurn?.id ?? null,
        head: promptQueue.peekHead(sessionId),
      };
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
    },
    [client, promptQueue.clearPendingForceSend, promptQueue.peekHead, setBannerError, showStatusNotice, store],
  );

  const handleCancelBackgroundTasks = useCallback(
    (targetSessionId?: SessionId): boolean => {
      const session =
        targetSessionId !== undefined ? (store.getSession(targetSessionId) ?? null) : store.getActiveSession();
      if (!session || isSessionTurnRunning(session.status) || !hasActiveBackgroundTasks(session)) {
        return false;
      }
      setBannerError(null);
      showStatusNotice("Cancelling background builders…");
      void client.orchestrator?.cancelChildrenOf(session.sessionId).catch(() => {});
      return true;
    },
    [client, setBannerError, showStatusNotice, store],
  );

  const handleOpenHelp = useCallback(() => {
    const slash: ParsedSlashCommand = { name: "help", args: "", raw: "/help" };
    setBannerError(null);
    const session = store.getActiveSession();
    dispatchSlash(buildSlashContext(session), slash);
  }, [store, setBannerError, buildSlashContext]);

  const handleRunPaletteCommand = useCallback(
    (item: HelpItem) => {
      if (!item.command) return;
      if (readOverlayKind && readOverlayKind() !== "help") return;
      setOverlay(null);
      const cmdName = item.command.name;
      const session = store.getActiveSession();
      const localEntry = LOCAL_SLASH_COMMANDS.find((cmd) => cmd.name.toLowerCase() === cmdName.toLowerCase());
      const canonicalLocalName = localEntry?.aliasOf ?? localEntry?.name;
      const localDef = canonicalLocalName
        ? LOCAL_SLASH_COMMANDS.find((cmd) => cmd.aliasOf === undefined && cmd.name === canonicalLocalName)
        : undefined;
      const prefillComposer = (prefillText: string, destructive: boolean): void => {
        const outcome = promptInputRef.current?.prefill(prefillText);
        if (outcome === "declined_full" || outcome === undefined) {
          setBannerError("Composer and stash are both full — clear or pop stash before prefilling");
        } else if (outcome === "stashed_and_prefilled") {
          showStatusNotice(
            destructive
              ? `Draft stashed (Alt+S to restore) · press Enter to run ${prefillText.trim()}`
              : "Draft stashed (Alt+S to restore)",
          );
        } else if (destructive) {
          showStatusNotice(`Press Enter to run ${prefillText.trim()}`);
        }
      };

      if (localDef) {
        if (localDef.name === "help") {
          return;
        }
        if (session === null && !isSessionlessSlashCommand(localDef.name)) {
          setBannerError("No active session");
          return;
        }
        if (localDef.destructive) {
          prefillComposer(`/${localDef.name}`, true);
          return;
        }
        if (localDef.hint) {
          prefillComposer(`/${localDef.name} `, false);
          return;
        }
        handleSubmitPrompt(`/${localDef.name}`);
        return;
      }

      if (session === null) {
        setBannerError("No active session");
        return;
      }
      if (!isValidSlashCommandName(cmdName)) {
        setBannerError(`Command /${cmdName} is not available in this session`);
        return;
      }
      const advertised = session.availableCommands.find(
        (cmd) => isValidSlashCommandName(cmd.name) && cmd.name.toLowerCase() === cmdName.toLowerCase(),
      );
      if (!advertised) {
        setBannerError(`Command /${cmdName} is not available in this session`);
        return;
      }
      const parsed = parseSlashCommand(`/${advertised.name}`);
      if (
        !parsed ||
        parsed.name !== advertised.name.toLowerCase() ||
        parsed.args !== "" ||
        isLocalSlashCommand(parsed.name)
      ) {
        setBannerError(`Command /${advertised.name} is not available in this session`);
        return;
      }
      if (advertised.input?.hint) {
        prefillComposer(`/${advertised.name} `, false);
        return;
      }
      handleSubmitPrompt(`/${advertised.name}`);
    },
    [store, readOverlayKind, setOverlay, setBannerError, showStatusNotice, promptInputRef, handleSubmitPrompt],
  );

  const runSessionlessSlash = useCallback(
    (slash: ParsedSlashCommand) => {
      const outcome = dispatchSlash(buildSlashContext(null), slash);
      return outcome === "forward" ? "unknown" : outcome;
    },
    [buildSlashContext],
  );

  return {
    queues: promptQueue.queues,
    readQueue: promptQueue.readQueue,
    isQueuePaused: promptQueue.isPaused,
    sendInitPrompt,
    restartBackend,
    handleSubmitPrompt,
    handleForceSend,
    handleSubmitDraft,
    handleSubmitEmpty,
    handleRecallQueued,
    handleFocusQueue,
    handleQueueEdit,
    handleQueueRemove,
    handleQueueMove,
    handleQueueTogglePause,
    handleQueueForceSend,
    handleQueueClear,
    handleCancelTurn,
    handleCancelBackgroundTasks,
    handleOpenHelp,
    handleRunPaletteCommand,
    runSessionlessSlash,
  };
}
