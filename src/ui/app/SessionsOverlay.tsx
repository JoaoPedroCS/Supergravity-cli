import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { AccountTier } from "../../acp/agent-info.js";
import type { QuotaViewState } from "../../acp/quota.js";
import { filterSessionsByRoot } from "../../acp/workspace.js";
import type { SessionStore } from "../../store/session-store.js";
import type { SessionLocalMetaMap } from "../../store/local-session-meta.js";
import type { SessionState, MascotState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import { ResumePicker, type PastSessionSummary } from "../ResumePicker.js";
import { stepProgress } from "../../store/task-steps.js";
import { resolveValidSessionColor } from "../session-colors.js";
import {
  SessionSwitcher,
  type SessionPreviewInfo,
} from "../SessionSwitcher.js";
import { useAgentsDraft } from "./use-agents-draft.js";
import { ModelPicker } from "../ModelPicker.js";
import type { ParsedSlashCommand } from "../slash-commands.js";
import { resolveModelDisplayName } from "../use-windowed-list.js";
import { ThemeProvider } from "../theme.js";
import {
  buildDefaultsTemplateSession,
  pickCatalogSession,
  createAndActivateSession,
  type NewSessionDefaults,
  resolveNewSessionPreview,
  restoreSessionSettings,
} from "../new-session.js";

export interface SessionsOverlayProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
  activeSessionId: string | null;
  mascotState: MascotState;
  mouseEnabled?: boolean;
  columns: number;
  rows: number;
  focus?: "open" | "resume";
  resumeFilter?: string;
  agyVersion?: string | undefined;
  accountTier?: AccountTier | null;
  quotaState?: QuotaViewState | null;
  localMeta: SessionLocalMetaMap;
  /** Saved model/effort/mode applied to new sessions. */
  newSessionDefaults?: NewSessionDefaults | null;
  onClose: () => void;
  onError: (message: string) => void;
  /** Put text back into the main prompt (Agents-view prompt whose send failed). */
  onRestorePrompt?: (text: string) => void;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
}

/**
 * Isolated subscriber for throttled switcher badges so background session updates
 * never re-render the active chat stream while the Home Screen is closed.
 */
