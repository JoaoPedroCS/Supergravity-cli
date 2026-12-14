import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBoxMetrics, type DOMElement } from "ink";
import { findPendingAskQuestions } from "../../store/ask-question.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import type { OrchestratorConfig } from "../../store/local-config.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import type { SessionState } from "../../types/acp.js";
import type { AppProps } from "../App.js";
import { activityDockRows } from "../ActivityDock.js";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import { computeCheckoutSharing, mergeOpenSessionBadges, refLabel } from "../checkout-sharing.js";
import { bannerRows } from "../ErrorBanner.js";
import { Header } from "../Header.js";
import { MASCOT_MIN_COLUMNS } from "../layout-rect.js";
import { newSessionDefaultsFromConfig } from "../new-session.js";
import { buildLiveBuilders, buildOrchestratorArtPair, buildOrchestratorFooterStatus } from "../orchestrator-display.js";
import { buildPermissionDetailLines } from "../permission-details.js";
import type { PromptInputHandle } from "../PromptInput.js";
import { queuedPromptRows } from "../QueuedPrompts.js";
import { resolveValidSessionColor } from "../session-colors.js";
import {
  mapStatusToMascot,
  resolveColorMode,
  resolveModelTheme,
  resolveSemanticPalette,
  type ThemeBackground,
} from "../theme.js";
import { useTerminalSize } from "../text-layout.js";
import { useExternalEditor } from "../use-external-editor.js";
import type { MainPromptSharedProps } from "./MainPrompt.js";
import { isBlockingOverlay } from "./overlay.js";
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
  // The folder the active session works in: `@` mentions, pasted relative paths and transcript
  // path labels resolve from here. The prompt is not keyed by session, so its key says when
  // the session or folder changed and reads still in flight must be dropped.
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

  const pendingAskQuestions = useMemo(() => findPendingAskQuestions(activeSession), [activeSession]);
  const pendingPermission = activeSession?.pendingPermission ?? null;
  const colorMode = useMemo(() => resolveColorMode(), []);

  const activeSessionId = activeSession?.sessionId ?? null;
  const localCommands = useLocalCommands(store, launchFolder, showStatusNotice, props.localCommandDeps);
  const activeSessionRef = useRef<SessionState | null>(activeSession);
  activeSessionRef.current = activeSession;
  const askingUser = pendingPermission !== null || pendingAskQuestions !== null;

  const {
    overlay,
    setOverlay,
    closeOverlay,
    closeOverlayKeepBanner,
    openDefaultModelPicker,
    reopenConfigSettings,
    handleOpenSwitcher,
  } = useAppOverlayState({ firstLaunch: props.firstLaunch === true, activeSessionId, askingUser, setBannerError });

  const hasOverlay = isBlockingOverlay(overlay) || askingUser;
  const transcript = useTranscriptSearch(activeSession, sessionFolder, askingUser, setOverlay, showStatusNotice);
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

  const backgroundAttention = useAttention(badges, localConfig.notifications, overlay !== null);
  const newSessionDefaults = useMemo(
    () => newSessionDefaultsFromConfig(localConfig),
    [
      localConfig.defaultModel,
      localConfig.defaultEffort,
      localConfig.defaultRole,
      localConfig.defaultMode,
      localConfig.orchestrator,
    ],
  );
  const newSessionDefaultsRef = useRef(newSessionDefaults);
  newSessionDefaultsRef.current = newSessionDefaults;

  const openSessions = useOpenSessions({
    store,
    ...(openSessionsStore ? { openSessionsStore } : {}),
    workspaceRoot,
    activeSession,
  });

  // Keep open and unloaded persisted sessions' checkouts cached for the chat sharing warning
  // without re-reading folders that already have a result or an active lookup.
  const allOpenBadges = useMemo(
    () => mergeOpenSessionBadges(badges, openSessions.persistedSessions, localMeta, (cwd) => store.getCheckout(cwd)),
    [badges, openSessions.persistedSessions, localMeta, store],
  );
  const unloadedCheckoutCwds = useMemo(() => {
    const liveIds = new Set(badges.map((b) => b.sessionId));
    return openSessions.persistedSessions.filter((p) => !liveIds.has(p.sessionId)).map((p) => p.cwd);
  }, [badges, openSessions.persistedSessions]);
  const checkoutFolderKey = useMemo(
    () => [...new Set([...badges.map((b) => b.cwd), ...unloadedCheckoutCwds])].sort().join("\0"),
    [badges, unloadedCheckoutCwds],
  );
  useEffect(() => {
    if (overlay?.kind === "sessions") return;
    store.ensureCheckouts(unloadedCheckoutCwds);
    // checkoutFolderKey changes only when the set of open/unloaded folders changes.
  }, [store, checkoutFolderKey, overlay?.kind]);

  const sharedCheckoutWarning = useMemo(() => {
    if (!activeSession) return null;
    return computeCheckoutSharing(allOpenBadges, localMeta).describe(activeSession.sessionId);
  }, [activeSession, allOpenBadges, localMeta]);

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

  const liveBuilders = useMemo(
    () =>
      buildLiveBuilders({
        activeSession,
        orchestrator: client.orchestrator,
        store,
      }),
    [activeSession, badges, client.orchestrator, store],
  );
  const orchestratorStatus = useMemo(
    () =>
      buildOrchestratorFooterStatus({
        config: localConfig.orchestrator,
        activeSession,
        orchestrator: client.orchestrator,
      }),
    [localConfig.orchestrator, activeSession, badges, client.orchestrator],
  );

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
    promptWarningRows: sharedCheckoutWarning !== null ? 1 : 0,
    headerScrollsWithChat,
    headerSize: localConfig.headerSize,
    chrome: localConfig.chrome,
    searching,
    ...(promptMetrics.hasMeasured ? { promptRows: promptMetrics.height } : {}),
    dockWantedRows: activeSession
      ? activityDockRows(activeSession, liveBuilders) + queuedPromptRows(activeQueue.length)
      : 0,
    ...(pendingPermission !== null && overlay === null
      ? {
          permissionDetailLineCount: permissionDetailLines.length,
        }
      : {}),
  });
  // Queued prompts keep their rows first; the activity dock gives up rows before them.
  const queueRows = Math.min(queuedPromptRows(activeQueue.length), layout.dockMaxRows);

  let queuedPromptCount = 0;
  for (const queue of submission.queues.values()) queuedPromptCount += queue.length;
  const hasActiveBackgroundTasks = sessionHasActiveBackgroundTasks(activeSession);
  const activeBackgroundTaskCount = countActiveBackgroundTasks(store, client.orchestrator);
  const { exitNotice } = useCtrlCExit({
    exitWindowMs: ctrlCExitWindowMs,
    // The too-small screen hides the prompt and picker, so Ctrl+C never clears them unseen.
    overlayOpen: hasOverlay || searching || layout.tooSmall,
    askOpen: !layout.tooSmall && pendingAskQuestions !== null,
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
    overlay,
    hasOverlay,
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
    themeSemantic,
    sharedCheckoutWarning,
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
  };
}
