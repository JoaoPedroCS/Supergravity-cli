import type { CheckoutInfo } from "../acp/git-checkout.js";
import { CheckoutCache, type CheckoutReader } from "./checkout-cache.js";
import type {
  BackgroundTaskSummary,
  BadgeSummary,
  OrchestratorLink,
  PendingPermission,
  SessionMetadata,
  SessionState,
  ToolCallRecord,
  TranscriptEntry,
  TurnUsage,
} from "../types/acp.js";
import type { AccountTier, AgentInfo } from "../acp/agent-info.js";
import { getFirstUserPrompt } from "./session-title.js";
import {
  createInMemorySessionMetaStore,
  type LocalSessionMetaStore,
  type SessionLocalMeta,
  type SessionLocalMetaMap,
  type SessionMetaPatch,
  type SessionRole,
  type SessionSettings,
} from "./local-session-meta.js";
import {
  applyBeginTurn,
  applyCompleteTurn,
  applyFinishLoad,
  applyInterruptTurn,
  applyMarkAskQuestionAnswered,
  applyPendingPermission,
  applyRestoreAskQuestionChoices,
  applySessionError,
  applySystemMessage,
  isSessionTurnRunning,
  mapStatusToBadge,
} from "./session-transitions.js";
import { SESSION_UPDATE_HANDLERS, unwrapSessionUpdate, withHeldEscape, type UpdateContext } from "./session-updates.js";

export { createSessionState, mapStatusToBadge, normalizeStopReason } from "./session-transitions.js";

export interface TurnCompletedEvent {
  ts: number;
  sessionId: string;
  modelId: string;
  effort: string;
  usage: TurnUsage;
}

export interface SessionStoreOptions {
  /** Trailing-edge throttle interval (ms) for background badge notifications. */
  badgeThrottleMs?: number;
  /** Coalesce interval (ms) for active-session streaming chunk notifications (default 16). */
  activeEmitIntervalMs?: number;
  /** Optional persistent local metadata store (`sessions.json`). Defaults to in-memory only. */
  localMetaStore?: LocalSessionMetaStore;
  /** Optional initial local metadata overrides (used when no `localMetaStore` is provided). */
  initialLocalMeta?: SessionLocalMetaMap;
  /** Optional callback invoked when a turn completes with ACP-reported token usage. */
  onTurnCompleted?: (event: TurnCompletedEvent) => void;
  /** Optional clock for turn timestamps (defaults to `Date.now`). */
  now?: () => number;
  /** Reads a folder's Git checkout for the Agents view; without it no lookups run. */
  readCheckout?: CheckoutReader;
}

const DEFAULT_BADGE_THROTTLE_MS = 150;
const DEFAULT_ACTIVE_EMIT_INTERVAL_MS = 16;

const COALESCED_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call_update",
  "user_message_chunk",
]);

