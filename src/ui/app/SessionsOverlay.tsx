import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EditDraft } from "../use-external-editor.js";
import type { AccountTier } from "../../acp/agent-info.js";
import type { QuotaViewState } from "../../acp/quota.js";
import { filterSessionsByRoot } from "../../acp/workspace.js";
import type { SessionStore } from "../../store/session-store.js";
import type { Chrome, OrchestratorConfig } from "../../store/local-config.js";
import type { SessionLocalMetaMap } from "../../store/local-session-meta.js";
import type { PersistedOpenSession } from "../../store/local-open-sessions.js";
import type { BadgeSummary, SessionState, MascotState, PromptImage } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import { latestActivity, rowText, WIDE_AGENTS_COLUMNS } from "../agent-activity.js";
import { mergeOpenSessionBadges } from "../checkout-sharing.js";
import { ResumePicker, type ResumeListState } from "../ResumePicker.js";
import { stepProgress } from "../../store/task-steps.js";
import { resolveSessionDisplayTitle } from "../../store/session-title.js";
import { buildBuilderTtlMap, buildOrchestratorArtPair } from "../orchestrator-display.js";
import { resolveValidSessionColor } from "../session-colors.js";
import { SessionSwitcher, type SessionPreviewInfo } from "../SessionSwitcher.js";
import { useAgentsDraft } from "./use-agents-draft.js";
import { historyReadKeys, mergePromptHistory, type LocalHistoryStore } from "../../store/local-history.js";
import { isSessionlessSlashCommand } from "./slash-dispatch.js";
import { ModelPicker, type CustomOrchestratorSelection } from "../ModelPicker.js";
import type { ParsedSlashCommand } from "../slash-commands.js";
import { resolveModelDisplayName } from "../../domain/models.js";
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
  chrome?: Chrome;
  store: SessionStore;
  client: AcpClientLike;
  /** The project root: groups `/resume` and the open-session rows. */
  workspaceRoot: string;
  /** Where new sessions open: the launch folder, or `--cwd`. */
  launchFolder: string;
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
  persistedSessions?: readonly PersistedOpenSession[];
  onRemovePersistedSession?: (sessionId: string) => void;
  /** Saved model/effort/mode applied to new sessions. */
  newSessionDefaults?: NewSessionDefaults | null;
  orchestratorConfig?: OrchestratorConfig;
  onSelectCustomOrchestrator?: (selection: CustomOrchestratorSelection, options: { saveAsDefault: boolean }) => void;
  onClose: () => void;
  onError: (message: string) => void;
  /** Put text back into the main prompt (Agents-view prompt whose send failed). */
  onRestorePrompt?: (text: string, images?: PromptImage[]) => void;
  /** Whether the Agents draft may attach images (`promptCapabilities.image`). */
  imagesSupported?: boolean;
  editDraft?: EditDraft;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  localHistoryStore?: LocalHistoryStore | undefined;
  onHistoryRecorded?: (() => void) | undefined;
}

/**
 * Isolated subscriber for throttled switcher badges so background session updates
 * never re-render the active chat stream while the Home Screen is closed.
 */
