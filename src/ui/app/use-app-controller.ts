import { type DOMElement, useBoxMetrics } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionId } from "../../domain/ids.js";
import { findPendingAskQuestion } from "../../store/ask-question.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import type { OrchestratorConfig } from "../../store/local-config.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import type { PendingPermission, SessionState } from "../../types/acp.js";
import { activityDockRows } from "../ActivityDock.js";
import type { AppProps } from "../App.js";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import { refLabel } from "../checkout-sharing.js";
import { bannerRows } from "../ErrorBanner.js";
import { Header } from "../Header.js";
import { MASCOT_MIN_COLUMNS } from "../layout-rect.js";
import { newSessionDefaultsFromConfig } from "../new-session.js";
import { buildLiveBuilders, buildOrchestratorArtPair, buildOrchestratorFooterStatus } from "../orchestrator-display.js";
import type { PromptChordController, PromptInputHandle } from "../PromptInput.js";
import { buildPermissionDetailLines } from "../permission-details.js";
import { queuedPromptRows } from "../QueuedPrompts.js";
import { resolveValidSessionColor } from "../session-colors.js";
import { useTerminalSize } from "../text-layout.js";
import {
  mapStatusToMascot,
  resolveColorMode,
  resolveModelTheme,
  resolveSemanticPalette,
  type ThemeBackground,
} from "../theme.js";
import { useExternalEditor } from "../use-external-editor.js";
import {
  canPromptHandleInput,
  deriveInteractionCapabilities,
  type InteractionFacts,
  isSearchActiveForFacts,
  resolveEffectiveOverlay,
} from "./interaction-state.js";
import type { MainPromptSharedProps } from "./MainPrompt.js";
import { useAppNotices } from "./use-app-notices.js";
import { useAppOverlayState, useOverlayHandlers } from "./use-app-overlay.js";
import { useAttention } from "./use-attention.js";
import {
  countActiveBackgroundTasks,
  hasActiveBackgroundTasks as sessionHasActiveBackgroundTasks,
  useBackgroundTaskNotices,
} from "./use-background-task-notices.js";
import { useCtrlCExit } from "./use-ctrl-c-exit.js";
import { useLayoutBudget } from "./use-layout-budget.js";
import { useLocalCommands } from "./use-local-commands.js";
import { useLocalConfig } from "./use-local-config.js";
import { useOpenSessions } from "./use-open-sessions.js";
import type { QueuedPrompt } from "./use-prompt-queue.js";
import { usePromptSubmission } from "./use-prompt-submission.js";
import { usePromptWiring } from "./use-prompt-wiring.js";
import { useQuotaAfterTurn } from "./use-quota-after-turn.js";
import { useRedraw } from "./use-redraw.js";
import { useSessionActions } from "./use-session-actions.js";
import { useActiveSession, useBadges, useLocalMeta, useQuotaState, useRemoteStatus } from "./use-store-snapshots.js";
import { useSuspendKey } from "./use-suspend-key.js";
import { useTranscriptSearch } from "./use-transcript-search.js";

const DEFAULT_CTRL_C_EXIT_WINDOW_MS = 2000;
const EMPTY_QUEUE: readonly QueuedPrompt[] = [];

export const loadAskQuestionPicker = () =>
  import("../AskQuestionPicker.js").then(({ AskQuestionPicker }) => ({
    default: AskQuestionPicker,
  }));
export const loadPermissionModal = () =>
  import("../PermissionModal.js").then(({ PermissionModal }) => ({
    default: PermissionModal,
  }));

export type AppViewModel = ReturnType<typeof useAppController>;

