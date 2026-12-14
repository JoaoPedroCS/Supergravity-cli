import type {
  AvailableCommand,
  HeldEscape,
  SessionMetadata,
  SessionState,
  SessionStatus,
  SessionUsageTotals,
  TaskStep,
  ToolCallRecord,
  TranscriptEntry,
  TurnBlock,
  TurnUsage,
} from "../types/acp.js";
import { parseConfigUpdate, parseModeUpdate } from "../acp/session-config.js";
import { resolveTurnTokens } from "../acp/usage.js";
import { isFiniteNonNegative, isRecord } from "../util/guards.js";
import { cleanTranscriptText, stripTerminalControls } from "../util/terminal-text.js";
import { isUnfinishedToolCall, parseToolCall } from "./tool-call-model.js";
import { extractSteps, freezeTaskSteps, stepsFromPlanEntries } from "./task-steps.js";

export interface UpdateContext {
  nextEntryId(): string;
  /** Live clock for thought duration tracking; omitted during history replay. */
  now?: () => number;
  /** True while replaying history during session load/fork. */
  isReplaying: boolean;
}

/** Returns the next session state, or `null` when the update changes nothing. */
export type SessionUpdateHandler = (
  session: SessionState,
  update: Record<string, unknown>,
  ctx: UpdateContext,
) => SessionState | null;

export function deriveInFlightStatus(toolCalls: ToolCallRecord[]): "thinking" | "working" {
  const hasActiveTool = toolCalls.some((tc) => tc.status === "in_progress" || tc.status === "pending");
  return hasActiveTool ? "working" : "thinking";
}

export function hasTurnContent(turn: TranscriptEntry): boolean {
  return turn.text.length > 0 || turn.blocks.length > 0 || turn.toolCalls.length > 0;
}

export function flushActiveTurn(entries: TranscriptEntry[], activeTurn: TranscriptEntry | null): TranscriptEntry[] {
  if (activeTurn && hasTurnContent(activeTurn)) {
    return [...entries, activeTurn];
  }
  return entries;
}

export function updateLatestEntry(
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

/**
 * The turn that `role`'s next update lands in, and the session to build on: when the role
 * changes, the previous turn's held tail is released into it and cleared from `session`.
 */
export function prepareActiveTurn(
  session: SessionState,
  role: "user" | "assistant",
  ctx: UpdateContext,
): { session: SessionState; entries: TranscriptEntry[]; turn: TranscriptEntry } {
  if (session.activeTurn && session.activeTurn.role === role) {
    return { session, entries: session.entries, turn: session.activeTurn };
  }
  const released = releaseHeldEscape(session);
  return {
    session: released,
    entries: flushActiveTurn(session.entries, released.activeTurn),
    turn: {
      id: ctx.nextEntryId(),
      role,
      text: "",
      toolCalls: [],
      blocks: [],
    },
  };
}

function closeTrailingThought(list: TurnBlock[], now?: number): TurnBlock[] {
  if (now === undefined || list.length === 0) {
    return list;
  }
  const last = list[list.length - 1];
  if (last && last.kind === "thought" && last.startedAt !== undefined && last.endedAt === undefined) {
    const copy = list.slice();
    copy[copy.length - 1] = { ...last, endedAt: now };
    return copy;
  }
  return list;
}

export function appendTurnBlock(list: TurnBlock[], next: TurnBlock, now?: number): TurnBlock[] {
  if (next.kind === "tool_call") {
    if (list.some((b) => b.kind === "tool_call" && b.toolCallId === next.toolCallId)) {
      return list;
    }
    return [...closeTrailingThought(list, now), next];
  }
  if (next.kind === "steps") {
    return [...closeTrailingThought(list, now), next];
  }
  const last = list[list.length - 1];
  if (next.kind === "thought") {
    if (last && last.kind === "thought") {
      const copy = list.slice();
      copy[copy.length - 1] = {
        ...last,
        text: `${last.text}${next.text}`,
      };
      return copy;
    }
    return [...list, now !== undefined && next.startedAt === undefined ? { ...next, startedAt: now } : next];
  }
  if (last && last.kind === "text") {
    const copy = list.slice();
    copy[copy.length - 1] = { kind: "text", text: `${last.text}${next.text}` };
    return copy;
  }
  return [...closeTrailingThought(list, now), next];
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
    // Routing must only match the exact identifier advertised by agy.
    if (cleanTranscriptText(item.name, { scope: "all" }) !== item.name) continue;
    let input: AvailableCommand["input"] = null;
    if (isRecord(item.input) && typeof item.input.hint === "string") {
      input = { hint: cleanTranscriptText(item.input.hint, { scope: "prose" }) };
    }
    commands.push({
      name: item.name,
      description: cleanTranscriptText(item.description, { scope: "prose" }),
      ...(item.input !== undefined ? { input } : {}),
    });
  }
  return commands;
}

