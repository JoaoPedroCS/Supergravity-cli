import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { AccountTier, AgentInfo } from "../../acp/agent-info.js";
import type { OrchestratorManager } from "../../acp/orchestrator.js";
import type { QuotaManager, QuotaViewState } from "../../acp/quota.js";
import type { RemoteControl, RemoteControlStatus } from "../../acp/remote-control.js";
import type { AbsolutePath, SessionId } from "../../domain/ids.js";
import { findPendingAskQuestion, type PendingAskQuestion } from "../../store/ask-question.js";
import type { OrchestratorConfig } from "../../store/local-config.js";
import type { SessionLocalMetaMap, SessionRole } from "../../store/local-session-meta.js";
import type { LocalStatsStore, TurnStatRecord } from "../../store/local-stats.js";
import type { SessionStore } from "../../store/session-store.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import type {
  AvailableCommand,
  AvailableMode,
  AvailableModel,
  AvailableThoughtLevel,
  BackgroundTaskSummary,
  BadgeSummary,
  ContextUsage,
  OrchestratorLink,
  PendingPermission,
  SessionState,
  SessionStatus,
  SessionUsageTotals,
  TaskStep,
  ToolCallRecord,
  TranscriptEntry,
  TurnUsage,
} from "../../types/acp.js";
import { refLabel } from "../checkout-sharing.js";
import type { OrchestratorFooterStatus } from "../Footer.js";
import { buildLiveBuilders, buildOrchestratorFooterStatus } from "../orchestrator-display.js";
import { resolveValidSessionColor } from "../session-colors.js";
import { formatRemainingTtl, type LiveBuilderItem, runningSubagents, swarmSubagents } from "../SubagentStrip.js";
import { hasActiveBackgroundTasks as sessionHasActiveBackgroundTasks } from "./use-background-task-notices.js";

const EMPTY_STATS_TURNS: readonly TurnStatRecord[] = [];
const EMPTY_TOOL_CALLS: readonly ToolCallRecord[] = [];
const EMPTY_LIVE_BUILDERS: readonly LiveBuilderItem[] = [];
const EMPTY_PROMPTS: readonly string[] = [];
const EMPTY_COMMANDS: AvailableCommand[] = [];
const EMPTY_MODELS: AvailableModel[] = [];
const EMPTY_MODES: AvailableMode[] = [];
const EMPTY_THOUGHT_LEVELS: AvailableThoughtLevel[] = [];
const EMPTY_DIRS: AbsolutePath[] = [];
const NOOP_SUBSCRIBE = () => () => {};

export interface ActiveSessionChrome {
  readonly sessionId: SessionId;
  readonly cwd: AbsolutePath;
  readonly title?: string;
  readonly firstPrompt?: string;
  readonly role?: SessionRole;
  readonly parentSessionId?: SessionId;
  readonly status: SessionStatus;
  readonly modelId: string;
  readonly thoughtLevel: SessionState["thoughtLevel"];
  readonly modeId: SessionState["modeId"];
  readonly availableModels: SessionState["availableModels"];
  readonly availableThoughtLevels: SessionState["availableThoughtLevels"];
  readonly modelThoughtLevels: SessionState["modelThoughtLevels"];
  readonly availableModes: SessionState["availableModes"];
  readonly availableCommands: SessionState["availableCommands"];
  readonly additionalDirectories: SessionState["additionalDirectories"];
  readonly orchestratorLink?: OrchestratorLink;
  readonly errorMessage?: string;
  readonly agentInfoVersion?: string;
}

export interface ActiveSessionUsage {
  readonly sessionId: SessionId;
  readonly contextUsage: ContextUsage | null;
  readonly turnUsage: TurnUsage | null;
  readonly sessionUsage?: SessionUsageTotals;
}

export interface ActiveSessionActivity {
  readonly sessionId: SessionId;
  readonly role?: SessionRole;
  readonly status: SessionStatus;
  readonly taskSteps: TaskStep[] | null;
  readonly backgroundTasks?: readonly BackgroundTaskSummary[];
  readonly toolCalls: readonly ToolCallRecord[];
  readonly liveBuilders: readonly LiveBuilderItem[];
}

