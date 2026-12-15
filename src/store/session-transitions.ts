import type {
  PendingPermission,
  SessionBadge,
  SessionMetadata,
  SessionState,
  SessionStatus,
  TranscriptEntry,
  TurnUsage,
} from "../types/acp.js";
import { findLastPendingAskQuestion, isAskQuestionToolCall } from "./ask-question.js";
import {
  addTurnUsage,
  deriveInFlightStatus,
  flushActiveTurn,
  hasTurnContent,
  releaseHeldEscape,
  updateLatestEntry,
} from "./session-updates.js";
import { freezeTaskSteps } from "./task-steps.js";
import { isUnfinishedToolCall } from "./tool-call-model.js";
import { cleanTranscriptText, stripTerminalControls } from "../util/terminal-text.js";

/** Return true when a turn is actively running (thinking, working, or awaiting approval). */
export function isSessionTurnRunning(status: SessionStatus): boolean {
  return status === "thinking" || status === "working" || status === "waiting_approval";
}

/** Return true when a session is busy with a running turn or pending `ask_question`. */
export function isSessionBusy(status: SessionStatus): boolean {
  return isSessionTurnRunning(status) || status === "waiting_input";
}

/** Map a live ACP session status to its compact switcher badge label. */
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

function makeEntry(
  id: string,
  role: TranscriptEntry["role"],
  text: string,
  timestamp?: number,
  hidden?: boolean,
): TranscriptEntry {
  return {
    id,
    role,
    text: role === "system" ? cleanTranscriptText(text, { keepLayout: true, scope: "prose" }) : text,
    toolCalls: [],
    blocks: [],
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(hidden ? { hidden: true } : {}),
  };
}

function errorEntry(id: string, text: string): TranscriptEntry {
  return { ...makeEntry(id, "system", text), tone: "error" };
}

/** Close a thought still streaming at the turn's end so it keeps its duration. */
function endOpenThought(turn: TranscriptEntry, now: number): TranscriptEntry {
  const lastBlock = turn.blocks.at(-1);
  if (lastBlock?.kind !== "thought" || lastBlock.startedAt === undefined) return turn;
  if (lastBlock.endedAt !== undefined) return turn;
  return { ...turn, blocks: [...turn.blocks.slice(0, -1), { ...lastBlock, endedAt: now }] };
}

function interruptToolCalls(turn: TranscriptEntry): TranscriptEntry {
  if (!turn.toolCalls.some(isUnfinishedToolCall)) return turn;
  return {
    ...turn,
    toolCalls: turn.toolCalls.map((tc) => (isUnfinishedToolCall(tc) ? { ...tc, interrupted: true } : tc)),
  };
}

/**
 * Stop reasons besides cancel and error after which no call of the turn can still finish,
 * with the notice shown under the turn so it does not read as a normal finish.
 */
const CUT_SHORT_NOTICES: ReadonlyMap<string, string> = new Map([
  ["max_tokens", "Reply cut off: output token limit reached"],
  ["max_turn_requests", "Stopped: turn request limit reached"],
  ["refusal", "The model declined to continue"],
]);

export function applyFinishLoad(
  session: SessionState,
  metadata: SessionMetadata,
  options: { replayed: boolean },
): SessionState {
  const next: SessionState = { ...freezeTaskSteps(releaseHeldEscape(session)), ...metadata };
  if (!options.replayed) {
    // A finished replay leaves nothing running: any call it left open was cut off earlier.
    next.entries = flushActiveTurn(next.entries, next.activeTurn).map(interruptToolCalls);
    next.activeTurn = null;
    next.status = "idle";
  } else if (session.status === "error") {
    next.status = "idle";
  }
  if (next.status !== "error") {
    next.errorMessage = undefined;
  }
  return next;
}

export function applyBeginTurn(
  current: SessionState,
  userText: string,
  nextEntryId: () => string,
  now = Date.now(),
  options?: { hidden?: boolean },
): SessionState {
  const session = freezeTaskSteps(releaseHeldEscape(current));
  const baseEntries = flushActiveTurn(session.entries, session.activeTurn);
  const hidden = options?.hidden === true;
  return {
    ...session,
    status: "thinking",
    entries: [
      ...baseEntries,
      makeEntry(nextEntryId(), "user", stripTerminalControls(userText, { keepLayout: true }), now, hidden),
    ],
    activeTurn: makeEntry(nextEntryId(), "assistant", "", undefined, hidden),
    lastStopReason: undefined,
    errorMessage: undefined,
    lastActivityAt: now,
  };
}