export function useAppController(props: AppProps) {
  const {
    store,
    client,
    workspaceRoot,
    mouseEnabled = true,
    ctrlCExitWindowMs = DEFAULT_CTRL_C_EXIT_WINDOW_MS,
    quotaManager,
    remoteControl,
    localConfigStore,
    openSessionsStore,
    localHistoryStore,
    launchAutoCompact = null,
    terminalModes,
  } = props;
  const activeSession = useActiveSession(store);
  const launchFolder = props.launchFolder ?? workspaceRoot;
  const sessionFolder = activeSession?.cwd || launchFolder;
  const promptSessionKey = `${activeSession?.sessionId ?? ""}\u0000${sessionFolder}`;
  const localMeta = useLocalMeta(store);
  const badges = useBadges(store);

  const quotaState = useQuotaState(quotaManager);
  const remoteStatus = useRemoteStatus(remoteControl);

  useQuotaAfterTurn(activeSession, quotaManager);
  useBackgroundTaskNotices(store, client.orchestrator);
  useRedraw();

  const promptStash = useRef<string | null>(null);
  const promptInputRef = useRef<PromptInputHandle>(null);
  const askQuestionRef = useRef<AskQuestionPickerHandle>(null);
  const promptBoxRef = useRef<DOMElement>(null);
  const promptMetrics = useBoxMetrics(promptBoxRef);
  const { columns, rows } = useTerminalSize();

  const { banner, setBannerError, statusNotice, showStatusNotice } = useAppNotices(
    props.startupWarning,
    props.internalErrors,
  );
  const [activeAutoCompact, setActiveAutoCompact] = useState<ParsedAutoCompactOverride | null>(launchAutoCompact);

  useEffect(() => {
    const timer = setTimeout(() => {
      // Warm-up only: a failed import (dist/ replaced by an upgrade) surfaces when the
      // modal actually renders, through React's error path.
      loadPermissionModal().catch(() => {});
      loadAskQuestionPicker().catch(() => {});
    }, 200);
    timer.unref?.();
    return () => clearTimeout(timer);
  }, []);

  const editDraft = useExternalEditor(terminalModes, props.editText);
  useSuspendKey(
    terminalModes,
    () => store.listSessions().some((session) => isSessionTurnRunning(session.status)),
    showStatusNotice,
  );

  const pendingAskQuestion = useMemo(() => findPendingAskQuestion(activeSession), [activeSession]);
  const pendingAskQuestions = pendingAskQuestion?.questions ?? null;
  const pendingAskQuestionId = pendingAskQuestion?.id ?? null;
  const pendingPermission = activeSession?.pendingPermission ?? null;
  const pendingPermissionRequestId = pendingPermission
    ? (pendingPermission.requestId ?? pendingPermission.toolCallId)
    : null;
  const colorMode = useMemo(() => resolveColorMode(), []);

  const activeSessionId = activeSession?.sessionId ?? null;
  const activeTurnId = activeSession?.activeTurn?.id ?? null;
  const localCommands = useLocalCommands(store, launchFolder, showStatusNotice, props.localCommandDeps);
  const activeSessionRef = useRef<SessionState | null>(activeSession);
  activeSessionRef.current = activeSession;
  const tooSmallRef = useRef(false);
  const askingUser = pendingPermissionRequestId !== null || pendingAskQuestionId !== null;

  const readLiveFacts = useCallback((): InteractionFacts => {
    const liveSession = store.getActiveSession();
    const liveSessionId = liveSession?.sessionId ?? null;
    const livePermission = liveSession?.pendingPermission ?? null;
    const livePermissionId = livePermission ? (livePermission.requestId ?? livePermission.toolCallId) : null;
    const liveAskQuestion = findPendingAskQuestion(liveSession);
    return {
      sessionId: liveSessionId,
      turnId: liveSession?.activeTurn?.id ?? null,
      tooSmall: tooSmallRef.current,
      permissionRequestId: livePermissionId,
      askQuestionId: liveAskQuestion?.id ?? null,
      isTurnRunning: liveSession !== null && isSessionTurnRunning(liveSession.status),
      hasActiveBackgroundTasks: sessionHasActiveBackgroundTasks(liveSession),
      hasRunningLocalCommand: localCommands.isRunning(liveSessionId),
      mouseEnabled,
      chordKeys: liveSessionId !== null,
    };
  }, [store, localCommands, mouseEnabled]);

  const {
    interactionState,
    readOwner,
    readChordArmed,
    dispatch,
    setEffectHandlers,
    overlay,
    setOverlay,
    closeOverlay,
    closeOverlayKeepBanner,
    openDefaultModelPicker,
    reopenConfigSettings,
    handleOpenSwitcher,
  } = useAppOverlayState({ firstLaunch: props.firstLaunch === true, activeSessionId, readLiveFacts });

  const searchConsumedKeyRef = useRef(false);
  const preLayoutFacts = {
    sessionId: activeSessionId,
    permissionRequestId: pendingPermissionRequestId,
    askQuestionId: pendingAskQuestionId,
  };
  const effectiveOverlay = resolveEffectiveOverlay(overlay, preLayoutFacts);
  const hasOverlay = effectiveOverlay !== null || askingUser;
  const searchActive = isSearchActiveForFacts(interactionState.search, preLayoutFacts);
  const transcript = useTranscriptSearch({
    session: activeSession,
    workspaceRoot: sessionFolder,
    searchActive,
    readOwner,
    dispatch,
    notice: showStatusNotice,
    consumedKeyRef: searchConsumedKeyRef,
  });
  const searching = transcript.search !== null;
  const view = { columns, expanded: transcript.expanded, find: transcript.find, overrides: transcript.overrides };
  const transcriptViewRef = useRef(view);
  transcriptViewRef.current = view;

  const isTurnRunning = activeSession !== null && isSessionTurnRunning(activeSession.status);

  const handleOrchestratorConfigChange = useCallback(
    (nextOrchestrator: OrchestratorConfig) => {
      client.updateOrchestratorConfig?.(nextOrchestrator);
    },
    [client],
  );
  const config = useLocalConfig({
    localConfigStore,
    quotaManager,
    setBannerError,
    onOrchestratorConfigChange: handleOrchestratorConfigChange,
  });
  const { localConfig } = config;
  const localConfigRef = useRef(localConfig);
  localConfigRef.current = localConfig;

  const themeBackground: ThemeBackground =
    localConfig.theme === "auto" ? (props.detectedBackground ?? "dark") : localConfig.theme;
  const themeColorblind = localConfig.colorblind;
  const themeSemantic = useMemo(
    () => resolveSemanticPalette({ colorMode, background: themeBackground, colorblind: themeColorblind }),
    [colorMode, themeBackground, themeColorblind],
  );
  const permissionDetailLines = useMemo(
    () =>
      pendingPermission === null
        ? []
        : buildPermissionDetailLines(
            pendingPermission,
            Math.max(10, columns - 6),
            colorMode,
            activeSession?.cwd || launchFolder,
            themeSemantic,
          ),
    [pendingPermission, columns, colorMode, activeSession?.cwd, launchFolder, themeSemantic],
  );

  const backgroundAttention = useAttention(badges, localConfig.notifications, effectiveOverlay !== null);
  const { defaultModel, defaultEffort, defaultRole, defaultMode, orchestrator: orchestratorConfig } = localConfig;
  const newSessionDefaults = useMemo(
    () =>
      newSessionDefaultsFromConfig({
        defaultModel,
        defaultEffort,
        defaultRole,
        defaultMode,
        orchestrator: orchestratorConfig,
      }),
    [defaultModel, defaultEffort, defaultRole, defaultMode, orchestratorConfig],
  );
  const newSessionDefaultsRef = useRef(newSessionDefaults);
  newSessionDefaultsRef.current = newSessionDefaults;

  const openSessions = useOpenSessions({
    store,
    ...(openSessionsStore ? { openSessionsStore } : {}),
    workspaceRoot,
    activeSession,
  });

  const promptWiring = usePromptWiring({
    activeSession,
    launchFolder,
    workspaceRoot,
    localHistoryStore,
    writeClipboardText: props.writeClipboardText,
    closeOverlay,
    showStatusNotice,
    setBannerError,
  });

  const actions = useSessionActions({
    client,
    store,
    activeSession,
    setBannerError,
    closeOverlay: closeOverlayKeepBanner,
    updateConfig: config.updateConfig,
    showStatusNotice,
    reopenConfigSettings,
  });

  const submission = usePromptSubmission({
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
    launchAutoCompact: activeAutoCompact,
    hasLocalConfigStore: Boolean(localConfigStore),
    onAutoCompactApplied: setActiveAutoCompact,
    writeClipboardText: props.writeClipboardText,
    setOverlay,
    setBannerError,
    toggleQuota: config.toggleQuota,
    updateConfig: config.updateConfig,
    showStatusNotice,
    promptInputRef,
    onRestoreDraft: promptWiring.restoreDraft,
    onRemovePersistedSession: openSessions.removePersistedSession,
    localHistoryStore,
    onHistoryRecorded: promptWiring.bumpHistoryRevision,
  });

  const liveBuilders = buildLiveBuilders({
    activeSession,
    orchestrator: client.orchestrator,
    store,
  });
  const orchestratorStatus = buildOrchestratorFooterStatus({
    config: localConfig.orchestrator,
    activeSession,
    orchestrator: client.orchestrator,
  });

  const activeQueue = (activeSessionId && submission.queues.get(activeSessionId)) || EMPTY_QUEUE;
  const bannerHeight = bannerRows(banner, columns);
  const hasMessages = activeSession !== null && (activeSession.entries.length > 0 || activeSession.activeTurn !== null);
  const headerScrollsWithChat = !localConfig.stickyHeader && hasMessages;
  const mascotFitsWidth = columns >= MASCOT_MIN_COLUMNS;
  const layout = useLayoutBudget({
    rows,
    columns,
    hasMessages,
    hasOverlay,
    hasError: Boolean(activeSession?.errorMessage),
    mascotFitsWidth,
    pendingPermission,
    bannerRows: bannerHeight,
    headerScrollsWithChat,
    headerSize: localConfig.headerSize,
    chrome: localConfig.chrome,
    searching,
    ...(promptMetrics.hasMeasured ? { promptRows: promptMetrics.height } : {}),
    dockWantedRows: activeSession
      ? activityDockRows(activeSession, liveBuilders) + queuedPromptRows(activeQueue.length)
      : 0,
    ...(pendingPermission !== null && effectiveOverlay === null
      ? {
          permissionDetailLineCount: permissionDetailLines.length,
        }
      : {}),
  });
  tooSmallRef.current = layout.tooSmall;
  const queueRows = Math.min(queuedPromptRows(activeQueue.length), layout.dockMaxRows);

  const hasActiveBackgroundTasks = sessionHasActiveBackgroundTasks(activeSession);
  const interactionFacts: InteractionFacts = {
    sessionId: activeSessionId,
    turnId: activeTurnId,
    tooSmall: layout.tooSmall,
    permissionRequestId: pendingPermissionRequestId,
    askQuestionId: pendingAskQuestionId,
    isTurnRunning,
    hasActiveBackgroundTasks,
    hasRunningLocalCommand: localCommands.isRunning(activeSessionId),
    mouseEnabled,
    chordKeys: activeSessionId !== null,
  };
  const interaction = deriveInteractionCapabilities(interactionState, interactionFacts);

  setEffectHandlers({
    clearBannerError: () => setBannerError(null),
    captureScroll: transcript.captureAndOpen,
    restoreScroll: transcript.restoreScroll,
    closeSearch: transcript.clearSearch,
    stopLocalCommand: (sessionId) => {
      localCommands.handleEscape(sessionId);
    },
    cancelTurn: (sessionId) => {
      submission.handleCancelTurn(sessionId);
    },
    cancelBackgroundTasks: (sessionId) => {
      submission.handleCancelBackgroundTasks(sessionId);
    },
    resolvePermission: (sessionId, optionId, requestId) => {
      const livePermission = store.getSession(sessionId)?.pendingPermission ?? null;
      if (!livePermission || (livePermission.requestId ?? livePermission.toolCallId) !== requestId) {
        return;
      }
      actions.selectPermission(optionId, livePermission);
    },
    cancelPermission: (sessionId, requestId) => {
      const livePermission = store.getSession(sessionId)?.pendingPermission ?? null;
      if (!livePermission || (livePermission.requestId ?? livePermission.toolCallId) !== requestId) {
        return;
      }
      actions.cancelPermission(sessionId, livePermission.requestId);
    },
    submitAskQuestion: (sessionId, answerText) => {
      actions.submitAskQuestion(answerText, sessionId);
    },
    dismissAskQuestion: (sessionId) => {
      actions.dismissAskQuestion(sessionId);
    },
  });

  const reconcileKey = `${activeSessionId ?? ""}\0${pendingPermissionRequestId ?? ""}\0${pendingAskQuestionId ?? ""}\0${activeTurnId ?? ""}\0${layout.tooSmall ? "1" : "0"}\0${isTurnRunning ? "1" : "0"}`;
  const lastReconcileKeyRef = useRef(reconcileKey);
  useEffect(() => {
    if (lastReconcileKeyRef.current === reconcileKey) {
      return;
    }
    lastReconcileKeyRef.current = reconcileKey;
    dispatch({ kind: "reconcile" });
  }, [reconcileKey, dispatch]);

  const readCanHandlePromptInput = useCallback(() => canPromptHandleInput(readOwner()), [readOwner]);
  const readIsTurnRunning = useCallback(() => readLiveFacts().isTurnRunning, [readLiveFacts]);
  const consumeSearchKey = useCallback((): boolean => {
    if (!searchConsumedKeyRef.current) {
      return false;
    }
    searchConsumedKeyRef.current = false;
    return true;
  }, []);
  const handleShellActiveChange = useCallback(
    (active: boolean, options?: { restore?: boolean }) => {
      if (active) {
        dispatch({ kind: "enter_shell", ...(options?.restore ? { restore: true } : {}) });
      } else {
        dispatch({ kind: "exit_shell" });
      }
    },
    [dispatch],
  );
  const chordController = useMemo<PromptChordController>(
    () => ({
      isArmed: readChordArmed,
      arm: () => {
        dispatch({ kind: "arm_chord" });
      },
      disarm: () => {
        dispatch({ kind: "disarm_chord" });
      },
    }),
    [readChordArmed, dispatch],
  );
  const handlePromptEscape = useCallback(
    (): boolean => dispatch({ kind: "prompt_escape", localConsumed: false }).length > 0,
    [dispatch],
  );
  const handleRunLocalCommand = useCallback(
    (command: string): boolean => {
      const sessionId = activeSessionRef.current?.sessionId;
      return sessionId ? localCommands.run(sessionId, command) : false;
    },
    [localCommands],
  );
  const handleSelectPermission = useCallback(
    (optionId: string, shown: PendingPermission) => {
      dispatch({
        kind: "permission_select",
        optionId,
        sessionId: shown.sessionId,
        requestId: shown.requestId ?? shown.toolCallId,
      });
    },
    [dispatch],
  );
  const handleCancelPermission = useCallback(
    (shown: PendingPermission) => {
      dispatch({
        kind: "permission_cancel",
        sessionId: shown.sessionId,
        requestId: shown.requestId ?? shown.toolCallId,
      });
    },
    [dispatch],
  );
  const handleSubmitAskQuestion = useCallback(
    (answerText: string, sessionId: SessionId, questionId: string) => {
      dispatch({ kind: "ask_question_submit", answerText, sessionId, requestId: questionId });
    },
    [dispatch],
  );
  const handleDismissAskQuestion = useCallback(
    (sessionId: SessionId, questionId: string) => {
      dispatch({ kind: "ask_question_dismiss", sessionId, requestId: questionId });
    },
    [dispatch],
  );

  let queuedPromptCount = 0;
  for (const queue of submission.queues.values()) queuedPromptCount += queue.length;
  const activeBackgroundTaskCount = countActiveBackgroundTasks(store, client.orchestrator);
  const { exitNotice } = useCtrlCExit({
    exitWindowMs: ctrlCExitWindowMs,
    overlayOpen: !interaction.ctrlCClearsDraft,
    askOpen: interaction.ctrlCClearsAskOther,
    readOwner,
    queuedPromptCount,
    activeBackgroundTaskCount,
    promptRef: promptInputRef,
    askRef: askQuestionRef,
  });
  const footerNotice =
    exitNotice ??
    statusNotice ??
    localCommands.footer(activeSessionId) ??
    (activeSession?.activeTurn?.hidden ? "Refreshing the Planner cache…" : null);

  const activeMascotState = activeSession ? mapStatusToMascot(activeSession.status) : "idle";
  const activeAccentColor = resolveValidSessionColor(
    activeSession ? localMeta[activeSession.sessionId]?.color : undefined,
  );
  const sessionModelId = activeSession?.modelId ?? "";
  const sessionThoughtLevel = activeSession?.thoughtLevel;
  const isCustomOrchestratorActive = activeSession?.role === "planner";
  const themeModelId = isCustomOrchestratorActive ? "orchestrator" : sessionModelId;
  const themeEffort = isCustomOrchestratorActive ? undefined : sessionThoughtLevel;
  const orchestratorPair = useMemo(
    () => buildOrchestratorArtPair(activeSession, localConfig.orchestrator),
    [activeSession, localConfig.orchestrator],
  );
  const modelAccent = useMemo(
    () =>
      resolveModelTheme(themeModelId, themeEffort, {
        colorMode,
        background: themeBackground,
        colorblind: themeColorblind,
      }).accent,
    [themeModelId, themeEffort, colorMode, themeBackground, themeColorblind],
  );
  const effortBorderLabel = useMemo(() => {
    if (!headerScrollsWithChat || !sessionThoughtLevel) {
      return undefined;
    }
    return modelAccent ? { text: sessionThoughtLevel, color: modelAccent } : { text: sessionThoughtLevel };
  }, [headerScrollsWithChat, sessionThoughtLevel, modelAccent]);

  const overlayHandlers = useOverlayHandlers({
    closeOverlay,
    openDefaultModelPicker,
    reopenConfigSettings,
    setOverlay,
    setBannerError,
    actions,
    config,
    submission,
    restorePrompt: promptWiring.restorePrompt,
    handleCopyTarget: promptWiring.handleCopyTarget,
    bumpHistoryRevision: promptWiring.bumpHistoryRevision,
  });

  const activeTitle = activeSession ? localMeta[activeSession.sessionId]?.title : undefined;
  const branch = activeSession ? refLabel(store.getCheckout(activeSession.cwd)) : undefined;
  const headerVersion = props.agyVersion ?? store.getAgentInfo()?.version;
  const headerElement = useMemo(
    () =>
      activeSession && layout.headerMode !== "hidden"
        ? React.createElement(Header, {
            agyVersion: headerVersion,
            session: activeSession,
            overrideTitle: activeTitle,
            chrome: localConfig.chrome,
            branch,
            accentColor: activeAccentColor,
            showMascot: layout.showHeaderMascot,
            mode: layout.headerMode,
            columns,
            mouseEnabled,
            ...(orchestratorPair ? { orchestratorPair } : {}),
          })
        : undefined,
    [
      activeSession,
      activeTitle,
      headerVersion,
      branch,
      localConfig.chrome,
      activeAccentColor,
      layout.showHeaderMascot,
      layout.headerMode,
      columns,
      mouseEnabled,
      orchestratorPair,
    ],
  );

  const sessionsRows = Math.max(0, rows - bannerHeight - (footerNotice ? 1 : 0));
  const imagesSupported = client.supportsImagePrompts?.() ?? false;

  const sharedPromptProps: MainPromptSharedProps = {
    chrome: localConfig.chrome,
    promptInputRef,
    promptStash,
    mouseEnabled,
    columns,
    rows,
    pendingDraft: promptWiring.pendingDraft,
    onPendingDraftConsumed: promptWiring.clearPendingDraft,
    workspaceRoot: sessionFolder,
    sessionKey: promptSessionKey,
    fileIcons: localConfig.fileIcons,
    onSubmit: submission.handleSubmitPrompt,
    onCancel: submission.handleCancelTurn,
    onOpenSwitcher: handleOpenSwitcher,
    onOpenHelp: submission.handleOpenHelp,
    historyEntries: promptWiring.historyEntries,
    imagesSupported,
    editDraft,
    onAttachError: setBannerError,
    onCopySelection: promptWiring.handleCopySelection,
    ...(props.readClipboardContent ? { readClipboardContent: props.readClipboardContent } : {}),
    ...(props.readClipboardImage ? { readClipboardImage: props.readClipboardImage } : {}),
  };

  return {
    store,
    client,
    workspaceRoot,
    launchFolder,
    sessionFolder,
    mouseEnabled,
    columns,
    rows,
    activeSession,
    activeAccentColor,
    activeMascotState,
    banner,
    bannerHeight,
    footerNotice,
    detectedBackground: props.detectedBackground ?? "dark",
    closeOverlayKeepBanner,
    overlay: effectiveOverlay,
    hasOverlay,
    interaction,
    overlayHandlers,
    sessionsRows,
    imagesSupported,
    editDraft,
    localConfig,
    localMeta,
    persistedSessions: openSessions.persistedSessions,
    onRemovePersistedSession: openSessions.removePersistedSession,
    activeAutoCompact,
    quotaState,
    remoteControl,
    remoteStatus,
    newSessionDefaults,
    statsStore: props.statsStore,
    appVersion: props.appVersion,
    agyVersion: props.agyVersion,
    localHistoryStore,
    themeModelId,
    themeEffort,
    themeBackground,
    themeColorblind,
    orchestratorPair,
    effortBorderLabel,
    headerScrollsWithChat,
    headerElement,
    hasMessages,
    layout,
    queueRows,
    activeQueue,
    queuePaused: activeSession ? submission.isQueuePaused(activeSession.sessionId) : false,
    liveBuilders,
    orchestratorStatus,
    backgroundAttention,
    isTurnRunning,
    hasActiveBackgroundTasks,
    pendingPermission,
    permissionDetailLines,
    pendingAskQuestion,
    pendingAskQuestions,
    searching,
    transcript,
    promptInputRef,
    askQuestionRef,
    promptBoxRef,
    sharedPromptProps,
    actions,
    submission,
    localCommands,
    showStatusNotice,
    handleCopySelection: promptWiring.handleCopySelection,
    readCanHandlePromptInput,
    readIsTurnRunning,
    consumeSearchKey,
    handleShellActiveChange,
    chordController,
    handlePromptEscape,
    handleRunLocalCommand,
    handleSelectPermission,
    handleCancelPermission,
    handleSubmitAskQuestion,
    handleDismissAskQuestion,
  };
}