export interface ActiveSessionTurnStatus {
  readonly sessionId: SessionId;
  readonly cwd: AbsolutePath;
  readonly status: SessionStatus;
  readonly turnId: string | null;
  readonly isTurnRunning: boolean;
  readonly isHiddenTurn: boolean;
  readonly pendingPermission: PendingPermission | null;
  readonly pendingAskQuestion: PendingAskQuestion | null;
  readonly hasMessages: boolean;
  readonly hasActiveBackgroundTasks: boolean;
}

export interface ActiveSessionTranscript {
  readonly sessionId: SessionId;
  readonly cwd: AbsolutePath;
  readonly entries: SessionState["entries"];
  readonly activeTurn: TranscriptEntry | null;
}

export interface ActiveSessionUserPrompts {
  readonly sessionId: SessionId;
  readonly cwd: AbsolutePath;
  readonly prompts: readonly string[];
}

export interface SessionLocalMetaSlice {
  readonly title?: string;
  readonly accentColor?: ReturnType<typeof resolveValidSessionColor>;
}

export interface StoreAgentMeta {
  readonly agentInfo: AgentInfo | null;
  readonly accountTier: AccountTier | null;
}

function shallowEqualObject<T extends object>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const aKeys = Object.keys(a) as Array<keyof T>;
  const bKeys = Object.keys(b) as Array<keyof T>;
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

function isBuilderBusy(builder: LiveBuilderItem): boolean {
  return (
    builder.active ||
    builder.status === "thinking" ||
    builder.status === "working" ||
    builder.status === "waiting_approval"
  );
}

function nextIdleBuilderTtlDelayMs(activity: ActiveSessionActivity | null): number | null {
  if (!activity) return null;
  let minMs: number | null = null;
  for (const builder of activity.liveBuilders) {
    if (builder.cold || builder.remainingSeconds <= 0 || isBuilderBusy(builder)) {
      continue;
    }
    const sec = builder.remainingSeconds;
    const deltaSec = sec > 60 ? ((sec - 1) % 60) + 1 : 1;
    const delayMs = deltaSec * 1_000;
    if (minMs === null || delayMs < minMs) {
      minMs = delayMs;
    }
  }
  return minMs;
}

function liveBuildersEqual(a: readonly LiveBuilderItem[], b: readonly LiveBuilderItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.sessionId !== right.sessionId ||
      left.modelLabel !== right.modelLabel ||
      left.effort !== right.effort ||
      left.status !== right.status ||
      left.active !== right.active ||
      left.cold !== right.cold ||
      left.taskPreview !== right.taskPreview
    ) {
      return false;
    }
    if (
      !isBuilderBusy(left) &&
      formatRemainingTtl(left.remainingSeconds, left.cold) !== formatRemainingTtl(right.remainingSeconds, right.cold)
    ) {
      return false;
    }
  }
  return true;
}

