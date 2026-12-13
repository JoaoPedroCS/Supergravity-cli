import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { InternalErrorChannel } from "./app/internal-errors.js";
import { useInternalErrors } from "./app/use-internal-errors.js";
import { Box, Text, useBoxMetrics, type DOMElement } from "ink";
import type { AcpClient } from "../acp/client.js";
import type { QuotaManager } from "../acp/quota.js";
import type { RemoteControl } from "../acp/remote-control.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import { findPendingAskQuestions } from "../store/ask-question.js";
import type { LocalConfigStore, OrchestratorConfig } from "../store/local-config.js";
import {
  historyReadKeys,
  mergePromptHistory,
  type LocalHistoryStore,
} from "../store/local-history.js";
import type { LocalOpenSessionsStore } from "../store/local-open-sessions.js";
import type { LocalStatsStore } from "../store/local-stats.js";
import type { SessionStore } from "../store/session-store.js";
import { isSessionTurnRunning } from "../store/session-transitions.js";
import { onStateWriteError } from "../store/state-file.js";
import type { AvailableCommand, PromptImage, SessionState } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import {
  writeClipboardText as defaultWriteClipboardText,
  type ClipboardContent,
} from "../input/clipboard.js";
import { MASCOT_MIN_COLUMNS } from "./layout-rect.js";
import type { AskQuestionPickerHandle } from "./AskQuestionPicker.js";
import { ChatStream } from "./ChatStream.js";
import { copyNotice, type ClipboardTextWriter, type CopyTarget } from "./copy-targets.js";
import { formatWorkspaceFolderName, Header } from "./Header.js";
import { buildPermissionDetailLines } from "./permission-details.js";
import { ActivityDock, activityDockRows } from "./ActivityDock.js";
import { QueuedPrompts, queuedPromptRows } from "./QueuedPrompts.js";
import { Footer } from "./Footer.js";
import {
  bannerRows,
  ErrorBanner,
  NoSessionBanner,
  noSessionBannerRows,
  type BannerMessage,
} from "./ErrorBanner.js";
import {
  buildLiveBuilders,
  buildOrchestratorArtPair,
  buildOrchestratorFooterStatus,
} from "./orchestrator-display.js";
import {
  PromptInput,
  type PendingDraft,
  type PromptInputHandle,
} from "./PromptInput.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { mapStatusToMascot, resolveColorMode, resolveModelTheme, ThemeProvider } from "./theme.js";
import { useTerminalSize } from "./text-layout.js";
import { Welcome } from "./Welcome.js";
import { isBlockingOverlay, type Overlay } from "./app/overlay.js";
import { OverlayHost, type OverlayHandlers } from "./app/OverlayHost.js";
import { useCtrlCExit } from "./app/use-ctrl-c-exit.js";
import { useRedraw } from "./app/use-redraw.js";
import { useSuspendKey } from "./app/use-suspend-key.js";
import { useLocalCommands, type LocalCommandDeps } from "./app/use-local-commands.js";
import { useExternalEditor, type EditDraft } from "./use-external-editor.js";
import type { TerminalModes } from "./terminal-suspend.js";
import { TranscriptSearchHost } from "./app/TranscriptSearchHost.js";
import { useTranscriptSearch } from "./app/use-transcript-search.js";
import { refLabel } from "./checkout-sharing.js";
import { promptRestRows, useLayoutBudget } from "./app/use-layout-budget.js";
import { newSessionDefaultsFromConfig } from "./new-session.js";
import { useLocalConfig } from "./app/use-local-config.js";
import { useOpenSessions } from "./app/use-open-sessions.js";
import type { QueuedPrompt } from "./app/use-prompt-queue.js";
import { usePromptSubmission } from "./app/use-prompt-submission.js";
import { useQuotaAfterTurn } from "./app/use-quota-after-turn.js";
import { useSessionActions } from "./app/use-session-actions.js";
import { useAttention } from "./app/use-attention.js";
import {
  useActiveSession,
  useBadges,
  useLocalMeta,
  useQuotaState,
  useRemoteStatus,
} from "./app/use-store-snapshots.js";

