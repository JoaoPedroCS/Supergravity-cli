import type {
  AskQuestionItem,
  AvailableCommand,
  AvailableMode,
  AvailableModel,
  AvailableThoughtLevel,
  BadgeSummary,
  MascotState,
  PendingPermission,
  SessionBadge,
  SessionState,
  SessionStatus,
  SessionUsageTotals,
  ToolCallRecord,
  ToolCallStatus,
  TranscriptEntry,
  TurnBlock,
  TurnUsage,
} from "../types/acp.js";
import { getFirstUserPrompt } from "./session-title.js";
import type {
  LocalSessionMetaStore,
  SessionLocalMeta,
  SessionLocalMetaMap,
} from "./local-session-meta.js";
import type { TurnStatRecord } from "./local-stats.js";

export interface SessionStoreOptions {
  /** Trailing-edge throttle interval (ms) for background badge notifications. */
  badgeThrottleMs?: number;
  /** Optional persistent local metadata store (`sessions.json`). Defaults to in-memory only. */
  localMetaStore?: LocalSessionMetaStore;
  /** Optional initial local metadata overrides (used when no `localMetaStore` is provided). */
  initialLocalMeta?: SessionLocalMetaMap;
  /** Optional callback invoked when a turn completes with ACP-reported token usage. */
  onTurnCompleted?: (record: TurnStatRecord) => void;
}

const DEFAULT_BADGE_THROTTLE_MS = 150;

const IN_FLIGHT_STATUSES: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  "thinking",
  "working",
  "waiting_approval",
]);

const VALID_TOOL_CALL_STATUSES: ReadonlySet<string> = new Set<ToolCallStatus>([
  "in_progress",
  "pending",
  "completed",
  "failed",
  "answered",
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolCallStatus(value: unknown): value is ToolCallStatus {
  return typeof value === "string" && VALID_TOOL_CALL_STATUSES.has(value);
}

function unwrapSessionUpdate(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.sessionUpdate === "string") {
    return raw;
  }
  if (isRecord(raw.update) && typeof raw.update.sessionUpdate === "string") {
    return raw.update;
  }
  return null;
}

function extractQuestions(payload: Record<string, unknown>): AskQuestionItem[] | undefined {
  const args = isRecord(payload.args) ? payload.args : undefined;
  const rawInput = isRecord(payload.rawInput) ? payload.rawInput : undefined;
  const candidate = args?.questions ?? rawInput?.questions;
  if (!Array.isArray(candidate) || candidate.length === 0) {
    return undefined;
  }

  const items: AskQuestionItem[] = [];
  for (const item of candidate) {
    if (!isRecord(item) || typeof item.question !== "string" || !Array.isArray(item.options)) {
      return undefined;
    }
    const options = item.options.filter((opt): opt is string => typeof opt === "string");
    if (options.length !== item.options.length) {
      return undefined;
    }
    items.push({
      question: item.question,
      options,
      ...(typeof item.is_multi_select === "boolean"
        ? { is_multi_select: item.is_multi_select }
        : {}),
    });
  }
  return items;
}

function isAskQuestionToolCall(tc: ToolCallRecord): boolean {
  return tc.name === "ask_question" || (tc.name === "" && tc.title === "ask_question");
}

function findLastPendingAskQuestion(toolCalls: ToolCallRecord[]): ToolCallRecord | undefined {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = toolCalls[i];
    if (tc && isAskQuestionToolCall(tc)) {
      if (tc.status === "pending" && tc.questions && tc.questions.length > 0) {
        return tc;
      }
      return undefined;
    }
  }
  return undefined;
}

function deriveInFlightStatus(toolCalls: ToolCallRecord[]): "thinking" | "working" {
  const hasActiveTool = toolCalls.some(
    (tc) => tc.status === "in_progress" || tc.status === "pending",
  );
  return hasActiveTool ? "working" : "thinking";
}

function hasTurnContent(turn: TranscriptEntry): boolean {
  return (
    turn.text.length > 0 ||
    (turn.thought?.length ?? 0) > 0 ||
    turn.toolCalls.length > 0
  );
}