function toolCallsEqual(a: readonly ToolCallRecord[], b: readonly ToolCallRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function stringsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function collectDockToolCalls(rawToolCalls: readonly ToolCallRecord[] | undefined): readonly ToolCallRecord[] {
  if (!rawToolCalls || rawToolCalls.length === 0) return EMPTY_TOOL_CALLS;
  const running = runningSubagents(rawToolCalls);
  const swarm = swarmSubagents(rawToolCalls);
  if (running.length === 0 && swarm.length === 0) return EMPTY_TOOL_CALLS;
  if (swarm.length === 0) return running;
  if (running.length === 0) return swarm;
  return [...running, ...swarm];
}

function pendingAskQuestionEqual(a: PendingAskQuestion | null, b: PendingAskQuestion | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.id === b.id && a.questions === b.questions;
}

function useCachedSnapshot<T>(
  subscribe: (listener: () => void) => () => void,
  sourceKey: unknown,
  read: () => T,
  isEqual: (prev: T, next: T) => boolean,
): T {
  const cacheRef = useRef<{ initialized: boolean; sourceKey: unknown; value: T }>({
    initialized: false,
    sourceKey: undefined,
    value: undefined as T,
  });

  const getSnapshot = useCallback((): T => {
    const next = read();
    const cache = cacheRef.current;
    if (cache.initialized && Object.is(cache.sourceKey, sourceKey) && isEqual(cache.value, next)) {
      return cache.value;
    }
    cacheRef.current = { initialized: true, sourceKey, value: next };
    return next;
  }, [read, sourceKey, isEqual]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function subscribePlannerUpdates(
  store: SessionStore,
  orchestrator: OrchestratorManager | undefined,
  listener: () => void,
  target: "activity" | "footer",
): () => void {
  if (!orchestrator) return store.subscribeActive(listener);
  let plannerSubscriptions: Array<() => void> = [];
  const clear = () => {
    for (const unsubscribe of plannerSubscriptions) unsubscribe();
    plannerSubscriptions = [];
  };
  const sync = () => {
    const planner = store.getActiveSession()?.role === "planner";
    const subscribed = plannerSubscriptions.length > 0;
    if (planner === subscribed) return;
    if (!planner) {
      clear();
      return;
    }
    plannerSubscriptions.push(store.subscribeBadges(listener), orchestrator.onBackgroundTaskEvent(listener));
    if (target === "activity") {
      plannerSubscriptions.push(store.subscribeActivity(listener), store.subscribeLocalMeta(listener));
    } else {
      plannerSubscriptions.push(orchestrator.onBridgeEvent(listener));
    }
  };
  sync();
  const unsubscribeActive = store.subscribeActive(() => {
    sync();
    listener();
  });
  return () => {
    unsubscribeActive();
    clear();
  };
}

function useTimedSnapshot<T>(
  subscribe: (listener: () => void) => () => void,
  read: () => T,
  isEqual: (prev: T, next: T) => boolean,
  nextDelay: (value: T) => number | null,
): T {
  const source = useMemo(() => {
    let value = read();
    return {
      getSnapshot: () => value,
      subscribe(listener: () => void) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = () => {
          const next = read();
          const changed = !isEqual(value, next);
          if (!changed && timer) return;
          clearTimeout(timer);
          timer = undefined;
          const delay = nextDelay(next);
          if (delay !== null) {
            timer = setTimeout(() => {
              timer = undefined;
              refresh();
            }, delay);
            timer.unref?.();
          }
          if (changed) {
            value = next;
            listener();
          }
        };
        const unsubscribe = subscribe(refresh);
        refresh();
        return () => {
          unsubscribe();
          clearTimeout(timer);
        };
      },
    };
  }, [subscribe, read, isEqual, nextDelay]);
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}

function chromeEqual(a: ActiveSessionChrome | null, b: ActiveSessionChrome | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return shallowEqualObject(a, b);
}

export function useActiveSessionChrome(store: SessionStore): ActiveSessionChrome | null {
  const subscribe = useCallback((listener: () => void) => store.subscribeActive(listener), [store]);
  const read = useCallback((): ActiveSessionChrome | null => {
    const session = store.getActiveSession();
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      title: session.title,
      firstPrompt: session.firstPrompt,
      role: session.role,
      parentSessionId: session.parentSessionId,
      status: session.status,
      modelId: session.modelId,
      thoughtLevel: session.thoughtLevel,
      modeId: session.modeId,
      availableModels: session.availableModels.length > 0 ? session.availableModels : EMPTY_MODELS,
      availableThoughtLevels:
        session.availableThoughtLevels.length > 0 ? session.availableThoughtLevels : EMPTY_THOUGHT_LEVELS,
      modelThoughtLevels: session.modelThoughtLevels,
      availableModes: session.availableModes.length > 0 ? session.availableModes : EMPTY_MODES,
      availableCommands: session.availableCommands.length > 0 ? session.availableCommands : EMPTY_COMMANDS,
      additionalDirectories: session.additionalDirectories.length > 0 ? session.additionalDirectories : EMPTY_DIRS,
      orchestratorLink: session.orchestratorLink,
      errorMessage: session.errorMessage,
      agentInfoVersion: store.getAgentInfo()?.version,
    };
  }, [store]);

  return useCachedSnapshot(subscribe, store, read, chromeEqual);
}

function usageEqual(a: ActiveSessionUsage | null, b: ActiveSessionUsage | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.sessionId === b.sessionId &&
    a.contextUsage === b.contextUsage &&
    a.turnUsage === b.turnUsage &&
    a.sessionUsage === b.sessionUsage
  );
}

