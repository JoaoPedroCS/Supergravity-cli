import type {
  BadgeSummary,
  MascotState,
  PendingPermission,
  SessionBadge,
  SessionMetadata,
  SessionState,
  SessionStatus,
  TranscriptEntry,
  TurnUsage,
} from "../types/acp.js";
import type { AccountTier, AgentInfo } from "../acp/agent-info.js";
import { getFirstUserPrompt } from "./session-title.js";
import type {
  LocalSessionMetaStore,
  SessionLocalMeta,
  SessionSettings,
  SessionLocalMetaMap,
} from "./local-session-meta.js";
import {
  findLastPendingAskQuestion,
  isAskQuestionToolCall,
} from "./ask-question.js";
import {
  deriveInFlightStatus,
  flushActiveTurn,
  hasTurnContent,
  addTurnUsage,
  SESSION_UPDATE_HANDLERS,
  unwrapSessionUpdate,
  updateLatestEntry,
} from "./session-updates.js";
import { freezeTaskSteps } from "./task-steps.js";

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
  /** Optional persistent local metadata store (`sessions.json`). Defaults to in-memory only. */
  localMetaStore?: LocalSessionMetaStore;
  /** Optional initial local metadata overrides (used when no `localMetaStore` is provided). */
  initialLocalMeta?: SessionLocalMetaMap;
  /** Optional callback invoked when a turn completes with ACP-reported token usage. */
  onTurnCompleted?: (event: TurnCompletedEvent) => void;
}

const DEFAULT_BADGE_THROTTLE_MS = 150;

const IN_FLIGHT_STATUSES: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  "thinking",
  "working",
  "waiting_approval",
]);

/**
 * Map a live ACP session status to its compact switcher badge label.
 */
export function mapStatusToBadge(status: SessionStatus): SessionBadge {
  switch (status) {
    case "thinking":
    case "working":
      return "Working";
    case "waiting_approval":
      return "Needs Approval";
    case "waiting_input":
      return "Needs Input";
    case "idle":
    case "done":
      return "Idle";
    case "interrupted":
      return "Interrupted";
    case "error":
      return "Error";
  }
}

/**
 * Map a live ACP session status to the reactive `<Mascot />` sprite state.
 */
export function mapStatusToMascot(status: SessionStatus): MascotState {
  switch (status) {
    case "idle":
      return "idle";
    case "thinking":
      return "thinking";
    case "working":
      return "working";
    case "waiting_approval":
      return "waiting_approval";
    case "waiting_input":
      return "waiting_input";
    case "done":
      return "done";
    case "interrupted":
    case "error":
      return "error";
  }
}

export function createSessionState(
  sessionId: string,
  cwd: string,
  metadata: Partial<SessionMetadata> = {},
): SessionState {
  return {
    sessionId,
    cwd,
    additionalDirectories: [],
    status: "idle",
    modelId: "",
    availableModels: [],
    modeId: "",
    availableModes: [],
    thoughtLevel: "",
    availableThoughtLevels: [],
    ...metadata,
    availableCommands: [],
    entries: [],
    activeTurn: null,
    taskSteps: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
  };
}

export function normalizeStopReason(stopReason?: string | null): string {
  return typeof stopReason === "string" ? stopReason.trim().toLowerCase() : "";
}

/**
 * External session state store kept outside React so background session streams
 * update throttled switcher badges without re-rendering the active chat stream.
 */
export class SessionStore {
  private readonly sessions = new Map<string, SessionState>();
  private readonly activeListeners = new Set<() => void>();
  private readonly badgeListeners = new Set<() => void>();
  private readonly localMetaListeners = new Set<() => void>();
  private readonly badgeThrottleMs: number;
  private readonly localMetaStore?: LocalSessionMetaStore;
  private readonly onTurnCompleted?: (event: TurnCompletedEvent) => void;

