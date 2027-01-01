import type { AccountTier, AgentInfo } from "../acp/agent-info.js";
import type { CheckoutInfo } from "../acp/git-checkout.js";
import type { AbsolutePath, SessionId } from "../domain/ids.js";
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
import { CheckoutCache, type CheckoutReader } from "./checkout-cache.js";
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
  defaultSessionDiagnostics,
  sessionViolation,
  type CheckScope,
  type SessionDiagnostics,
} from "./session-invariants.js";
import { getFirstUserPrompt } from "./session-title.js";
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
  sessionId: SessionId;
  modelId: string;
  effort: string;
  usage: TurnUsage;
}

export interface SessionStoreOptions extends SessionDiagnostics {
  badgeThrottleMs?: number;
  activeEmitIntervalMs?: number;
  localMetaStore?: LocalSessionMetaStore;
  initialLocalMeta?: SessionLocalMetaMap;
  onTurnCompleted?: (event: TurnCompletedEvent) => void;
  now?: () => number;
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

export class SessionStore {
  private readonly reportViolation: SessionDiagnostics["onInvariantViolation"];
  private reporting = false;
  private readonly sessions = new Map<SessionId, SessionState>();
  private readonly activeListeners = new Set<() => void>();
  private readonly badgeListeners = new Set<() => void>();
  private readonly localMetaListeners = new Set<() => void>();
  private readonly transcriptDropListeners = new Set<(sessionId: SessionId) => void>();
  private readonly badgeThrottleMs: number;
  private readonly activeEmitIntervalMs: number;
  private readonly localMetaStore: LocalSessionMetaStore;
  private readonly onTurnCompleted?: (event: TurnCompletedEvent) => void;
  private readonly now: () => number;
  private readonly updateCtx: UpdateContext = {
    nextEntryId: () => this.nextEntryId(),
    isReplaying: true,
  };

  private activeSessionId: SessionId | null = null;
  private readonly sessionMru: SessionId[] = [];
  private agentInfo: AgentInfo | null = null;
  private accountTier: AccountTier | null = null;
  private readonly activityListeners = new Map<() => void, () => void>();
  private activityRevision = 0;
  private cachedBadgeSummaries: BadgeSummary[] | null = null;
  private localMeta: SessionLocalMetaMap;
  private agyNewSessionBaseline: SessionSettings | null = null;
  private readonly loadingSessions = new Set<SessionId>();
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private activePending = false;
  private nextEntrySeq = 1;
  private readonly checkouts: CheckoutCache | null;
  private checkoutExtras: readonly string[] = [];

  constructor(options: SessionStoreOptions = {}) {
    const { onInvariantViolation = defaultSessionDiagnostics.onInvariantViolation } = options;
    this.reportViolation = onInvariantViolation;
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

  assertInvariants(): void {
    const message = this.findViolation(this.sessions.values(), "snapshot");
    if (message) throw new Error(message);
  }

  private findViolation(sessions: Iterable<SessionState>, scope: CheckScope): string | undefined {
    if (this.activeSessionId !== null && !this.sessions.has(this.activeSessionId)) {
      return "Active session is not open";
    }
    for (const session of sessions) {
      const message = sessionViolation(session, scope);
      if (message) return message;
    }
  }

  private checkInvariants(sessions: Iterable<SessionState>, scope: CheckScope = "update"): void {
    if (!this.reportViolation || this.reporting) return;
    const message = this.findViolation(sessions, scope);
    if (!message) return;
    this.reporting = true;
    try {
      this.reportViolation(message);
    } finally {
      this.reporting = false;
    }
  }

  getCheckout(cwd: string): CheckoutInfo | undefined {
    return this.checkouts?.get(cwd);
  }

  refreshCheckouts(extraCwds: readonly string[] = this.checkoutExtras): void {
    if (!this.checkouts) return;
    this.checkoutExtras = [...extraCwds];
    const wanted = this.checkoutFolders();
    this.checkouts.retain(wanted);
    this.checkouts.refresh(wanted);
  }

  ensureCheckouts(extraCwds: readonly string[] = this.checkoutExtras): void {
    if (!this.checkouts) return;
    this.checkoutExtras = [...extraCwds];
    const wanted = this.checkoutFolders();
    this.checkouts.retain(wanted);
    this.checkouts.ensure(wanted);
  }

  refreshCheckout(cwd: string): void {
    this.checkouts?.refresh([cwd]);
  }

  private checkoutFolders(): Set<string> {
    return new Set([...Array.from(this.sessions.values(), (s) => s.cwd), ...this.checkoutExtras].filter(Boolean));
  }

  getSessionLocalMeta(sessionId: SessionId): SessionLocalMeta | undefined {
    return Object.hasOwn(this.localMeta, sessionId) ? this.localMeta[sessionId] : undefined;
  }

  getAllLocalMeta(): SessionLocalMetaMap {
    return this.localMeta;
  }

  setSessionLocalTitle(sessionId: SessionId, title: string): void {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    this.updateLocalMeta(this.localMetaStore.setSessionTitleOverride(sessionId, trimmed), sessionId);
  }

  setSessionAdditionalDirectories(sessionId: SessionId, dirs: AbsolutePath[]): void {
    this.updateLocalMeta(this.localMetaStore.setSessionAdditionalDirectories(sessionId, dirs));
    const session = this.sessions.get(sessionId);
    if (session) {
      this.commitSession(session, { ...session, additionalDirectories: [...dirs] });
    }
  }

  setSessionLocalColor(sessionId: SessionId, color: string | undefined): void {
    if (color !== undefined && !color.trim()) {
      return;
    }
    this.updateLocalMeta(this.localMetaStore.setSessionColorOverride(sessionId, color), sessionId);
  }

  setSessionRole(sessionId: SessionId, role: SessionRole | undefined, parentSessionId?: SessionId): void {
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

  setOrchestratorLink(sessionId: SessionId, link: OrchestratorLink | undefined): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.orchestratorLink === link) {
      return;
    }
    const { orchestratorLink: _prev, ...rest } = session;
    this.commitSession(session, link !== undefined ? { ...rest, orchestratorLink: link } : rest);
  }

