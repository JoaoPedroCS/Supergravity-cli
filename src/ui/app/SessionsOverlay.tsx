import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AccountTier } from "../../acp/agent-info.js";
import type { QuotaViewState } from "../../acp/quota.js";
import { filterSessionsByRoot } from "../../acp/workspace.js";
import type { AbsolutePath, SessionId, WorkspaceRoot } from "../../domain/ids.js";
import { resolveModelDisplayName } from "../../domain/models.js";
import type { Chrome, OrchestratorConfig } from "../../store/local-config.js";
import { historyReadKeys, type LocalHistoryStore, mergePromptHistory } from "../../store/local-history.js";
import type { PersistedOpenSession } from "../../store/local-open-sessions.js";
import type { SessionStore } from "../../store/session-store.js";
import { resolveSessionDisplayTitle } from "../../store/session-title.js";
import { stepProgress } from "../../store/task-steps.js";
import type { BadgeSummary, MascotState, PromptImage, SessionState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import { latestActivity, rowText, WIDE_AGENTS_COLUMNS } from "../agent-activity.js";
import { mergeOpenSessionBadges } from "../checkout-sharing.js";
import { type CustomOrchestratorSelection, ModelPicker } from "../ModelPicker.js";
import {
  buildDefaultsTemplateSession,
  createAndActivateSession,
  type DefaultsTemplateSession,
  type NewSessionDefaults,
  pickCatalogSession,
  resolveNewSessionPreview,
  restoreSessionSettings,
} from "../new-session.js";
import { buildBuilderTtlMap, buildOrchestratorArtPair } from "../orchestrator-display.js";
import { loadResume, type PickerLaunch } from "../../engine/launch-session.js";
import { formatSessionWarnings } from "../../engine/new-session.js";
import { type ResumeListState, ResumePicker } from "../ResumePicker.js";
import { type SessionPreviewInfo, SessionSwitcher } from "../SessionSwitcher.js";
import type { DraftBinding, DraftSnapshot } from "../prompt-editing.js";
import { resolveValidSessionColor } from "../session-colors.js";
import type { ParsedSlashCommand } from "../slash-commands.js";
import { ThemeProvider } from "../theme.js";
import type { EditDraft } from "../use-external-editor.js";
import { isSessionlessSlashCommand } from "./slash-dispatch.js";
import { useAgentsDraft } from "./use-agents-draft.js";
import { useBadges, useLocalMeta } from "./use-store-snapshots.js";

const EMPTY_ACTIVITY_MAP: Readonly<Record<string, string | undefined>> = {};

export interface SessionsOverlayProps {
  chrome?: Chrome;
  sharedCheckoutWarning?: boolean;
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: WorkspaceRoot;
  launchFolder: AbsolutePath;
  activeSessionId: SessionId | null;
  mascotState: MascotState;
  mouseEnabled?: boolean;
  columns: number;
  rows: number;
  focus?: "open" | "resume";
  resumeFilter?: string;
  startup?: PickerLaunch;
  isCurrent?: () => boolean;
  onSubmitPrompt?: (text: string) => void;
  agyVersion?: string | undefined;
  accountTier?: AccountTier | null;
  quotaState?: QuotaViewState | null;
  persistedSessions?: readonly PersistedOpenSession[];
  onRemovePersistedSession?: (sessionId: SessionId) => void;
  newSessionDefaults?: NewSessionDefaults | null;
  orchestratorConfig?: OrchestratorConfig;
  onSelectCustomOrchestrator?: (selection: CustomOrchestratorSelection, options: { saveAsDefault: boolean }) => void;
  onClose: () => void;
  onError: (message: string) => void;
  onRestorePrompt?: (sessionId: SessionId, text: string, images?: PromptImage[], snapshot?: DraftSnapshot) => void;
  imagesSupported?: boolean;
  editDraft?: EditDraft;
  draftBinding?: DraftBinding;
  stashRef?: React.RefObject<DraftSnapshot | null>;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  localHistoryStore?: LocalHistoryStore | undefined;
  onHistoryRecorded?: (() => void) | undefined;
}

export function SessionsOverlay({
  chrome = "standard",
  sharedCheckoutWarning = true,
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
  startup,
  isCurrent,
  onSubmitPrompt,
  agyVersion,
  accountTier,
  quotaState,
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
  draftBinding,
  stashRef,
  onSessionlessSlash,
  localHistoryStore,
  onHistoryRecorded,
}: SessionsOverlayProps): React.JSX.Element {
  const badges = useBadges(store);
  const localMeta = useLocalMeta(store);

  const builderTtl = buildBuilderTtlMap(client.orchestrator);

  const loadedSessions = useMemo(
    () => badges.map((badge) => store.getSession(badge.sessionId)).filter((s): s is SessionState => s !== undefined),
    [badges, store],
  );

  const stepProgressMap = useMemo(() => {
    const progress: Record<string, { done: number; total: number }> = {};
    for (const sess of loadedSessions) {
      if (sess.taskSteps && sess.taskSteps.length > 0) {
        progress[sess.sessionId] = stepProgress(sess.taskSteps);
      }
    }
    return progress;
  }, [loadedSessions]);

  const [resumeListState, setResumeListState] = useState<ResumeListState>({ kind: "loading" });
  const resumeListStateRef = useRef<ResumeListState>({ kind: "loading" });
  const updateResumeListState = useCallback((next: ResumeListState) => {
    resumeListStateRef.current = next;
    setResumeListState(next);
  }, []);
  const mountedRef = useRef(true);
  const resumeAbort = useRef<AbortController | null>(null);
  const savedLoad = useRef<{ id: SessionId; controller: AbortController } | null>(null);
  const [loadingTitle, setLoadingTitle] = useState<string | null>(null);
  const cancelSavedLoad = useCallback(() => {
    savedLoad.current?.controller.abort();
    savedLoad.current = null;
    setLoadingTitle(null);
  }, []);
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
      if (startup?.error) updateResumeListState({ kind: "error", message: startup.error });
      else void refreshPastSessions();
    }
    return () => {
      resumeAbort.current?.abort();
      resumeAbort.current = null;
      cancelSavedLoad();
      mountedRef.current = false;
      listRequestSeqRef.current += 1;
    };
  }, [refreshPastSessions, focus, startup, updateResumeListState, cancelSavedLoad]);

  const loadedIds = useMemo(() => new Set(badges.map((badge) => badge.sessionId)), [badges]);
  const unloadedSessions = useMemo(
    () => persistedSessions.filter((p) => !loadedIds.has(p.sessionId)),
    [persistedSessions, loadedIds],
  );
  const unloadedById = useMemo(() => new Map(unloadedSessions.map((u) => [u.sessionId, u])), [unloadedSessions]);
  const allBadges = useMemo<BadgeSummary[]>(
    () => mergeOpenSessionBadges(badges, unloadedSessions, localMeta, (cwd) => store.getCheckout(cwd)),
    [badges, unloadedSessions, localMeta, store],
  );

  const checkoutExtras = useMemo(
    () => [launchFolder, ...unloadedSessions.map((u) => u.cwd)],
    [launchFolder, unloadedSessions],
  );
  const checkoutFolderKey = useMemo(
    () => [...new Set([...badges.map((b) => b.cwd), ...checkoutExtras])].sort().join("\0"),
    [badges, checkoutExtras],
  );
  const lastCheckoutRefreshRef = useRef<{ store: SessionStore; key: string } | null>(null);
  useEffect(() => {
    const last = lastCheckoutRefreshRef.current;
    if (last && last.store === store && last.key === checkoutFolderKey) {
      return;
    }
    lastCheckoutRefreshRef.current = { store, key: checkoutFolderKey };
    store.refreshCheckouts(checkoutExtras);
  }, [store, checkoutFolderKey, checkoutExtras]);

  const handleSelectSession = useCallback(
    (sessionId: SessionId) => {
      if (savedLoad.current?.id === sessionId) return;
      cancelSavedLoad();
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
      const abort = new AbortController();
      savedLoad.current = { id: sessionId, controller: abort };
      const activeAtStart = store.getActiveSessionId();
      const stillWanted = () =>
        mountedRef.current &&
        !abort.signal.aborted &&
        isCurrent?.() !== false &&
        store.getActiveSessionId() === activeAtStart;
      void client
        .loadSession(sessionId, unloaded.cwd)
        .then(async () => {
          if (!stillWanted() || !store.getSession(sessionId)) return;
          const warnings = await restoreSessionSettings(client, store, sessionId, saved, abort.signal);
          if (!stillWanted() || !store.getSession(sessionId)) return;
          savedLoad.current = null;
          store.setActiveSession(sessionId);
          onClose();
          if (warnings.length > 0) onError(warnings.join(" · "));
        })
        .catch((error) => {
          if (!stillWanted()) return;
          savedLoad.current = null;
          onClose();
          onError(`Failed to restore session: ${errorMessage(error)}`);
        });
    },
    [store, unloadedById, client, onClose, onError, isCurrent, cancelSavedLoad],
  );

  const [creatingNewSession, setCreatingNewSession] = useState(false);
  const lastSelectedKeyRef = useRef<string | undefined>(undefined);
  const lastTemplateRef = useRef<DefaultsTemplateSession | null>(null);
  const handleSelectedKeyChange = useCallback((key: string) => {
    lastSelectedKeyRef.current = key;
  }, []);
  const { source: templateSource, fallback: fallbackSession } = useMemo(
    () => pickCatalogSession(store, activeSessionId, loadedSessions),
    [store, activeSessionId, loadedSessions],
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
    cancelSavedLoad();
    if (effectiveTemplate) {
      setCreatingNewSession(true);
      return;
    }
    onClose();
    void createAndActivateSession(client, store, launchFolder, newSessionDefaults, onError).catch((error) => {
      onError(`Failed to create session: ${errorMessage(error)}`);
    });
  }, [cancelSavedLoad, effectiveTemplate, client, store, launchFolder, newSessionDefaults, onClose, onError]);

  const agentsDraft = useAgentsDraft({
    client,
    store,
    launchFolder,
    defaults: newSessionDefaults,
    closeOverlay: onClose,
    onError,
    restorePrompt: (sessionId, text, images, snapshot) => onRestorePrompt?.(sessionId, text, images, snapshot),
    readDraft: () => draftBinding?.read() ?? null,
    clearDraft: (submitted) => {
      if (submitted === undefined || draftBinding?.read() === submitted) {
        draftBinding?.write(null);
      }
      if (stashRef?.current?.ephemeral) {
        stashRef.current = null;
      }
    },
    ...(onSessionlessSlash ? { onSessionlessSlash } : {}),
    localHistoryStore,
    onHistoryRecorded,
  });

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
  const activitySnapshotRef = useRef<{
    store: SessionStore;
    wide: boolean;
    revision: number;
    badges: readonly BadgeSummary[];
    map: Readonly<Record<string, string | undefined>>;
  } | null>(null);
  const getActivityMap = useCallback((): Readonly<Record<string, string | undefined>> => {
    if (!wide) return EMPTY_ACTIVITY_MAP;
    const revision = store.getActivityRevision();
    const cached = activitySnapshotRef.current;
    if (
      cached &&
      cached.store === store &&
      cached.wide === wide &&
      cached.revision === revision &&
      cached.badges === badges
    ) {
      return cached.map;
    }
    const map: Record<string, string | undefined> = {};
    for (const badge of badges) {
      const sess = store.getSession(badge.sessionId);
      if (sess) map[sess.sessionId] = latestActivity(sess);
    }
    activitySnapshotRef.current = { store, wide, revision, badges, map };
    return map;
  }, [store, wide, badges]);
  const activityById = useSyncExternalStore(subscribeActivity, getActivityMap, getActivityMap);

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
      const activity = activityById[sess.sessionId];
      map[sess.sessionId] = {
        modelId: sess.modelId,
        ...(activity !== undefined ? { activity } : {}),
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
    activityById,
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

  React.useLayoutEffect(() => {
    const owner = store.getActiveSessionId();
    const unsubscribe = store.subscribeActive(() => {
      if (store.getActiveSessionId() === owner) return;
      cancelSavedLoad();
      if (resumeAbort.current) {
        resumeAbort.current.abort();
        resumeAbort.current = null;
        if (isCurrent?.() !== false) onClose();
      }
    });
    return unsubscribe;
  }, [store, isCurrent, onClose, cancelSavedLoad]);
  const handleResumeSession = (sessionId: SessionId, cwd: AbsolutePath) => {
    if (resumeAbort.current || isCurrent?.() === false) return;
    const abort = new AbortController();
    resumeAbort.current = abort;
    const owner = store.getActiveSessionId();
    const current = () =>
      mountedRef.current && !abort.signal.aborted && isCurrent?.() !== false && store.getActiveSessionId() === owner;
    updateResumeListState({ kind: "loading", resuming: true });
    void loadResume(
      client,
      store,
      { sessionId, cwd },
      workspaceRoot,
      persistedSessions,
      startup?.overrides,
      abort.signal,
      current,
    )
      .then((warnings) => {
        if (!current() || !store.getSession(sessionId)) return;
        resumeAbort.current = null;
        onClose();
        store.setActiveSession(sessionId);
        if (startup?.prompt && store.getActiveSessionId() === sessionId) onSubmitPrompt?.(startup.prompt);
        const warning = formatSessionWarnings(warnings);
        if (warning) onError(warning);
      })
      .catch((error) => {
        if (!current()) return;
        resumeAbort.current = null;
        updateResumeListState({ kind: "error", message: errorMessage(error) });
      });
  };
  const handleCancelSession = useCallback(
    (sessionId: SessionId) => {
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
    (sessionId: SessionId) => {
      if (savedLoad.current?.id === sessionId) cancelSavedLoad();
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
    [client, store, onError, onRemovePersistedSession, cancelSavedLoad],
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
          onOrganize={(id, patch) => store.setSessionMetaBatch(id, patch)}
          onResume={handleResumeSession}
          onRetry={handleRetryPastSessions}
          onClose={() => {
            resumeAbort.current?.abort();
            onClose();
          }}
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
      sharedCheckoutWarning={sharedCheckoutWarning}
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
      {...(draftBinding ? { draftBinding } : {})}
      {...(stashRef ? { stashRef } : {})}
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
      onClose={() => {
        cancelSavedLoad();
        onClose();
      }}
    />
  );
}