  private activeSessionId: string | null = null;
  private agentInfo: AgentInfo | null = null;
  private accountTier: AccountTier | null = null;
  private cachedBadgeSummaries: BadgeSummary[] | null = null;
  private localMeta: SessionLocalMetaMap;
  private agyNewSessionBaseline: SessionSettings | null = null;
  /** Sessions between their empty load/fork upsert and `finishLoad`: replays never persist. */
  private readonly loadingSessions = new Set<string>();
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private nextEntrySeq = 1;

  constructor(options: SessionStoreOptions = {}) {
    this.badgeThrottleMs = options.badgeThrottleMs ?? DEFAULT_BADGE_THROTTLE_MS;
    this.localMetaStore = options.localMetaStore;
    this.onTurnCompleted = options.onTurnCompleted;
    this.localMeta = options.localMetaStore
      ? { ...options.localMetaStore.getAll() }
      : options.initialLocalMeta
        ? { ...options.initialLocalMeta }
        : {};
  }

  getSessionLocalMeta(sessionId: string): SessionLocalMeta | undefined {
    return this.localMeta[sessionId];
  }

  getAllLocalMeta(): SessionLocalMetaMap {
    return this.localMeta;
  }

  setSessionLocalTitle(sessionId: string, title: string): void {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    if (this.localMetaStore) {
      this.localMeta = this.localMetaStore.setSessionTitleOverride(sessionId, trimmed);
    } else {
      this.localMeta = {
        ...this.localMeta,
        [sessionId]: {
          ...this.localMeta[sessionId],
          title: trimmed,
        },
      };
    }
    this.invalidateBadges();
    this.emitLocalMeta();
    if (sessionId === this.activeSessionId) {
      this.emitActive();
    }
    this.scheduleBadgeEmit();
  }

  /** Persist a session's extra folders in `sessions.json` and mirror them on its state. */
  setSessionAdditionalDirectories(sessionId: string, dirs: string[]): void {
    if (this.localMetaStore) {
      this.localMeta = this.localMetaStore.setSessionAdditionalDirectories(sessionId, dirs);
    } else {
      this.localMeta = {
        ...this.localMeta,
        [sessionId]: { ...this.localMeta[sessionId], additionalDirectories: [...dirs] },
      };
    }
    const session = this.sessions.get(sessionId);
    if (session) {
      this.commitSession(session, { ...session, additionalDirectories: [...dirs] });
    }
    this.emitLocalMeta();
  }

  setSessionLocalColor(sessionId: string, color: string | undefined): void {
    if (color === undefined) {
      const existing = this.localMeta[sessionId];
      if (!existing || existing.color === undefined) {
        return;
      }
      if (this.localMetaStore) {
        this.localMeta = this.localMetaStore.setSessionColorOverride(
          sessionId,
          undefined,
        );
      } else {
        const { color: _removed, ...restEntry } = existing;
        if (restEntry.title !== undefined) {
          this.localMeta = {
            ...this.localMeta,
            [sessionId]: restEntry,
          };
        } else {
          const { [sessionId]: _deleted, ...restMap } = this.localMeta;
          this.localMeta = restMap;
        }
      }
    } else {
      const trimmed = color.trim();
      if (!trimmed) {
        return;
      }
      if (this.localMetaStore) {
        this.localMeta = this.localMetaStore.setSessionColorOverride(
          sessionId,
          trimmed,
        );
      } else {
        this.localMeta = {
          ...this.localMeta,
          [sessionId]: {
            ...this.localMeta[sessionId],
            color: trimmed,
          },
        };
      }
    }
    this.invalidateBadges();
    this.emitLocalMeta();
    if (sessionId === this.activeSessionId) {
      this.emitActive();
    }
    this.scheduleBadgeEmit();
  }

  /** Facts from agy's last `initialize` response, or `null` before the first one. */
  getAgentInfo(): AgentInfo | null {
    return this.agentInfo;
  }

  setAgentInfo(info: AgentInfo): void {
    this.agentInfo = info;
    this.emitActive();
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
    this.emitActive();
  }