function flushActiveTurn(
  entries: TranscriptEntry[],
  activeTurn: TranscriptEntry | null,
): TranscriptEntry[] {
  if (activeTurn && hasTurnContent(activeTurn)) {
    return [...entries, activeTurn];
  }
  return entries;
}

interface FlatSelectOption {
  value: string;
  name: string;
  description: string | null;
}

function flattenSelectOptions(raw: unknown): FlatSelectOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: FlatSelectOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    if (Array.isArray(item.options)) {
      result.push(...flattenSelectOptions(item.options));
      continue;
    }
    if (typeof item.value === "string" && typeof item.name === "string") {
      result.push({
        value: item.value,
        name: item.name,
        description: typeof item.description === "string" ? item.description : null,
      });
    }
  }
  return result;
}

function applyConfigValue(
  patch: Partial<SessionState>,
  key: string,
  value: string,
  options: FlatSelectOption[],
): void {
  if (key === "mode") {
    patch.modeId = value;
    if (options.length > 0) {
      patch.availableModes = options.map<AvailableMode>((opt) => ({
        id: opt.value,
        name: opt.name,
        description: opt.description,
      }));
    }
  } else if (key === "model") {
    patch.modelId = value;
    if (options.length > 0) {
      patch.availableModels = options.map<AvailableModel>((opt) => ({
        modelId: opt.value,
        name: opt.name,
        description: opt.description,
      }));
    }
  } else if (key === "thought_level" || key === "thoughtLevel") {
    patch.thoughtLevel = value;
    if (options.length > 0) {
      patch.availableThoughtLevels = options.map<AvailableThoughtLevel>((opt) => ({
        value: opt.value,
        name: opt.name,
        description: opt.description,
      }));
    }
  }
}

function resolveConfigKey(rawOpt: Record<string, unknown>): string {
  const category = typeof rawOpt.category === "string" ? rawOpt.category : "";
  const id = typeof rawOpt.id === "string" ? rawOpt.id : "";
  if (category === "mode" || id === "mode") {
    return "mode";
  }
  if (category === "model" || id === "model") {
    return "model";
  }
  if (category === "thought_level" || id === "thought_level" || id === "thoughtLevel") {
    return "thought_level";
  }
  return "";
}

function applyConfigOptionsUpdate(u: Record<string, unknown>): Partial<SessionState> {
  const patch: Partial<SessionState> = {};

  if (Array.isArray(u.configOptions)) {
    let sawModel = false;
    let sawThoughtLevel = false;
    for (const rawOpt of u.configOptions) {
      if (!isRecord(rawOpt) || typeof rawOpt.currentValue !== "string") {
        continue;
      }
      const key = resolveConfigKey(rawOpt);
      if (key === "") {
        continue;
      }
      if (key === "model") {
        sawModel = true;
      } else if (key === "thought_level") {
        sawThoughtLevel = true;
      }
      applyConfigValue(patch, key, rawOpt.currentValue, flattenSelectOptions(rawOpt.options));
    }
    if (sawModel && !sawThoughtLevel) {
      patch.thoughtLevel = "";
      patch.availableThoughtLevels = [];
    }
  }

  if (typeof u.configId === "string" && typeof u.value === "string") {
    applyConfigValue(patch, u.configId, u.value, []);
  }
  if (typeof u.modeId === "string") {
    patch.modeId = u.modeId;
  } else if (typeof u.currentModeId === "string") {
    patch.modeId = u.currentModeId;
  }
  if (typeof u.modelId === "string") {
    patch.modelId = u.modelId;
  } else if (typeof u.currentModelId === "string") {
    patch.modelId = u.currentModelId;
  }
  if (typeof u.thoughtLevel === "string") {
    patch.thoughtLevel = u.thoughtLevel;
  }

  return patch;
}

function updateLatestEntry(
  entries: TranscriptEntry[],
  predicate: (entry: TranscriptEntry) => boolean,
  updater: (entry: TranscriptEntry) => TranscriptEntry,
): TranscriptEntry[] {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry && predicate(entry)) {
      const nextEntries = [...entries];
      nextEntries[i] = updater(entry);
      return nextEntries;
    }
  }
  return entries;
}