  setBackgroundTasks(sessionId: SessionId, tasks: readonly BackgroundTaskSummary[] | undefined): void {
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

  touchSessionActivity(sessionId: SessionId, timestamp: number = this.now()): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.lastActivityAt === timestamp) {
      return;
    }
    this.commitSession(session, { ...session, lastActivityAt: timestamp });
  }

  setSessionMetaBatch(sessionId: SessionId, patch: SessionMetaPatch): void {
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

  setAccountTier(tier: AccountTier | null): void {
    if (tier === null || (this.accountTier?.name === tier.name && this.accountTier.id === tier.id)) {
      return;
    }
    this.accountTier = tier;
    this.emitActiveNow();
  }

  markAllLoggedOut(message: string): void {
    this.commitBatch((session) => applySessionError(session, message, () => this.nextEntryId(), this.now()));
  }

  getActiveSessionId(): SessionId | null {
    return this.activeSessionId;
  }

  getActiveSession(): SessionState | null {
    return this.activeSessionId === null ? null : (this.sessions.get(this.activeSessionId) ?? null);
  }

  getSessionMru(): readonly SessionId[] {
    return [...this.sessionMru];
  }

  getPreviousSessionId(): SessionId | null {
    for (const id of this.sessionMru) {
      if (id !== this.activeSessionId && this.sessions.has(id)) {
        return id;
      }
    }
    return null;
  }

  getSession(id: SessionId): SessionState | undefined {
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

  getAgyNewSessionBaseline(): SessionSettings | null {
    return this.agyNewSessionBaseline;
  }

  upsertSession(session: SessionState): void {
    const prev = this.sessions.get(session.sessionId);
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
    const keepLink =
      prev?.orchestratorLink !== undefined && session.orchestratorLink === undefined
        ? { orchestratorLink: prev.orchestratorLink }
        : {};
    const keepBackgroundTasks =
      prev?.backgroundTasks !== undefined && session.backgroundTasks === undefined
        ? { backgroundTasks: prev.backgroundTasks }
        : {};
    this.commitSession(prev, { ...session, ...keepLink, ...keepBackgroundTasks }, "snapshot");
    if (session.modelId && !prev) {
      this.persistSettings(session);
    }
  }

  applyConfig(sessionId: SessionId, patch: Partial<SessionMetadata>): void {
    const session = this.sessions.get(sessionId);
    if (!session || Object.keys(patch).length === 0) {
      return;
    }
    const next = { ...session, ...patch };
    this.commitSession(session, next);
    this.persistSettingsChange(session, next);
  }

  beginLoad(sessionId: SessionId): void {
    this.loadingSessions.add(sessionId);
  }

  abortLoad(sessionId: SessionId): void {
    this.loadingSessions.delete(sessionId);
  }

  finishLoad(sessionId: SessionId, metadata: SessionMetadata, options: { replayed: boolean }): void {
    this.loadingSessions.delete(sessionId);
    this.transitionSession(
      sessionId,
      (session) => applyFinishLoad(session, metadata, options),
      options.replayed ? "update" : "replay",
    );
  }

  resetTranscript(sessionId: SessionId): void {
    this.emitTranscriptDropped(sessionId);
    this.transitionSession(sessionId, (session) => ({
      ...withHeldEscape(session, undefined),
      entries: [],
      activeTurn: null,
      taskSteps: null,
    }));
  }

  restoreTranscript(sessionId: SessionId, snapshot: Pick<SessionState, "entries" | "activeTurn" | "taskSteps">): void {
    // `!` rows are dropped because their commands were stopped during reset.
    this.transitionSession(sessionId, (session) => ({
      ...withHeldEscape(session, undefined),
      ...snapshot,
      entries: snapshot.entries.filter((entry) => !entry.local),
    }));
  }

  setActiveSession(id: SessionId): void {
    if (!this.sessions.has(id) || this.activeSessionId === id) {
      return;
    }
    this.activeSessionId = id;
    this.recordMru(id);
    this.checkInvariants([]);
    this.invalidateBadges();
    this.emitActiveNow();
    this.scheduleBadgeEmit();
  }

  removeSession(id: SessionId): void {
    this.loadingSessions.delete(id);
    this.removeFromMru(id);
    if (!this.sessions.has(id)) {
      return;
    }
    this.emitTranscriptDropped(id);
    const wasActive = this.activeSessionId === id;
    this.sessions.delete(id);
    this.checkouts?.retain(this.checkoutFolders());
    if (wasActive) {
      this.activeSessionId = this.sessions.keys().next().value ?? null;
      if (this.activeSessionId !== null) {
        this.recordMru(this.activeSessionId);
      }
    }
    this.checkInvariants([]);
    this.invalidateBadges();
    if (wasActive) {
      this.emitActiveNow();
    }
    this.scheduleBadgeEmit();
  }

  private recordMru(id: SessionId): void {
    this.removeFromMru(id);
    this.sessionMru.unshift(id);
  }

  private removeFromMru(id: SessionId): void {
    const idx = this.sessionMru.indexOf(id);
    if (idx !== -1) {
      this.sessionMru.splice(idx, 1);
    }
  }

  beginTurn(sessionId: SessionId, userText: string, options?: { hidden?: boolean }): void {
    const ts = this.now();
    this.transitionSession(sessionId, (session) =>
      applyBeginTurn(session, userText, () => this.nextEntryId(), ts, options),
    );
  }

  applySessionUpdate(sessionId: SessionId, update: unknown): void {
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
      this.commitSession(session, next, "update", COALESCED_UPDATE_KINDS.has(kind));
      if (kind === "current_mode_update" || kind === "config_option_update") {
        this.persistSettingsChange(session, next);
      }
    }
  }

  completeTurn(sessionId: SessionId, stopReason?: string | null, usage?: TurnUsage | null): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const ts = this.now();
    this.commitSession(
      session,
      applyCompleteTurn(session, stopReason, usage, ts, () => this.nextEntryId()),
      session.activeTurn ? "snapshot" : "update",
    );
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
      } catch {}
    }
  }

  setPendingPermission(sessionId: SessionId, req: PendingPermission | null): void {
    this.transitionSession(sessionId, (session) => applyPendingPermission(session, req));
  }

  markAskQuestionAnswered(sessionId: SessionId): void {
    this.transitionSession(sessionId, applyMarkAskQuestionAnswered);
  }

  restoreAskQuestionChoices(sessionId: SessionId): void {
    this.transitionSession(sessionId, applyRestoreAskQuestionChoices);
  }

  markAllInFlightInterrupted(reason: string, { tone }: { tone?: "error" } = {}): SessionId[] {
    return this.commitBatch((session) =>
      isSessionTurnRunning(session.status)
        ? applyInterruptTurn(session, reason, this.nextEntryId(), this.now(), tone)
        : null,
    );
  }

  appendLocalCommand(sessionId: SessionId, command: string): string | null {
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

  hasLocalCommand(sessionId: SessionId, entryId: string): boolean {
    const entries = this.sessions.get(sessionId)?.entries ?? [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]!.id === entryId) return entries[i]!.local === true;
    }
    return false;
  }

  updateLocalCommand(sessionId: SessionId, entryId: string, patch: Partial<ToolCallRecord>): void {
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

  appendSystemMessage(sessionId: SessionId, text: string, tone?: "error"): void {
    this.transitionSession(sessionId, (session) => applySystemMessage(session, text, this.nextEntryId(), tone));
  }

  setSessionError(sessionId: SessionId, message: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.commitSession(
      session,
      applySessionError(session, message, () => this.nextEntryId(), this.now()),
      session.activeTurn ? "interruption" : "update",
    );
  }

  flushActive(): void {
    this.clearActiveTimer();
    if (this.activePending) {
      this.activePending = false;
      this.emitActive();
    }
  }

  subscribeTranscriptDrops(listener: (sessionId: SessionId) => void): () => void {
    this.transcriptDropListeners.add(listener);
    return () => {
      this.transcriptDropListeners.delete(listener);
    };
  }

  private emitTranscriptDropped(sessionId: SessionId): void {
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

  private transitionSession(
    sessionId: SessionId,
    fn: (session: SessionState) => SessionState,
    scope: CheckScope = "update",
  ): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.commitSession(session, fn(session), scope);
    }
  }

  private commitBatch(transform: (session: SessionState) => SessionState | null): SessionId[] {
    const affected: SessionId[] = [];
    const interrupted: SessionState[] | undefined = this.reportViolation ? [] : undefined;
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
      const stored = this.withCachedFirstPrompt(session, next);
      this.sessions.set(sessionId, stored);
      if (session.activeTurn) interrupted?.push(stored);
    }
    if (interrupted) this.checkInvariants(interrupted, "interruption");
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

  private updateLocalMeta(nextMap: SessionLocalMetaMap, badgeSessionId?: SessionId): void {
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

  private commitSession(
    prev: SessionState | undefined,
    next: SessionState,
    scope: CheckScope = "update",
    coalesce = false,
  ): void {
    const stored = this.withCachedFirstPrompt(prev, next);
    this.sessions.set(stored.sessionId, stored);
    if (this.reportViolation) this.checkInvariants([stored], scope);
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
