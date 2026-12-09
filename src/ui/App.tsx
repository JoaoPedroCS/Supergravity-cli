import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Box, Text, useWindowSize } from "ink";
import type { AcpClient } from "../acp/client.js";
import type { QuotaManager } from "../acp/quota.js";
import type { RemoteControl } from "../acp/remote-control.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import { findPendingAskQuestions } from "../store/ask-question.js";
import type { LocalConfigStore } from "../store/local-config.js";
import type { LocalStatsStore } from "../store/local-stats.js";
import { mapStatusToMascot, type SessionStore } from "../store/session-store.js";
import type {
  ContextUsage,
  PromptAttachments,
  PromptImage,
  SessionState,
} from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import {
  writeClipboardText as defaultWriteClipboardText,
  type ClipboardContent,
} from "../input/clipboard.js";
import { MASCOT_MIN_COLUMNS } from "../mascot/Mascot.js";
import { AskQuestionPicker, type AskQuestionPickerHandle } from "./AskQuestionPicker.js";
import { ChatStream } from "./ChatStream.js";
import type { CopyTarget } from "./copy-targets.js";
import { Header } from "./Header.js";
import { INIT_PROMPT } from "./InitConfirm.js";
import { buildPermissionDetailLines } from "./permission-details.js";
import { ActivityDock, activityDockRows } from "./ActivityDock.js";
import { QueuedPrompts, queuedPromptRows } from "./QueuedPrompts.js";
import { Footer } from "./Footer.js";
import { PermissionModal } from "./PermissionModal.js";
import { PromptInput, type PromptInputHandle } from "./PromptInput.js";
import { resolveValidSessionColor } from "./session-colors.js";
import type { SessionPreviewInfo } from "./SessionSwitcher.js";
import {
  formatCompactFeedback,
  isAdvertisedCommand,
  parseSlashCommand,
  type ParsedSlashCommand,
  type PickerKind,
} from "./slash-commands.js";
import { resolveModelTheme, ThemeProvider, useTheme } from "./theme.js";
import { Welcome } from "./Welcome.js";
import { isBlockingOverlay, type Overlay } from "./app/overlay.js";
import { OverlayHost, type OverlayHandlers } from "./app/OverlayHost.js";
import {
  dispatchSessionlessSlash,
  dispatchSlash,
  openResumeOverlay,
  type SessionlessSlashContext,
} from "./app/slash-dispatch.js";
import { useCtrlCExit } from "./app/use-ctrl-c-exit.js";
import { useLayoutBudget } from "./app/use-layout-budget.js";
import {
  newSessionDefaultsFromConfig,
  pickCatalogSession,
  resolveNewSessionPreview,
} from "./new-session.js";
import { useLocalConfig } from "./app/use-local-config.js";
import { usePromptQueue } from "./app/use-prompt-queue.js";
import { useQuotaAfterTurn } from "./app/use-quota-after-turn.js";
import { useSessionActions } from "./app/use-session-actions.js";
import { useQuotaState, useRemoteStatus, useStatsTurns } from "./app/use-store-snapshots.js";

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
  Partial<Pick<AcpClient, "supportsImagePrompts" | "logout" | "isLoggedOut">>;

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

function NoSessionBrandTitle(): React.JSX.Element {
  const { accent } = useTheme();
  return (
    <Text bold color={accent}>
      Supergravity
    </Text>
  );
}
const STATUS_NOTICE_DURATION_MS = 2000;