function mergeToolCallRecord(
  toolCallId: string,
  u: Record<string, unknown>,
  existing?: ToolCallRecord,
): ToolCallRecord {
  const extractedQuestions = extractQuestions(u);
  const nextStatusField = isToolCallStatus(u.status)
    ? u.status
    : existing?.status ?? "in_progress";

  return {
    toolCallId,
    name: typeof u.name === "string" ? u.name : existing?.name ?? "",
    title:
      typeof u.title === "string"
        ? u.title
        : existing?.title ?? (typeof u.name === "string" ? u.name : ""),
    status: nextStatusField,
    ...(u.rawInput !== undefined
      ? { rawInput: u.rawInput }
      : existing?.rawInput !== undefined
        ? { rawInput: existing.rawInput }
        : {}),
    ...(u.rawOutput !== undefined
      ? { rawOutput: u.rawOutput }
      : existing?.rawOutput !== undefined
        ? { rawOutput: existing.rawOutput }
        : {}),
    ...(extractedQuestions !== undefined
      ? { questions: extractedQuestions }
      : existing?.questions !== undefined
        ? { questions: existing.questions }
        : {}),
  };
}

export function normalizeStopReason(stopReason?: string | null): string {
  return typeof stopReason === "string" ? stopReason.trim().toLowerCase() : "";
}

function appendTurnBlock(
  blocks: TurnBlock[] | undefined,
  next: TurnBlock,
): TurnBlock[] {
  const list = blocks ?? [];
  if (next.kind === "tool_call") {
    if (list.some((b) => b.kind === "tool_call" && b.toolCallId === next.toolCallId)) {
      return list;
    }
    return [...list, next];
  }
  const last = list[list.length - 1];
  if (last && last.kind === next.kind) {
    return [
      ...list.slice(0, -1),
      { kind: next.kind, text: `${last.text}${next.text}` },
    ];
  }
  return [...list, next];
}

function applyToolCallUpdate(
  session: SessionState,
  u: Record<string, unknown>,
  turn: TranscriptEntry,
): SessionState | null {
  if (typeof u.toolCallId !== "string" || u.toolCallId.length === 0) {
    return null;
  }
  const existingIndex = turn.toolCalls.findIndex((tc) => tc.toolCallId === u.toolCallId);
  const existing = existingIndex >= 0 ? turn.toolCalls[existingIndex] : undefined;
  const updatedRecord = mergeToolCallRecord(u.toolCallId, u, existing);

  const nextToolCalls =
    existingIndex >= 0
      ? turn.toolCalls.map((tc, i) => (i === existingIndex ? updatedRecord : tc))
      : [...turn.toolCalls, updatedRecord];
  const nextBlocks = appendTurnBlock(turn.blocks, {
    kind: "tool_call",
    toolCallId: u.toolCallId,
  });
  const nextTurn: TranscriptEntry = {
    ...turn,
    toolCalls: nextToolCalls,
    blocks: nextBlocks,
  };
  const nextStatus: SessionStatus =
    session.status === "waiting_approval"
      ? "waiting_approval"
      : deriveInFlightStatus(nextToolCalls);

  return {
    ...session,
    status: nextStatus,
    activeTurn: nextTurn,
  };
}