export function useActiveSessionUsage(store: SessionStore): ActiveSessionUsage | null {
  const subscribe = useCallback((listener: () => void) => store.subscribeActive(listener), [store]);
  const read = useCallback((): ActiveSessionUsage | null => {
    const session = store.getActiveSession();
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      contextUsage: session.contextUsage,
      turnUsage: session.turnUsage,
      sessionUsage: session.sessionUsage,
    };
  }, [store]);

  return useCachedSnapshot(subscribe, store, read, usageEqual);
}

function activityEqual(a: ActiveSessionActivity | null, b: ActiveSessionActivity | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.sessionId === b.sessionId &&
    a.role === b.role &&
    a.status === b.status &&
    a.taskSteps === b.taskSteps &&
    a.backgroundTasks === b.backgroundTasks &&
    toolCallsEqual(a.toolCalls, b.toolCalls) &&
    liveBuildersEqual(a.liveBuilders, b.liveBuilders)
  );
}

export function useActiveSessionActivity(
  store: SessionStore,
  orchestrator?: OrchestratorManager,
): ActiveSessionActivity | null {
  const toolCallsCacheRef = useRef<{
    raw: readonly ToolCallRecord[] | undefined;
    dock: readonly ToolCallRecord[];
  }>({ raw: undefined, dock: EMPTY_TOOL_CALLS });

  const subscribe = useCallback(
    (listener: () => void) => subscribePlannerUpdates(store, orchestrator, listener, "activity"),
    [store, orchestrator],
  );

  const read = useCallback((): ActiveSessionActivity | null => {
    const session = store.getActiveSession();
    if (!session) return null;
    const rawToolCalls = session.activeTurn?.toolCalls;
    let toolCalls: readonly ToolCallRecord[];
    if (rawToolCalls === toolCallsCacheRef.current.raw) {
      toolCalls = toolCallsCacheRef.current.dock;
    } else {
      toolCalls = collectDockToolCalls(rawToolCalls);
      toolCallsCacheRef.current = { raw: rawToolCalls, dock: toolCalls };
    }
    const built = buildLiveBuilders({ activeSession: session, orchestrator, store });
    const liveBuilders = built.length > 0 ? built : EMPTY_LIVE_BUILDERS;
    return {
      sessionId: session.sessionId,
      role: session.role,
      status: session.status,
      taskSteps: session.taskSteps,
      backgroundTasks: session.backgroundTasks,
      toolCalls,
      liveBuilders,
    };
  }, [store, orchestrator]);

  return useTimedSnapshot(subscribe, read, activityEqual, nextIdleBuilderTtlDelayMs);
}

function turnStatusEqual(a: ActiveSessionTurnStatus | null, b: ActiveSessionTurnStatus | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.sessionId === b.sessionId &&
    a.cwd === b.cwd &&
    a.status === b.status &&
    a.turnId === b.turnId &&
    a.isTurnRunning === b.isTurnRunning &&
    a.isHiddenTurn === b.isHiddenTurn &&
    a.pendingPermission === b.pendingPermission &&
    pendingAskQuestionEqual(a.pendingAskQuestion, b.pendingAskQuestion) &&
    a.hasMessages === b.hasMessages &&
    a.hasActiveBackgroundTasks === b.hasActiveBackgroundTasks
  );
}