function ErrorBanner({
  message,
  fixedHeight = true,
}: {
  message: string;
  /** Keep the banner from shrinking when the terminal is short. */
  fixedHeight?: boolean;
}): React.JSX.Element {
  return (
    <Box
      {...(fixedHeight ? { flexShrink: 0 } : {})}
      borderStyle="round"
      borderColor="red"
      paddingX={1}
    >
      <Text color="red">Error: {message}</Text>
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

  const quotaState = useQuotaState(quotaManager);
  const remoteStatus = useRemoteStatus(remoteControl);
  const statsTurns = useStatsTurns(statsStore);

  useQuotaAfterTurn(activeSession, quotaManager);

  const promptInputRef = useRef<PromptInputHandle>(null);
  const askQuestionRef = useRef<AskQuestionPickerHandle>(null);
  // The root layout always spans the full terminal and is recomputed on resize.
  const { columns, rows } = useWindowSize();

  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [agentsPreviewTheme, setAgentsPreviewTheme] = useState<{
    modelId: string;
    effort?: string;
  } | null>(null);
  useEffect(() => {
    if (overlay?.kind !== "sessions") {
      setAgentsPreviewTheme(null);
    }
  }, [overlay?.kind]);
  const handleHoveredPreviewChange = useCallback(
    (preview: SessionPreviewInfo) => {
      setAgentsPreviewTheme((prev) =>
        prev &&
        prev.modelId === preview.modelId &&
        prev.effort === preview.effort
          ? prev
          : {
              modelId: preview.modelId,
              ...(preview.effort !== undefined ? { effort: preview.effort } : {}),
            },
      );
    },
    [],
  );
  const [bannerError, setBannerError] = useState<string | null>(startupWarning ?? null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const statusNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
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
  const pendingCompactRef = useRef<
    Map<string, { before: ContextUsage | null }>
  >(new Map());

  const pendingAskQuestions = useMemo(
    () => findPendingAskQuestions(activeSession),
    [activeSession],
  );
  const pendingPermission = activeSession?.pendingPermission ?? null;

  const { exitNotice } = useCtrlCExit({
    exitWindowMs: ctrlCExitWindowMs,
    overlayOpen:
      isBlockingOverlay(overlay) ||
      pendingPermission !== null ||
      pendingAskQuestions !== null,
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
  const isTurnRunning =
    activeSession !== null &&
    (activeSession.status === "thinking" ||
      activeSession.status === "working" ||
      activeSession.status === "waiting_approval");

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

  const config = useLocalConfig({
    localConfigStore,
    quotaManager,
    setBannerError,
  });
  const newSessionDefaults = useMemo(
    () => newSessionDefaultsFromConfig(config.localConfig),
    [
      config.localConfig.defaultModel,
      config.localConfig.defaultEffort,
      config.localConfig.defaultMode,
    ],
  );
  const { localConfig } = config;
  const actions = useSessionActions({
    client,
    store,
    activeSession,
    setBannerError,
    closeOverlay: closeOverlayKeepBanner,
    saveDefaultEffortFromPicker: config.saveDefaultEffortFromPicker,
  });

  const sendInitPrompt = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    if (isTurnRunning) {
      setBannerError("Wait for the turn to finish before /init");
      return;
    }
    void client.sendPrompt(activeSessionId, INIT_PROMPT).catch((error) => {
      if (mountedRef.current) {
        setBannerError(`Failed to send /init: ${errorMessage(error)}`);
      }
    });
  }, [activeSessionId, client, isTurnRunning]);

  /** Sends one prompt verbatim; resolves false when it never reached agy. */
  const sendPromptNow = useCallback(
    (
      sessionId: string,
      text: string,
      attachments: PromptAttachments | undefined,
      restoreOnFail: boolean,
    ): Promise<boolean> => {
      const isCompact =
        (attachments?.images?.length ?? 0) === 0 &&
        parseSlashCommand(text)?.name === "compact";
      const pendingCompactEntry = isCompact
        ? { before: store.getSession(sessionId)?.contextUsage ?? null }
        : null;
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
              formatCompactFeedback(
                pendingCompactEntry.before,
                latest.contextUsage,
                launchAutoCompact,
              ),
            );
          }
          return true;
        })
        .catch((error): boolean => {
          if (!mountedRef.current) return false;
          if (restoreOnFail) {
            promptInputRef.current?.restore({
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
          if (
            pendingCompactEntry &&
            pendingCompactRef.current.get(sessionId) === pendingCompactEntry
          ) {
            pendingCompactRef.current.delete(sessionId);
          }
        });
    },
    [client, store, launchAutoCompact],
  );

  const promptQueue = usePromptQueue({
    store,
    send: (sessionId, prompt) =>
      sendPromptNow(sessionId, prompt.text, prompt.attachments, false),
    cancelTurn: (sessionId) => {
      pendingCompactRef.current.delete(sessionId);
      return client.cancelTurn(sessionId).catch(() => {});
    },
  });

  const buildSlashContext = useCallback(
    <S extends SessionState | null>(
      session: S,
    ): SessionlessSlashContext & { session: S } => ({
      session,
      store,
      client,
      ...(quotaManager ? { quotaManager } : {}),
      ...(remoteControl ? { remoteControl } : {}),
      workspaceRoot,
      openOverlay: setOverlay,
      setBannerError,
      setQuotaEnabled: config.toggleQuota,
      toggleChatDetail: () => {
        const next = localConfig.chatDetail === "focused" ? "detailed" : "focused";
        config.changeChatDetail(next);
        return next;
      },
      showStatusNotice,
      ...(writeClipboardText ? { writeClipboardText } : {}),
      newSessionDefaults: newSessionDefaults,
      sendInitPrompt,
    }),
    [
      store,
      client,
      quotaManager,
      remoteControl,
      workspaceRoot,
      config.toggleQuota,
      config.changeChatDetail,
      localConfig.chatDetail,
      showStatusNotice,
      writeClipboardText,
      newSessionDefaults,
      sendInitPrompt,
    ],
  );

  const dispatchUserPrompt = useCallback(
    (text: string, attachments: PromptAttachments | undefined, force: boolean) => {
      if (force && !text && !(attachments?.images?.length)) {
        if (activeSessionId && activeSession) {
          setBannerError(null);
          promptQueue.forceSend(activeSessionId);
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
        textSlash !== null &&
        isAdvertisedCommand(textSlash.name, activeSession?.availableCommands ?? []);
      if ((slash !== null && hasImages) || imageLedCommand) {
        setBannerError("Images can't be attached to slash commands.");
        return;
      }
      if (slash?.name === "resume") {
        openResumeOverlay({ openOverlay: setOverlay, setBannerError }, slash.args);
        return;
      }

      if (!activeSessionId || !activeSession) {
        if (slash !== null) {
          setBannerError(null);
          const outcome = dispatchSessionlessSlash(buildSlashContext(null), slash);
          if (outcome === "handled") {
            return;
          }
        }
        setBannerError("No active session");
        return;
      }
      setBannerError(null);

      if (slash !== null) {
        const outcome = dispatchSlash(buildSlashContext(activeSession), slash);
        if (outcome === "handled") {
          return;
        }
        if (outcome === "unknown") {
          store.appendSystemMessage(
            activeSessionId,
            `Unknown command: /${slash.name}`,
          );
          return;
        }
      }

      const prompt = {
        text,
        ...(attachments ? { attachments } : {}),
      };
      if (force) {
        promptQueue.forceSend(activeSessionId, prompt);
        return;
      }
      if (isTurnRunning) {
        promptQueue.enqueue(activeSessionId, prompt);
        return;
      }
      void sendPromptNow(activeSessionId, text, attachments, true);
    },
    [
      store,
      activeSession,
      activeSessionId,
      isTurnRunning,
      buildSlashContext,
      sendPromptNow,
      promptQueue.enqueue,
      promptQueue.forceSend,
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
    if (activeSessionId) promptQueue.resume(activeSessionId);
  }, [activeSessionId, promptQueue.resume]);

  const handleRecallQueued = useCallback((): boolean => {
    if (!activeSessionId) return false;
    const last = promptQueue.popLast(activeSessionId);
    if (!last) return false;
    const restored = promptInputRef.current?.restore({
      text: last.attachments?.displayText ?? last.text,
      ...(last.attachments?.images ? { images: last.attachments.images } : {}),
    });
    if (!restored) promptQueue.enqueue(activeSessionId, last);
    return true;
  }, [activeSessionId, promptQueue.popLast, promptQueue.enqueue]);

  const handleCancelTurn = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    promptQueue.clearPendingForceSend(activeSessionId);
    pendingCompactRef.current.delete(activeSessionId);
    setBannerError(null);
    showStatusNotice("Interrupting…");
    void client.cancelTurn(activeSessionId).catch(() => {});
  }, [client, activeSessionId, promptQueue.clearPendingForceSend, showStatusNotice]);

  const handleOpenSwitcher = useCallback(() => {
    setBannerError(null);
    setOverlay({ kind: "sessions", focus: "open" });
  }, []);

  const handleOpenPicker = useCallback(
    (kind: PickerKind) => {
      if (!activeSessionId) {
        return;
      }
      setBannerError(null);
      setOverlay({ kind: "picker", picker: kind });
    },
    [activeSessionId],
  );

  const handleOpenHelp = useCallback(() => {
    const slash: ParsedSlashCommand = { name: "help", args: "", raw: "/help" };
    setBannerError(null);
    if (!activeSessionId || !activeSession) {
      dispatchSessionlessSlash(buildSlashContext(null), slash);
      return;
    }
    dispatchSlash(buildSlashContext(activeSession), slash);
  }, [activeSession, activeSessionId, buildSlashContext]);

  const activeQueue = (activeSessionId && promptQueue.queues.get(activeSessionId)) || [];
  const bannerRows = bannerError ? 3 : 0;
  const hasMessages =
    activeSession !== null &&
    (activeSession.entries.length > 0 || activeSession.activeTurn !== null);
  const headerScrollsWithChat = !localConfig.stickyHeader && hasMessages;
  const mascotFitsWidth = columns >= MASCOT_MIN_COLUMNS;
  const hasOverlay =
    isBlockingOverlay(overlay) ||
    pendingPermission !== null ||
    pendingAskQuestions !== null;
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
      ? activityDockRows(activeSession) + queuedPromptRows(activeQueue.length)
      : 0,
    ...(pendingPermission !== null && overlay === null
      ? {
          permissionDetailLineCount: buildPermissionDetailLines(
            pendingPermission,
            Math.max(10, columns - 4),
          ).length,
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
  const effortBorderLabel =
    headerScrollsWithChat && activeSession?.thoughtLevel
      ? {
          text: activeSession.thoughtLevel,
          ...(() => {
            const accent = resolveModelTheme(
              activeSession.modelId,
              activeSession.thoughtLevel,
            ).accent;
            return accent ? { color: accent } : {};
          })(),
        }
      : undefined;
  // The main prompt is unmounted while the Agents view is open; retry briefly
  // until it remounts after the overlay closes.
  const restorePrompt = (text: string): void => {
    const attempt = (left: number): void => {
      const input = promptInputRef.current;
      if (input) {
        input.restore({ text });
      } else if (left > 0 && mountedRef.current) {
        setTimeout(() => attempt(left - 1), 20);
      }
    };
    attempt(10);
  };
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
  const overlayHandlers: OverlayHandlers = {
    onClose: closeOverlay,
    onSelectModelAndEffort: actions.selectModelAndEffort,
    onSelectConfig: actions.selectConfig,
    onSelectColor: actions.selectColor,
    onSelectEffort: actions.selectEffort,
    onToggleQuota: config.toggleQuota,
    onRefreshQuota: config.refreshQuota,
    onChangeDefaultModel: config.changeDefaultModel,
    onChangeDefaultMode: config.changeDefaultMode,
    onChangeDefaultEffort: config.changeDefaultEffort,
    onChangeStickyHeader: config.changeStickyHeader,
    onChangeHeaderSize: config.changeHeaderSize,
    onChangeFileIcons: config.changeFileIcons,
    onChangeChatDetail: config.changeChatDetail,
    onChangeAutoCompactOverride: config.changeAutoCompactOverride,
    onError: setBannerError,
    onLogoutResult: setBannerError,
    onRestorePrompt: restorePrompt,
    onCopyTarget: handleCopyTarget,
    onConfirmInit: sendInitPrompt,
    onSessionlessSlash: (slash: ParsedSlashCommand) =>
      dispatchSessionlessSlash(buildSlashContext(null), slash),
    onHoveredPreviewChange: handleHoveredPreviewChange,
  };
  const renderOverlay = (open: Overlay): React.JSX.Element => (
    <OverlayHost
      overlay={open}
      session={activeSession}
      store={store}
      client={client}
      workspaceRoot={workspaceRoot}
      columns={columns}
      sessionsRows={Math.max(0, rows - bannerRows - (footerNotice ? 1 : 0))}
      mascotState={activeMascotState}
      mouseEnabled={mouseEnabled}
      overlayBudgetRows={overlayBudgetRows}
      hasMessages={hasMessages}
      localConfig={localConfig}
      localMeta={localMeta}
      accentColor={activeAccentColor}
      launchAutoCompact={launchAutoCompact}
      quotaState={quotaState}
      remoteControl={remoteControl}
      remoteStatus={remoteStatus}
      newSessionDefaults={newSessionDefaults}
      statsTurns={statsTurns}
      appVersion={appVersion}
      agyVersion={agyVersion}
      handlers={overlayHandlers}
    />
  );

  if (overlay?.kind === "sessions") {
    const newPreview = resolveNewSessionPreview(
      newSessionDefaults,
      store.getAgyNewSessionBaseline(),
      pickCatalogSession(store, activeSessionId).fallback,
    );
    const previewModelId = agentsPreviewTheme?.modelId ?? newPreview.modelId;
    const previewEffort = agentsPreviewTheme
      ? agentsPreviewTheme.effort
      : newPreview.effort;
    return (
      <ThemeProvider modelId={previewModelId} effort={previewEffort}>
        <Box flexDirection="column" width={columns} height={rows}>
          {bannerError ? <ErrorBanner message={bannerError} /> : null}
          {renderOverlay(overlay)}
          {exitNoticeLine}
        </Box>
      </ThemeProvider>
    );
  }

  if (!activeSession) {
    return (
      <ThemeProvider modelId="" effort={undefined}>
        <Box flexDirection="column" width={columns} height={rows}>
          {bannerError ? (
            <ErrorBanner message={bannerError} fixedHeight={false} />
          ) : null}
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="gray"
            paddingX={1}
          >
            <NoSessionBrandTitle />
            <Text dimColor>
              No active session. Press ← to open Sessions or create a new one.
            </Text>
          </Box>
          {overlay !== null ? renderOverlay(overlay) : null}
          <PromptInput
            ref={promptInputRef}
            disabled={hasOverlay}
            isTurnRunning={false}
            availableCommands={[]}
            workspaceRoot={workspaceRoot}
            fileIcons={localConfig.fileIcons}
            onSubmit={handleSubmitPrompt}
            onCancel={handleCancelTurn}
            onOpenSwitcher={handleOpenSwitcher}
            onOpenPicker={handleOpenPicker}
            onOpenHelp={handleOpenHelp}
            imagesSupported={client.supportsImagePrompts?.() ?? false}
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

  const headerElement = (
    <Header
      session={activeSession}
      overrideTitle={localMeta[activeSession.sessionId]?.title}
      accentColor={activeAccentColor}
      showMascot={showHeaderMascot}
      compact={compactHeader}
      columns={columns}
      mouseEnabled={mouseEnabled}
    />
  );

  return (
    <ThemeProvider
      modelId={activeSession.modelId}
      effort={activeSession.thoughtLevel}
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
          onCopySelection={handleCopySelection}
        />
      ) : (
        <Welcome
          modelId={activeSession.modelId}
          effort={activeSession.thoughtLevel}
          columns={columns}
          mascotState={activeMascotState}
          showMascot={true}
          mouseEnabled={mouseEnabled}
        />
      )}

      {overlay !== null ? (
        renderOverlay(overlay)
      ) : pendingPermission !== null ? (
        <PermissionModal
          permission={pendingPermission}
          maxDetailRows={permissionDetailRows}
          onSelect={actions.selectPermission}
          onCancel={actions.cancelPermission}
        />
      ) : pendingAskQuestions !== null ? (
        <AskQuestionPicker
          ref={askQuestionRef}
          key={`ask-${activeSession.sessionId}`}
          questions={pendingAskQuestions}
          onSubmit={actions.submitAskQuestion}
          onDismiss={actions.dismissAskQuestion}
        />
      ) : null}

      <ActivityDock
        session={activeSession}
        maxRows={dockMaxRows - queueRows}
        {...(activeAccentColor ? { accentColor: activeAccentColor } : {})}
      />

      <QueuedPrompts
        prompts={activeQueue}
        paused={promptQueue.isPaused(activeSession.sessionId)}
        maxRows={queueRows}
      />

      <PromptInput
        ref={promptInputRef}
        disabled={hasOverlay}
        isTurnRunning={isTurnRunning}
        availableCommands={activeSession.availableCommands}
        accentColor={activeAccentColor}
        {...(effortBorderLabel ? { borderLabel: effortBorderLabel } : {})}
        workspaceRoot={workspaceRoot}
        fileIcons={localConfig.fileIcons}
        onSubmit={handleSubmitPrompt}
        onForceSend={handleForceSend}
        onSubmitEmpty={handleSubmitEmpty}
        onRecallQueued={handleRecallQueued}
        onCancel={handleCancelTurn}
        onOpenSwitcher={handleOpenSwitcher}
        onOpenPicker={handleOpenPicker}
        onOpenHelp={handleOpenHelp}
        onCycleMode={actions.cycleMode}
        imagesSupported={client.supportsImagePrompts?.() ?? false}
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
        notice={exitNotice ?? statusNotice}
        isTurnRunning={isTurnRunning}
        quotaState={quotaState}
        remoteActive={remoteStatus?.state === "active"}
        launchAutoCompact={launchAutoCompact}
      />
      </Box>
    </ThemeProvider>
  );
}