interface ReplayImageMeta {
  imageCount: number;
  endsWithImage: boolean;
}

const replayImageState = new WeakMap<TranscriptEntry, ReplayImageMeta>();

const userMessageChunk: SessionUpdateHandler = (rawSession, u, ctx) => {
  if (!isRecord(u.content)) {
    return null;
  }
  let chunkText: string | null = null;
  let isImage = false;
  if (u.content.type === "image") {
    isImage = true;
  } else if (typeof u.content.text === "string" && (u.content.type === undefined || u.content.type === "text")) {
    chunkText = u.content.text;
  }
  if (!isImage && chunkText === null) {
    return null;
  }
  if (!isImage && chunkText!.length === 0 && rawSession.activeTurn?.role !== "assistant") {
    return null;
  }
  // A new user turn closes the previous assistant turn (replay): freeze its checklist.
  const session = rawSession.activeTurn?.role === "assistant" ? freezeTaskSteps(rawSession) : rawSession;
  const prepared = prepareActiveTurn(session, "user", ctx);
  const { entries } = prepared;
  const held = heldFor(prepared.session, prepared.turn.id);
  let turn = prepared.turn;
  let appended = "";
  let tail = "";
  if (isImage) {
    // An image ends any unfinished sequence before it.
    if (held) turn = takeHeldTail(turn, held.kind, held.tail);
  } else {
    const [complete, rest] = splitUnfinishedEscape((held?.tail ?? "") + chunkText!);
    tail = rest;
    appended = stripTerminalControls(complete, { keepLayout: true });
  }
  const heldEscape = holdTail(turn.id, "user", tail);
  const meta = replayImageState.get(turn);
  let nextMeta: ReplayImageMeta | undefined = meta;
  if (isImage) {
    // Replayed image blocks have no text; show the same chip the user saw.
    const nextCount = (meta?.imageCount ?? 0) + 1;
    const chip = `[Image #${nextCount}]`;
    appended = turn.text.length > 0 && !/\s$/.test(turn.text) ? ` ${chip}` : chip;
    nextMeta = { imageCount: nextCount, endsWithImage: true };
  } else if (appended.length > 0) {
    if (meta?.endsWithImage && !/^\s/.test(appended)) {
      appended = ` ${appended}`;
    }
    if (meta?.endsWithImage) {
      nextMeta = { imageCount: meta.imageCount, endsWithImage: false };
    }
  }
  // A chunk that changes nothing, not even a held tail, is not an update.
  if (appended.length === 0 && turn === prepared.turn && !held && !heldEscape) {
    return turn === session.activeTurn && session.entries === entries
      ? null
      : { ...prepared.session, entries, activeTurn: turn };
  }
  const nextTurn: TranscriptEntry = appended.length > 0 ? { ...turn, text: `${turn.text}${appended}` } : turn;
  if (nextMeta) {
    replayImageState.set(nextTurn, nextMeta);
  }
  return withHeldEscape({ ...prepared.session, entries, activeTurn: nextTurn }, heldEscape);
};

/**
 * An escape sequence can arrive split across two chunks. Only a genuinely
 * unfinished trailing sequence is held back (on the session, tagged with the turn id,
 * so other updates in between keep it) and joined to the next chunk before stripping, so
 * no fragment of a sequence leaks into the transcript. The turn's end releases it.
 */
