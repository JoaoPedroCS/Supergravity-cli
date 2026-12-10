import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Box, Text, useInput, useStdin } from "ink";
import type { AcpClient } from "../acp/client.js";
import type { QuotaManager } from "../acp/quota.js";
import type { RemoteControl } from "../acp/remote-control.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import { findPendingAskQuestions } from "../store/ask-question.js";
import type { LocalConfigStore, OrchestratorConfig } from "../store/local-config.js";
import {
  mergePromptHistory,
  type LocalHistoryStore,
} from "../store/local-history.js";
import type { LocalOpenSessionsStore } from "../store/local-open-sessions.js";
import type { LocalStatsStore } from "../store/local-stats.js";
import type { SessionStore } from "../store/session-store.js";
import { isSessionTurnRunning } from "../store/session-transitions.js";
import type { AvailableCommand, PromptImage, SessionState, SessionStatus } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import { stripTerminalControls } from "../util/sanitize.js";
import {
  writeClipboardText as defaultWriteClipboardText,
  type ClipboardContent,
} from "../input/clipboard.js";
import { MASCOT_MIN_COLUMNS } from "./layout-rect.js";
import type { AskQuestionPickerHandle } from "./AskQuestionPicker.js";
import { ChatStream } from "./ChatStream.js";
import type { CopyTarget } from "./copy-targets.js";
import { formatWorkspaceFolderName, Header } from "./Header.js";
import { buildPermissionDetailLines } from "./permission-details.js";
import { ActivityDock, activityDockRows } from "./ActivityDock.js";
import { QueuedPrompts, queuedPromptRows } from "./QueuedPrompts.js";
import { Footer, type BackgroundAttention } from "./Footer.js";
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
import { mapStatusToMascot, resolveModelTheme, ThemeProvider, useTheme } from "./theme.js";
import { useTerminalSize } from "./text-layout.js";
import { Welcome } from "./Welcome.js";
import { isBlockingOverlay, type Overlay } from "./app/overlay.js";
import { OverlayHost, type OverlayHandlers } from "./app/OverlayHost.js";
import { useCtrlCExit } from "./app/use-ctrl-c-exit.js";
import { useLayoutBudget } from "./app/use-layout-budget.js";
import { newSessionDefaultsFromConfig } from "./new-session.js";
import { useLocalConfig } from "./app/use-local-config.js";
import { useOpenSessions } from "./app/use-open-sessions.js";
import type { QueuedPrompt } from "./app/use-prompt-queue.js";
import { usePromptSubmission } from "./app/use-prompt-submission.js";
import { useQuotaAfterTurn } from "./app/use-quota-after-turn.js";
import { useSessionActions } from "./app/use-session-actions.js";
import { useQuotaState, useRemoteStatus } from "./app/use-store-snapshots.js";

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
  workspaceRoot: string;
  /** Whether mouse-wheel scrolling is active (disabled via `--no-mouse`). */
  mouseEnabled?: boolean;
  /** Unified clipboard reader for Ctrl+V (injectable for tests). */
  readClipboardContent?: () => Promise<ClipboardContent>;
  /** Clipboard image reader for Ctrl+V (injectable for tests). */
  readClipboardImage?: () => Promise<PromptImage>;
  /** Clipboard text writer for `/copy` (injectable for tests). */
  writeClipboardText?: (text: string) => Promise<void>;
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

function NoSessionBanner(): React.JSX.Element {
  const { accent, semantic } = useTheme();
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={semantic.borderSubtle}
      paddingX={1}
    >
      <Text bold color={accent}>
        Supergravity
      </Text>
      <Text dimColor>
        No active session. Press ← to open Sessions or create a new one.
      </Text>
    </Box>
  );
}

function ErrorBanner({
  message,
  fixedHeight = true,
}: {
  message: string;
  /** Keep the banner from shrinking when the terminal is short. */
  fixedHeight?: boolean;
}): React.JSX.Element {
  const { semantic } = useTheme();
  return (
    <Box
      {...(fixedHeight ? { flexShrink: 0 } : {})}
      borderStyle="round"
      borderColor={semantic.statusError}
      paddingX={1}
    >
      <Text color={semantic.statusError}>Error: {message}</Text>
    </Box>
  );
}

