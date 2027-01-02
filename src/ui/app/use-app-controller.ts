import type { DOMElement } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionId } from "../../domain/ids.js";
import { findPendingAskQuestion } from "../../store/ask-question.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import type { OrchestratorConfig } from "../../store/local-config.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import { resolveSessionDisplayTitle } from "../../store/session-title.js";
import type { PendingPermission } from "../../types/acp.js";
import type { AppProps } from "../App.js";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import { Header } from "../Header.js";
import { newSessionDefaultsFromConfig } from "../new-session.js";
import { buildOrchestratorArtPair } from "../orchestrator-display.js";
import type { PromptChordController, PromptInputHandle } from "../PromptInput.js";
import { hasDraftContent } from "../prompt-editing.js";
import type { SessionSwitchRequest } from "../prompt-key-router.js";
import { buildPermissionDetailLines } from "../permission-details.js";
import { MIN_FOCUSED_QUEUE_ROWS } from "../QueuedPrompts.js";
import { useTerminalSize } from "../text-layout.js";
import {
  mapStatusToMascot,
  resolveColorMode,
  resolveModelTheme,
  resolveSemanticPalette,
  type ThemeBackground,
} from "../theme.js";
import type { AppActionsContextValue, TranscriptEffectBridge } from "./app-context.js";
import {
  canPromptHandleInput,
  deriveInteractionCapabilities,
  type InteractionFacts,
  isSearchActiveForFacts,
  resolveEffectiveOverlay,
} from "./interaction-state.js";
import { useAppNotices } from "./use-app-notices.js";
import { useAppOverlayState, useOverlayHandlers } from "./use-app-overlay.js";
import { useAttention } from "./use-attention.js";
import {
  countActiveBackgroundTasks,
  hasActiveBackgroundTasks as sessionHasActiveBackgroundTasks,
} from "./use-background-task-notices.js";
import { useLocalConfig } from "./use-local-config.js";
import { type TranscriptViewState, usePromptController } from "./use-prompt-controller.js";
import type { QueuedPrompt } from "./use-prompt-queue.js";
import { resolveSessionSwitchTarget, useSessionController } from "./use-session-controller.js";
import { useSessionDrafts } from "./use-session-drafts.js";
import { useQuotaState, useRemoteStatus } from "./use-store-snapshots.js";
import { useExitNotice, useTerminalLayout } from "./use-terminal-layout.js";
import { useTerminalStatus } from "./use-terminal-status.js";
import type { SessionExpansion } from "./use-transcript-search.js";

const DEFAULT_CTRL_C_EXIT_WINDOW_MS = 2000;
const EMPTY_QUEUE: readonly QueuedPrompt[] = [];
const EMPTY_OVERRIDES: ReadonlyMap<string, boolean> = new Map();

export const loadAskQuestionPicker = () =>
  import("../AskQuestionPicker.js").then(({ AskQuestionPicker }) => ({
    default: AskQuestionPicker,
  }));
export const loadPermissionModal = () =>
  import("../PermissionModal.js").then(({ PermissionModal }) => ({
    default: PermissionModal,
  }));

export type AppControllerState = ReturnType<typeof useAppController>;