type HeldKind = HeldEscape["kind"];
// A held string body can wait across many chunks, up to this many characters.
const MAX_HELD_ESCAPE_CHARS = 512;
// An unfinished CSI, OSC or DCS/SOS/PM/APC (7- or 8-bit introducer, the same body rules as
// `stripTerminalControls`), or a bare ESC with intermediates. A string keeps a trailing ESC,
// which may be the first byte of its 7-bit ST.
const UNFINISHED_ESCAPE_RE =
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*$|(?:\u001b\]|\u009d)[0-9]*(?:;[^\u0007\u001b\u009c\n]*)?\u001b?$|(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[^\u001b\u0090\u0098\u009c\u009e\u009f\n]*\u001b?$|\u001b[\x20-\x2f]*$/;
// Released at the turn's end, an unfinished CSI or ESC sequence is dropped whole; the
// stripper consumes a CSI only with its final byte, so it would leave the parameters.
const UNFINISHED_CSI_OR_ESC_RE = /^(?:(?:\u001b\[|\u009b)[0-?]*[ -/]*|\u001b[\x20-\x2f]*)$/;

function heldFor(session: SessionState, turnId: string): HeldEscape | undefined {
  return session.heldEscape?.turnId === turnId ? session.heldEscape : undefined;
}

function holdTail(turnId: string, kind: HeldKind, tail: string): HeldEscape | undefined {
  return tail.length > 0 ? { turnId, kind, tail } : undefined;
}

/** `session` with its held tail replaced by `held`, or without one. */
export function withHeldEscape(session: SessionState, held: HeldEscape | undefined): SessionState {
  if (held) return { ...session, heldEscape: held };
  if (!session.heldEscape) return session;
  const { heldEscape: _dropped, ...rest } = session;
  return rest;
}

function splitUnfinishedEscape(text: string): [complete: string, tail: string] {
  const match = UNFINISHED_ESCAPE_RE.exec(text);
  if (!match || match[0].length > MAX_HELD_ESCAPE_CHARS) return [text, ""];
  return [text.slice(0, match.index), match[0]];
}

function appendChunk(turn: TranscriptEntry, kind: "text" | "thought", chunk: string, ts?: number): TranscriptEntry {
  return kind === "thought"
    ? { ...turn, blocks: appendTurnBlock(turn.blocks, { kind: "thought", text: chunk }, ts) }
    : {
        ...turn,
        text: `${turn.text}${chunk}`,
        blocks: appendTurnBlock(turn.blocks, { kind: "text", text: chunk }, ts),
      };
}

function takeHeldTail(turn: TranscriptEntry, kind: HeldKind, tail: string): TranscriptEntry {
  if (UNFINISHED_CSI_OR_ESC_RE.test(tail)) return turn;
  // User text is revealed when drawn so recall keeps the original.
  const chunk =
    kind === "user"
      ? stripTerminalControls(tail, { keepLayout: true })
      : cleanTranscriptText(tail, { keepLayout: true, scope: "prose" });
  if (chunk.length === 0) return turn;
  if (kind !== "user") return appendChunk(turn, kind, chunk);
  // User text has no blocks; keep the replayed image count on the replacement turn.
  const next = { ...turn, text: `${turn.text}${chunk}` };
  const meta = replayImageState.get(turn);
  if (meta) replayImageState.set(next, { imageCount: meta.imageCount, endsWithImage: false });
  return next;
}

/** Ends the active turn's held escape tail, stripping it into the turn's text, and clears it. */
export function releaseHeldEscape(session: SessionState): SessionState {
  const held = session.heldEscape;
  if (!held) return session;
  const cleared = withHeldEscape(session, undefined);
  const turn = session.activeTurn;
  if (!turn || held.turnId !== turn.id) return cleared;
  const released = takeHeldTail(turn, held.kind, held.tail);
  return released === turn ? cleared : { ...cleared, activeTurn: released };
}

function safeSteps(steps: TaskStep[] | null): TaskStep[] | null {
  return (
    steps?.map((step) => ({
      ...step,
      title: cleanTranscriptText(step.title, { scope: "prose" }),
      ...(step.description !== undefined
        ? { description: cleanTranscriptText(step.description, { keepLayout: true, scope: "prose" }) }
        : {}),
    })) ?? null
  );
}

function safeToolCall(record: ToolCallRecord, existing?: ToolCallRecord): ToolCallRecord {
  // Diffs carried over from the previous record were cleaned when they arrived.
  if (!record.diffs || record.diffs === existing?.diffs) return record;
  const clean = (text: string) => cleanTranscriptText(text, { keepLayout: true });
  return {
    ...record,
    diffs: record.diffs.map((diff) => ({
      ...diff,
      oldText: diff.oldText === null ? null : clean(diff.oldText),
      newText: clean(diff.newText),
      ...(diff.precomputed
        ? {
            precomputed: {
              ...diff.precomputed,
              ops: diff.precomputed.ops.map((op) => ({ ...op, line: clean(op.line) })),
            },
          }
        : {}),
    })),
  };
}

function agentChunk(kind: "text" | "thought"): SessionUpdateHandler {
  return (session, u, ctx) => {
    if (!isRecord(u.content) || typeof u.content.text !== "string") {
      return null;
    }
    if (u.content.type !== undefined && u.content.type !== "text") {
      return null;
    }
    if (u.content.text.length === 0) {
      return null;
    }
    const prepared = prepareActiveTurn(session, "assistant", ctx);
    const { entries } = prepared;
    const held = heldFor(prepared.session, prepared.turn.id);
    // A tail held for the other block kind ends with that block.
    const turn = held && held.kind !== kind ? takeHeldTail(prepared.turn, held.kind, held.tail) : prepared.turn;
    const [complete, tail] = splitUnfinishedEscape(held?.kind === kind ? held.tail + u.content.text : u.content.text);
    const heldEscape = holdTail(prepared.turn.id, kind, tail);
    const chunk = cleanTranscriptText(complete, { keepLayout: true, scope: "prose" });
    // A chunk that changes nothing, not even a held tail, is not an update.
    if (chunk.length === 0 && turn === prepared.turn && !held && !heldEscape) {
      return null;
    }
    const nextTurn = chunk.length > 0 ? appendChunk(turn, kind, chunk, ctx.now?.()) : turn;
    const status: SessionStatus =
      session.status === "waiting_approval"
        ? "waiting_approval"
        : session.activeTurn === prepared.turn && session.status === "working"
          ? "working"
          : "thinking";
    return withHeldEscape({ ...prepared.session, status, entries, activeTurn: nextTurn }, heldEscape);
  };
}

const toolCall: SessionUpdateHandler = (session, u, ctx) => {
  if (typeof u.toolCallId !== "string" || u.toolCallId.length === 0) {
    return null;
  }
  const toolCallId = u.toolCallId;
  if (
    u.sessionUpdate === "tool_call_update" &&
    !ctx.isReplaying &&
    !session.activeTurn?.toolCalls.some((tc) => tc.toolCallId === toolCallId)
  ) {
    // A native child can outlive its parent. Keep its updates on the original
    // entry even when a follow-up prompt already owns the active turn.
    const updatedEntries = updateLatestEntry(
      session.entries,
      (entry) =>
        !entry.local &&
        entry.toolCalls.some(
          (tc) =>
            tc.toolCallId === toolCallId &&
            (!session.activeTurn || (tc.name === "invoke_subagent" && isUnfinishedToolCall(tc) && !tc.interrupted)),
        ),
      (entry) => ({
        ...entry,
        toolCalls: entry.toolCalls.map((tc) =>
          tc.toolCallId === toolCallId ? safeToolCall(parseToolCall(u, tc), tc) : tc,
        ),
      }),
    );
    if (updatedEntries !== session.entries) return { ...session, entries: updatedEntries };
    if (!session.activeTurn) return null;
  }

  const { session: base, entries, turn } = prepareActiveTurn(session, "assistant", ctx);
  const existingIndex = turn.toolCalls.findIndex((tc) => tc.toolCallId === toolCallId);
  const existing = existingIndex >= 0 ? turn.toolCalls[existingIndex] : undefined;
  const updatedRecord = safeToolCall(parseToolCall(u, existing), existing);
  const toolCalls =
    existingIndex >= 0
      ? turn.toolCalls.map((tc, i) => (i === existingIndex ? updatedRecord : tc))
      : [...turn.toolCalls, updatedRecord];
  const status: SessionStatus =
    session.status === "waiting_approval" ? "waiting_approval" : deriveInFlightStatus(toolCalls);
  const steps =
    existing === undefined || existing.name !== updatedRecord.name || u.args !== undefined || u.rawInput !== undefined
      ? safeSteps(extractSteps(updatedRecord, u))
      : null;
  const taskSteps = steps === null ? session.taskSteps : steps.length > 0 ? steps : null;
  return {
    ...base,
    status,
    entries,
    taskSteps,
    activeTurn: {
      ...turn,
      toolCalls,
      blocks:
        existingIndex >= 0 ? turn.blocks : appendTurnBlock(turn.blocks, { kind: "tool_call", toolCallId }, ctx.now?.()),
    },
  };
};

const planUpdate: SessionUpdateHandler = (session, u, ctx) => {
  const steps = safeSteps(stepsFromPlanEntries(u.entries));
  if (steps === null) {
    return null;
  }
  const { session: base, entries, turn } = prepareActiveTurn(session, "assistant", ctx);
  return {
    ...base,
    entries,
    activeTurn: turn,
    taskSteps: steps.length > 0 ? steps : null,
  };
};

function sameOptionItems<T extends { name: string; description?: string | null }>(
  a: readonly T[],
  b: readonly T[],
  key: keyof T,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const itemA = a[i]!;
    const itemB = b[i]!;
    if (
      itemA[key] !== itemB[key] ||
      itemA.name !== itemB.name ||
      (itemA.description ?? null) !== (itemB.description ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function configFieldEqual(session: SessionState, patch: Partial<SessionMetadata>, key: keyof SessionMetadata): boolean {
  if (key === "availableModels" && Array.isArray(patch.availableModels)) {
    return sameOptionItems(session.availableModels, patch.availableModels, "modelId");
  }
  if (key === "availableModes" && Array.isArray(patch.availableModes)) {
    return sameOptionItems(session.availableModes, patch.availableModes, "id");
  }
  if (key === "availableThoughtLevels" && Array.isArray(patch.availableThoughtLevels)) {
    return sameOptionItems(session.availableThoughtLevels, patch.availableThoughtLevels, "value");
  }
  return patch[key] === session[key];
}

export const SESSION_UPDATE_HANDLERS: Readonly<Record<string, SessionUpdateHandler>> = {
  user_message_chunk: userMessageChunk,
  agent_message_chunk: agentChunk("text"),
  agent_thought_chunk: agentChunk("thought"),
  tool_call: toolCall,
  tool_call_update: toolCall,
  plan: planUpdate,
  available_commands_update: (session, u) => {
    const commands = normalizeAvailableCommands(u.availableCommands);
    if (!commands) return null;
    if (commands.length === 0 && session.availableCommands.length === 0) return null;
    return { ...session, availableCommands: commands };
  },
  usage_update: (session, u) => {
    if (!isFiniteNonNegative(u.used) || !isFiniteNonNegative(u.size) || u.size <= 0) {
      return null;
    }
    if (session.contextUsage?.used === u.used && session.contextUsage?.size === u.size) {
      return null;
    }
    return { ...session, contextUsage: { used: u.used, size: u.size } };
  },
  current_mode_update: (session, u) => {
    const modeId = parseModeUpdate(u);
    return modeId !== undefined && modeId !== session.modeId ? { ...session, modeId } : null;
  },
  config_option_update: (session, u) => {
    const patch = parseConfigUpdate(u);
    const keys = Object.keys(patch) as Array<keyof SessionMetadata>;
    if (keys.length === 0 || keys.every((k) => configFieldEqual(session, patch, k))) {
      return null;
    }
    return { ...session, ...patch };
  },
  session_info_update: (session, u) => {
    if (typeof u.title === "string") {
      const title = cleanTranscriptText(u.title, { scope: "prose" });
      return title === session.title ? null : { ...session, title };
    }
    return u.title === null && session.title !== undefined ? { ...session, title: undefined } : null;
  },
};

export function unwrapSessionUpdate(raw: unknown): Record<string, unknown> | null {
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

/** Add one completed turn's ACP-reported usage to the session totals. */
export function addTurnUsage(prev: SessionUsageTotals | undefined, usage: TurnUsage): SessionUsageTotals {
  const base: SessionUsageTotals = prev ?? {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
  };
  return {
    turns: base.turns + 1,
    inputTokens: base.inputTokens + (usage.inputTokens ?? 0),
    outputTokens: base.outputTokens + (usage.outputTokens ?? 0),
    cachedReadTokens: base.cachedReadTokens + (usage.cachedReadTokens ?? 0),
    cachedWriteTokens: base.cachedWriteTokens + (usage.cachedWriteTokens ?? 0),
    thoughtTokens: base.thoughtTokens + (usage.thoughtTokens ?? 0),
    totalTokens: base.totalTokens + resolveTurnTokens(usage),
  };
}
