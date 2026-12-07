import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Box, Text, useApp, useInput, useWindowSize } from "ink";
import type { AcpClient } from "../acp/client.js";
import { filterSessionsByRoot } from "../acp/workspace.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import type { SessionStore } from "../store/session-store.js";
import { isValidEffortLevel, type EffortLevel } from "../domain/models.js";
import {
  type LocalConfig,
  type LocalConfigStore,
} from "../store/local-config.js";
import type { LocalStatsStore, TurnStatRecord } from "../store/local-stats.js";
import {
  getFirstUserPrompt,
  resolveSessionDisplayTitle,
} from "../store/session-title.js";
import type {
  AskQuestionItem,
  ContextUsage,
  MascotState,
  PromptAttachments,
  PromptImage,
  SessionState,
} from "../types/acp.js";
import { MASCOT_MIN_COLUMNS } from "../mascot/Mascot.js";
import { AskQuestionPicker, type AskQuestionPickerHandle } from "./AskQuestionPicker.js";
import { ChatStream } from "./ChatStream.js";
import { ConfigPicker } from "./ConfigPicker.js";
import { ContextPanel } from "./ContextPanel.js";
import { EffortPicker } from "./EffortPicker.js";
import { ModelPicker } from "./ModelPicker.js";
import {
  computeFullHeaderRows,
  Header,
  HEADER_COMPACT_ROWS,
  MIN_CHAT_ROWS,
} from "./Header.js";
import { PermissionModal } from "./PermissionModal.js";
import { PromptInput, type PickerKind, type PromptInputHandle } from "./PromptInput.js";
import {
  SessionSwitcher,
  type PastSessionSummary,
} from "./SessionSwitcher.js";
import { SettingsModal, type SettingsTab } from "./SettingsModal.js";
import type { QuotaManager, QuotaViewState } from "../acp/quota.js";
import { ModeBar } from "./ModeBar.js";
import { StatusLine } from "./StatusLine.js";
import { Welcome } from "./Welcome.js";
import { mapStatusToMascot } from "../store/session-store.js";
import {
  formatCompactFeedback,
  formatHelpText,
  isAdvertisedCommand,
  parseSlashCommand,
} from "./slash-commands.js";
import {
  normalizeSessionColor,
  resolveValidSessionColor,
  SESSION_ACCENT_COLORS,
  type SessionAccentColor,
} from "./session-colors.js";
import { errorMessage } from "../util/guards.js";

export { MASCOT_MIN_COLUMNS };
/** Prompt input box (3) + status line (1). */
// PromptInput (3) + ModeBar (1) + StatusLine (1).
const BOTTOM_CHROME_ROWS = 5;
// The ModeBar is hidden while an overlay is open to give pickers a spare row.
const BOTTOM_CHROME_ROWS_OVERLAY = BOTTOM_CHROME_ROWS - 1;
/** Permission modal rows besides its options and scrollable details. */
const PERMISSION_MODAL_CHROME_ROWS = 8;
/** Minimum rows reserved for overlay pickers before falling back to compact header. */
const MIN_OVERLAY_ROWS = 9;

export type AcpClientLike = Pick<
  AcpClient,
  | "createSession"
  | "listSessions"
  | "loadSession"
  | "sendPrompt"
  | "cancelTurn"
  | "closeSession"
  | "setModel"
  | "setConfigOption"
  | "resolvePermission"
> &
  Partial<Pick<AcpClient, "supportsImagePrompts">>;

export interface AppProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
  /** Whether mouse-wheel scrolling is active (disabled via `--no-mouse`). */
  mouseEnabled?: boolean;
  /** Clipboard image reader for Ctrl+V (injectable for tests). */
  readClipboardImage?: () => Promise<PromptImage>;
  /** How long a first Ctrl+C on an empty input keeps the exit armed (default 2 s). */
  ctrlCExitWindowMs?: number;
  /** Account quota manager (omitted in tests that do not exercise quota). */
  quotaManager?: QuotaManager;
  /** Local persistent preferences (`config.json`), e.g. saved default effort. */
  localConfigStore?: LocalConfigStore;
  launchAutoCompact?: ParsedAutoCompactOverride | null;
  /** Local persistent usage stats store (`stats.jsonl`). */
  statsStore?: LocalStatsStore;
  /** App version string displayed in the Settings Status tab. */
  appVersion?: string;
  /** Detected agy CLI version string displayed in the Settings Status tab. */
  agyVersion?: string;
}

export const CTRL_C_EXIT_NOTICE = "Press Ctrl+C again to exit";
const DEFAULT_CTRL_C_EXIT_WINDOW_MS = 2000;
const EMPTY_STATS_TURNS: readonly TurnStatRecord[] = [];

function normalizeConfigState(
  raw: Partial<LocalConfig> | undefined,
  fallbackQuotaEnabled: boolean = true,
): LocalConfig {
  return {
    quotaEnabled:
      typeof raw?.quotaEnabled === "boolean" ? raw.quotaEnabled : fallbackQuotaEnabled,
    stickyHeader:
      typeof raw?.stickyHeader === "boolean" ? raw.stickyHeader : true,
    ...(raw?.defaultEffort !== undefined ? { defaultEffort: raw.defaultEffort } : {}),
    ...(raw?.autoCompactOverride !== undefined ? { autoCompactOverride: raw.autoCompactOverride } : {}),
  };
}