/**
 * Root Supergravity TUI application wiring `SessionStore`, `AcpClient`, and all UI views.
 */
export function App({
  store,
  client,
  workspaceRoot,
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
}: AppProps): React.JSX.Element {
  const subscribeActive = useCallback(
    (listener: () => void) => store.subscribeActive(listener),
    [store],
  );
  const getActiveSnapshot = useCallback(
    () => store.getActiveSession(),
    [store],
  );
  const activeSession = useSyncExternalStore(
    subscribeActive,
    getActiveSnapshot,
    getActiveSnapshot,
  );
  const subscribeLocalMeta = useCallback(
    (listener: () => void) => store.subscribeLocalMeta(listener),
    [store],
  );
  const getLocalMetaSnapshot = useCallback(
    () => store.getAllLocalMeta(),
    [store],
  );
  const localMeta = useSyncExternalStore(
    subscribeLocalMeta,
    getLocalMetaSnapshot,
    getLocalMetaSnapshot,
  );
  const subscribeBadges = useCallback(
    (listener: () => void) => store.subscribeBadges(listener),
    [store],
  );
  const getBadgesSnapshot = useCallback(() => store.getBadgeSummaries(), [store]);
  const badges = useSyncExternalStore(
    subscribeBadges,
    getBadgesSnapshot,
    getBadgesSnapshot,
  );

  const quotaState = useQuotaState(quotaManager);
  const remoteStatus = useRemoteStatus(remoteControl);

  useQuotaAfterTurn(activeSession, quotaManager);

  const promptInputRef = useRef<PromptInputHandle>(null);
  const askQuestionRef = useRef<AskQuestionPickerHandle>(null);
  const { columns, rows } = useTerminalSize();

  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(startupWarning ?? null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [activeAutoCompact, setActiveAutoCompact] = useState<ParsedAutoCompactOverride | null>(
    launchAutoCompact,
  );
  const [pendingDraft, setPendingDraft] = useState<PendingDraft | null>(null);
  const [expandedBySession, setExpandedBySession] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [historyRevision, setHistoryRevision] = useState(0);
  const bumpHistoryRevision = useCallback(() => setHistoryRevision((n) => n + 1), []);
  const nextDraftIdRef = useRef(0);
  const statusNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    const timer = setTimeout(() => {
      void loadPermissionModal();
      void loadAskQuestionPicker();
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

  const restoreDraft = useCallback((draft: Omit<PendingDraft, "id">) => {
    nextDraftIdRef.current += 1;
    setPendingDraft({ id: nextDraftIdRef.current, ...draft });
  }, []);

  const restorePrompt = useCallback(
    (text: string) => {
      restoreDraft({ text });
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
  const permissionDetailLines = useMemo(
    () =>
      pendingPermission === null
        ? []
        : buildPermissionDetailLines(
            pendingPermission,
            Math.max(10, columns - 6),
          ),
    [pendingPermission, columns],
  );
  const hasOverlay =
    isBlockingOverlay(overlay) ||
    pendingPermission !== null ||
    pendingAskQuestions !== null;

  const { exitNotice } = useCtrlCExit({
    exitWindowMs: ctrlCExitWindowMs,
    overlayOpen: hasOverlay,
    askOpen: pendingAskQuestions !== null,
    promptRef: promptInputRef,
    askRef: askQuestionRef,
  });
  const footerNotice = exitNotice ?? statusNotice;
  const exitNoticeLine = footerNotice ? (
    <Box flexShrink={0} paddingX={1}>
      <Text dimColor>{footerNotice}</Text>
    </Box>
  ) : null;

  const activeSessionId = activeSession?.sessionId ?? null;
  const activeSessionRef = useRef<SessionState | null>(activeSession);
  activeSessionRef.current = activeSession;
  const activeTranscriptExpanded = activeSessionId
    ? (expandedBySession.get(activeSessionId) ?? false)
    : false;
  const toggleTranscriptExpanded = useCallback(() => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) return;
    setExpandedBySession((prev) => {
      const nextExpanded = !(prev.get(sid) ?? false);
      const next = new Map(prev);
      next.set(sid, nextExpanded);
      showStatusNotice(
        nextExpanded
          ? "Expanded transcript details (Ctrl+O to collapse)"
          : "Collapsed transcript details (Ctrl+O to expand)",
      );
      return next;
    });
  }, [showStatusNotice]);

  useInput(
    (input, key) => {
      if (key.ctrl && !key.meta && !key.shift && input.toLowerCase() === "o") {
        toggleTranscriptExpanded();
      }
    },
    { isActive: overlay === null && activeSessionId !== null },
  );

  const { stdin } = useStdin();
  useEffect(() => {
    if (!stdin || overlay !== null || !activeSessionId) {
      return undefined;
    }
    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text === "\u001b[111;5u") {
        toggleTranscriptExpanded();
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [stdin, overlay, activeSessionId, toggleTranscriptExpanded]);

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

  const backgroundAttention = useMemo<BackgroundAttention>(() => {
    let needsApproval = 0;
    let needsInput = 0;
    for (const badge of badges) {
      if (badge.isActive) continue;
      if (badge.status === "waiting_approval") needsApproval += 1;
      else if (badge.status === "waiting_input" || badge.status === "error") needsInput += 1;
    }
    return { needsApproval, needsInput };
  }, [badges]);

  const prevBadgeStatusRef = useRef<Map<string, SessionStatus>>(new Map());
  const lastBellAtRef = useRef(0);
  useEffect(() => {
    const prev = prevBadgeStatusRef.current;
    const nextMap = new Map<string, SessionStatus>();
    let alertBadge: (typeof badges)[number] | null = null;
    for (const b of badges) {
      nextMap.set(b.sessionId, b.status);
      if (
        !b.isActive &&
        (b.status === "waiting_approval" || b.status === "waiting_input") &&
        prev.get(b.sessionId) !== b.status
      ) {
        alertBadge = b;
      }
    }
    prevBadgeStatusRef.current = nextMap;
    if (!alertBadge || localConfig.notifications === false || !process.stdout.isTTY) {
      return;
    }
    const now = Date.now();
    if (now - lastBellAtRef.current < 5_000) {
      return;
    }
    lastBellAtRef.current = now;
    const label =
      stripTerminalControls(alertBadge.overrideTitle ?? "").trim() ||
      stripTerminalControls(alertBadge.title ?? "").trim() ||
      "Background session";
    const reason = alertBadge.status === "waiting_approval" ? "needs approval" : "needs input";
    process.stdout.write(`\x07\x1b]9;Supergravity: ${label} ${reason}\x07`);
  }, [badges, localConfig.notifications]);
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

  const historyEntries = useMemo(() => {
    const cwd = activeSession?.cwd || workspaceRoot;
    const persisted = localHistoryStore?.list(cwd) ?? [];
    const sessionPrompts: string[] = [];
    if (activeSession) {
      for (const entry of activeSession.entries) {
        if (entry.role === "user" && !entry.hidden) {
          sessionPrompts.push(entry.text);
        }
      }
    }
    return mergePromptHistory(persisted, sessionPrompts);
  }, [activeSession?.cwd, activeSession?.entries, localHistoryStore, workspaceRoot, historyRevision]);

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
  const bannerRows = bannerError ? 3 : 0;
  const hasMessages =
    activeSession !== null &&
    (activeSession.entries.length > 0 || activeSession.activeTurn !== null);
  const headerScrollsWithChat = !localConfig.stickyHeader && hasMessages;
  const mascotFitsWidth = columns >= MASCOT_MIN_COLUMNS;
  const {
    compactHeader,
    showHeaderMascot,
    overlayBudgetRows,
    permissionDetailRows,
    dockMaxRows,
  } = useLayoutBudget({
    rows,
    columns,
    hasMessages,
    hasOverlay,
    hasError: Boolean(activeSession?.errorMessage),
    mascotFitsWidth,
    pendingPermission,
    bannerRows,
    headerScrollsWithChat,
    headerSize: localConfig.headerSize,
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
        .then(() => showStatusNotice(notice))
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
    ],
  );

  const activeTitle = activeSession
    ? localMeta[activeSession.sessionId]?.title
    : undefined;
  const headerElement = useMemo(
    () =>
      activeSession ? (
        <Header
          session={activeSession}
          overrideTitle={activeTitle}
          accentColor={activeAccentColor}
          showMascot={showHeaderMascot}
          compact={compactHeader}
          columns={columns}
          mouseEnabled={mouseEnabled}
          {...(orchestratorPair ? { orchestratorPair } : {})}
        />
      ) : undefined,
    [
      activeSession,
      activeTitle,
      activeAccentColor,
      showHeaderMascot,
      compactHeader,
      columns,
      mouseEnabled,
      orchestratorPair,
    ],
  );

  const sessionsRows = Math.max(0, rows - bannerRows - (footerNotice ? 1 : 0));
  const imagesSupported = client.supportsImagePrompts?.() ?? false;

  const renderOverlay = (open: Overlay): React.JSX.Element => (
    <OverlayHost
      overlay={open}
      session={activeSession}
      store={store}
      client={client}
      workspaceRoot={workspaceRoot}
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
      handlers={overlayHandlers}
    />
  );

  if (overlay?.kind === "sessions") {
    return (
      <Box flexDirection="column" width={columns} height={rows}>
        {bannerError ? <ErrorBanner message={bannerError} /> : null}
        {renderOverlay(overlay)}
        {exitNoticeLine}
      </Box>
    );
  }

  if (!activeSession) {
    return (
      <ThemeProvider modelId="" effort={undefined}>
        <Box flexDirection="column" width={columns} height={rows}>
          {bannerError ? (
            <ErrorBanner message={bannerError} fixedHeight={false} />
          ) : null}
          <NoSessionBanner />
          {overlay !== null ? renderOverlay(overlay) : null}
          <PromptInput
            ref={promptInputRef}
            disabled={hasOverlay}
            mouseEnabled={mouseEnabled}
            isTurnRunning={false}
            availableCommands={EMPTY_COMMANDS}
            columns={columns}
            rows={rows}
            pendingDraft={pendingDraft}
            onPendingDraftConsumed={clearPendingDraft}
            workspaceRoot={workspaceRoot}
            fileIcons={localConfig.fileIcons}
            onSubmit={submission.handleSubmitPrompt}
            onCancel={submission.handleCancelTurn}
            onOpenSwitcher={handleOpenSwitcher}
            onOpenHelp={submission.handleOpenHelp}
            historyEntries={historyEntries}
            imagesSupported={imagesSupported}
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
        {headerScrollsWithChat ? null : headerElement}

        {bannerError ? <ErrorBanner message={bannerError} /> : null}

        {hasMessages ? (
          <ChatStream
            key={activeSession.sessionId}
            entries={activeSession.entries}
            activeTurn={activeSession.activeTurn}
            hideTrailingChoices={pendingAskQuestions !== null}
            headerNode={headerScrollsWithChat ? headerElement : undefined}
            scrollKeysActive={pendingPermission === null}
            mouseScrollActive={mouseEnabled}
            workspaceRoot={workspaceRoot}
            fileIcons={localConfig.fileIcons}
            chatDetail={localConfig.chatDetail}
            transcriptExpanded={activeTranscriptExpanded}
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
          />
        )}

        {overlay !== null ? (
          renderOverlay(overlay)
        ) : pendingPermission !== null ? (
          <React.Suspense fallback={null}>
            <LazyPermissionModal
              permission={pendingPermission}
              detailLines={permissionDetailLines}
              maxDetailRows={permissionDetailRows}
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

        <PromptInput
          ref={promptInputRef}
          disabled={hasOverlay}
          mouseEnabled={mouseEnabled}
          isTurnRunning={isTurnRunning}
          availableCommands={activeSession.availableCommands}
          accentColor={activeAccentColor}
          {...(effortBorderLabel ? { borderLabel: effortBorderLabel } : {})}
          columns={columns}
          rows={rows}
          pendingDraft={pendingDraft}
          onPendingDraftConsumed={clearPendingDraft}
          workspaceRoot={workspaceRoot}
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
          onAttachError={setBannerError}
          onCopySelection={handleCopySelection}
          {...(readClipboardContent ? { readClipboardContent } : {})}
          {...(readClipboardImage ? { readClipboardImage } : {})}
        />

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