export function SessionsOverlay({
  chrome = "standard",
  store,
  client,
  workspaceRoot,
  launchFolder,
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
  persistedSessions = [],
  onRemovePersistedSession,
  newSessionDefaults = null,
  orchestratorConfig,
  onSelectCustomOrchestrator,
  onClose,
  onError,
  onRestorePrompt,
  imagesSupported = false,
  editDraft,
  onSessionlessSlash,
  localHistoryStore,
  onHistoryRecorded,
}: SessionsOverlayProps): React.JSX.Element {
  const subscribeBadges = useCallback((listener: () => void) => store.subscribeBadges(listener), [store]);
  const getBadgesSnapshot = useCallback(() => store.getBadgeSummaries(), [store]);
  const badges = useSyncExternalStore(subscribeBadges, getBadgesSnapshot, getBadgesSnapshot);

  const builderTtl = useMemo(() => buildBuilderTtlMap(client.orchestrator), [badges, client.orchestrator]);

  const stepProgressMap = useMemo(() => {
    const progress: Record<string, { done: number; total: number }> = {};
    for (const sess of store.listSessions()) {
      if (sess.taskSteps && sess.taskSteps.length > 0) {
        progress[sess.sessionId] = stepProgress(sess.taskSteps);
      }
    }
    return progress;
  }, [badges, store]);

  const [resumeListState, setResumeListState] = useState<ResumeListState>({ kind: "loading" });
  const resumeListStateRef = useRef<ResumeListState>({ kind: "loading" });
  const updateResumeListState = useCallback((next: ResumeListState) => {
    resumeListStateRef.current = next;
    setResumeListState(next);
  }, []);
  const mountedRef = useRef(true);
  const listRequestSeqRef = useRef(0);

  const refreshPastSessions = useCallback(async () => {
    const reqId = ++listRequestSeqRef.current;
    updateResumeListState({ kind: "loading" });
    try {
      const listed = await client.listSessions();
      if (!mountedRef.current || reqId !== listRequestSeqRef.current) {
        return;
      }
      const scoped = filterSessionsByRoot(listed, workspaceRoot).filter((s) => !store.getSession(s.sessionId));
      updateResumeListState(scoped.length === 0 ? { kind: "empty" } : { kind: "populated", sessions: scoped });
    } catch (error) {
      if (!mountedRef.current || reqId !== listRequestSeqRef.current) {
        return;
      }
      updateResumeListState({ kind: "error", message: errorMessage(error) });
    }
  }, [client, store, workspaceRoot, updateResumeListState]);

  const handleRetryPastSessions = useCallback(() => {
    if (resumeListStateRef.current.kind !== "error") {
      return;
    }
    void refreshPastSessions();
  }, [refreshPastSessions]);

  useEffect(() => {
    mountedRef.current = true;
    if (focus === "resume") {
      void refreshPastSessions();
    }
    return () => {
      mountedRef.current = false;
      listRequestSeqRef.current += 1;
    };
  }, [refreshPastSessions, focus]);

  const unloadedSessions = useMemo(
    () => persistedSessions.filter((p) => !store.getSession(p.sessionId)),
    [persistedSessions, store, badges],
  );
  const unloadedById = useMemo(() => new Map(unloadedSessions.map((u) => [u.sessionId, u])), [unloadedSessions]);
  const allBadges = useMemo<BadgeSummary[]>(
    () => mergeOpenSessionBadges(badges, unloadedSessions, localMeta, (cwd) => store.getCheckout(cwd)),
    [badges, unloadedSessions, localMeta, store],
  );

  // Look up checkouts when Agents opens and whenever a row brings a new folder.
  const checkoutExtras = useMemo(
    () => [launchFolder, ...unloadedSessions.map((u) => u.cwd)],
    [launchFolder, unloadedSessions],
  );
  const checkoutFolderKey = useMemo(
    () => [...new Set([...badges.map((b) => b.cwd), ...checkoutExtras])].sort().join("\0"),
    [badges, checkoutExtras],
  );
  useEffect(() => {
    store.refreshCheckouts(checkoutExtras);
    // checkoutFolderKey changes only when the set of folders does.
  }, [store, checkoutFolderKey]);

  const [loadingTitle, setLoadingTitle] = useState<string | null>(null);
  // The session whose `session/load` is in flight. A ref, not state, so two Enters in one
  // stdin chunk see it; any other choice clears it so a late load cannot switch sessions.
  const loadingSessionIdRef = useRef<string | null>(null);
  const handleSelectSession = useCallback(
    (sessionId: string) => {
      if (loadingSessionIdRef.current === sessionId) {
        return;
      }
      loadingSessionIdRef.current = null;
      setLoadingTitle(null);
      if (store.getSession(sessionId)) {
        store.setActiveSession(sessionId);
        onClose();
        return;
      }
      const unloaded = unloadedById.get(sessionId);
      if (!unloaded) {
        store.setActiveSession(sessionId);
        onClose();
        return;
      }
      const localSaved = store.getSessionLocalMeta(sessionId);
      const saved = {
        ...(unloaded.modelId ? { modelId: unloaded.modelId } : {}),
        ...(unloaded.thoughtLevel ? { thoughtLevel: unloaded.thoughtLevel } : {}),
        ...(unloaded.modeId ? { modeId: unloaded.modeId } : {}),
        ...localSaved,
      };
      setLoadingTitle(
        resolveSessionDisplayTitle({
          sessionId,
          title: unloaded.title,
          overrideTitle: localSaved?.title,
        }).text,
      );
      loadingSessionIdRef.current = sessionId;
      const activeAtStart = store.getActiveSessionId();
      const stillWanted = () =>
        mountedRef.current && loadingSessionIdRef.current === sessionId && store.getActiveSessionId() === activeAtStart;
      void client
        .loadSession(sessionId, unloaded.cwd)
        .then(async () => {
          const warnings = await restoreSessionSettings(client, store, sessionId, saved);
          if (stillWanted()) {
            loadingSessionIdRef.current = null;
            store.setActiveSession(sessionId);
            onClose();
          }
          if (warnings.length > 0) {
            onError(warnings.join(" · "));
          }
        })
        .catch((error) => {
          if (stillWanted()) {
            loadingSessionIdRef.current = null;
            onClose();
          }
          onError(`Failed to restore session: ${errorMessage(error)}`);
        });
    },
    [store, unloadedById, client, onClose, onError],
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
    () => (templateSource ? buildDefaultsTemplateSession(templateSource, newSessionDefaults) : null),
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
    void createAndActivateSession(client, store, launchFolder, newSessionDefaults, onError).catch((error) => {
      onError(`Failed to create session: ${errorMessage(error)}`);
    });
  }, [effectiveTemplate, client, store, launchFolder, newSessionDefaults, onClose, onError]);

  const agentsDraft = useAgentsDraft({
    client,
    store,
    launchFolder,
    defaults: newSessionDefaults,
    closeOverlay: onClose,
    onError,
    restorePrompt: (text, images) => onRestorePrompt?.(text, images),
    ...(onSessionlessSlash ? { onSessionlessSlash } : {}),
    localHistoryStore,
    onHistoryRecorded,
  });

  // The launch folder's prompt history, for the draft's Ctrl+R; read when the view opens.
  const draftHistory = useMemo(
    () => mergePromptHistory(localHistoryStore?.list(historyReadKeys(launchFolder, workspaceRoot)) ?? [], []),
    [localHistoryStore, launchFolder, workspaceRoot],
  );

  const preview = useMemo(
    () => resolveNewSessionPreview(newSessionDefaults ?? {}, store.getAgyNewSessionBaseline(), fallbackSession),
    [newSessionDefaults, store, fallbackSession],
  );
  const defaultModelId = preview.modelId;
  const defaultModels = useMemo(
    () => (template ?? fallbackSession)?.availableModels ?? [],
    [template, fallbackSession],
  );
  const defaultModelName =
    defaultModels.length > 0 ? resolveModelDisplayName(defaultModelId, defaultModels) : undefined;
  const defaultEffort = preview.effort;
  const defaultModeId = preview.modeId;
  const defaultModeName = (template ?? fallbackSession)?.availableModes.find((m) => m.id === defaultModeId)?.name;

  const wide = focus === "open" && columns >= WIDE_AGENTS_COLUMNS;
  const subscribeActivity = useCallback(
    (listener: () => void) => (wide ? store.subscribeActivity(listener) : () => {}),
    [store, wide],
  );
  const getActivity = useCallback(() => (wide ? store.getActivityRevision() : 0), [store, wide]);
  const activityRevision = useSyncExternalStore(subscribeActivity, getActivity, getActivity);

  const sessionPreviews = useMemo<Readonly<Record<string, SessionPreviewInfo>>>(() => {
    const map: Record<string, SessionPreviewInfo> = {};
    for (const badge of badges) {
      const sess = store.getSession(badge.sessionId);
      if (!sess) continue;
      const modelName = resolveModelDisplayName(sess.modelId, sess.availableModels);
      const modeName = sess.availableModes.find((m) => m.id === sess.modeId)?.name;
      const accentColor = resolveValidSessionColor(localMeta[sess.sessionId]?.color);
      const isCustomOrchestrator = (sess.role ?? localMeta[sess.sessionId]?.role) === "planner";
      const orchestratorPair = isCustomOrchestrator
        ? buildOrchestratorArtPair({ ...sess, role: "planner" }, orchestratorConfig)
        : undefined;
      map[sess.sessionId] = {
        modelId: sess.modelId,
        ...(wide ? { activity: latestActivity(sess) } : {}),
        modelName,
        availableModels: sess.availableModels,
        ...(sess.thoughtLevel ? { effort: sess.thoughtLevel } : {}),
        modeId: sess.modeId,
        ...(modeName ? { modeName } : {}),
        cwd: sess.cwd,
        ...(accentColor ? { accentColor } : {}),
        ...(isCustomOrchestrator ? { isCustomOrchestrator: true } : {}),
        ...(orchestratorPair ? { orchestratorPair } : {}),
      };
    }
    const availableModes = (template ?? fallbackSession)?.availableModes ?? [];
    for (const u of unloadedSessions) {
      const meta = localMeta[u.sessionId];
      const modelId = meta?.modelId ?? u.modelId ?? defaultModelId;
      const effort = meta?.thoughtLevel ?? u.thoughtLevel;
      const modeId = meta?.modeId ?? u.modeId ?? "default";
      const modelName = defaultModels.length > 0 ? resolveModelDisplayName(modelId, defaultModels) : undefined;
      const modeName = availableModes.find((m) => m.id === modeId)?.name;
      const accentColor = resolveValidSessionColor(meta?.color);
      const isCustomOrchestrator = meta?.role === "planner";
      const orchestratorPair = isCustomOrchestrator
        ? {
            plannerModelId: modelId,
            ...(effort ? { plannerEffort: effort } : {}),
            builderModelId: orchestratorConfig?.builder.model ?? modelId,
            builderEffort: orchestratorConfig?.builder.effort ?? "medium",
          }
        : undefined;
      const firstPrompt = wide ? rowText(u.firstPrompt) : "";
      map[u.sessionId] = {
        modelIsDefault: !meta?.modelId && !u.modelId,
        ...(firstPrompt && (meta?.title || u.title) ? { activity: `First: ${firstPrompt}` } : {}),
        modelId,
        ...(modelName ? { modelName } : {}),
        availableModels: defaultModels,
        ...(effort ? { effort } : {}),
        modeId,
        ...(modeName ? { modeName } : {}),
        cwd: u.cwd,
        ...(accentColor ? { accentColor } : {}),
        ...(isCustomOrchestrator ? { isCustomOrchestrator: true } : {}),
        ...(orchestratorPair ? { orchestratorPair } : {}),
      };
    }
    return map;
  }, [
    badges,
    wide,
    activityRevision,
    unloadedSessions,
    store,
    localMeta,
    orchestratorConfig,
    defaultModelId,
    defaultModels,
    template,
    fallbackSession,
  ]);

  const defaultSessionPreview = useMemo<SessionPreviewInfo>(() => {
    const isDefaultOrchestrator = newSessionDefaults?.role === "planner" && orchestratorConfig?.enabled;
    const orchestratorPair = isDefaultOrchestrator
      ? {
          plannerModelId: defaultModelId,
          ...(defaultEffort ? { plannerEffort: defaultEffort } : {}),
          builderModelId: orchestratorConfig.builder.model ?? defaultModelId,
          builderEffort: orchestratorConfig.builder.effort ?? "medium",
        }
      : undefined;
    return {
      modelId: defaultModelId,
      ...(defaultModelName ? { modelName: defaultModelName } : {}),
      availableModels: defaultModels,
      ...(defaultEffort ? { effort: defaultEffort } : {}),
      modeId: defaultModeId,
      ...(defaultModeName ? { modeName: defaultModeName } : {}),
      cwd: launchFolder,
      ...(isDefaultOrchestrator ? { isCustomOrchestrator: true } : {}),
      ...(orchestratorPair ? { orchestratorPair } : {}),
    };
  }, [
    defaultModelId,
    defaultModelName,
    defaultModels,
    defaultEffort,
    defaultModeId,
    defaultModeName,
    launchFolder,
    newSessionDefaults?.role,
    orchestratorConfig,
  ]);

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
          if (warnings.length > 0) {
            onError(warnings.join(" · "));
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
      if (!store.getSession(sessionId)) {
        return;
      }
      void client.cancelTurn(sessionId).catch((error) => {
        onError(`Failed to cancel turn: ${errorMessage(error)}`);
      });
    },
    [store, client, onError],
  );

  const handleCloseSession = useCallback(
    (sessionId: string) => {
      onRemovePersistedSession?.(sessionId);
      if (!store.getSession(sessionId)) {
        return;
      }
      // closeSession captures the session state synchronously, so the session can
      // leave the Agents view right away while session/close completes.
      const closing = client.closeSession(sessionId);
      store.removeSession(sessionId);
      void closing.catch((error) => {
        onError(`Failed to close session: ${errorMessage(error)}`);
      });
    },
    [client, store, onError, onRemovePersistedSession],
  );

  if (focus === "resume") {
    return (
      <ThemeProvider modelId={defaultModelId} effort={defaultEffort}>
        <ResumePicker
          listState={resumeListState}
          localMeta={localMeta}
          filter={resumeFilter}
          rows={rows}
          columns={columns}
          onResume={handleResumeSession}
          onRetry={handleRetryPastSessions}
          onClose={onClose}
        />
      </ThemeProvider>
    );
  }

  if (creatingNewSession && effectiveTemplate) {
    const launchNewSession = (modelId: string, effort: string | undefined, role: "planner" | undefined) => {
      setCreatingNewSession(false);
      onClose();
      void createAndActivateSession(
        client,
        store,
        launchFolder,
        {
          ...(newSessionDefaults?.modeId ? { modeId: newSessionDefaults.modeId } : {}),
          modelId,
          ...(effort ? { effort } : {}),
          role: role ?? null,
        },
        onError,
      ).catch((error) => {
        onError(`Failed to create session: ${errorMessage(error)}`);
      });
    };
    return (
      <ThemeProvider modelId={defaultModelId} effort={defaultEffort}>
        <ModelPicker
          session={effectiveTemplate}
          hasHistory={false}
          title="New session — Select model & effort"
          orchestratorConfig={orchestratorConfig}
          maxHeightRows={rows}
          columns={columns}
          onSelect={(modelId, effort) => launchNewSession(modelId, effort, undefined)}
          {...(onSelectCustomOrchestrator
            ? {
                onSelectCustomOrchestrator: (selection, options) => {
                  onSelectCustomOrchestrator(selection, options);
                  launchNewSession(selection.plannerModelId, selection.plannerEffort, "planner");
                },
              }
            : {})}
          onClose={() => setCreatingNewSession(false)}
        />
      </ThemeProvider>
    );
  }

  return (
    <SessionSwitcher
      chrome={chrome}
      badges={allBadges}
      stepProgress={stepProgressMap}
      builderTtl={builderTtl}
      activeSessionId={activeSessionId}
      localMeta={localMeta}
      mascotState={mascotState}
      mouseEnabled={mouseEnabled}
      columns={columns}
      rows={rows}
      workspaceRoot={launchFolder}
      agyVersion={agyVersion}
      accountTier={accountTier ?? null}
      modelId={defaultModelId}
      effort={defaultEffort}
      quotaState={quotaState ?? null}
      draftHint={agentsDraft.hint}
      draftNotice={loadingTitle !== null ? `Loading "${loadingTitle}"…` : null}
      onSubmitPrompt={agentsDraft.submit}
      onAttachError={onError}
      historyEntries={draftHistory}
      imagesSupported={imagesSupported}
      {...(editDraft ? { editDraft } : {})}
      slashFilter={isSessionlessSlashCommand}
      onSelectSession={handleSelectSession}
      onNewSession={handleNewSession}
      onCancelSession={handleCancelSession}
      onCloseSession={handleCloseSession}
      initialSelectedKey={lastSelectedKeyRef.current}
      onSelectedKeyChange={handleSelectedKeyChange}
      sessionPreviews={sessionPreviews}
      defaultSessionPreview={defaultSessionPreview}
      onClose={onClose}
    />
  );
}