function findPendingAskQuestions(
  session: SessionState | null,
): AskQuestionItem[] | null {
  if (!session || session.status !== "waiting_input") {
    return null;
  }

  for (let i = session.entries.length - 1; i >= 0; i -= 1) {
    const entry = session.entries[i];
    if (!entry) {
      continue;
    }
    for (let j = entry.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = entry.toolCalls[j];
      if (
        tc &&
        (tc.name === "ask_question" ||
          (tc.name === "" && tc.title === "ask_question"))
      ) {
        if (tc.status === "pending" && tc.questions && tc.questions.length > 0) {
          return tc.questions;
        }
        return null;
      }
    }
  }
  return null;
}

/**
 * Snapshot a closing session's resume metadata before removing it from `SessionStore`
 * so it can appear in `Resume Past Session` immediately before `session/list` resolves.
 */
function buildOptimisticPastSession(
  store: SessionStore,
  sessionId: string,
  workspaceRoot: string,
): PastSessionSummary {
  const closingSession = store.getSession(sessionId);
  const firstPrompt = closingSession
    ? getFirstUserPrompt(closingSession.entries)
    : undefined;
  const resolved = resolveSessionDisplayTitle({
    sessionId,
    title: closingSession?.title,
    firstPrompt,
  });
  return {
    sessionId,
    cwd: closingSession?.cwd || workspaceRoot,
    ...(resolved.isPlaceholder ? {} : { title: resolved.text }),
    updatedAt: new Date().toISOString(),
  };
}

interface SessionSwitcherOptions {
  initialFocus: "open" | "resume";
  resumeFilter?: string;
}

interface SessionSwitcherOverlayProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
  activeSessionId: string | null;
  mascotState: MascotState;
  columns: number;
  rows: number;
  initialFocus?: "open" | "resume";
  resumeFilter?: string;
  onClose: () => void;
  onError: (message: string) => void;
}

/**
 * Isolated subscriber for throttled switcher badges so background session updates
 * never re-render the active chat stream while the Home Screen is closed.
 */