function normalizeAvailableCommands(raw: unknown): AvailableCommand[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const commands: AvailableCommand[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.description !== "string") {
      continue;
    }
    let input: AvailableCommand["input"] = null;
    if (isRecord(item.input) && typeof item.input.hint === "string") {
      input = { hint: item.input.hint };
    }
    commands.push({
      name: item.name,
      description: item.description,
      ...(item.input !== undefined ? { input } : {}),
    });
  }
  return commands;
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
  private readonly onTurnCompleted?: (record: TurnStatRecord) => void;

  private activeSessionId: string | null = null;
  private cachedBadgeSummaries: BadgeSummary[] | null = null;
  private localMeta: SessionLocalMetaMap;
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

  upsertSession(session: SessionState): void {
    const prev = this.sessions.get(session.sessionId);
    const next: SessionState = { ...session };
    this.commitSession(prev, next);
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
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    const baseEntries = flushActiveTurn(session.entries, session.activeTurn);
    const userEntry: TranscriptEntry = {
      id: this.nextEntryId(),
      role: "user",
      text: userText,
      toolCalls: [],
    };
    const activeTurn: TranscriptEntry = {
      id: this.nextEntryId(),
      role: "assistant",
      text: "",
      toolCalls: [],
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

    const kind = u.sessionUpdate;
    if (kind === "user_message_chunk") {
      if (!isRecord(u.content)) {
        return;
      }
      let chunkText: string | null = null;
      let isImage = false;
      if (u.content.type === "image") {
        isImage = true;
      } else if (
        typeof u.content.text === "string" &&
        (u.content.type === undefined || u.content.type === "text")
      ) {
        chunkText = u.content.text;
      }
      if (!isImage && chunkText === null) {
        return;
      }
      const { entries, turn } = this.prepareActiveTurn(session, "user");
      let appended = chunkText ?? "";
      if (
        !isImage &&
        appended.length > 0 &&
        /\[Image #\d+\]$/.test(turn.text) &&
        !/^\s/.test(appended)
      ) {
        appended = ` ${appended}`;
      }
      if (isImage) {
        // Replayed image blocks have no text; show the same chip the user saw.
        const chip = `[Image #${(turn.text.match(/\[Image #\d+\]/g) ?? []).length + 1}]`;
        appended = turn.text.length > 0 && !/\s$/.test(turn.text) ? ` ${chip}` : chip;
      }
      const nextTurn: TranscriptEntry = {
        ...turn,
        text: `${turn.text}${appended}`,
      };
      this.commitSession(session, {
        ...session,
        entries,
        activeTurn: nextTurn,
      });
      return;
    }

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      if (!isRecord(u.content) || typeof u.content.text !== "string") {
        return;
      }
      if (u.content.type !== undefined && u.content.type !== "text") {
        return;
      }
      const { entries, turn } = this.prepareActiveTurn(session, "assistant");
      const nextTurn: TranscriptEntry =
        kind === "agent_thought_chunk"
          ? {
              ...turn,
              thought: `${turn.thought ?? ""}${u.content.text}`,
              blocks: appendTurnBlock(turn.blocks, {
                kind: "thought",
                text: u.content.text,
              }),
            }
          : {
              ...turn,
              text: `${turn.text}${u.content.text}`,
              blocks: appendTurnBlock(turn.blocks, {
                kind: "text",
                text: u.content.text,
              }),
            };
      const nextStatus: SessionStatus =
        session.status === "waiting_approval"
          ? "waiting_approval"
          : deriveInFlightStatus(nextTurn.toolCalls);
      this.commitSession(session, {
        ...session,
        status: nextStatus,
        entries,
        activeTurn: nextTurn,
      });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      if (typeof u.toolCallId !== "string" || u.toolCallId.length === 0) {
        return;
      }
      const toolCallId = u.toolCallId;
      if (kind === "tool_call_update" && session.activeTurn === null && session.status !== "idle") {
        // Late tool_call_update after turn completion: update matching record in-place
        // without reopening an activeTurn or overriding the completed session status.
        const updatedEntries = updateLatestEntry(
          session.entries,
          (entry) => entry.toolCalls.some((tc) => tc.toolCallId === toolCallId),
          (entry) => ({
            ...entry,
            toolCalls: entry.toolCalls.map((tc) =>
              tc.toolCallId === toolCallId ? mergeToolCallRecord(toolCallId, u, tc) : tc,
            ),
          }),
        );
        if (updatedEntries !== session.entries) {
          this.commitSession(session, {
            ...session,
            entries: updatedEntries,
          });
        }
        return;
      }
      const { entries, turn } = this.prepareActiveTurn(session, "assistant");
      const nextSession = applyToolCallUpdate({ ...session, entries }, u, turn);
      if (nextSession) {
        this.commitSession(session, nextSession);
      }
      return;
    }

    if (kind === "available_commands_update") {
      const commands = normalizeAvailableCommands(u.availableCommands);
      if (!commands) {
        return;
      }
      this.commitSession(session, {
        ...session,
        availableCommands: commands,
      });
      return;
    }

    if (kind === "usage_update") {
      if (typeof u.used === "number" && typeof u.size === "number") {
        this.commitSession(session, {
          ...session,
          contextUsage: { used: u.used, size: u.size },
        });
      }
      return;
    }

    if (kind === "current_mode_update") {
      const nextModeId =
        typeof u.currentModeId === "string"
          ? u.currentModeId
          : typeof u.modeId === "string"
            ? u.modeId
            : undefined;
      if (nextModeId !== undefined) {
        this.commitSession(session, { ...session, modeId: nextModeId });
      }
      return;
    }

    if (kind === "config_option_update") {
      const patch = applyConfigOptionsUpdate(u);
      if (Object.keys(patch).length > 0) {
        this.commitSession(session, { ...session, ...patch });
      }
      return;
    }

    if (kind === "session_info_update") {
      if (typeof u.title === "string") {
        this.commitSession(session, { ...session, title: u.title });
      } else if (u.title === null) {
        this.commitSession(session, { ...session, title: undefined });
      }
    }
  }

  completeTurn(
    sessionId: string,
    stopReason?: string | null,
    usage?: TurnUsage | null,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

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

    let nextSessionUsage = session.sessionUsage;
    if (usage) {
      const prev: SessionUsageTotals = session.sessionUsage ?? {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
      };
      nextSessionUsage = {
        turns: prev.turns + 1,
        inputTokens: prev.inputTokens + (usage.inputTokens ?? 0),
        outputTokens: prev.outputTokens + (usage.outputTokens ?? 0),
        cachedReadTokens: prev.cachedReadTokens + (usage.cachedReadTokens ?? 0),
        cachedWriteTokens: prev.cachedWriteTokens + (usage.cachedWriteTokens ?? 0),
        thoughtTokens: prev.thoughtTokens + (usage.thoughtTokens ?? 0),
        totalTokens: prev.totalTokens + (usage.totalTokens ?? 0),
      };
    }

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
      const nonNeg = (n: number | undefined): number =>
        typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
      const inputTokens = nonNeg(usage.inputTokens);
      const outputTokens = nonNeg(usage.outputTokens);
      const cachedReadTokens = nonNeg(usage.cachedReadTokens);
      const cachedWriteTokens = nonNeg(usage.cachedWriteTokens);
      const thoughtTokens = nonNeg(usage.thoughtTokens);
      const totalTokens =
        typeof usage.totalTokens === "number" &&
        Number.isFinite(usage.totalTokens) &&
        usage.totalTokens >= 0
          ? usage.totalTokens
          : inputTokens + outputTokens + thoughtTokens;
      try {
        this.onTurnCompleted({
          ts: Date.now(),
          sessionId: session.sessionId,
          modelId: session.modelId,
          effort: session.thoughtLevel,
          inputTokens,
          outputTokens,
          cachedReadTokens,
          cachedWriteTokens,
          thoughtTokens,
          totalTokens,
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

      const flushed = flushActiveTurn(session.entries, session.activeTurn);
      const noticeEntry: TranscriptEntry = {
        id: this.nextEntryId(),
        role: "system",
        text: reason,
        toolCalls: [],
      };

      this.sessions.set(sessionId, {
        ...session,
        status: "interrupted",
        entries: [...flushed, noticeEntry],
        activeTurn: null,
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

    const flushed = flushActiveTurn(session.entries, session.activeTurn);
    this.commitSession(session, {
      ...session,
      status: "error",
      entries: flushed,
      activeTurn: null,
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

  private prepareActiveTurn(
    session: SessionState,
    role: "user" | "assistant",
  ): { entries: TranscriptEntry[]; turn: TranscriptEntry } {
    if (session.activeTurn && session.activeTurn.role === role) {
      return { entries: session.entries, turn: session.activeTurn };
    }
    return {
      entries: flushActiveTurn(session.entries, session.activeTurn),
      turn: {
        id: this.nextEntryId(),
        role,
        text: "",
        toolCalls: [],
      },
    };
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
      prev.status !== next.status;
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