/**
 * External session state store kept outside React so background session streams
 * update throttled switcher badges without re-rendering the active chat stream.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionState>();
  private readonly activeListeners = new Set<() => void>();
  private readonly badgeListeners = new Set<() => void>();
  private readonly localMetaListeners = new Set<() => void>();
  private readonly transcriptDropListeners = new Set<(sessionId: string) => void>();
  private readonly badgeThrottleMs: number;
  private readonly activeEmitIntervalMs: number;
  private readonly localMetaStore: LocalSessionMetaStore;
  private readonly onTurnCompleted?: (event: TurnCompletedEvent) => void;
  private readonly now: () => number;
  private readonly updateCtx: UpdateContext = {
    nextEntryId: () => this.nextEntryId(),
    isReplaying: true,
  };

  private activeSessionId: string | null = null;
  private agentInfo: AgentInfo | null = null;
  private accountTier: AccountTier | null = null;
  private readonly activityListeners = new Map<() => void, () => void>();
  private activityRevision = 0;
  private cachedBadgeSummaries: BadgeSummary[] | null = null;
  private localMeta: SessionLocalMetaMap;
  private agyNewSessionBaseline: SessionSettings | null = null;
  /** Sessions between their empty load/fork upsert and `finishLoad`: replays never persist. */
  private readonly loadingSessions = new Set<string>();
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private activePending = false;
  private nextEntrySeq = 1;
  private readonly checkouts: CheckoutCache | null;
  /** Folders looked up besides the open sessions' (the launch folder, restored rows). */
  private checkoutExtras: readonly string[] = [];

  constructor(options: SessionStoreOptions = {}) {
    this.badgeThrottleMs = options.badgeThrottleMs ?? DEFAULT_BADGE_THROTTLE_MS;
    this.activeEmitIntervalMs = options.activeEmitIntervalMs ?? DEFAULT_ACTIVE_EMIT_INTERVAL_MS;
    this.localMetaStore = options.localMetaStore ?? createInMemorySessionMetaStore(options.initialLocalMeta);
    this.onTurnCompleted = options.onTurnCompleted;
    this.now = options.now ?? Date.now;
    this.localMeta = this.localMetaStore.getAll();
    this.checkouts = options.readCheckout
      ? new CheckoutCache(options.readCheckout, () => {
          this.invalidateBadges();
          this.scheduleBadgeEmit();
        })
      : null;
  }

  /** The last checkout lookup for `cwd`, if one finished. */
  getCheckout(cwd: string): CheckoutInfo | undefined {
    return this.checkouts?.get(cwd);
  }

  /**
   * Look up the checkout of every open session and of `extraCwds` (kept for later refreshes),
   * forgetting any other folder. Results arrive as a badge notification.
   */
  refreshCheckouts(extraCwds: readonly string[] = this.checkoutExtras): void {
    if (!this.checkouts) return;
    this.checkoutExtras = [...extraCwds];
    const wanted = this.checkoutFolders();
    this.checkouts.retain(wanted);
    this.checkouts.refresh(wanted);
  }

  /**
   * Ensure the checkout of every open session and of `extraCwds` is cached or in flight,
   * forgetting any other folder without re-reading folders that already have a result or active lookup.
   */
  ensureCheckouts(extraCwds: readonly string[] = this.checkoutExtras): void {
    if (!this.checkouts) return;
    this.checkoutExtras = [...extraCwds];
    const wanted = this.checkoutFolders();
    this.checkouts.retain(wanted);
    this.checkouts.ensure(wanted);
  }

  /** Look up one folder again (the active session's), leaving the other folders as they are. */
  refreshCheckout(cwd: string): void {
    this.checkouts?.refresh([cwd]);
  }

  private checkoutFolders(): Set<string> {
    return new Set([...Array.from(this.sessions.values(), (s) => s.cwd), ...this.checkoutExtras].filter(Boolean));
  }

  getSessionLocalMeta(sessionId: string): SessionLocalMeta | undefined {
    return Object.hasOwn(this.localMeta, sessionId) ? this.localMeta[sessionId] : undefined;
  }

  getAllLocalMeta(): SessionLocalMetaMap {
    return this.localMeta;
  }

  setSessionLocalTitle(sessionId: string, title: string): void {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    this.updateLocalMeta(this.localMetaStore.setSessionTitleOverride(sessionId, trimmed), sessionId);
  }

  /** Persist a session's extra folders in `sessions.json` and mirror them on its state. */
  setSessionAdditionalDirectories(sessionId: string, dirs: string[]): void {
    this.updateLocalMeta(this.localMetaStore.setSessionAdditionalDirectories(sessionId, dirs));
    const session = this.sessions.get(sessionId);
    if (session) {
      this.commitSession(session, { ...session, additionalDirectories: [...dirs] });
    }
  }

  setSessionLocalColor(sessionId: string, color: string | undefined): void {
    if (color !== undefined && !color.trim()) {
      return;
    }
    this.updateLocalMeta(this.localMetaStore.setSessionColorOverride(sessionId, color), sessionId);
  }

  setSessionRole(sessionId: string, role: SessionRole | undefined, parentSessionId?: string): void {
    const clearParent = role !== "builder" && parentSessionId === undefined;
    const patch: SessionMetaPatch = {
      role,
      ...(parentSessionId !== undefined ? { parentSessionId } : clearParent ? { parentSessionId: undefined } : {}),
    };
    this.updateLocalMeta(this.localMetaStore.setSessionMeta(sessionId, patch), sessionId);
    const session = this.sessions.get(sessionId);
    if (session) {
      const { role: _prevRole, parentSessionId: prevParentSessionId, ...rest } = session;
      const nextParent =
        parentSessionId !== undefined ? parentSessionId : clearParent ? undefined : prevParentSessionId;
      this.commitSession(session, {
        ...rest,
        ...(role !== undefined ? { role } : {}),
        ...(nextParent !== undefined ? { parentSessionId: nextParent } : {}),
        lastActivityAt: session.lastActivityAt ?? this.now(),
      });
    }
  }

  /** Runtime-only orchestrator attachment state; see `OrchestratorLink`. */
  setOrchestratorLink(sessionId: string, link: OrchestratorLink | undefined): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.orchestratorLink === link) {
      return;
    }
    const { orchestratorLink: _prev, ...rest } = session;
    this.commitSession(session, link !== undefined ? { ...rest, orchestratorLink: link } : rest);
  }

  /** Runtime-only background Builder task summaries for a Planner session. */
  setBackgroundTasks(sessionId: string, tasks: readonly BackgroundTaskSummary[] | undefined): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const normalized = tasks && tasks.length > 0 ? tasks : undefined;
    if (session.backgroundTasks === normalized) {
      return;
    }
    const { backgroundTasks: _prev, ...rest } = session;
    this.commitSession(session, normalized !== undefined ? { ...rest, backgroundTasks: normalized } : rest);
  }

  touchSessionActivity(sessionId: string, timestamp: number = this.now()): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.lastActivityAt === timestamp) {
      return;
    }
    this.commitSession(session, { ...session, lastActivityAt: timestamp });
  }

  /** Batch-update local metadata fields for a session in a single store write. */
  setSessionMetaBatch(sessionId: string, patch: SessionMetaPatch): void {
    const badgeSessionId =
      "title" in patch || "color" in patch || "role" in patch || "parentSessionId" in patch ? sessionId : undefined;
    const nextMap = this.localMetaStore.setSessionMeta(sessionId, patch);
    this.updateLocalMeta(nextMap, badgeSessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    let next = session;
    let changed = false;
    const saved = Object.hasOwn(nextMap, sessionId) ? nextMap[sessionId] : undefined;

    if ("additionalDirectories" in patch) {
      const dirs = saved?.additionalDirectories ?? [];
      const unchanged =
        next.additionalDirectories.length === dirs.length && next.additionalDirectories.every((d, i) => d === dirs[i]);
      if (!unchanged) {
        next = { ...next, additionalDirectories: [...dirs] };
        changed = true;
      }
    }

    if ("role" in patch) {
      const nextRole = saved?.role;
      if (next.role !== nextRole) {
        const { role: _prevRole, ...rest } = next;
        next = nextRole !== undefined ? { ...rest, role: nextRole } : rest;
        changed = true;
      }
    }

    if ("parentSessionId" in patch) {
      const nextParent = saved?.parentSessionId;
      if (next.parentSessionId !== nextParent) {
        const { parentSessionId: _prevParent, ...rest } = next;
        next = nextParent !== undefined ? { ...rest, parentSessionId: nextParent } : rest;
        changed = true;
      }
    }

    if (changed) {
      this.commitSession(session, next);
    }
  }

  /** Facts from agy's last `initialize` response, or `null` before the first one. */
  getAgentInfo(): AgentInfo | null {
    return this.agentInfo;
  }

  setAgentInfo(info: AgentInfo): void {
    this.agentInfo = info;
    this.emitActiveNow();
  }

  getAccountTier(): AccountTier | null {
    return this.accountTier;
  }

  /** Keeps the last known tier when a response carries none (`null`). */
  setAccountTier(tier: AccountTier | null): void {
    if (tier === null || (this.accountTier?.name === tier.name && this.accountTier.id === tier.id)) {
      return;
    }
    this.accountTier = tier;
    this.emitActiveNow();
  }

  /** After `logout`: every session becomes `error` with `message`. */
  markAllLoggedOut(message: string): void {
    this.commitBatch((session) => applySessionError(session, message, () => this.nextEntryId(), this.now()));
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  getActiveSession(): SessionState | null {
    return this.activeSessionId === null ? null : (this.sessions.get(this.activeSessionId) ?? null);
  }

  getSession(id: string): SessionState | undefined {
    return this.sessions.get(id);
  }

  listSessions(): SessionState[] {
    return Array.from(this.sessions.values());
  }

  getBadgeSummaries(): BadgeSummary[] {
    if (this.cachedBadgeSummaries === null) {
      this.cachedBadgeSummaries = Array.from(this.sessions.values(), (session) => {
        const meta = Object.hasOwn(this.localMeta, session.sessionId) ? this.localMeta[session.sessionId] : undefined;
        const overrideTitle = meta?.title;
        const role = session.role ?? meta?.role;
        const parentSessionId = session.parentSessionId ?? meta?.parentSessionId;
        const checkout = this.checkouts?.get(session.cwd);
        return {
          sessionId: session.sessionId,
          title: session.title,
          ...(overrideTitle !== undefined ? { overrideTitle } : {}),
          ...(session.firstPrompt !== undefined ? { firstPrompt: session.firstPrompt } : {}),
          cwd: session.cwd,
          ...(checkout !== undefined ? { checkout } : {}),
          status: session.status,
          badge: mapStatusToBadge(session.status),
          isActive: session.sessionId === this.activeSessionId,
          ...(role !== undefined ? { role } : {}),
          ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        };
      });
    }
    return this.cachedBadgeSummaries;
  }

  /** What agy gave the first brand-new session: its own new-session defaults. */
  getAgyNewSessionBaseline(): SessionSettings | null {
    return this.agyNewSessionBaseline;
  }

  upsertSession(session: SessionState): void {
    const prev = this.sessions.get(session.sessionId);
    // Only `session/new` upserts a new session with metadata (a non-empty modelId);
    // load and fork upsert an empty state first. Such a session shows agy's own
    // defaults, so the first one is the baseline for the Agents draft preview.
    if (!prev && session.modelId && !this.agyNewSessionBaseline) {
      this.agyNewSessionBaseline = {
        modelId: session.modelId,
        ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
        ...(session.modeId ? { modeId: session.modeId } : {}),
      };
    }
    if (session.modelId) {
      this.loadingSessions.delete(session.sessionId);
    } else {
      this.loadingSessions.add(session.sessionId);
    }
    // A load or fork upserts a fresh state; orchestrator runtime fields are owned by the orchestrator.
    const keepLink =
      prev?.orchestratorLink !== undefined && session.orchestratorLink === undefined
        ? { orchestratorLink: prev.orchestratorLink }
        : {};
    const keepBackgroundTasks =
      prev?.backgroundTasks !== undefined && session.backgroundTasks === undefined
        ? { backgroundTasks: prev.backgroundTasks }
        : {};
    this.commitSession(prev, { ...session, ...keepLink, ...keepBackgroundTasks });
    if (session.modelId && !prev) {
      this.persistSettings(session);
    }
  }

  applyConfig(sessionId: string, patch: Partial<SessionMetadata>): void {
    const session = this.sessions.get(sessionId);
    if (!session || Object.keys(patch).length === 0) {
      return;
    }
    const next = { ...session, ...patch };
    this.commitSession(session, next);
    this.persistSettingsChange(session, next);
  }

  /** Mark a session as loading so replayed config updates never overwrite `sessions.json`. */
  beginLoad(sessionId: string): void {
    this.loadingSessions.add(sessionId);
  }

  /** A load failed on a session that stays open: it no longer blocks settings persistence. */
  abortLoad(sessionId: string): void {
    this.loadingSessions.delete(sessionId);
  }

  finishLoad(sessionId: string, metadata: SessionMetadata, options: { replayed: boolean }): void {
    this.loadingSessions.delete(sessionId);
    this.transitionSession(sessionId, (session) => applyFinishLoad(session, metadata, options));
  }

  /** Clear the transcript (entries and active turn); keeps metadata, title, color and usage. */
  resetTranscript(sessionId: string): void {
    this.emitTranscriptDropped(sessionId);
    this.transitionSession(sessionId, (session) => ({
      ...withHeldEscape(session, undefined),
      entries: [],
      activeTurn: null,
      taskSteps: null,
    }));
  }

  /** Put back a transcript captured before `resetTranscript` (failed `/reload`). */
  restoreTranscript(sessionId: string, snapshot: Pick<SessionState, "entries" | "activeTurn" | "taskSteps">): void {
    // A tail held by the failed replay belongs to none of the restored turns. `!` rows are
    // left out: their commands were stopped with the reset, so they must not come back running.
    this.transitionSession(sessionId, (session) => ({
      ...withHeldEscape(session, undefined),
      ...snapshot,
      entries: snapshot.entries.filter((entry) => !entry.local),
    }));
  }

  setActiveSession(id: string): void {
    if (!this.sessions.has(id) || this.activeSessionId === id) {
      return;
    }
    this.activeSessionId = id;
    this.invalidateBadges();
    this.emitActiveNow();
    this.scheduleBadgeEmit();
  }

  removeSession(id: string): void {
    this.loadingSessions.delete(id);
    if (!this.sessions.has(id)) {
      return;
    }
    this.emitTranscriptDropped(id);
    const wasActive = this.activeSessionId === id;
    this.sessions.delete(id);
    this.checkouts?.retain(this.checkoutFolders());
    if (wasActive) {
      this.activeSessionId = this.sessions.keys().next().value ?? null;
    }
    this.invalidateBadges();
    if (wasActive) {
      this.emitActiveNow();
    }
    this.scheduleBadgeEmit();
  }

  beginTurn(sessionId: string, userText: string, options?: { hidden?: boolean }): void {
    const ts = this.now();
    this.transitionSession(sessionId, (session) =>
      applyBeginTurn(session, userText, () => this.nextEntryId(), ts, options),
    );
  }

  applySessionUpdate(sessionId: string, update: unknown): void {
    const session = this.sessions.get(sessionId);
    const u = unwrapSessionUpdate(update);
    if (!session || !u) {
      return;
    }
    const kind = u.sessionUpdate as string;
    if (!Object.hasOwn(SESSION_UPDATE_HANDLERS, kind)) {
      return;
    }
    const ctx = this.loadingSessions.has(sessionId)
      ? this.updateCtx
      : { nextEntryId: this.updateCtx.nextEntryId, now: this.now, isReplaying: false };
    const next = SESSION_UPDATE_HANDLERS[kind]?.(session, u, ctx);
    if (next) {
      this.commitSession(session, next, COALESCED_UPDATE_KINDS.has(kind));
      if (kind === "current_mode_update" || kind === "config_option_update") {
        this.persistSettingsChange(session, next);
      }
    }
  }

  completeTurn(sessionId: string, stopReason?: string | null, usage?: TurnUsage | null): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const ts = this.now();
    this.commitSession(
      session,
      applyCompleteTurn(session, stopReason, usage, ts, () => this.nextEntryId()),
    );
    // A turn may have switched branches or made the first commit.
    this.checkouts?.refresh([session.cwd]);
    if (usage && this.onTurnCompleted && !session.activeTurn?.hidden) {
      try {
        this.onTurnCompleted({
          ts,
          sessionId: session.sessionId,
          modelId: session.modelId,
          effort: session.thoughtLevel,
          usage,
        });
      } catch {
        // Stats persistence errors must never break turn completion.
      }
    }
  }

  setPendingPermission(sessionId: string, req: PendingPermission | null): void {
    this.transitionSession(sessionId, (session) => applyPendingPermission(session, req));
  }

  markAskQuestionAnswered(sessionId: string): void {
    this.transitionSession(sessionId, applyMarkAskQuestionAnswered);
  }

  restoreAskQuestionChoices(sessionId: string): void {
    this.transitionSession(sessionId, applyRestoreAskQuestionChoices);
  }

  /** Interrupt every running turn with a `reason` notice; `tone: "error"` marks a failure. */
  markAllInFlightInterrupted(reason: string, { tone }: { tone?: "error" } = {}): string[] {
    return this.commitBatch((session) =>
      isSessionTurnRunning(session.status)
        ? applyInterruptTurn(session, reason, this.nextEntryId(), this.now(), tone)
        : null,
    );
  }

  /** Add a running `!` command row; returns its entry id, or null if the session is gone. */
  appendLocalCommand(sessionId: string, command: string): string | null {
    if (!this.sessions.has(sessionId)) return null;
    const id = this.nextEntryId();
    const toolCallId = `local-${id}`;
    const entry: TranscriptEntry = {
      id,
      role: "system",
      local: true,
      text: "",
      blocks: [{ kind: "tool_call", toolCallId }],
      toolCalls: [
        {
          toolCallId,
          name: "shell",
          local: true,
          title: `Local · ${command}`,
          command,
          kind: "execute",
          status: "in_progress",
          locations: [],
        },
      ],
      timestamp: this.now(),
    };
    this.transitionSession(sessionId, (session) => ({ ...session, entries: [...session.entries, entry] }));
    return id;
  }

  /** Whether a `!` command row is still in the transcript (not reset, reloaded or closed). */
  hasLocalCommand(sessionId: string, entryId: string): boolean {
    const entries = this.sessions.get(sessionId)?.entries ?? [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]!.id === entryId) return entries[i]!.local === true;
    }
    return false;
  }

  /** Update a `!` command row's call; a row that is gone stays gone. */
  updateLocalCommand(sessionId: string, entryId: string, patch: Partial<ToolCallRecord>): void {
    if (!this.hasLocalCommand(sessionId, entryId)) return;
    this.transitionSession(sessionId, (session) => ({
      ...session,
      entries: session.entries.map((entry) =>
        entry.id === entryId && entry.local
          ? { ...entry, toolCalls: entry.toolCalls.map((call) => ({ ...call, ...patch })) }
          : entry,
      ),
    }));
  }

  appendSystemMessage(sessionId: string, text: string, tone?: "error"): void {
    this.transitionSession(sessionId, (session) => applySystemMessage(session, text, this.nextEntryId(), tone));
  }

  setSessionError(sessionId: string, message: string): void {
    this.transitionSession(sessionId, (session) =>
      applySessionError(session, message, () => this.nextEntryId(), this.now()),
    );
  }

  /** Synchronously deliver any pending coalesced active-session notification. */
  flushActive(): void {
    this.clearActiveTimer();
    if (this.activePending) {
      this.activePending = false;
      this.emitActive();
    }
  }

  /** Called with a session id when its transcript is reset or the session is removed. */
  subscribeTranscriptDrops(listener: (sessionId: string) => void): () => void {
    this.transcriptDropListeners.add(listener);
    return () => {
      this.transcriptDropListeners.delete(listener);
    };
  }

  private emitTranscriptDropped(sessionId: string): void {
    for (const listener of [...this.transcriptDropListeners]) listener(sessionId);
  }

  subscribeActive(listener: () => void): () => void {
    this.activeListeners.add(listener);
    return () => {
      this.activeListeners.delete(listener);
    };
  }

  getActivityRevision(): number {
    return this.activityRevision;
  }

  /** Only wide Agents rows need background chunks that leave the badge unchanged. */
  subscribeActivity(listener: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        listener();
      }, this.badgeThrottleMs);
      timer.unref?.();
    };
    const cancel = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    this.activityListeners.set(schedule, cancel);
    return () => {
      this.activityListeners.delete(schedule);
      cancel();
    };
  }

  subscribeBadges(listener: () => void): () => void {
    this.badgeListeners.add(listener);
    return () => {
      this.badgeListeners.delete(listener);
    };
  }

  subscribeLocalMeta(listener: () => void): () => void {
    this.localMetaListeners.add(listener);
    return () => {
      this.localMetaListeners.delete(listener);
    };
  }

  dispose(): void {
    this.checkouts?.dispose();
    if (this.badgeTimer !== null) {
      clearTimeout(this.badgeTimer);
      this.badgeTimer = null;
    }
    this.clearActiveTimer();
    this.activePending = false;
    this.activeListeners.clear();
    this.badgeListeners.clear();
    this.localMetaListeners.clear();
    this.transcriptDropListeners.clear();
    for (const cancel of this.activityListeners.values()) cancel();
    this.activityListeners.clear();
  }

  private transitionSession(sessionId: string, fn: (session: SessionState) => SessionState): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.commitSession(session, fn(session));
    }
  }

  private commitBatch(transform: (session: SessionState) => SessionState | null): string[] {
    const affected: string[] = [];
    let activeChanged = false;
    for (const [sessionId, session] of this.sessions.entries()) {
      const next = transform(session);
      if (!next) {
        continue;
      }
      affected.push(sessionId);
      if (sessionId === this.activeSessionId) {
        activeChanged = true;
      }
      this.sessions.set(sessionId, this.withCachedFirstPrompt(session, next));
    }
    if (affected.length > 0) {
      this.invalidateBadges();
      if (activeChanged) {
        this.emitActiveNow();
      }
      this.scheduleBadgeEmit();
    }
    return affected;
  }

  private persistSettingsChange(prev: SessionState, next: SessionState): void {
    if (
      prev.modelId &&
      !this.loadingSessions.has(prev.sessionId) &&
      (prev.modelId !== next.modelId || prev.thoughtLevel !== next.thoughtLevel || prev.modeId !== next.modeId)
    ) {
      this.persistSettings(next);
    }
  }

  private persistSettings(session: SessionState): void {
    const settings: SessionSettings = {
      ...(session.modelId ? { modelId: session.modelId } : {}),
      ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
      ...(session.modeId ? { modeId: session.modeId } : {}),
    };
    if (Object.keys(settings).length === 0) {
      return;
    }
    this.updateLocalMeta(this.localMetaStore.setSessionSettings(session.sessionId, settings));
  }

  private updateLocalMeta(nextMap: SessionLocalMetaMap, badgeSessionId?: string): void {
    if (nextMap === this.localMeta) {
      return;
    }
    this.localMeta = nextMap;
    this.emitLocalMeta();
    if (badgeSessionId !== undefined) {
      this.invalidateBadges();
      this.scheduleBadgeEmit();
      if (badgeSessionId === this.activeSessionId) {
        this.emitActiveNow();
      }
    }
  }

  private withCachedFirstPrompt(prev: SessionState | undefined, next: SessionState): SessionState {
    if (prev && prev.entries === next.entries) {
      return next;
    }
    const firstPrompt = getFirstUserPrompt(next.entries);
    if (firstPrompt === next.firstPrompt) {
      return next;
    }
    if (firstPrompt !== undefined) {
      return { ...next, firstPrompt };
    }
    const { firstPrompt: _cleared, ...rest } = next;
    return rest;
  }

  private nextEntryId(): string {
    const id = `entry-${this.nextEntrySeq}`;
    this.nextEntrySeq += 1;
    return id;
  }

  private commitSession(prev: SessionState | undefined, next: SessionState, coalesce = false): void {
    const stored = this.withCachedFirstPrompt(prev, next);
    this.sessions.set(stored.sessionId, stored);
    if (
      prev?.activeTurn !== stored.activeTurn ||
      prev?.entries !== stored.entries ||
      prev?.pendingPermission !== stored.pendingPermission ||
      prev?.modelId !== stored.modelId ||
      prev?.availableModels !== stored.availableModels ||
      prev?.errorMessage !== stored.errorMessage
    ) {
      this.activityRevision++;
      for (const listener of this.activityListeners.keys()) listener();
    }
    const badgeChanged =
      prev === undefined ||
      prev.title !== stored.title ||
      prev.firstPrompt !== stored.firstPrompt ||
      prev.cwd !== stored.cwd ||
      prev.status !== stored.status ||
      prev.role !== stored.role ||
      prev.parentSessionId !== stored.parentSessionId ||
      prev.taskSteps !== stored.taskSteps;
    if (badgeChanged) {
      this.invalidateBadges();
      this.scheduleBadgeEmit();
    }
    if (stored.sessionId === this.activeSessionId) {
      if (coalesce && prev?.status === stored.status) {
        this.scheduleActiveEmit();
      } else {
        this.emitActiveNow();
      }
    }
  }

  private invalidateBadges(): void {
    this.cachedBadgeSummaries = null;
  }

  private clearActiveTimer(): void {
    if (this.activeTimer !== null) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
  }

  private emitActive(): void {
    for (const listener of [...this.activeListeners]) {
      listener();
    }
  }

  private emitActiveNow(): void {
    this.clearActiveTimer();
    this.activePending = false;
    this.emitActive();
  }

  private scheduleActiveEmit(): void {
    if (this.activeEmitIntervalMs <= 0) {
      this.emitActiveNow();
      return;
    }
    if (this.activeTimer !== null) {
      this.activePending = true;
      return;
    }
    this.emitActive();
    this.activeTimer = setTimeout(() => {
      this.activeTimer = null;
      if (this.activePending) {
        this.activePending = false;
        this.emitActive();
      }
    }, this.activeEmitIntervalMs);
    this.activeTimer.unref?.();
  }

  private emitLocalMeta(): void {
    for (const listener of [...this.localMetaListeners]) {
      listener();
    }
  }

  private scheduleBadgeEmit(): void {
    if (this.badgeTimer !== null) {
      return;
    }
    this.badgeTimer = setTimeout(() => {
      this.badgeTimer = null;
      for (const listener of [...this.badgeListeners]) {
        listener();
      }
    }, this.badgeThrottleMs);
    this.badgeTimer.unref?.();
  }
}