export function useActiveSessionTurnStatus(store: SessionStore): ActiveSessionTurnStatus | null {
  const subscribe = useCallback((listener: () => void) => store.subscribeActive(listener), [store]);
  const read = useCallback((): ActiveSessionTurnStatus | null => {
    const session = store.getActiveSession();
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      status: session.status,
      turnId: session.activeTurn?.id ?? null,
      isTurnRunning: isSessionTurnRunning(session.status),
      isHiddenTurn: session.activeTurn?.hidden === true,
      pendingPermission: session.pendingPermission ?? null,
      pendingAskQuestion: findPendingAskQuestion(session),
      hasMessages: session.entries.length > 0 || session.activeTurn !== null,
      hasActiveBackgroundTasks: sessionHasActiveBackgroundTasks(session),
    };
  }, [store]);

  return useCachedSnapshot(subscribe, store, read, turnStatusEqual);
}

function transcriptEqual(a: ActiveSessionTranscript | null, b: ActiveSessionTranscript | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.sessionId === b.sessionId && a.cwd === b.cwd && a.entries === b.entries && a.activeTurn === b.activeTurn;
}

export function useActiveSessionTranscript(store: SessionStore, enabled = true): ActiveSessionTranscript | null {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? store.subscribeActive(listener) : NOOP_SUBSCRIBE()),
    [store, enabled],
  );
  const read = useCallback((): ActiveSessionTranscript | null => {
    if (!enabled) return null;
    const session = store.getActiveSession();
    if (!session) return null;
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      entries: session.entries,
      activeTurn: session.activeTurn,
    };
  }, [store, enabled]);

  return useCachedSnapshot(subscribe, store, read, transcriptEqual);
}

function userPromptsEqual(a: ActiveSessionUserPrompts | null, b: ActiveSessionUserPrompts | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.sessionId === b.sessionId && a.cwd === b.cwd && stringsEqual(a.prompts, b.prompts);
}

export function useActiveSessionUserPrompts(store: SessionStore): ActiveSessionUserPrompts | null {
  const subscribe = useCallback((listener: () => void) => store.subscribeActive(listener), [store]);
  const inputCacheRef = useRef<{
    store: SessionStore;
    entries: SessionState["entries"];
    value: ActiveSessionUserPrompts;
  } | null>(null);
  const read = useCallback((): ActiveSessionUserPrompts | null => {
    const session = store.getActiveSession();
    if (!session) {
      inputCacheRef.current = null;
      return null;
    }
    const cached = inputCacheRef.current;
    if (
      cached?.store === store &&
      cached.value.sessionId === session.sessionId &&
      cached.value.cwd === session.cwd &&
      cached.entries === session.entries
    ) {
      return cached.value;
    }
    let prompts: string[] | null = null;
    for (const entry of session.entries) {
      if (entry.role === "user" && !entry.hidden) {
        if (!prompts) prompts = [];
        prompts.push(entry.text);
      }
    }
    const next: ActiveSessionUserPrompts = {
      sessionId: session.sessionId,
      cwd: session.cwd,
      prompts: prompts ?? EMPTY_PROMPTS,
    };
    inputCacheRef.current = { store, entries: session.entries, value: next };
    return next;
  }, [store]);

  return useCachedSnapshot(subscribe, store, read, userPromptsEqual);
}