const consumedLaunches = new WeakSet<NonNullable<AppProps["startup"]>>();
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

  const launchFolder = props.launchFolder ?? workspaceRoot;
  const quotaState = useQuotaState(quotaManager);
  const remoteStatus = useRemoteStatus(remoteControl);

  const sessionDrafts = useSessionDrafts(store);
  const promptInputRef = useRef<PromptInputHandle>(null);
  const askQuestionRef = useRef<AskQuestionPickerHandle>(null);
  const promptBoxRef = useRef<DOMElement>(null);
  const searchConsumedKeyRef = useRef(false);
  const tooSmallRef = useRef(false);
  const queueRowsRef = useRef(0);

  const transcriptViewRef = useRef<TranscriptViewState>({
    columns: 80,
    expanded: false,
    find: () => {},
    overrides: EMPTY_OVERRIDES,
  });
  const transcriptBridgeRef = useRef<TranscriptEffectBridge>({
    captureAndOpen: () => {},
    restoreScroll: () => {},
    clearSearch: () => {},
  });

  const { banner, setBannerError, statusNotice, showStatusNotice } = useAppNotices(
    props.startupWarning,
    props.internalErrors,
  );
  const [activeAutoCompact, setActiveAutoCompact] = useState<ParsedAutoCompactOverride | null>(launchAutoCompact);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadPermissionModal().catch(() => {});
      loadAskQuestionPicker().catch(() => {});
    }, 200);
    timer.unref?.();
    return () => clearTimeout(timer);
  }, []);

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

  const closeOverlayKeepBannerRef = useRef<() => void>(() => {});
  const reopenConfigSettingsRef = useRef<() => void>(() => {});
  const stableCloseOverlayKeepBanner = useCallback(() => closeOverlayKeepBannerRef.current(), []);
  const stableReopenConfigSettings = useCallback(() => reopenConfigSettingsRef.current(), []);

  const sessionCtrl = useSessionController({
    store,
    client,
    workspaceRoot,
    quotaManager,
    openSessionsStore,
    setBannerError,
    closeOverlayKeepBanner: stableCloseOverlayKeepBanner,
    updateConfig: config.updateConfig,
    showStatusNotice,
    reopenConfigSettings: stableReopenConfigSettings,
  });

  const { chrome, agentMeta, turnStatus, activity, branch, activeMeta, openSessions, actions } = sessionCtrl;

  const activeSessionId = chrome?.sessionId ?? null;
  const sessionFolder = chrome?.cwd || launchFolder;
  const promptSessionKey = `${activeSessionId ?? ""}\u0000${sessionFolder}`;
  const draftBinding = sessionDrafts.activeBinding;
  const promptStash = sessionDrafts.activeStashRef;

  const pendingPermission = turnStatus?.pendingPermission ?? null;
  const pendingPermissionRequestId = pendingPermission
    ? (pendingPermission.requestId ?? pendingPermission.toolCallId)
    : null;
  const pendingAskQuestion = turnStatus?.pendingAskQuestion ?? null;
  const pendingAskQuestions = pendingAskQuestion?.questions ?? null;
  const pendingAskQuestionId = pendingAskQuestion?.id ?? null;
  const activeTurnId = turnStatus?.turnId ?? null;
  const isTurnRunning = turnStatus?.isTurnRunning ?? false;
  const hasMessages = turnStatus?.hasMessages ?? false;
  const hasActiveBackgroundTasks = turnStatus?.hasActiveBackgroundTasks ?? false;
  const askingUser = pendingPermissionRequestId !== null || pendingAskQuestionId !== null;

  const localCommandsRef = useRef<{ isRunning: (id: SessionId | null) => boolean }>({
    isRunning: () => false,
  });
  const readQueueRef = useRef<(sessionId: SessionId) => readonly QueuedPrompt[]>(() => EMPTY_QUEUE);
  const queueConsumedKeyRef = useRef(false);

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
      hasRunningLocalCommand: localCommandsRef.current.isRunning(liveSessionId),
      activeQueueLength: liveSessionId !== null ? readQueueRef.current(liveSessionId).length : 0,
      queueVisible: queueRowsRef.current >= MIN_FOCUSED_QUEUE_ROWS,
      mouseEnabled,
      chordKeys: liveSessionId !== null,
    };
  }, [store, mouseEnabled]);

  const {
    interactionState,
    readInteractionState,
    readOwner,
    readChordArmed,
    markSessionSwitched,
    isSessionSwitchPending,
    dispatch,
    setEffectHandlers,
    overlay,
    setOverlay,
    navigateToolView,
    closeOverlay,
    closeOverlayKeepBanner,
    openDefaultModelPicker,
    reopenConfigSettings,
    handleOpenSwitcher,
  } = useAppOverlayState({ firstLaunch: props.firstLaunch === true, activeSessionId, readLiveFacts });

  closeOverlayKeepBannerRef.current = closeOverlayKeepBanner;
  reopenConfigSettingsRef.current = reopenConfigSettings;

  const preLayoutFacts = {
    sessionId: activeSessionId,
    permissionRequestId: pendingPermissionRequestId,
    askQuestionId: pendingAskQuestionId,
  };
  const effectiveOverlay = resolveEffectiveOverlay(overlay, preLayoutFacts);
  const hasOverlay = effectiveOverlay !== null || askingUser;
  const searchActive = isSearchActiveForFacts(interactionState.search, preLayoutFacts);

  const colorMode = useMemo(() => resolveColorMode(), []);
  const themeBackground: ThemeBackground =
    localConfig.theme === "auto" ? (props.detectedBackground ?? "dark") : localConfig.theme;
  const themeColorblind = localConfig.colorblind;
  const themeSemantic = useMemo(
    () => resolveSemanticPalette({ colorMode, background: themeBackground, colorblind: themeColorblind }),
    [colorMode, themeBackground, themeColorblind],
  );

  const backgroundAttention = useAttention(store, localConfig.notifications, effectiveOverlay !== null);
  const terminalTitle = chrome
    ? resolveSessionDisplayTitle({
        sessionId: chrome.sessionId,
        title: chrome.title,
        firstPrompt: chrome.firstPrompt,
        overrideTitle: activeMeta.title,
      }).text
    : undefined;
  useTerminalStatus(chrome?.status ?? null, terminalTitle, terminalModes);

  const headerScrollsWithChat = !localConfig.stickyHeader && hasMessages;

  const { columns, rows } = useTerminalSize();

  const handleFocusQueueDispatch = useCallback((): boolean => {
    dispatch({ kind: "focus_queue" });
    return readOwner() === "queue";
  }, [dispatch, readOwner]);
  const handleBlurQueueDispatch = useCallback(() => {
    dispatch({ kind: "blur_queue" });
  }, [dispatch]);
  const readOverlayKind = useCallback(() => readInteractionState().overlay?.kind ?? null, [readInteractionState]);

  const promptCtrl = usePromptController({
    store,
    client,
    workspaceRoot,
    launchFolder,
    sessionFolder,
    activeSessionId,
    promptSessionKey,
    columns,
    rows,
    mouseEnabled,
    localConfig,
    localConfigRef,
    newSessionDefaultsRef,
    transcriptViewRef,
    quotaManager,
    remoteControl,
    activeAutoCompact,
    hasLocalConfigStore: Boolean(localConfigStore),
    onAutoCompactApplied: setActiveAutoCompact,
    writeClipboardText: props.writeClipboardText,
    readClipboardContent: props.readClipboardContent,
    readClipboardImage: props.readClipboardImage,
    localHistoryStore,
    terminalModes,
    scrollbackIo: props.scrollbackIo,
    editText: props.editText,
    localCommandDeps: props.localCommandDeps,
    runDoctor: props.runDoctor,
    promptInputRef,
    draftBinding,
    promptStash,
    readOverlayKind,
    setOverlay,
    closeOverlay,
    setBannerError,
    toggleQuota: config.toggleQuota,
    updateConfig: config.updateConfig,
    showStatusNotice,
    handleOpenSwitcher,
    onFocusQueue: handleFocusQueueDispatch,
    onBlurQueue: handleBlurQueueDispatch,
    onRemovePersistedSession: openSessions.removePersistedSession,
  });

  const submitPrompt = promptCtrl.submission.handleSubmitPrompt;
  const startup = props.startup;
  useEffect(() => {
    if (!startup || consumedLaunches.has(startup) || overlay?.kind === "setup") return;
    consumedLaunches.add(startup);
    if (overlay || readInteractionState().overlay) return;
    if ("sessionId" in startup) {
      if (store.getActiveSessionId() !== startup.sessionId) return;
      submitPrompt(startup.prompt);
      if (props.startupWarning) showStatusNotice(props.startupWarning);
    } else if (!store.getActiveSessionId()) {
      setOverlay({ kind: "sessions", focus: "resume", resumeFilter: startup.filter, startup });
    }
  }, [startup, overlay, readInteractionState, store, submitPrompt, setOverlay, props.startupWarning, showStatusNotice]);
  localCommandsRef.current = promptCtrl.localCommands;
  readQueueRef.current = promptCtrl.submission.readQueue;
  const activeQueue = (activeSessionId && promptCtrl.submission.queues.get(activeSessionId)) || EMPTY_QUEUE;
  const queueFocused =
    activeSessionId !== null &&
    interactionState.queueSessionId === activeSessionId &&
    activeQueue.length > 0 &&
    !hasOverlay &&
    !searchActive;

  const permissionDetailLines = useMemo(
    () =>
      pendingPermission === null
        ? []
        : buildPermissionDetailLines(
            pendingPermission,
            Math.max(10, columns - 6),
            colorMode,
            chrome?.cwd || launchFolder,
            themeSemantic,
          ),
    [pendingPermission, columns, colorMode, chrome?.cwd, launchFolder, themeSemantic],
  );

  const { bannerHeight, layout, queueRows } = useTerminalLayout({
    store,
    columns,
    rows,
    terminalModes,
    showStatusNotice,
    promptBoxRef,
    banner,
    hasMessages,
    hasOverlay,
    hasError: Boolean(chrome?.errorMessage),
    pendingPermission,
    ...(pendingPermission !== null && effectiveOverlay === null
      ? { permissionDetailLineCount: permissionDetailLines.length }
      : {}),
    headerScrollsWithChat,
    headerSize: localConfig.headerSize,
    chrome: localConfig.chrome,
    searching: searchActive,
    activity,
    activeQueueLength: activeQueue.length,
    queueFocused,
    isInputSuppressed: isSessionSwitchPending,
  });

  tooSmallRef.current = layout.tooSmall;
  queueRowsRef.current = queueRows;
  const queueVisible = queueRows >= MIN_FOCUSED_QUEUE_ROWS;

  const interactionFacts: InteractionFacts = {
    sessionId: activeSessionId,
    turnId: activeTurnId,
    tooSmall: layout.tooSmall,
    permissionRequestId: pendingPermissionRequestId,
    askQuestionId: pendingAskQuestionId,
    isTurnRunning,
    hasActiveBackgroundTasks,
    hasRunningLocalCommand: promptCtrl.localCommands.isRunning(activeSessionId),
    activeQueueLength: activeQueue.length,
    queueVisible,
    mouseEnabled,
    chordKeys: activeSessionId !== null,
  };
  const interaction = deriveInteractionCapabilities(interactionState, interactionFacts);

  setEffectHandlers({
    clearBannerError: () => setBannerError(null),
    captureScroll: (sessionId, query) => {
      transcriptBridgeRef.current.captureAndOpen(sessionId, query);
    },
    restoreScroll: () => {
      transcriptBridgeRef.current.restoreScroll();
    },
    closeSearch: () => {
      transcriptBridgeRef.current.clearSearch();
    },
    stopLocalCommand: (sessionId) => {
      promptCtrl.localCommands.handleEscape(sessionId);
    },
    cancelTurn: (sessionId) => {
      promptCtrl.submission.handleCancelTurn(sessionId);
    },
    cancelBackgroundTasks: (sessionId) => {
      promptCtrl.submission.handleCancelBackgroundTasks(sessionId);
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

  const reconcileKey = `${activeSessionId ?? ""}\0${pendingPermissionRequestId ?? ""}\0${pendingAskQuestionId ?? ""}\0${activeTurnId ?? ""}\0${layout.tooSmall ? "1" : "0"}\0${isTurnRunning ? "1" : "0"}\0${activeQueue.length > 0 ? "1" : "0"}\0${queueVisible ? "1" : "0"}`;
  const lastReconcileKeyRef = useRef(reconcileKey);
  useEffect(() => {
    if (lastReconcileKeyRef.current === reconcileKey) {
      return;
    }
    lastReconcileKeyRef.current = reconcileKey;
    dispatch({ kind: "reconcile" });
  }, [reconcileKey, dispatch]);

  const readCanHandlePromptInput = useCallback(
    () => !isSessionSwitchPending() && canPromptHandleInput(readOwner()),
    [isSessionSwitchPending, readOwner],
  );
  const readCanHandleQueueInput = useCallback(
    () => !isSessionSwitchPending() && readOwner() === "queue",
    [isSessionSwitchPending, readOwner],
  );
  const readLiveActiveQueue = useCallback((): readonly QueuedPrompt[] => {
    const id = store.getActiveSessionId();
    return id ? readQueueRef.current(id) : EMPTY_QUEUE;
  }, [store]);
  const markQueueKeyConsumed = useCallback(() => {
    queueConsumedKeyRef.current = true;
    queueMicrotask(() => {
      queueConsumedKeyRef.current = false;
    });
  }, []);
  const readIsTurnRunning = useCallback(() => readLiveFacts().isTurnRunning, [readLiveFacts]);
  const consumeSearchKey = useCallback((): boolean => {
    if (queueConsumedKeyRef.current) {
      queueConsumedKeyRef.current = false;
      return true;
    }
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
  const handlePromptEscapeIdle = useCallback(() => {
    setBannerError(null);
  }, [setBannerError]);
  const handleSwitchSession = useCallback(
    (request: SessionSwitchRequest): boolean => {
      if (readOwner() !== "prompt") {
        return false;
      }
      const targetId = resolveSessionSwitchTarget(store, request);
      if (targetId === null) {
        return false;
      }
      store.setActiveSession(targetId);
      markSessionSwitched();
      dispatch({ kind: "reconcile" });
      return true;
    },
    [readOwner, store, markSessionSwitched, dispatch],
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
  for (const queue of promptCtrl.submission.queues.values()) queuedPromptCount += queue.length;
  const activeBackgroundTaskCount = countActiveBackgroundTasks(store, client.orchestrator);
  const exitNotice = useExitNotice({
    exitWindowMs: ctrlCExitWindowMs,
    overlayOpen: !interaction.ctrlCClearsDraft,
    askOpen: interaction.ctrlCClearsAskOther,
    readOwner,
    isInputSuppressed: isSessionSwitchPending,
    queuedPromptCount,
    activeBackgroundTaskCount,
    promptRef: promptInputRef,
    askRef: askQuestionRef,
  });

  const footerNotice =
    exitNotice ??
    statusNotice ??
    promptCtrl.localCommands.footer(activeSessionId) ??
    (turnStatus?.isHiddenTurn ? "Refreshing the Planner cache…" : null);

  const activeMascotState = chrome ? mapStatusToMascot(chrome.status) : "idle";
  const activeAccentColor = activeMeta.accentColor;
  const sessionModelId = chrome?.modelId ?? "";
  const sessionThoughtLevel = chrome?.thoughtLevel;
  const isCustomOrchestratorActive = chrome?.role === "planner";
  const themeModelId = isCustomOrchestratorActive ? "orchestrator" : sessionModelId;
  const themeEffort = isCustomOrchestratorActive ? undefined : sessionThoughtLevel;

  const orchestratorPair = useMemo(
    () => buildOrchestratorArtPair(chrome, localConfig.orchestrator),
    [chrome, localConfig.orchestrator],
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

  const isCurrentOverlay = useCallback(
    (instanceId: number) => readInteractionState().overlay?.instanceId === instanceId,
    [readInteractionState],
  );
  const overlayHandlers = useOverlayHandlers({
    isCurrentOverlay,
    closeOverlay,
    openDefaultModelPicker,
    reopenConfigSettings,
    setOverlay,
    navigateToolView,
    setBannerError,
    actions,
    config,
    submission: promptCtrl.submission,
    restorePrompt: promptCtrl.promptWiring.restorePrompt,
    handleCopyTarget: promptCtrl.promptWiring.handleCopyTarget,
    handleCopyToolView: promptCtrl.promptWiring.handleCopyToolView,
    handleQuoteToolView: promptCtrl.promptWiring.handleQuoteToolView,
    bumpHistoryRevision: promptCtrl.promptWiring.bumpHistoryRevision,
  });

  const activeTitle = activeMeta.title;
  const headerVersion = props.agyVersion ?? chrome?.agentInfoVersion;
  const headerElement = useMemo(
    () =>
      chrome && layout.headerMode !== "hidden"
        ? React.createElement(Header, {
            agyVersion: headerVersion,
            session: chrome,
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
      chrome,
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

  const expansionStoreRef = useRef<Map<string, SessionExpansion>>(new Map());

  const actionsContext = useMemo<AppActionsContextValue>(
    () => ({
      store,
      client,
      workspaceRoot,
      launchFolder,
      mouseEnabled,
      remoteControl,
      statsStore: props.statsStore,
      localHistoryStore,
      checkpointService: props.checkpointService,
      appVersion: props.appVersion,
      agyVersion: props.agyVersion,
      detectedBackground: props.detectedBackground ?? "dark",
      imagesSupported: promptCtrl.imagesSupported,
      editDraft: promptCtrl.editDraft,
      promptInputRef,
      agentsDraftBinding: sessionDrafts.agentsBinding,
      agentsStashRef: sessionDrafts.agentsStashRef,
      askQuestionRef,
      transcriptViewRef,
      transcriptBridgeRef,
      expansionStoreRef,
      searchConsumedKeyRef,
      overlayHandlers,
      closeOverlayKeepBanner,
      onRemovePersistedSession: openSessions.removePersistedSession,
      onCycleMode: actions.cycleMode,
      onForceSend: promptCtrl.submission.handleForceSend,
      onSubmitEmpty: promptCtrl.submission.handleSubmitEmpty,
      onRecallQueued: promptCtrl.submission.handleRecallQueued,
      onFocusQueue: promptCtrl.submission.handleFocusQueue,
      onSwitchSession: handleSwitchSession,
      onBlurQueue: handleBlurQueueDispatch,
      readCanHandleQueueInput,
      readLiveActiveQueue,
      markQueueKeyConsumed,
      onQueueEdit: promptCtrl.submission.handleQueueEdit,
      onQueueRemove: promptCtrl.submission.handleQueueRemove,
      onQueueMove: promptCtrl.submission.handleQueueMove,
      onQueueTogglePause: promptCtrl.submission.handleQueueTogglePause,
      onQueueForceSend: promptCtrl.submission.handleQueueForceSend,
      onQueueClear: promptCtrl.submission.handleQueueClear,
      showStatusNotice,
      handleCopySelection: promptCtrl.promptWiring.handleCopySelection,
      readOwner,
      isSessionSwitchPending,
      dispatch,
      readCanHandlePromptInput,
      readIsTurnRunning,
      consumeSearchKey,
      handleShellActiveChange,
      chordController,
      handlePromptEscape,
      handlePromptEscapeIdle,
      handleRunLocalCommand: promptCtrl.handleRunLocalCommand,
      handleSelectPermission,
      handleCancelPermission,
      handleSubmitAskQuestion,
      handleDismissAskQuestion,
    }),
    [
      store,
      client,
      workspaceRoot,
      launchFolder,
      mouseEnabled,
      remoteControl,
      props.statsStore,
      localHistoryStore,
      props.checkpointService,
      props.appVersion,
      props.agyVersion,
      props.detectedBackground,
      promptCtrl.imagesSupported,
      promptCtrl.editDraft,
      sessionDrafts.agentsBinding,
      sessionDrafts.agentsStashRef,
      overlayHandlers,
      closeOverlayKeepBanner,
      openSessions.removePersistedSession,
      actions.cycleMode,
      promptCtrl.submission.handleForceSend,
      promptCtrl.submission.handleSubmitEmpty,
      promptCtrl.submission.handleRecallQueued,
      promptCtrl.submission.handleFocusQueue,
      handleSwitchSession,
      handleBlurQueueDispatch,
      readCanHandleQueueInput,
      readLiveActiveQueue,
      markQueueKeyConsumed,
      promptCtrl.submission.handleQueueEdit,
      promptCtrl.submission.handleQueueRemove,
      promptCtrl.submission.handleQueueMove,
      promptCtrl.submission.handleQueueTogglePause,
      promptCtrl.submission.handleQueueForceSend,
      promptCtrl.submission.handleQueueClear,
      showStatusNotice,
      promptCtrl.promptWiring.handleCopySelection,
      readOwner,
      isSessionSwitchPending,
      dispatch,
      readCanHandlePromptInput,
      readIsTurnRunning,
      consumeSearchKey,
      handleShellActiveChange,
      chordController,
      handlePromptEscape,
      handlePromptEscapeIdle,
      promptCtrl.handleRunLocalCommand,
      handleSelectPermission,
      handleCancelPermission,
      handleSubmitAskQuestion,
      handleDismissAskQuestion,
    ],
  );

  return {
    actionsContext,
    showHints: localConfig.showHints,
    sessionSlice: {
      chrome,
      agentMeta,
      activity,
      sessionFolder,
      activeAccentColor,
      activeTitle,
      activeMascotState,
      persistedSessions: openSessions.persistedSessions,
      orchestratorPair,
      hasMessages,
      isTurnRunning,
      hasActiveBackgroundTasks,
      activeTurnId,
      pendingPermission,
      permissionDetailLines,
      pendingAskQuestion,
      pendingAskQuestions,
    },
    chromeSlice: {
      localConfig,
      activeAutoCompact,
      quotaState,
      remoteStatus,
      newSessionDefaults,
      themeModelId,
      themeEffort,
      themeBackground,
      themeColorblind,
      effortBorderLabel,
      headerScrollsWithChat,
      headerElement,
      backgroundAttention,
      banner,
      bannerHeight,
      footerNotice,
    },
    layoutSlice: {
      columns,
      rows,
      sessionsRows,
      layout,
      queueRows,
      promptBoxRef,
    },
    overlaySlice: {
      overlay: effectiveOverlay,
      interaction,
      searchActive,
    },
    promptSlice: {
      sharedPromptProps: promptCtrl.sharedPromptProps,
      activeQueue,
      queuePaused: activeSessionId ? promptCtrl.submission.isQueuePaused(activeSessionId) : false,
      shellSessions: promptCtrl.localCommands.sessions,
      hasPromptDraft:
        activeSessionId !== null &&
        (hasDraftContent(sessionDrafts.readDraft({ kind: "session", sessionId: activeSessionId })) ||
          (promptCtrl.localCommands.sessions.get(promptSessionKey)?.draft?.trim().length ?? 0) > 0 ||
          (promptInputRef.current?.hasDraft(promptSessionKey) ?? false)),
    },
  };
}