export function applyCompleteTurn(
  current: SessionState,
  stopReason: string | null | undefined,
  usage: TurnUsage | null | undefined,
  now: number,
  nextEntryId: () => string,
): SessionState {
  const session = freezeTaskSteps(releaseHeldEscape(current));
  const activeTurn = session.activeTurn;
  const normalizedStopReason = normalizeStopReason(stopReason);
  const isCancelled = normalizedStopReason === "cancelled";
  const isError = normalizedStopReason === "error";
  const cutShort = isCancelled || isError || CUT_SHORT_NOTICES.has(normalizedStopReason);
  const hasPendingAsk =
    normalizedStopReason === "end_turn" &&
    activeTurn !== null &&
    findLastPendingAskQuestion(activeTurn.toolCalls) !== undefined;

  let nextEntries = session.entries;
  if (activeTurn) {
    const endedTurn = endOpenThought(activeTurn, now);
    const finalizedTurn: TranscriptEntry = {
      ...(cutShort ? interruptToolCalls(endedTurn) : endedTurn),
      timestamp: now,
      ...(hasPendingAsk ? { hideNumberedChoices: true } : {}),
    };
    if (hasPendingAsk || hasTurnContent(finalizedTurn)) {
      nextEntries = [...session.entries, finalizedTurn];
    }
    if (!activeTurn.hidden && (isCancelled || isError)) {
      nextEntries = [
        ...nextEntries,
        isCancelled ? makeEntry(nextEntryId(), "system", "Interrupted") : errorEntry(nextEntryId(), "Turn failed"),
      ];
    }
    const cutShortNotice = CUT_SHORT_NOTICES.get(normalizedStopReason);
    if (!activeTurn.hidden && cutShortNotice !== undefined) {
      nextEntries = [...nextEntries, makeEntry(nextEntryId(), "system", cutShortNotice)];
    }
  }

  // A hidden keepalive that was cancelled or failed ends quietly, so a queued prompt can follow.
  const quiet = activeTurn?.hidden === true;
  const nextStatus: SessionStatus = hasPendingAsk
    ? "waiting_input"
    : isCancelled && !quiet
      ? "interrupted"
      : isError && !quiet
        ? "error"
        : "done";

  const nextSessionUsage = usage ? addTurnUsage(session.sessionUsage, usage) : session.sessionUsage;

  return {
    ...session,
    status: nextStatus,
    entries: nextEntries,
    activeTurn: null,
    lastStopReason: normalizedStopReason || undefined,
    pendingPermission: isCancelled || isError ? null : session.pendingPermission,
    turnUsage: usage !== undefined ? usage : session.turnUsage,
    ...(nextSessionUsage !== undefined ? { sessionUsage: nextSessionUsage } : {}),
    lastActivityAt: now,
  };
}

export function applyPendingPermission(session: SessionState, req: PendingPermission | null): SessionState {
  let nextStatus = session.status;
  if (req !== null) {
    nextStatus = "waiting_approval";
  } else if (session.status === "waiting_approval") {
    nextStatus = session.activeTurn ? deriveInFlightStatus(session.activeTurn.toolCalls) : "idle";
  }
  return { ...session, status: nextStatus, pendingPermission: req };
}

export function applyMarkAskQuestionAnswered(session: SessionState): SessionState {
  const nextEntries = updateLatestEntry(
    session.entries,
    (entry) => entry.toolCalls.some((tc) => isAskQuestionToolCall(tc) && tc.status === "pending"),
    (entry) => ({
      ...entry,
      toolCalls: entry.toolCalls.map((tc) =>
        isAskQuestionToolCall(tc) && tc.status === "pending" ? { ...tc, status: "answered" } : tc,
      ),
    }),
  );
  return {
    ...session,
    status: session.status === "waiting_input" ? "idle" : session.status,
    entries: nextEntries,
  };
}

export function applyRestoreAskQuestionChoices(session: SessionState): SessionState {
  const nextEntries = updateLatestEntry(
    session.entries,
    (entry) => entry.hideNumberedChoices === true || entry.toolCalls.some(isAskQuestionToolCall),
    (entry) => ({ ...entry, hideNumberedChoices: false }),
  );
  return { ...session, status: "idle", entries: nextEntries };
}

export function applyInterruptTurn(
  session: SessionState,
  reason: string,
  noticeId: string,
  now = Date.now(),
  tone?: "error",
): SessionState {
  const frozen = freezeTaskSteps(releaseHeldEscape(session));
  const notice = makeEntry(noticeId, "system", reason);
  const flushed = flushActiveTurn(
    frozen.entries,
    frozen.activeTurn && interruptToolCalls(endOpenThought(frozen.activeTurn, now)),
  );
  return {
    ...session,
    status: "interrupted",
    entries: [...flushed, tone ? { ...notice, tone } : notice],
    activeTurn: null,
    lastStopReason: undefined,
    taskSteps: null,
    pendingPermission: null,
  };
}

export function applySystemMessage(session: SessionState, text: string, id: string, tone?: "error"): SessionState {
  const entry = makeEntry(id, "system", text);
  return { ...session, entries: [...session.entries, tone ? { ...entry, tone } : entry] };
}

export function applySessionError(
  session: SessionState,
  message: string,
  nextEntryId: () => string,
  now = Date.now(),
): SessionState {
  const safeMessage = cleanTranscriptText(message, { scope: "prose" });
  const frozen = freezeTaskSteps(releaseHeldEscape(session));
  const turn = frozen.activeTurn;
  const entries = turn
    ? [
        ...flushActiveTurn(frozen.entries, interruptToolCalls(endOpenThought(turn, now))),
        ...(turn.hidden ? [] : [errorEntry(nextEntryId(), `Turn failed: ${safeMessage}`)]),
      ]
    : frozen.entries;
  return {
    ...session,
    status: "error",
    entries,
    activeTurn: null,
    lastStopReason: undefined,
    taskSteps: null,
    pendingPermission: null,
    errorMessage: safeMessage,
  };
}