export type AcpClientLike = Pick<
  AcpClient,
  | "createSession"
  | "listSessions"
  | "loadSession"
  | "reloadSession"
  | "forkSession"
  | "addDirectory"
  | "sendPrompt"
  | "cancelTurn"
  | "closeSession"
  | "setModel"
  | "setConfigOption"
  | "resolvePermission"
> &
  Partial<
    Pick<
      AcpClient,
      | "supportsImagePrompts"
      | "logout"
      | "isLoggedOut"
      | "restart"
      | "updateOrchestratorConfig"
      | "orchestrator"
    >
  >;

export interface AppProps {
  store: SessionStore;
  client: AcpClientLike;
  /** The project root (the git toplevel): groups `/resume` and the open-session rows. */
  workspaceRoot: string;
  /**
   * Where new sessions open: the launch folder, or `--cwd`. Defaults to `workspaceRoot`. Also the
   * folder `@` mentions, pasted relative paths and transcript labels use when no session has a cwd.
   */
  launchFolder?: string;
  /** Whether mouse-wheel scrolling is active (disabled via `--no-mouse`). */
  mouseEnabled?: boolean;
  /** Unified clipboard reader for Ctrl+V (injectable for tests). */
  readClipboardContent?: () => Promise<ClipboardContent>;
  /** Clipboard image reader for Ctrl+V (injectable for tests). */
  readClipboardImage?: () => Promise<PromptImage>;
  /** Clipboard text writer for `/copy` (injectable for tests). */
  writeClipboardText?: ClipboardTextWriter;
  /** How long a first Ctrl+C on an empty input keeps the exit armed (default 2 s). */
  ctrlCExitWindowMs?: number;
  /** Account quota manager (omitted in tests that do not exercise quota). */
  quotaManager?: QuotaManager;
  /** Remote-control daemon wrapper (`/remote-control`); omitted in tests. */
  remoteControl?: RemoteControl;
  /** Local persistent preferences (`config.json`), e.g. saved default effort. */
  localConfigStore?: LocalConfigStore;
  /** Local persistent workspace open sessions (`open-sessions.json`). */
  openSessionsStore?: LocalOpenSessionsStore;
  /** Local persistent prompt history (`history.json`). */
  localHistoryStore?: LocalHistoryStore;
  launchAutoCompact?: ParsedAutoCompactOverride | null;
  /** Local persistent usage stats store (`stats.jsonl`). */
  statsStore?: LocalStatsStore;
  /** App version string displayed in the Settings Status tab. */
  appVersion?: string;
  /** Detected agy CLI version string displayed in the Settings Status tab. */
  agyVersion?: string;
  /** Shown as the error banner at launch (e.g. a saved default that agy no longer offers). */
  startupWarning?: string;
  /** Internal errors the CLI survived (unhandled rejections), shown as the banner. */
  internalErrors?: InternalErrorChannel;
  /** The CLI's own terminal modes (mouse, auto-wrap), left and re-entered around Ctrl+Z. */
  terminalModes?: TerminalModes;
  /** Runs the external editor on a draft (injectable for tests). */
  editText?: EditDraft;
  /** Test seam for `!` commands (the Git environment lookup, the platform). */
  localCommandDeps?: LocalCommandDeps;
}

const DEFAULT_CTRL_C_EXIT_WINDOW_MS = 2000;
const STATUS_NOTICE_DURATION_MS = 2000;

const loadAskQuestionPicker = () =>
  import("./AskQuestionPicker.js").then(({ AskQuestionPicker }) => ({
    default: AskQuestionPicker,
  }));
const loadPermissionModal = () =>
  import("./PermissionModal.js").then(({ PermissionModal }) => ({
    default: PermissionModal,
  }));