  /** After `logout`: every session becomes `error` with `message`. */
  markAllLoggedOut(message: string): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.setSessionError(sessionId, message);
    }
  }

  getActiveSession(): SessionState | null {
    if (this.activeSessionId === null) {
      return null;
    }
    return this.sessions.get(this.activeSessionId) ?? null;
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
        const firstPrompt = getFirstUserPrompt(session.entries);
        const overrideTitle = this.localMeta[session.sessionId]?.title;
        return {
          sessionId: session.sessionId,
          title: session.title,
          ...(overrideTitle !== undefined ? { overrideTitle } : {}),
          ...(firstPrompt !== undefined ? { firstPrompt } : {}),
          cwd: session.cwd,
          status: session.status,
          badge: mapStatusToBadge(session.status),
          isActive: session.sessionId === this.activeSessionId,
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
      if (!prev) {
        this.persistSettings(session);
      }
    } else {
      this.loadingSessions.add(session.sessionId);
    }
    const next: SessionState = { ...session };
    this.commitSession(prev, next);
  }

  applyConfig(sessionId: string, patch: Partial<SessionMetadata>): void {
    const session = this.sessions.get(sessionId);
    if (!session || Object.keys(patch).length === 0) {
      return;
    }
    const next = { ...session, ...patch };
    this.persistSettingsChange(session, next);
    this.commitSession(session, next);
  }

  /**
   * Save a session's model, effort and mode when they change. A session still
   * loading has no model yet, so replayed config updates never overwrite the
   * saved settings before the resume restore reads them.
   */
  private persistSettingsChange(prev: SessionState, next: SessionState): void {
    if (
      prev.modelId &&
      !this.loadingSessions.has(prev.sessionId) &&
      (prev.modelId !== next.modelId ||
        prev.thoughtLevel !== next.thoughtLevel ||
        prev.modeId !== next.modeId)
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
    if (this.localMetaStore) {
      this.localMeta = this.localMetaStore.setSessionSettings(session.sessionId, settings);
    } else {
      this.localMeta = {
        ...this.localMeta,
        [session.sessionId]: { ...this.localMeta[session.sessionId], ...settings },
      };
    }
  }

  /** A load failed on a session that stays open: it no longer blocks settings persistence. */
  abortLoad(sessionId: string): void {
    this.loadingSessions.delete(sessionId);
  }

  finishLoad(
    sessionId: string,
    metadata: SessionMetadata,
    options: { replayed: boolean },
  ): void {
    this.loadingSessions.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const next: SessionState = { ...freezeTaskSteps(session), ...metadata };
    if (!options.replayed) {
      next.entries = flushActiveTurn(next.entries, next.activeTurn);
      next.activeTurn = null;
      next.status = "idle";
    } else if (session.status === "error") {
      next.status = "idle";
    }
    if (next.status !== "error") {
      next.errorMessage = undefined;
    }
    this.commitSession(session, next);
  }

  /** Clear the transcript (entries and active turn); keeps metadata, title, color and usage. */
  resetTranscript(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.commitSession(session, { ...session, entries: [], activeTurn: null, taskSteps: null });
  }

  /** Put back a transcript captured before `resetTranscript` (failed `/reload`). */
  restoreTranscript(
    sessionId: string,
    snapshot: Pick<SessionState, "entries" | "activeTurn" | "taskSteps">,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.commitSession(session, { ...session, ...snapshot });
  }

  setActiveSession(id: string): void {
    if (!this.sessions.has(id) || this.activeSessionId === id) {
      return;
    }
    this.activeSessionId = id;
    this.invalidateBadges();
    this.emitActive();
    this.scheduleBadgeEmit();
  }

  removeSession(id: string): void {
    this.loadingSessions.delete(id);
    if (!this.sessions.has(id)) {
      return;
    }
    const wasActive = this.activeSessionId === id;
    this.sessions.delete(id);

    if (wasActive) {
      this.activeSessionId = this.sessions.keys().next().value ?? null;
    }

    this.invalidateBadges();
    if (wasActive) {
      this.emitActive();
    }
    this.scheduleBadgeEmit();
  }

  beginTurn(sessionId: string, userText: string): void {
    const current = this.sessions.get(sessionId);
    if (!current) {
      return;
    }
    const session = freezeTaskSteps(current);

    const baseEntries = flushActiveTurn(session.entries, session.activeTurn);
    const userEntry: TranscriptEntry = {
      id: this.nextEntryId(),
      role: "user",
      text: userText,
      toolCalls: [],
      blocks: [],
    };
    const activeTurn: TranscriptEntry = {
      id: this.nextEntryId(),
      role: "assistant",
      text: "",
      toolCalls: [],
      blocks: [],
    };

    this.commitSession(session, {
      ...session,
      status: "thinking",
      entries: [...baseEntries, userEntry],
      activeTurn,
      errorMessage: undefined,
    });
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
    const next = SESSION_UPDATE_HANDLERS[kind]?.(session, u, {
      nextEntryId: () => this.nextEntryId(),
    });
    if (next) {
      if (kind === "current_mode_update" || kind === "config_option_update") {
        this.persistSettingsChange(session, next);
      }
      this.commitSession(session, next);
    }
  }

  completeTurn(
    sessionId: string,
    stopReason?: string | null,
    usage?: TurnUsage | null,
  ): void {
    const current = this.sessions.get(sessionId);
    if (!current) {
      return;
    }
    const session = freezeTaskSteps(current);

    const activeTurn = session.activeTurn;
    const normalizedStopReason = normalizeStopReason(stopReason);
    const isCancelled = normalizedStopReason === "cancelled";
    const isError = normalizedStopReason === "error";
    const hasPendingAsk =
      normalizedStopReason === "end_turn" &&
      activeTurn !== null &&
      findLastPendingAskQuestion(activeTurn.toolCalls) !== undefined;

    let nextEntries = session.entries;
    if (activeTurn) {
      const finalizedTurn: TranscriptEntry = hasPendingAsk
        ? { ...activeTurn, hideNumberedChoices: true }
        : { ...activeTurn };
      if (hasPendingAsk || hasTurnContent(finalizedTurn)) {
        nextEntries = [...session.entries, finalizedTurn];
      }
    }

    const nextStatus: SessionStatus = hasPendingAsk
      ? "waiting_input"
      : isCancelled
        ? "interrupted"
        : isError
          ? "error"
          : "done";

    const nextSessionUsage = usage
      ? addTurnUsage(session.sessionUsage, usage)
      : session.sessionUsage;

    this.commitSession(session, {
      ...session,
      status: nextStatus,
      entries: nextEntries,
      activeTurn: null,
      pendingPermission: isCancelled || isError ? null : session.pendingPermission,
      turnUsage: usage !== undefined ? usage : session.turnUsage,
      ...(nextSessionUsage !== undefined ? { sessionUsage: nextSessionUsage } : {}),
    });

    if (usage && this.onTurnCompleted) {
      try {
        this.onTurnCompleted({
          ts: Date.now(),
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
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    let nextStatus = session.status;
    if (req !== null) {
      nextStatus = "waiting_approval";
    } else if (session.status === "waiting_approval") {
      nextStatus = session.activeTurn
        ? deriveInFlightStatus(session.activeTurn.toolCalls)
        : "idle";
    }

    this.commitSession(session, {
      ...session,
      status: nextStatus,
      pendingPermission: req,
    });
  }

  markAskQuestionAnswered(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    const nextEntries = updateLatestEntry(
      session.entries,
      (entry) =>
        entry.toolCalls.some((tc) => isAskQuestionToolCall(tc) && tc.status === "pending"),
      (entry) => ({
        ...entry,
        toolCalls: entry.toolCalls.map((tc) =>
          isAskQuestionToolCall(tc) && tc.status === "pending"
            ? { ...tc, status: "answered" }
            : tc,
        ),
      }),
    );

    this.commitSession(session, {
      ...session,
      status: session.status === "waiting_input" ? "idle" : session.status,
      entries: nextEntries,
    });
  }

  restoreAskQuestionChoices(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    const nextEntries = updateLatestEntry(
      session.entries,
      (entry) =>
        entry.hideNumberedChoices === true || entry.toolCalls.some(isAskQuestionToolCall),
      (entry) => ({
        ...entry,
        hideNumberedChoices: false,
      }),
    );

    this.commitSession(session, {
      ...session,
      status: "idle",
      entries: nextEntries,
    });
  }

  markAllInFlightInterrupted(reason: string): string[] {
    const interruptedIds: string[] = [];
    let activeWasInterrupted = false;

    for (const [sessionId, session] of this.sessions.entries()) {
      if (!IN_FLIGHT_STATUSES.has(session.status)) {
        continue;
      }
      interruptedIds.push(sessionId);
      if (sessionId === this.activeSessionId) {
        activeWasInterrupted = true;
      }

      const frozen = freezeTaskSteps(session);
      const flushed = flushActiveTurn(frozen.entries, frozen.activeTurn);
      const noticeEntry: TranscriptEntry = {
        id: this.nextEntryId(),
        role: "system",
        text: reason,
        toolCalls: [],
        blocks: [],
      };

      this.sessions.set(sessionId, {
        ...session,
        status: "interrupted",
        entries: [...flushed, noticeEntry],
        activeTurn: null,
        taskSteps: null,
        pendingPermission: null,
      });
    }

    if (interruptedIds.length > 0) {
      this.invalidateBadges();
      if (activeWasInterrupted) {
        this.emitActive();
      }
      this.scheduleBadgeEmit();
    }

    return interruptedIds;
  }

  appendSystemMessage(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const noticeEntry: TranscriptEntry = {
      id: this.nextEntryId(),
      role: "system",
      text,
      toolCalls: [],
      blocks: [],
    };
    this.commitSession(session, {
      ...session,
      entries: [...session.entries, noticeEntry],
    });
  }

  setSessionError(sessionId: string, message: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    const frozen = freezeTaskSteps(session);
    const flushed = flushActiveTurn(frozen.entries, frozen.activeTurn);
    this.commitSession(session, {
      ...session,
      status: "error",
      entries: flushed,
      activeTurn: null,
      taskSteps: null,
      pendingPermission: null,
      errorMessage: message,
    });
  }

  subscribeActive(listener: () => void): () => void {
    this.activeListeners.add(listener);
    return () => {
      this.activeListeners.delete(listener);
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
    if (this.badgeTimer !== null) {
      clearTimeout(this.badgeTimer);
      this.badgeTimer = null;
    }
    this.activeListeners.clear();
    this.badgeListeners.clear();
    this.localMetaListeners.clear();
  }

  private nextEntryId(): string {
    const id = `entry-${this.nextEntrySeq}`;
    this.nextEntrySeq += 1;
    return id;
  }

  private commitSession(prev: SessionState | undefined, next: SessionState): void {
    this.sessions.set(next.sessionId, next);
    const prevFirstPrompt = prev ? getFirstUserPrompt(prev.entries) : undefined;
    const nextFirstPrompt = getFirstUserPrompt(next.entries);
    const badgeChanged =
      prev === undefined ||
      prev.title !== next.title ||
      prevFirstPrompt !== nextFirstPrompt ||
      prev.cwd !== next.cwd ||
      prev.status !== next.status ||
      prev.taskSteps !== next.taskSteps;
    if (badgeChanged) {
      this.invalidateBadges();
      this.scheduleBadgeEmit();
    }
    if (next.sessionId === this.activeSessionId) {
      this.emitActive();
    }
  }

  private invalidateBadges(): void {
    this.cachedBadgeSummaries = null;
  }

  private emitActive(): void {
    for (const listener of [...this.activeListeners]) {
      listener();
    }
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
  }
}