function SessionSwitcherOverlay({
  store,
  client,
  workspaceRoot,
  activeSessionId,
  mascotState,
  columns,
  rows,
  initialFocus,
  resumeFilter,
  onClose,
  onError,
}: SessionSwitcherOverlayProps): React.JSX.Element {
  const subscribeBadges = useCallback(
    (listener: () => void) => store.subscribeBadges(listener),
    [store],
  );
  const getBadgesSnapshot = useCallback(
    () => store.getBadgeSummaries(),
    [store],
  );
  const badges = useSyncExternalStore(
    subscribeBadges,
    getBadgesSnapshot,
    getBadgesSnapshot,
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

  const [pastSessions, setPastSessions] = useState<PastSessionSummary[]>([]);
  const [loadingPast, setLoadingPast] = useState(true);
  const mountedRef = useRef(true);
  const listRequestSeqRef = useRef(0);

  const refreshPastSessions = useCallback(async () => {
    const reqId = ++listRequestSeqRef.current;
    setLoadingPast(true);
    try {
      const listed = await client.listSessions();
      if (!mountedRef.current || reqId !== listRequestSeqRef.current) {
        return;
      }
      const scoped = filterSessionsByRoot(listed, workspaceRoot).filter(
        (s) => !store.getSession(s.sessionId),
      );
      setPastSessions(scoped);
    } catch (error) {
      if (mountedRef.current && reqId === listRequestSeqRef.current) {
        onError(`Failed to list sessions: ${errorMessage(error)}`);
      }
    } finally {
      if (mountedRef.current && reqId === listRequestSeqRef.current) {
        setLoadingPast(false);
      }
    }
  }, [client, store, workspaceRoot, onError]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshPastSessions();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshPastSessions]);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      store.setActiveSession(sessionId);
      onClose();
    },
    [store, onClose],
  );

  const handleNewSession = useCallback(() => {
    onClose();
    void client
      .createSession(workspaceRoot)
      .then((newId) => {
        store.setActiveSession(newId);
      })
      .catch((error) => {
        onError(`Failed to create session: ${errorMessage(error)}`);
      });
  }, [client, store, workspaceRoot, onClose, onError]);

  const handleResumeSession = useCallback(
    (sessionId: string, cwd: string) => {
      onClose();
      void client
        .loadSession(sessionId, cwd)
        .then(() => {
          store.setActiveSession(sessionId);
        })
        .catch((error) => {
          onError(`Failed to resume session: ${errorMessage(error)}`);
        });
    },
    [client, store, onClose, onError],
  );

  const handleCancelSession = useCallback(
    (sessionId: string) => {
      void client.cancelTurn(sessionId).catch((error) => {
        onError(`Failed to cancel turn: ${errorMessage(error)}`);
      });
    },
    [client, onError],
  );

  const handleCloseSession = useCallback(
    (sessionId: string) => {
      const optimisticEntry = buildOptimisticPastSession(
        store,
        sessionId,
        workspaceRoot,
      );
      // closeSession captures the session state synchronously, so the entry can
      // move from Open Sessions to Resume Past Session right away while
      // session/close completes and session/list reconciles in the background.
      const closing = client.closeSession(sessionId);
      store.removeSession(sessionId);
      listRequestSeqRef.current += 1;
      setPastSessions((prev) => [
        optimisticEntry,
        ...prev.filter((item) => item.sessionId !== sessionId),
      ]);
      void closing
        .then(() => {
          if (mountedRef.current) {
            void refreshPastSessions();
          }
        })
        .catch((error) => {
          if (mountedRef.current) {
            // The seq bump above may have orphaned an in-flight list; reconcile it
            // (refreshPastSessions also settles loadingPast).
            void refreshPastSessions();
          }
          onError(`Failed to close session: ${errorMessage(error)}`);
        });
    },
    [client, store, workspaceRoot, refreshPastSessions, onError],
  );

  return (
    <SessionSwitcher
      badges={badges}
      activeSessionId={activeSessionId}
      pastSessions={pastSessions}
      localMeta={localMeta}
      mascotState={mascotState}
      columns={columns}
      rows={rows}
      initialFocus={initialFocus}
      resumeFilter={resumeFilter}
      loadingPast={loadingPast}
      onSelectSession={handleSelectSession}
      onNewSession={handleNewSession}
      onResumeSession={handleResumeSession}
      onCancelSession={handleCancelSession}
      onCloseSession={handleCloseSession}
      onClose={onClose}
    />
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
  readClipboardImage,
  ctrlCExitWindowMs = DEFAULT_CTRL_C_EXIT_WINDOW_MS,
  quotaManager,
  localConfigStore,
  launchAutoCompact = null,
  statsStore,
  appVersion,
  agyVersion,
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

  const subscribeQuota = useCallback(
    (listener: () => void) => quotaManager?.subscribe(listener) ?? (() => {}),
    [quotaManager],
  );
  const getQuotaSnapshot = useCallback(
    (): QuotaViewState | null => quotaManager?.getState() ?? null,
    [quotaManager],
  );
  const quotaState = useSyncExternalStore(
    subscribeQuota,
    getQuotaSnapshot,
    getQuotaSnapshot,
  );

  const subscribeStats = useCallback(
    (listener: () => void) => statsStore?.subscribe(listener) ?? (() => {}),
    [statsStore],
  );
  const getStatsSnapshot = useCallback(
    (): readonly TurnStatRecord[] => statsStore?.getTurns() ?? EMPTY_STATS_TURNS,
    [statsStore],
  );
  const statsTurns = useSyncExternalStore(
    subscribeStats,
    getStatsSnapshot,
    getStatsSnapshot,
  );

  // Refresh quota after the active session finishes a turn (the manager throttles).
  const prevTurnRef = useRef<{ id: string | null; status: string | null }>({
    id: null,
    status: null,
  });
  useEffect(() => {
    const id = activeSession?.sessionId ?? null;
    const status = activeSession?.status ?? null;
    const prev = prevTurnRef.current;
    prevTurnRef.current = { id, status };
    if (
      prev.id === id &&
      (prev.status === "thinking" || prev.status === "working") &&
      (status === "done" || status === "idle")
    ) {
      quotaManager?.notifyTurnCompleted();
    }
  }, [activeSession?.sessionId, activeSession?.status, quotaManager]);

  // Double Ctrl+C quits from anywhere: the first press clears a non-empty input, or
  // arms the exit and shows a notice for `ctrlCExitWindowMs`; a second press inside that
  // window exits through the normal cleanup path (the CLI turns 130 into the exit code).
  const { exit } = useApp();
  const promptInputRef = useRef<PromptInputHandle>(null);
  const askQuestionRef = useRef<AskQuestionPickerHandle>(null);
  // Updated every render (below, once overlay state is known) for the Ctrl+C handler.
  const ctrlCContextRef = useRef({ overlayOpen: false, askOpen: false });
  const [exitNoticeVisible, setExitNoticeVisible] = useState(false);
  const exitArmedUntilRef = useRef(0);
  const exitNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarmExit = useCallback(() => {
    exitArmedUntilRef.current = 0;
    if (exitNoticeTimerRef.current) {
      clearTimeout(exitNoticeTimerRef.current);
      exitNoticeTimerRef.current = null;
    }
    setExitNoticeVisible(false);
  }, []);
  useEffect(() => disarmExit, [disarmExit]);
  useInput((input, key) => {
    if (!(key.ctrl && input === "c")) {
      return;
    }
    const { overlayOpen, askOpen } = ctrlCContextRef.current;
    if (askOpen) {
      if (askQuestionRef.current?.clearOther()) {
        disarmExit();
        return;
      }
    } else if (!overlayOpen && promptInputRef.current?.clear()) {
      disarmExit();
      return;
    }
    if (Date.now() < exitArmedUntilRef.current) {
      disarmExit();
      exit(130);
      return;
    }
    disarmExit();
    exitArmedUntilRef.current = Date.now() + ctrlCExitWindowMs;
    setExitNoticeVisible(true);
    exitNoticeTimerRef.current = setTimeout(disarmExit, ctrlCExitWindowMs);
    exitNoticeTimerRef.current.unref?.();
  });
  const exitNotice = exitNoticeVisible ? CTRL_C_EXIT_NOTICE : null;
  const exitNoticeLine = exitNotice ? (
    <Box flexShrink={0} paddingX={1}>
      <Text dimColor>{exitNotice}</Text>
    </Box>
  ) : null;

  // The root layout always spans the full terminal and is recomputed on resize.
  const { columns, rows } = useWindowSize();

  const [switcherOptions, setSwitcherOptions] =
    useState<SessionSwitcherOptions | null>(null);
  const [activePicker, setActivePicker] = useState<PickerKind | null>(null);
  const [contextPanelOpen, setContextPanelOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  const [localConfig, setLocalConfig] = useState<LocalConfig>(() =>
    normalizeConfigState(
      localConfigStore?.get(),
      quotaManager?.getState().enabled ?? true,
    ),
  );
  const [bannerError, setBannerError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pendingCompactRef = useRef<
    Map<string, { before: ContextUsage | null }>
  >(new Map());

  const pendingAskQuestions = useMemo(
    () => findPendingAskQuestions(activeSession),
    [activeSession],
  );

  ctrlCContextRef.current = {
    overlayOpen:
      switcherOptions !== null ||
      activePicker !== null ||
      contextPanelOpen ||
      settingsTab !== null ||
      (activeSession?.pendingPermission ?? null) !== null ||
      pendingAskQuestions !== null,
    askOpen: pendingAskQuestions !== null,
  };

  const activeSessionId = activeSession?.sessionId ?? null;
  const isTurnRunning =
    activeSession !== null &&
    (activeSession.status === "thinking" ||
      activeSession.status === "working" ||
      activeSession.status === "waiting_approval");

  useEffect(() => {
    if (!activeSessionId) {
      setActivePicker(null);
      setContextPanelOpen(false);
      setSettingsTab(null);
    }
  }, [activeSessionId]);

  const handleToggleQuota = useCallback(
    (enabled: boolean) => {
      try {
        if (quotaManager) {
          quotaManager.setEnabled(enabled);
          setLocalConfig((prev) =>
            localConfigStore
              ? {
                  ...normalizeConfigState(localConfigStore.get(), enabled),
                  quotaEnabled: enabled,
                }
              : { ...prev, quotaEnabled: enabled },
          );
        } else if (localConfigStore) {
          const next = localConfigStore.setQuotaEnabled(enabled);
          setLocalConfig({
            ...normalizeConfigState(next, enabled),
            quotaEnabled: enabled,
          });
        } else {
          setLocalConfig((prev) => ({ ...prev, quotaEnabled: enabled }));
        }
      } catch (error) {
        setBannerError(`Failed to save quota setting: ${errorMessage(error)}`);
      }
    },
    [quotaManager, localConfigStore],
  );

  const handleRefreshQuota = useCallback(() => {
    void quotaManager?.refresh({ force: true }).catch(() => {});
  }, [quotaManager]);

  const handleChangeDefaultEffort = useCallback(
    (effort: EffortLevel | undefined) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setDefaultEffort(effort);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => {
            if (effort === undefined) {
              const { defaultEffort: _omitted, ...rest } = prev;
              return rest;
            }
            return { ...prev, defaultEffort: effort };
          });
        }
      } catch (error) {
        setBannerError(`Failed to save default effort: ${errorMessage(error)}`);
      }
    },
    [localConfigStore],
  );

  const handleChangeStickyHeader = useCallback(
    (sticky: boolean) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setStickyHeader(sticky);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => ({ ...prev, stickyHeader: sticky }));
        }
      } catch (error) {
        setBannerError(`Failed to save header setting: ${errorMessage(error)}`);
      }
    },
    [localConfigStore],
  );

  const handleChangeAutoCompactOverride = useCallback(
    (override: string | undefined) => {
      setBannerError(null);
      try {
        if (localConfigStore) {
          const next = localConfigStore.setAutoCompactOverride(override);
          setLocalConfig((prev) => normalizeConfigState(next, prev.quotaEnabled));
        } else {
          setLocalConfig((prev) => {
            if (override === undefined) {
              const { autoCompactOverride: _omitted, ...rest } = prev;
              return rest;
            }
            return { ...prev, autoCompactOverride: override };
          });
        }
      } catch (error) {
        setBannerError(
          `Failed to save auto-compact threshold: ${errorMessage(error)}`,
        );
      }
    },
    [localConfigStore],
  );

  const handleCloseSettings = useCallback(() => {
    setBannerError(null);
    setSettingsTab(null);
  }, []);

  const handleSubmitPrompt = useCallback(
    (text: string, attachments?: PromptAttachments) => {
      const hasImages = (attachments?.images?.length ?? 0) > 0;
      // With images, classify by what the user saw (`[Image #1] /etc/hosts` is not a command).
      const slash = parseSlashCommand(hasImages ? (attachments?.displayText ?? text) : text);
      if (slash !== null && hasImages) {
        setBannerError("Images can't be attached to slash commands.");
        return;
      }
      if (slash?.name === "resume") {
        const filter = slash.args.trim() || undefined;
        setBannerError(null);
        setActivePicker(null);
        setContextPanelOpen(false);
        setSettingsTab(null);
        setSwitcherOptions({
          initialFocus: "resume",
          ...(filter ? { resumeFilter: filter } : {}),
        });
        return;
      }

      if (!activeSessionId || !activeSession) {
        setBannerError("No active session");
        return;
      }
      setBannerError(null);

      if (slash !== null) {
        if (slash.name === "clear" || slash.name === "new") {
          const targetCwd = activeSession.cwd || workspaceRoot;
          void client
            .createSession(targetCwd)
            .then((newId) => {
              store.setActiveSession(newId);
            })
            .catch((error) => {
              setBannerError(`Failed to create session: ${errorMessage(error)}`);
            });
          return;
        }
        if (slash.name === "help") {
          store.appendSystemMessage(
            activeSessionId,
            formatHelpText(activeSession.availableCommands),
          );
          return;
        }
        if (slash.name === "config") {
          setActivePicker(null);
          setSwitcherOptions(null);
          setContextPanelOpen(false);
          setSettingsTab("config");
          return;
        }
        if (slash.name === "usage") {
          setActivePicker(null);
          setSwitcherOptions(null);
          setContextPanelOpen(false);
          setSettingsTab("usage");
          return;
        }
        if (slash.name === "quota") {
          const sub = slash.args.trim().toLowerCase();
          if (sub === "") {
            if (quotaManager) {
              const current = quotaManager.getState();
              if (current.enabled && !current.snapshot) {
                void quotaManager.refresh().catch(() => {});
              }
            }
            setActivePicker(null);
            setSwitcherOptions(null);
            setContextPanelOpen(false);
            setSettingsTab("usage");
          } else if (sub === "refresh") {
            void quotaManager?.refresh({ force: true }).catch(() => {});
            setActivePicker(null);
            setSwitcherOptions(null);
            setContextPanelOpen(false);
            setSettingsTab("usage");
          } else if (sub === "on") {
            handleToggleQuota(true);
            void quotaManager?.refresh({ force: true }).catch(() => {});
            setActivePicker(null);
            setSwitcherOptions(null);
            setContextPanelOpen(false);
            setSettingsTab("usage");
          } else if (sub === "off") {
            handleToggleQuota(false);
            setActivePicker(null);
            setSwitcherOptions(null);
            setContextPanelOpen(false);
            setSettingsTab("usage");
          } else {
            setBannerError("Usage: /quota [refresh|on|off]");
          }
          return;
        }
        if (slash.name === "context") {
          setActivePicker(null);
          setSwitcherOptions(null);
          setSettingsTab(null);
          setContextPanelOpen(true);
          return;
        }
        if (slash.name === "rename") {
          const nextTitle = slash.args.replace(/[\r\n]+/g, " ").trim();
          if (!nextTitle) {
            store.appendSystemMessage(activeSessionId, "Usage: /rename <name>");
            return;
          }
          try {
            store.setSessionLocalTitle(activeSessionId, nextTitle);
            store.appendSystemMessage(
              activeSessionId,
              `Renamed session to "${nextTitle}".`,
            );
          } catch (error) {
            setBannerError(`Failed to save session title: ${errorMessage(error)}`);
          }
          return;
        }
        if (slash.name === "color") {
          const rawArg = slash.args.trim();
          if (!rawArg) {
            setContextPanelOpen(false);
            setSettingsTab(null);
            setActivePicker("color");
            return;
          }
          const normalized = normalizeSessionColor(rawArg);
          if (normalized === null) {
            const available = ["default", ...SESSION_ACCENT_COLORS].join(", ");
            store.appendSystemMessage(
              activeSessionId,
              `Unknown color "${rawArg}". Available: ${available}.`,
            );
            return;
          }
          try {
            if (normalized === "default") {
              store.setSessionLocalColor(activeSessionId, undefined);
              store.appendSystemMessage(
                activeSessionId,
                "Reset session color to default.",
              );
            } else {
              store.setSessionLocalColor(activeSessionId, normalized);
              store.appendSystemMessage(
                activeSessionId,
                `Set session color to ${normalized}.`,
              );
            }
          } catch (error) {
            setBannerError(`Failed to save session color: ${errorMessage(error)}`);
          }
          return;
        }
        if (!isAdvertisedCommand(slash.name, activeSession.availableCommands)) {
          store.appendSystemMessage(
            activeSessionId,
            `Unknown command: /${slash.name}`,
          );
          return;
        }
      }

      if (isTurnRunning) {
        return;
      }
      const sessionId = activeSessionId;
      const pendingCompactEntry =
        slash?.name === "compact" ? { before: activeSession.contextUsage } : null;
      if (pendingCompactEntry) {
        pendingCompactRef.current.set(sessionId, pendingCompactEntry);
      }
      const sending = attachments
        ? client.sendPrompt(sessionId, text, attachments)
        : client.sendPrompt(sessionId, text);
      void sending
        .then(() => {
          if (
            !pendingCompactEntry ||
            !mountedRef.current ||
            pendingCompactRef.current.get(sessionId) !== pendingCompactEntry
          ) {
            return;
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
        })
        .catch((error) => {
          if (mountedRef.current) {
            setBannerError(`Failed to send prompt: ${errorMessage(error)}`);
          }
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
    [
      client,
      store,
      activeSession,
      activeSessionId,
      isTurnRunning,
      workspaceRoot,
      quotaManager, handleToggleQuota,
      launchAutoCompact,
    ],
  );

  const handleCancelTurn = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    pendingCompactRef.current.delete(activeSessionId);
    setBannerError(null);
    void client.cancelTurn(activeSessionId).catch(() => {});
  }, [client, activeSessionId]);

  const handleOpenSwitcher = useCallback(() => {
    setBannerError(null);
    setActivePicker(null);
    setContextPanelOpen(false);
    setSettingsTab(null);
    setSwitcherOptions({ initialFocus: "open" });
  }, []);

  const handleCloseSwitcher = useCallback(() => {
    setBannerError(null);
    setSwitcherOptions(null);
  }, []);

  const handleOpenPicker = useCallback(
    (kind: PickerKind) => {
      if (!activeSessionId) {
        return;
      }
      setBannerError(null);
      setSwitcherOptions(null);
      setContextPanelOpen(false);
      setSettingsTab(null);
      setActivePicker(kind);
    },
    [activeSessionId],
  );

  const handleClosePicker = useCallback(() => {
    setBannerError(null);
    setActivePicker(null);
  }, []);

  const handleCloseContextPanel = useCallback(() => {
    setBannerError(null);
    setContextPanelOpen(false);
  }, []);

  const handleSelectModelAndEffort = useCallback(
    async (modelId: string, effort?: string) => {
      setBannerError(null);
      setActivePicker(null);
      if (!activeSessionId || !activeSession) {
        return;
      }
      // A failed switch is reported in the banner only: the session keeps its
      // state, so a pending permission stays on screen and can still be answered.
      if (modelId !== activeSession.modelId) {
        try {
          await client.setModel(activeSessionId, modelId);
        } catch (error) {
          setBannerError(`Failed to change model: ${errorMessage(error)}`);
          return;
        }
        if (effort && effort.length > 0) {
          try {
            await client.setConfigOption(activeSessionId, "thought_level", effort);
          } catch (error) {
            setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
          }
        }
        return;
      }
      if (effort && effort.length > 0 && effort !== activeSession.thoughtLevel) {
        try {
          await client.setConfigOption(activeSessionId, "thought_level", effort);
        } catch (error) {
          setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
        }
      }
    },
    [client, activeSessionId, activeSession],
  );

  const handleSelectConfig = useCallback(
    (configId: string, value: string) => {
      setBannerError(null);
      setActivePicker(null);
      if (!activeSessionId) {
        return;
      }
      void client
        .setConfigOption(activeSessionId, configId, value)
        .catch((error) => {
          setBannerError(`Failed to change ${configId}: ${errorMessage(error)}`);
        });
    },
    [client, activeSessionId],
  );

  const handleSelectEffort = useCallback(
    (level: string, options: { saveAsDefault: boolean }) => {
      setBannerError(null);
      setActivePicker(null);
      if (!activeSessionId) {
        return;
      }
      void client
        .setConfigOption(activeSessionId, "thought_level", level)
        .catch((error) => {
          setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
        });
      if (options.saveAsDefault && localConfigStore && isValidEffortLevel(level)) {
        try {
          const next = localConfigStore.setDefaultEffort(level);
          setLocalConfig(normalizeConfigState(next, localConfig.quotaEnabled));
        } catch (error) {
          setBannerError(`Failed to save default effort: ${errorMessage(error)}`);
        }
      }
    },
    [client, activeSessionId, localConfigStore, localConfig.quotaEnabled],
  );

  const modeCyclingRef = useRef(false);
  const handleCycleMode = useCallback(() => {
    if (
      !activeSessionId ||
      !activeSession ||
      activeSession.availableModes.length <= 1 ||
      modeCyclingRef.current
    ) {
      return;
    }
    const modes = activeSession.availableModes;
    const currentIdx = modes.findIndex((m) => m.id === activeSession.modeId);
    const nextMode = modes[(currentIdx + 1) % modes.length];
    if (!nextMode) {
      return;
    }
    modeCyclingRef.current = true;
    client
      .setConfigOption(activeSessionId, "mode", nextMode.id)
      .catch((error) => {
        setBannerError(`Failed to change mode: ${errorMessage(error)}`);
      })
      .finally(() => {
        modeCyclingRef.current = false;
      });
  }, [client, activeSessionId, activeSession]);

  const handleSelectColor = useCallback(
    (color: SessionAccentColor | "default") => {
      setBannerError(null);
      setActivePicker(null);
      if (!activeSessionId) {
        return;
      }
      try {
        store.setSessionLocalColor(
          activeSessionId,
          color === "default" ? undefined : color,
        );
      } catch (error) {
        setBannerError(`Failed to save session color: ${errorMessage(error)}`);
      }
    },
    [store, activeSessionId],
  );

  const handlePermissionSelect = useCallback(
    (optionId: string) => {
      if (!activeSessionId) {
        return;
      }
      setBannerError(null);
      client.resolvePermission(activeSessionId, {
        outcome: "selected",
        optionId,
      });
    },
    [client, activeSessionId],
  );

  const handlePermissionCancel = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    setBannerError(null);
    client.resolvePermission(activeSessionId, { outcome: "cancelled" });
    void client.cancelTurn(activeSessionId).catch(() => {});
  }, [client, activeSessionId]);

  const handleAskQuestionSubmit = useCallback(
    (answerText: string) => {
      if (!activeSessionId) {
        return;
      }
      setBannerError(null);
      store.markAskQuestionAnswered(activeSessionId);
      void client.sendPrompt(activeSessionId, answerText).catch((error) => {
        setBannerError(`Failed to send answer: ${errorMessage(error)}`);
      });
    },
    [client, store, activeSessionId],
  );

  const handleAskQuestionDismiss = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    setBannerError(null);
    store.restoreAskQuestionChoices(activeSessionId);
  }, [store, activeSessionId]);

  const bannerRows = bannerError ? 3 : 0;
  const activeMascotState = activeSession
    ? mapStatusToMascot(activeSession.status)
    : "idle";

  if (switcherOptions !== null) {
    return (
      <Box flexDirection="column" width={columns} height={rows}>
        {bannerError ? (
          <Box flexShrink={0} borderStyle="round" borderColor="red" paddingX={1}>
            <Text color="red">Error: {bannerError}</Text>
          </Box>
        ) : null}
        <SessionSwitcherOverlay
          store={store}
          client={client}
          workspaceRoot={workspaceRoot}
          activeSessionId={activeSessionId}
          mascotState={activeMascotState}
          columns={columns}
          rows={Math.max(0, rows - bannerRows - (exitNotice ? 1 : 0))}
          initialFocus={switcherOptions.initialFocus}
          resumeFilter={switcherOptions.resumeFilter}
          onClose={handleCloseSwitcher}
          onError={setBannerError}
        />
        {exitNoticeLine}
      </Box>
    );
  }

  if (!activeSession) {
    return (
      <Box flexDirection="column" width={columns} height={rows}>
        {bannerError ? (
          <Box borderStyle="round" borderColor="red" paddingX={1}>
            <Text color="red">Error: {bannerError}</Text>
          </Box>
        ) : null}
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
        >
          <Text bold color="cyan">
            Supergravity
          </Text>
          <Text dimColor>
            No active session. Press ← to open Sessions or create a new one.
          </Text>
        </Box>
        <PromptInput
          ref={promptInputRef}
          disabled={false}
          isTurnRunning={false}
          availableCommands={[]}
          onSubmit={handleSubmitPrompt}
          onCancel={handleCancelTurn}
          onOpenSwitcher={handleOpenSwitcher}
          onOpenPicker={handleOpenPicker}
          imagesSupported={client.supportsImagePrompts?.() ?? false}
          onAttachError={setBannerError}
          {...(readClipboardImage ? { readClipboardImage } : {})}
        />
        {exitNoticeLine}
      </Box>
    );
  }

  const pendingPermission = activeSession.pendingPermission;
  const hasMessages =
    activeSession.entries.length > 0 || activeSession.activeTurn !== null;
  const headerScrollsWithChat = !localConfig.stickyHeader && hasMessages;
  const mascotFitsWidth = columns >= MASCOT_MIN_COLUMNS;
  const wantsHeaderMascot =
    hasMessages && mascotFitsWidth && pendingPermission === null;
  const hasOverlay =
    activePicker !== null ||
    contextPanelOpen ||
    settingsTab !== null ||
    pendingPermission !== null ||
    pendingAskQuestions !== null;
  const bottomChromeRows = hasOverlay
    ? BOTTOM_CHROME_ROWS_OVERLAY
    : BOTTOM_CHROME_ROWS;
  const fullHeaderRows = computeFullHeaderRows(
    wantsHeaderMascot,
    Boolean(activeSession.errorMessage),
  );
  // Switch to a compact text-only header whenever the full header would leave
  // fewer than MIN_CHAT_ROWS for the chat viewport or squeeze an overlay.
  const compactHeader = headerScrollsWithChat
    ? rows < fullHeaderRows + bottomChromeRows + bannerRows
    : (hasMessages &&
        rows < fullHeaderRows + MIN_CHAT_ROWS + bottomChromeRows + bannerRows) ||
      (hasOverlay &&
        rows <
          fullHeaderRows +
            bottomChromeRows +
            bannerRows +
            MIN_OVERLAY_ROWS);
  const showHeaderMascot = wantsHeaderMascot && !compactHeader;
  const headerRows = headerScrollsWithChat
    ? 0
    : compactHeader
      ? HEADER_COMPACT_ROWS
      : fullHeaderRows;
  const overlayBudgetRows = Math.max(
    1,
    rows - headerRows - bottomChromeRows - bannerRows,
  );
  const permissionDetailRows = Math.max(
    3,
    rows -
      headerRows -
      bottomChromeRows -
      bannerRows -
      PERMISSION_MODAL_CHROME_ROWS -
      (pendingPermission?.options.length ?? 0) -
      1,
  );
  const activeAccentColor = resolveValidSessionColor(
    localMeta[activeSession.sessionId]?.color,
  );
  const headerElement = (
    <Header
      session={activeSession}
      overrideTitle={localMeta[activeSession.sessionId]?.title}
      accentColor={activeAccentColor}
      showMascot={showHeaderMascot}
      compact={compactHeader}
    />
  );

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      {headerScrollsWithChat ? null : headerElement}

      {bannerError ? (
        <Box flexShrink={0} borderStyle="round" borderColor="red" paddingX={1}>
          <Text color="red">Error: {bannerError}</Text>
        </Box>
      ) : null}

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
        />
      ) : (
        <Welcome
          mascotState={mapStatusToMascot(activeSession.status)}
          showMascot={mascotFitsWidth}
        />
      )}

      {activePicker === "thought_level" ? (
        <EffortPicker
          key="thought_level"
          session={activeSession}
          savedDefaultEffort={localConfig.defaultEffort}
          statsTurns={statsTurns}
          maxHeightRows={overlayBudgetRows}
          onSelect={handleSelectEffort}
          onClose={handleClosePicker}
        />
      ) : activePicker === "model" ? (
        <ModelPicker
          key="model"
          session={activeSession}
          hasHistory={hasMessages}
          maxHeightRows={overlayBudgetRows}
          onSelect={handleSelectModelAndEffort}
          onClose={handleClosePicker}
        />
      ) : activePicker !== null ? (
        <ConfigPicker
          key={activePicker}
          kind={activePicker}
          session={activeSession}
          currentColor={activeAccentColor}
          maxHeightRows={overlayBudgetRows}
          onSelectModel={handleSelectModelAndEffort}
          onSelectConfig={handleSelectConfig}
          onSelectColor={handleSelectColor}
          onClose={handleClosePicker}
        />
      ) : contextPanelOpen ? (
        <ContextPanel
          key="context"
          session={activeSession}
          launchAutoCompact={launchAutoCompact}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onClose={handleCloseContextPanel}
        />
      ) : settingsTab !== null ? (
        <SettingsModal
          key="settings"
          initialTab={settingsTab}
          session={activeSession}
          overrideTitle={localMeta[activeSession.sessionId]?.title}
          workspaceRoot={workspaceRoot}
          appVersion={appVersion}
          agyVersion={agyVersion}
          localConfig={localConfig}
          launchAutoCompact={launchAutoCompact}
          quotaState={quotaState}
          statsTurns={statsTurns}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onToggleQuota={handleToggleQuota}
          onRefreshQuota={handleRefreshQuota}
          onChangeDefaultEffort={handleChangeDefaultEffort}
          onChangeStickyHeader={handleChangeStickyHeader}
          onChangeAutoCompactOverride={handleChangeAutoCompactOverride}
          onClose={handleCloseSettings}
        />
      ) : pendingPermission !== null ? (
        <PermissionModal
          permission={pendingPermission}
          maxDetailRows={permissionDetailRows}
          onSelect={handlePermissionSelect}
          onCancel={handlePermissionCancel}
        />
      ) : pendingAskQuestions !== null ? (
        <AskQuestionPicker
          ref={askQuestionRef}
          key={`ask-${activeSession.sessionId}`}
          questions={pendingAskQuestions}
          onSubmit={handleAskQuestionSubmit}
          onDismiss={handleAskQuestionDismiss}
        />
      ) : null}

      <PromptInput
        ref={promptInputRef}
        disabled={hasOverlay}
        isTurnRunning={isTurnRunning}
        availableCommands={activeSession.availableCommands}
        accentColor={activeAccentColor}
        onSubmit={handleSubmitPrompt}
        onCancel={handleCancelTurn}
        onOpenSwitcher={handleOpenSwitcher}
        onOpenPicker={handleOpenPicker}
        onCycleMode={handleCycleMode}
        imagesSupported={client.supportsImagePrompts?.() ?? false}
        onAttachError={setBannerError}
        {...(readClipboardImage ? { readClipboardImage } : {})}
      />

      {hasOverlay ? null : (
        <ModeBar
          modeId={activeSession.modeId}
          availableModes={activeSession.availableModes}
        />
      )}

      <StatusLine
        contextUsage={activeSession.contextUsage}
        modelId={activeSession.modelId}
        notice={exitNotice}
        quotaState={quotaState}
        launchAutoCompact={launchAutoCompact}
      />
    </Box>
  );
}