export function SessionsOverlay({
  store,
  client,
  workspaceRoot,
  activeSessionId,
  mascotState,
  mouseEnabled,
  columns,
  rows,
  focus = "open",
  resumeFilter,
  agyVersion,
  accountTier,
  quotaState,
  localMeta,
  newSessionDefaults = null,
  onClose,
  onError,
  onRestorePrompt,
  onSessionlessSlash,
}: SessionsOverlayProps): React.JSX.Element {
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

  const stepProgressMap = useMemo(() => {
    const progress: Record<string, { done: number; total: number }> = {};
    for (const sess of store.listSessions()) {
      if (sess.taskSteps && sess.taskSteps.length > 0) {
        progress[sess.sessionId] = stepProgress(sess.taskSteps);
      }
    }
    return progress;
  }, [badges, store]);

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
    if (focus === "resume") {
      void refreshPastSessions();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [refreshPastSessions, focus]);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      store.setActiveSession(sessionId);
      onClose();
    },
    [store, onClose],
  );

  const [creatingNewSession, setCreatingNewSession] = useState(false);
  const lastSelectedKeyRef = useRef<string | undefined>(undefined);
  const lastTemplateRef = useRef<SessionState | null>(null);
  const handleSelectedKeyChange = useCallback((key: string) => {
    lastSelectedKeyRef.current = key;
  }, []);
  const { source: templateSource, fallback: fallbackSession } = useMemo(
    () => pickCatalogSession(store, activeSessionId),
    [store, activeSessionId, badges],
  );
  const template = useMemo(
    () =>
      templateSource
        ? buildDefaultsTemplateSession(templateSource, newSessionDefaults)
        : null,
    [templateSource, newSessionDefaults],
  );
  useEffect(() => {
    if (template) {
      lastTemplateRef.current = template;
    }
  }, [template]);
  const effectiveTemplate = template ?? lastTemplateRef.current;

  const handleNewSession = useCallback(() => {
    if (effectiveTemplate) {
      setCreatingNewSession(true);
      return;
    }
    onClose();
    void createAndActivateSession(
      client,
      store,
      workspaceRoot,
      newSessionDefaults,
      onError,
    ).catch((error) => {
      onError(`Failed to create session: ${errorMessage(error)}`);
    });
  }, [effectiveTemplate, client, store, workspaceRoot, newSessionDefaults, onClose, onError]);

  const agentsDraft = useAgentsDraft({
    client,
    store,
    workspaceRoot,
    defaults: newSessionDefaults,
    closeOverlay: onClose,
    onError,
    restorePrompt: (text) => onRestorePrompt?.(text),
    ...(onSessionlessSlash ? { onSessionlessSlash } : {}),
  });

  const sessionPreviews = useMemo<
    Readonly<Record<string, SessionPreviewInfo>>
  >(() => {
    const map: Record<string, SessionPreviewInfo> = {};
    for (const badge of badges) {
      const sess = store.getSession(badge.sessionId);
      if (!sess) continue;
      const modelName = resolveModelDisplayName(
        sess.modelId,
        sess.availableModels,
      );
      const modeName = sess.availableModes.find(
        (m) => m.id === sess.modeId,
      )?.name;
      const accentColor = resolveValidSessionColor(
        localMeta[sess.sessionId]?.color,
      );
      map[sess.sessionId] = {
        modelId: sess.modelId,
        modelName,
        availableModels: sess.availableModels,
        ...(sess.thoughtLevel ? { effort: sess.thoughtLevel } : {}),
        modeId: sess.modeId,
        ...(modeName ? { modeName } : {}),
        cwd: sess.cwd,
        ...(accentColor ? { accentColor } : {}),
      };
    }
    return map;
  }, [badges, store, localMeta]);

  const [hoveredPreview, setHoveredPreview] = useState<{
    modelId: string;
    effort?: string;
  } | null>(null);
  const handleHoveredPreviewChange = useCallback((info: SessionPreviewInfo) => {
    setHoveredPreview((prev) =>
      prev && prev.modelId === info.modelId && prev.effort === info.effort
        ? prev
        : {
            modelId: info.modelId,
            ...(info.effort !== undefined ? { effort: info.effort } : {}),
          },
    );
  }, []);

  const preview = useMemo(
    () =>
      resolveNewSessionPreview(
        newSessionDefaults ?? {},
        store.getAgyNewSessionBaseline(),
        fallbackSession,
      ),
    [newSessionDefaults, store, fallbackSession],
  );
  const defaultModelId = preview.modelId;
  const defaultModels = useMemo(
    () => (template ?? fallbackSession)?.availableModels ?? [],
    [template, fallbackSession],
  );
  const defaultModelName =
    defaultModels.length > 0
      ? resolveModelDisplayName(defaultModelId, defaultModels)
      : undefined;
  const defaultEffort = preview.effort;
  const defaultModeId = preview.modeId;
  const defaultModeName = (template ?? fallbackSession)?.availableModes.find(
    (m) => m.id === defaultModeId,
  )?.name;
  const previewModelId = hoveredPreview?.modelId ?? defaultModelId;
  const previewEffort = hoveredPreview ? hoveredPreview.effort : defaultEffort;

  const defaultSessionPreview = useMemo<SessionPreviewInfo>(
    () => ({
      modelId: defaultModelId,
      ...(defaultModelName ? { modelName: defaultModelName } : {}),
      availableModels: defaultModels,
      ...(defaultEffort ? { effort: defaultEffort } : {}),
      modeId: defaultModeId,
      ...(defaultModeName ? { modeName: defaultModeName } : {}),
      cwd: workspaceRoot,
    }),
    [
      defaultModelId,
      defaultModelName,
      defaultModels,
      defaultEffort,
      defaultModeId,
      defaultModeName,
      workspaceRoot,
    ],
  );

  const handleResumeSession = useCallback(
    (sessionId: string, cwd: string) => {
      onClose();
      // Read before loading: replayed config updates must not change what is restored.
      const saved = store.getSessionLocalMeta(sessionId);
      void client
        .loadSession(sessionId, cwd)
        .then(async () => {
          const warnings = await restoreSessionSettings(client, store, sessionId, saved);
          store.setActiveSession(sessionId);
          if (warnings[0]) {
            onError(warnings[0]);
          }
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
      // closeSession captures the session state synchronously, so the session can
      // leave the Agents view right away while session/close completes.
      const closing = client.closeSession(sessionId);
      store.removeSession(sessionId);
      void closing.catch((error) => {
        onError(`Failed to close session: ${errorMessage(error)}`);
      });
    },
    [client, store, onError],
  );

  if (focus === "resume") {
    return (
      <ThemeProvider modelId={previewModelId} effort={previewEffort}>
        <ResumePicker
          pastSessions={pastSessions}
          localMeta={localMeta}
          filter={resumeFilter}
          loading={loadingPast}
          rows={rows}
          columns={columns}
          onResume={handleResumeSession}
          onClose={onClose}
        />
      </ThemeProvider>
    );
  }

  if (creatingNewSession && effectiveTemplate) {
    return (
      <ThemeProvider modelId={previewModelId} effort={previewEffort}>
        <ModelPicker
          session={effectiveTemplate}
          hasHistory={false}
          title="New session — Select model & effort"
          maxHeightRows={rows}
          columns={columns}
          onSelect={(selectedModelId, selectedEffort) => {
            setCreatingNewSession(false);
            onClose();
            void createAndActivateSession(
              client,
              store,
              workspaceRoot,
              {
                ...newSessionDefaults,
                modelId: selectedModelId,
                ...(selectedEffort ? { effort: selectedEffort } : {}),
              },
              onError,
            ).catch((error) => {
              onError(`Failed to create session: ${errorMessage(error)}`);
            });
          }}
          onClose={() => setCreatingNewSession(false)}
        />
      </ThemeProvider>
    );
  }

  return (
    <ThemeProvider modelId={previewModelId} effort={previewEffort}>
      <SessionSwitcher
        badges={badges}
        stepProgress={stepProgressMap}
        activeSessionId={activeSessionId}
        localMeta={localMeta}
        mascotState={mascotState}
        mouseEnabled={mouseEnabled}
        columns={columns}
        rows={rows}
        workspaceRoot={workspaceRoot}
        agyVersion={agyVersion}
        accountTier={accountTier ?? null}
        modelId={defaultModelId}
        effort={defaultEffort}
        quotaState={quotaState ?? null}
        draftHint={agentsDraft.hint}
        onSubmitPrompt={(text) => agentsDraft.submit(text)}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        onCancelSession={handleCancelSession}
        onCloseSession={handleCloseSession}
        initialSelectedKey={lastSelectedKeyRef.current}
        onSelectedKeyChange={handleSelectedKeyChange}
        sessionPreviews={sessionPreviews}
        defaultSessionPreview={defaultSessionPreview}
        onHoveredPreviewChange={handleHoveredPreviewChange}
        onClose={onClose}
      />
    </ThemeProvider>
  );
}