const LazyAskQuestionPicker = React.lazy(loadAskQuestionPicker);
const LazyPermissionModal = React.lazy(loadPermissionModal);
const EMPTY_QUEUE: readonly QueuedPrompt[] = [];
const EMPTY_COMMANDS: AvailableCommand[] = [];

/**
 * Root Supergravity TUI application wiring `SessionStore`, `AcpClient`, and all UI views.
 */
export function App({
  store,
  client,
  workspaceRoot,
  launchFolder: launchFolderProp,
  mouseEnabled = true,
  readClipboardContent,
  readClipboardImage,
  writeClipboardText,
  ctrlCExitWindowMs = DEFAULT_CTRL_C_EXIT_WINDOW_MS,
  quotaManager,
  remoteControl,
  localConfigStore,
  openSessionsStore,
  localHistoryStore,
  launchAutoCompact = null,
  statsStore,
  appVersion,
  agyVersion,
  startupWarning,
  internalErrors,
  terminalModes,
  editText,
  localCommandDeps,
}: AppProps): React.JSX.Element {
  const activeSession = useActiveSession(store);
  const launchFolder = launchFolderProp ?? workspaceRoot;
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
  useRedraw();

  const promptStash = useRef<string | null>(null);
  const promptInputRef = useRef<PromptInputHandle>(null);
  const askQuestionRef = useRef<AskQuestionPickerHandle>(null);
  const promptBoxRef = useRef<DOMElement>(null);
  const promptMetrics = useBoxMetrics(promptBoxRef);
  const { columns, rows } = useTerminalSize();

  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [banner, setBanner] = useState<BannerMessage | null>(
    startupWarning ? { text: startupWarning, tone: "warning" } : null,
  );
  const setBannerError = useCallback(
    (message: string | null) =>
      setBanner(
        message === null ? null : { text: stripTerminalControls(message), tone: "error" },
      ),
    [],
  );
  useInternalErrors(internalErrors, setBannerError);
  useEffect(
    () =>
      onStateWriteError((message) =>
        setBanner((shown) => ({
          text: stripTerminalControls(shown ? `${shown.text} · ${message}` : message),
          tone: "warning",
        })),
      ),
    [],
  );
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [activeAutoCompact, setActiveAutoCompact] = useState<ParsedAutoCompactOverride | null>(
    launchAutoCompact,
  );
  const [pendingDraft, setPendingDraft] = useState<PendingDraft | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const bumpHistoryRevision = useCallback(() => setHistoryRevision((n) => n + 1), []);
  const nextDraftIdRef = useRef(0);
  const statusNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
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
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (statusNoticeTimerRef.current) {
        clearTimeout(statusNoticeTimerRef.current);
      }
    };
  }, []);

  const showStatusNotice = useCallback((message: string) => {
    if (statusNoticeTimerRef.current) {
      clearTimeout(statusNoticeTimerRef.current);
    }
    setStatusNotice(message);
    const timer = setTimeout(() => {
      statusNoticeTimerRef.current = null;
      if (mountedRef.current) {
        setStatusNotice(null);
      }
    }, STATUS_NOTICE_DURATION_MS);
    timer.unref?.();
    statusNoticeTimerRef.current = timer;
  }, []);

  const editDraft = useExternalEditor(terminalModes, editText);
  useSuspendKey(
    terminalModes,
    () => store.listSessions().some((session) => isSessionTurnRunning(session.status)),
    showStatusNotice,
  );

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

  const pendingAskQuestions = useMemo(
    () => findPendingAskQuestions(activeSession),
    [activeSession],
  );
  const pendingPermission = activeSession?.pendingPermission ?? null;
  const colorMode = useMemo(() => resolveColorMode(), []);
  const permissionDetailLines = useMemo(
    () =>
      pendingPermission === null
        ? []
        : buildPermissionDetailLines(
            pendingPermission,
            Math.max(10, columns - 6),
            colorMode,
            activeSession?.cwd || launchFolder,
          ),
    [pendingPermission, columns, colorMode, activeSession?.cwd, launchFolder],
  );
  const hasOverlay =
    isBlockingOverlay(overlay) ||
    pendingPermission !== null ||
    pendingAskQuestions !== null;

  const activeSessionId = activeSession?.sessionId ?? null;
  const localCommands = useLocalCommands(store, (id) => store.getSession(id)?.cwd || launchFolder, showStatusNotice, localCommandDeps);
  const activeSessionRef = useRef<SessionState | null>(activeSession);
  activeSessionRef.current = activeSession;
  // The tool viewer yields to a permission or a question (they stay pending) and to another session.
  const viewedSessionId = overlay?.kind === "tool_view" ? overlay.target.sessionId : null;
  const askingUser = pendingPermission !== null || pendingAskQuestions !== null;
  useEffect(() => {
    if (viewedSessionId !== null && (askingUser || viewedSessionId !== activeSessionId)) {
      setOverlay((current) => (current?.kind === "tool_view" ? null : current));
    }
  }, [viewedSessionId, askingUser, activeSessionId]);
  const transcript = useTranscriptSearch(activeSession, sessionFolder, askingUser, setOverlay, showStatusNotice);
  const searching = transcript.search !== null;
  const view = { columns, expanded: transcript.expanded, find: transcript.find, overrides: transcript.overrides };
  const transcriptViewRef = useRef(view);
  transcriptViewRef.current = view;

  const isTurnRunning =
    activeSession !== null && isSessionTurnRunning(activeSession.status);

  useEffect(() => {
    if (!activeSessionId) {
      // The Sessions overlay is the way back to a session, so it stays open.
      setOverlay((current) => (current?.kind === "sessions" ? current : null));
    }
  }, [activeSessionId]);

  const closeOverlay = useCallback(() => {
    setBannerError(null);
    setOverlay(null);
  }, []);
  const closeOverlayKeepBanner = useCallback(() => setOverlay(null), []);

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

  const openDefaultModelPicker = useCallback(() => {
    setBannerError(null);
    setOverlay({ kind: "default_model_picker" });
  }, []);
  const reopenConfigSettings = useCallback(() => {
    setOverlay({ kind: "settings", tab: "config" });
  }, []);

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
    writeClipboardText,
    setOverlay,
    setBannerError,
    toggleQuota: config.toggleQuota,
    updateConfig: config.updateConfig,
    showStatusNotice,
    promptInputRef,
    onRestoreDraft: restoreDraft,
    onRemovePersistedSession: openSessions.removePersistedSession,
    localHistoryStore,
    onHistoryRecorded: bumpHistoryRevision,
  });

  const historyEntriesRef = useRef<string[]>([]);
  const historyEntries = useMemo(() => {
    const persisted =
      localHistoryStore?.list(historyReadKeys(activeSession?.cwd || launchFolder, workspaceRoot)) ?? [];
    const sessionPrompts: string[] = [];
    if (activeSession) {
      for (const entry of activeSession.entries) {
        if (entry.role === "user" && !entry.hidden) {
          sessionPrompts.push(entry.text);
        }
      }
    }
    const next = mergePromptHistory(persisted, sessionPrompts);
    const prev = historyEntriesRef.current;
    // Streaming replaces `entries` on every chunk; keep the identity so the memoized prompt skips it.
    if (next.length !== prev.length || next.some((entry, i) => entry !== prev[i])) {
      historyEntriesRef.current = next;
    }
    return historyEntriesRef.current;
  }, [activeSession?.cwd, activeSession?.entries, localHistoryStore, workspaceRoot, launchFolder, historyRevision]);

  const handleOpenSwitcher = useCallback(() => {
    setBannerError(null);
    setOverlay({ kind: "sessions", focus: "open" });
  }, []);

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

  const activeQueue =
    (activeSessionId && submission.queues.get(activeSessionId)) || EMPTY_QUEUE;
  const bannerHeight = bannerRows(banner, columns);
  const hasMessages =
    activeSession !== null &&
    (activeSession.entries.length > 0 || activeSession.activeTurn !== null);
  const headerScrollsWithChat = !localConfig.stickyHeader && hasMessages;
  const mascotFitsWidth = columns >= MASCOT_MIN_COLUMNS;
  const {
    tooSmall,
    headerMode,
    bannerForm,
    promptMaxRows,
    showHeaderMascot,
    overlayBudgetRows,
    permissionDetailRows,
    permissionForm,
    dockMaxRows,
  } = useLayoutBudget({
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
    ...(pendingPermission !== null && overlay === null
      ? {
          permissionDetailLineCount: permissionDetailLines.length,
        }
      : {}),
  });
  // Queued prompts keep their rows first; the activity dock gives up rows before them.
  const queueRows = Math.min(queuedPromptRows(activeQueue.length), dockMaxRows);

  let queuedPromptCount = 0;
  for (const queue of submission.queues.values()) queuedPromptCount += queue.length;
  const { exitNotice } = useCtrlCExit({
    exitWindowMs: ctrlCExitWindowMs,
    // The too-small screen hides the prompt and picker, so Ctrl+C never clears them unseen.
    overlayOpen: hasOverlay || searching || tooSmall,
    askOpen: !tooSmall && pendingAskQuestions !== null,
    queuedPromptCount,
    promptRef: promptInputRef,
    askRef: askQuestionRef,
  });
  const footerNotice =
    exitNotice ??
    statusNotice ??
    localCommands.footer(activeSessionId) ??
    (activeSession?.activeTurn?.hidden ? "Refreshing the Planner cache…" : null);
  const exitNoticeLine = footerNotice ? (
    <Box flexShrink={0} paddingX={1}>
      <Text dimColor>{footerNotice}</Text>
    </Box>
  ) : null;

  const activeMascotState = activeSession
    ? mapStatusToMascot(activeSession.status)
    : "idle";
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
    () => resolveModelTheme(themeModelId, themeEffort).accent,
    [themeModelId, themeEffort],
  );
  const effortBorderLabel = useMemo(() => {
    if (!headerScrollsWithChat || !sessionThoughtLevel) {
      return undefined;
    }
    return modelAccent
      ? { text: sessionThoughtLevel, color: modelAccent }
      : { text: sessionThoughtLevel };
  }, [headerScrollsWithChat, sessionThoughtLevel, modelAccent]);

  const copyTextWithNotice = useCallback(
    (text: string, notice: string) => {
      const write = writeClipboardText ?? defaultWriteClipboardText;
      void write(text)
        .then((osc52Only) => showStatusNotice(copyNotice(osc52Only, notice)))
        .catch((error) => setBannerError(errorMessage(error)));
    },
    [showStatusNotice, writeClipboardText],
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

  const overlayHandlers = useMemo<OverlayHandlers>(
    () => ({
      onClose: closeOverlay,
      onSelectModelAndEffort: actions.selectModelAndEffort,
      onSelectCustomOrchestrator: actions.selectCustomOrchestrator,
      onOpenDefaultModelPicker: openDefaultModelPicker,
      onSelectDefaultModel: actions.selectDefaultModel,
      onSelectDefaultCustomOrchestrator: actions.selectDefaultCustomOrchestrator,
      onSelectNewSessionCustomOrchestrator: actions.selectNewSessionCustomOrchestrator,
      onCloseDefaultModelPicker: reopenConfigSettings,
      onSelectConfig: actions.selectConfig,
      onSelectColor: actions.selectColor,
      onSelectEffort: actions.selectEffort,
      onUpdateConfig: config.updateConfig,
      onRefreshQuota: config.refreshQuota,
      onError: setBannerError,
      onLogoutResult: setBannerError,
      onRestorePrompt: restorePrompt,
      onCopyTarget: handleCopyTarget,
      onConfirmInit: submission.sendInitPrompt,
      onConfirmRestart: submission.restartBackend,
      onSessionlessSlash: submission.runSessionlessSlash,
      onHistoryRecorded: bumpHistoryRevision,
      onNavigateToolView: (target) => setOverlay({ kind: "tool_view", target }),
    }),
    [
      closeOverlay,
      actions.selectModelAndEffort,
      actions.selectCustomOrchestrator,
      openDefaultModelPicker,
      actions.selectDefaultModel,
      actions.selectDefaultCustomOrchestrator,
      actions.selectNewSessionCustomOrchestrator,
      reopenConfigSettings,
      actions.selectConfig,
      actions.selectColor,
      actions.selectEffort,
      config.updateConfig,
      config.refreshQuota,
      restorePrompt,
      handleCopyTarget,
      submission.sendInitPrompt,
      submission.restartBackend,
      submission.runSessionlessSlash,
      bumpHistoryRevision,
    ],
  );

  const activeTitle = activeSession
    ? localMeta[activeSession.sessionId]?.title
    : undefined;
  const branch = activeSession ? refLabel(store.getCheckout(activeSession.cwd)) : undefined;
  const headerElement = useMemo(
    () =>
      activeSession && headerMode !== "hidden" ? (
        <Header
          session={activeSession}
          overrideTitle={activeTitle}
          chrome={localConfig.chrome}
          branch={branch}
          accentColor={activeAccentColor}
          showMascot={showHeaderMascot}
          mode={headerMode}
          columns={columns}
          mouseEnabled={mouseEnabled}
          {...(orchestratorPair ? { orchestratorPair } : {})}
        />
      ) : undefined,
    [
      activeSession,
      activeTitle,
      branch,
      localConfig.chrome,
      activeAccentColor,
      showHeaderMascot,
      headerMode,
      columns,
      mouseEnabled,
      orchestratorPair,
    ],
  );

  const sessionsRows = Math.max(0, rows - bannerHeight - (footerNotice ? 1 : 0));
  const imagesSupported = client.supportsImagePrompts?.() ?? false;

  const renderOverlay = (open: Overlay): React.JSX.Element => (
    <OverlayHost
      imagesSupported={imagesSupported}
      editDraft={editDraft}
      overlay={open}
      session={activeSession}
      store={store}
      client={client}
      workspaceRoot={workspaceRoot}
      launchFolder={launchFolder}
      columns={columns}
      sessionsRows={sessionsRows}
      mascotState={activeMascotState}
      mouseEnabled={mouseEnabled}
      overlayBudgetRows={overlayBudgetRows}
      hasMessages={hasMessages}
      localConfig={localConfig}
      localMeta={localMeta}
      persistedSessions={openSessions.persistedSessions}
      onRemovePersistedSession={openSessions.removePersistedSession}
      accentColor={activeAccentColor}
      launchAutoCompact={activeAutoCompact}
      quotaState={quotaState}
      remoteControl={remoteControl}
      remoteStatus={remoteStatus}
      newSessionDefaults={newSessionDefaults}
      statsStore={statsStore}
      appVersion={appVersion}
      agyVersion={agyVersion}
      localHistoryStore={localHistoryStore}
      handlers={overlayHandlers}
    />
  );

  if (overlay?.kind === "sessions") {
    return (
      <Box flexDirection="column" width={columns} height={rows}>
        {banner ? <ErrorBanner banner={banner} columns={columns} /> : null}
        {renderOverlay(overlay)}
        {exitNoticeLine}
      </Box>
    );
  }

  if (!activeSession) {
    return (
      <ThemeProvider modelId="" effort={undefined}>
        <Box flexDirection="column" width={columns} height={rows}>
          {banner ? (
            <ErrorBanner banner={banner} columns={columns} fixedHeight={false} />
          ) : null}
          <NoSessionBanner />
          {overlay !== null ? renderOverlay(overlay) : null}
          <PromptInput
            chrome={localConfig.chrome}
            ref={promptInputRef}
            stash={promptStash}
            disabled={hasOverlay}
            mouseEnabled={mouseEnabled}
            isTurnRunning={false}
            availableCommands={EMPTY_COMMANDS}
            columns={columns}
            rows={rows}
            maxRows={Math.max(
              promptRestRows(localConfig.chrome),
              rows - bannerHeight - noSessionBannerRows(columns) - (footerNotice ? 1 : 0),
            )}
            pendingDraft={pendingDraft}
            onPendingDraftConsumed={clearPendingDraft}
            workspaceRoot={sessionFolder}
            sessionKey={promptSessionKey}
            fileIcons={localConfig.fileIcons}
            onSubmit={submission.handleSubmitPrompt}
            onCancel={submission.handleCancelTurn}
            onOpenSwitcher={handleOpenSwitcher}
            onOpenHelp={submission.handleOpenHelp}
            historyEntries={historyEntries}
            imagesSupported={imagesSupported}
            editDraft={editDraft}
            onAttachError={setBannerError}
            onCopySelection={handleCopySelection}
            {...(readClipboardContent ? { readClipboardContent } : {})}
            {...(readClipboardImage ? { readClipboardImage } : {})}
          />
          {exitNoticeLine}
        </Box>
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider
      modelId={themeModelId}
      effort={themeEffort}
    >
      <Box flexDirection="column" width={columns} height={rows}>
        {tooSmall ? (
          <Box flexGrow={1} paddingX={1}>
            <Text wrap="truncate">
              {pendingPermission !== null
                ? "Terminal too small · an approval is pending"
                : "Terminal too small"}
            </Text>
          </Box>
        ) : null}
        <Box
          display={tooSmall ? "none" : "flex"}
          flexDirection="column"
          flexGrow={1}
          overflow="hidden"
        >
          {headerScrollsWithChat ? null : headerElement}

          {banner ? (
            <ErrorBanner banner={banner} columns={columns} oneLine={bannerForm === "line"} />
          ) : null}

          {hasMessages ? (
            <ChatStream
              key={activeSession.sessionId}
              entries={activeSession.entries}
              activeTurn={activeSession.activeTurn}
              hideTrailingChoices={pendingAskQuestions !== null}
              headerNode={headerScrollsWithChat ? headerElement : undefined}
              scrollKeysActive={!tooSmall && overlay === null && pendingPermission === null}
              mouseScrollActive={mouseEnabled && overlay === null}
              workspaceRoot={sessionFolder}
              fileIcons={localConfig.fileIcons}
              chatDetail={localConfig.chatDetail}
              ref={transcript.stream}
              match={transcript.match}
              transcriptExpanded={transcript.expanded}
              expansionOverrides={transcript.overrides}
              columns={columns}
              onCopySelection={handleCopySelection}
            />
          ) : (
            <Welcome
              modelId={activeSession.modelId}
              modelName={
                activeSession.availableModels.find((m) => m.modelId === activeSession.modelId)?.name
              }
              effort={activeSession.thoughtLevel}
              availableModels={activeSession.availableModels}
              {...(orchestratorPair ? { orchestratorPair } : {})}
              workspaceName={formatWorkspaceFolderName(activeSession.cwd)}
              columns={columns}
              mascotState={activeMascotState}
              showMascot={true}
              mouseEnabled={mouseEnabled}
              showModelLine={headerMode === "line" || headerMode === "hidden"}
            />
          )}

          {tooSmall ? null : overlay !== null ? (
            renderOverlay(overlay)
          ) : pendingPermission !== null ? (
            <React.Suspense fallback={null}>
              <LazyPermissionModal
                permission={pendingPermission}
                detailLines={permissionDetailLines}
                maxDetailRows={permissionDetailRows}
                form={permissionForm}
                columns={columns}
                rows={rows}
                hasPromptDraft={promptInputRef.current?.hasDraft() ?? false}
                onSelect={actions.selectPermission}
                onCancel={actions.cancelPermission}
              />
            </React.Suspense>
          ) : pendingAskQuestions !== null ? (
            <React.Suspense fallback={null}>
              <LazyAskQuestionPicker
                ref={askQuestionRef}
                key={`ask-${activeSession.sessionId}`}
                questions={pendingAskQuestions}
                maxHeightRows={overlayBudgetRows}
                columns={columns}
                onSubmit={actions.submitAskQuestion}
                onDismiss={actions.dismissAskQuestion}
              />
            </React.Suspense>
          ) : null}

          <ActivityDock
            session={activeSession}
            liveBuilders={liveBuilders}
            maxRows={dockMaxRows - queueRows}
            {...(activeAccentColor ? { accentColor: activeAccentColor } : {})}
          />

          <QueuedPrompts
            prompts={activeQueue}
            paused={submission.isQueuePaused(activeSession.sessionId)}
            maxRows={queueRows}
          />

          <TranscriptSearchHost controller={transcript} active={!tooSmall && !hasOverlay} columns={columns} />
          <Box ref={promptBoxRef} display={searching ? "none" : "flex"} flexDirection="column" flexShrink={0}>
            <PromptInput
              chrome={localConfig.chrome}
              ref={promptInputRef}
              stash={promptStash}
              disabled={hasOverlay || searching || tooSmall}
              mouseEnabled={mouseEnabled}
              isTurnRunning={isTurnRunning}
              availableCommands={activeSession.availableCommands}
              accentColor={activeAccentColor}
              {...(effortBorderLabel ? { borderLabel: effortBorderLabel } : {})}
              columns={columns}
              rows={rows}
              maxRows={promptMaxRows}
              pendingDraft={pendingDraft}
              onPendingDraftConsumed={clearPendingDraft}
              workspaceRoot={sessionFolder}
              sessionKey={promptSessionKey}
              fileIcons={localConfig.fileIcons}
              onSubmit={submission.handleSubmitPrompt}
              onForceSend={submission.handleForceSend}
              onSubmitEmpty={submission.handleSubmitEmpty}
              onRecallQueued={submission.handleRecallQueued}
              onCancel={submission.handleCancelTurn}
              onOpenSwitcher={handleOpenSwitcher}
              onOpenHelp={submission.handleOpenHelp}
              onCycleMode={actions.cycleMode}
              historyEntries={historyEntries}
              imagesSupported={imagesSupported}
              editDraft={editDraft}
              chordKeys
              turnKey={activeSession.activeTurn?.id ?? null}
              onNotice={showStatusNotice}
              shellSessions={localCommands.sessions}
              onRunCommand={(command) => localCommands.run(activeSession.sessionId, command)}
              onEscape={() => localCommands.handleEscape(activeSession.sessionId)}
              onAttachError={setBannerError}
              onCopySelection={handleCopySelection}
              {...(readClipboardContent ? { readClipboardContent } : {})}
              {...(readClipboardImage ? { readClipboardImage } : {})}
            />
          </Box>
        </Box>

        <Footer
          modeId={activeSession.modeId}
          availableModes={activeSession.availableModes}
          contextUsage={activeSession.contextUsage}
          modelId={activeSession.modelId}
          notice={footerNotice}
          isTurnRunning={isTurnRunning}
          quotaState={quotaState}
          remoteActive={remoteStatus?.state === "active"}
          backgroundAttention={backgroundAttention}
          orchestratorStatus={orchestratorStatus}
          launchAutoCompact={activeAutoCompact}
          columns={columns}
        />
      </Box>
    </ThemeProvider>
  );
}