export function useSessionCheckout(store: SessionStore, cwd: AbsolutePath | undefined): string | undefined {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!cwd) return NOOP_SUBSCRIBE();
      return store.subscribeBadges(listener);
    },
    [store, cwd],
  );
  const getSnapshot = useCallback(
    (): string | undefined => (cwd ? refLabel(store.getCheckout(cwd)) : undefined),
    [store, cwd],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const EMPTY_LOCAL_META_SLICE: SessionLocalMetaSlice = {};

function localMetaSliceEqual(a: SessionLocalMetaSlice, b: SessionLocalMetaSlice): boolean {
  return a.title === b.title && a.accentColor === b.accentColor;
}

export function useSessionLocalMeta(store: SessionStore, sessionId: SessionId | null): SessionLocalMetaSlice {
  const subscribe = useCallback(
    (listener: () => void) => (sessionId ? store.subscribeLocalMeta(listener) : NOOP_SUBSCRIBE()),
    [store, sessionId],
  );
  const read = useCallback((): SessionLocalMetaSlice => {
    if (!sessionId) return EMPTY_LOCAL_META_SLICE;
    const entry = store.getAllLocalMeta()[sessionId];
    const title = entry?.title;
    const accentColor = resolveValidSessionColor(entry?.color);
    if (title === undefined && accentColor === undefined) return EMPTY_LOCAL_META_SLICE;
    return { title, accentColor };
  }, [store, sessionId]);

  return useCachedSnapshot(subscribe, store, read, localMetaSliceEqual);
}

function agentMetaEqual(a: StoreAgentMeta, b: StoreAgentMeta): boolean {
  return a.agentInfo === b.agentInfo && a.accountTier === b.accountTier;
}

export function useStoreAgentMeta(store: SessionStore): StoreAgentMeta {
  const subscribe = useCallback((listener: () => void) => store.subscribeActive(listener), [store]);
  const read = useCallback(
    (): StoreAgentMeta => ({
      agentInfo: store.getAgentInfo(),
      accountTier: store.getAccountTier(),
    }),
    [store],
  );
  return useCachedSnapshot(subscribe, store, read, agentMetaEqual);
}

function orchestratorFooterEqual(
  a: OrchestratorFooterStatus | undefined,
  b: OrchestratorFooterStatus | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return shallowEqualObject(a, b);
}

function nextCacheRefreshMs(status: OrchestratorFooterStatus | undefined): number | null {
  return status?.cacheStatus === "warm" || status?.cacheStatus === "expiring" ? 1_000 : null;
}

export function useOrchestratorFooterStatus(
  store: SessionStore,
  orchestrator: OrchestratorManager | undefined,
  config: OrchestratorConfig | undefined,
): OrchestratorFooterStatus | undefined {
  const enabled = config?.enabled;
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? subscribePlannerUpdates(store, orchestrator, listener, "footer") : NOOP_SUBSCRIBE(),
    [store, orchestrator, enabled],
  );
  const read = useCallback(
    () => buildOrchestratorFooterStatus({ config, activeSession: store.getActiveSession(), orchestrator }),
    [store, config, orchestrator],
  );
  return useTimedSnapshot(subscribe, read, orchestratorFooterEqual, nextCacheRefreshMs);
}

export function useQuotaState(quotaManager: QuotaManager | undefined): QuotaViewState | null {
  const subscribe = useCallback(
    (listener: () => void) => quotaManager?.subscribe(listener) ?? (() => {}),
    [quotaManager],
  );
  const getSnapshot = useCallback((): QuotaViewState | null => quotaManager?.getState() ?? null, [quotaManager]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useStatsTurns(statsStore: LocalStatsStore | undefined): readonly TurnStatRecord[] {
  const subscribe = useCallback((listener: () => void) => statsStore?.subscribe(listener) ?? (() => {}), [statsStore]);
  const getSnapshot = useCallback(
    (): readonly TurnStatRecord[] => statsStore?.getTurns() ?? EMPTY_STATS_TURNS,
    [statsStore],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRemoteStatus(remoteControl: RemoteControl | undefined): RemoteControlStatus | null {
  const subscribe = useCallback(
    (listener: () => void) => remoteControl?.subscribe(listener) ?? (() => {}),
    [remoteControl],
  );
  const getSnapshot = useCallback((): RemoteControlStatus | null => remoteControl?.getLast() ?? null, [remoteControl]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useLocalMeta(store: SessionStore): SessionLocalMetaMap {
  const subscribe = useCallback((listener: () => void) => store.subscribeLocalMeta(listener), [store]);
  const getSnapshot = useCallback(() => store.getAllLocalMeta(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useBadges(store: SessionStore): readonly BadgeSummary[] {
  const subscribe = useCallback((listener: () => void) => store.subscribeBadges(listener), [store]);
  const getSnapshot = useCallback(() => store.getBadgeSummaries(), [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
