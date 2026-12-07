import type {
  AvailableCommand,
  SessionMetadata,
  SessionState,
  SessionStatus,
  SessionUsageTotals,
  ToolCallRecord,
  ToolCallStatus,
  TranscriptEntry,
  TurnBlock,
  TurnUsage,
} from "../types/acp.js";
import { parseSessionConfig, parseSingleConfigValue } from "../acp/session-config.js";
import { isRecord } from "../util/guards.js";
import { extractQuestions } from "./ask-question.js";

export interface UpdateContext {
  nextEntryId(): string;
}

/** Returns the next session state, or `null` when the update changes nothing. */
export type SessionUpdateHandler = (
  session: SessionState,
  update: Record<string, unknown>,
  ctx: UpdateContext,
) => SessionState | null;

const VALID_TOOL_CALL_STATUSES: ReadonlySet<string> = new Set<ToolCallStatus>([
  "in_progress",
  "pending",
  "completed",
  "failed",
  "answered",
]);

function isToolCallStatus(value: unknown): value is ToolCallStatus {
  return typeof value === "string" && VALID_TOOL_CALL_STATUSES.has(value);
}

export function deriveInFlightStatus(toolCalls: ToolCallRecord[]): "thinking" | "working" {
  const hasActiveTool = toolCalls.some(
    (tc) => tc.status === "in_progress" || tc.status === "pending",
  );
  return hasActiveTool ? "working" : "thinking";
}

export function hasTurnContent(turn: TranscriptEntry): boolean {
  return (
    turn.text.length > 0 ||
    (turn.thought?.length ?? 0) > 0 ||
    turn.toolCalls.length > 0
  );
}

export function flushActiveTurn(
  entries: TranscriptEntry[],
  activeTurn: TranscriptEntry | null,
): TranscriptEntry[] {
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

export function prepareActiveTurn(
  session: SessionState,
  role: "user" | "assistant",
  ctx: UpdateContext,
): { entries: TranscriptEntry[]; turn: TranscriptEntry } {
  if (session.activeTurn && session.activeTurn.role === role) {
    return { entries: session.entries, turn: session.activeTurn };
  }
  return {
    entries: flushActiveTurn(session.entries, session.activeTurn),
    turn: {
      id: ctx.nextEntryId(),
      role,
      text: "",
      toolCalls: [],
    },
  };
}

export function appendTurnBlock(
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

export function mergeToolCallRecord(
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

function applyConfigOptionsUpdate(u: Record<string, unknown>): Partial<SessionMetadata> {
  const patch = parseSessionConfig(u.configOptions);

  if (typeof u.configId === "string" && typeof u.value === "string") {
    Object.assign(patch, parseSingleConfigValue(u.configId, u.value));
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

const userMessageChunk: SessionUpdateHandler = (session, u, ctx) => {
  if (!isRecord(u.content)) {
    return null;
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
    return null;
  }
  const { entries, turn } = prepareActiveTurn(session, "user", ctx);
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
  return {
    ...session,
    entries,
    activeTurn: { ...turn, text: `${turn.text}${appended}` },
  };
};

function agentChunk(kind: "text" | "thought"): SessionUpdateHandler {
  return (session, u, ctx) => {
    if (!isRecord(u.content) || typeof u.content.text !== "string") {
      return null;
    }
    if (u.content.type !== undefined && u.content.type !== "text") {
      return null;
    }
    const chunk = u.content.text;
    const { entries, turn } = prepareActiveTurn(session, "assistant", ctx);
    const nextTurn: TranscriptEntry =
      kind === "thought"
        ? {
            ...turn,
            thought: `${turn.thought ?? ""}${chunk}`,
            blocks: appendTurnBlock(turn.blocks, { kind: "thought", text: chunk }),
          }
        : {
            ...turn,
            text: `${turn.text}${chunk}`,
            blocks: appendTurnBlock(turn.blocks, { kind: "text", text: chunk }),
          };
    const status: SessionStatus =
      session.status === "waiting_approval"
        ? "waiting_approval"
        : deriveInFlightStatus(nextTurn.toolCalls);
    return { ...session, status, entries, activeTurn: nextTurn };
  };
}

const toolCall: SessionUpdateHandler = (session, u, ctx) => {
  if (typeof u.toolCallId !== "string" || u.toolCallId.length === 0) {
    return null;
  }
  const toolCallId = u.toolCallId;
  if (
    u.sessionUpdate === "tool_call_update" &&
    session.activeTurn === null &&
    session.status !== "idle"
  ) {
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
    return updatedEntries === session.entries ? null : { ...session, entries: updatedEntries };
  }

  const { entries, turn } = prepareActiveTurn(session, "assistant", ctx);
  const existingIndex = turn.toolCalls.findIndex((tc) => tc.toolCallId === toolCallId);
  const existing = existingIndex >= 0 ? turn.toolCalls[existingIndex] : undefined;
  const updatedRecord = mergeToolCallRecord(toolCallId, u, existing);
  const toolCalls =
    existingIndex >= 0
      ? turn.toolCalls.map((tc, i) => (i === existingIndex ? updatedRecord : tc))
      : [...turn.toolCalls, updatedRecord];
  const status: SessionStatus =
    session.status === "waiting_approval"
      ? "waiting_approval"
      : deriveInFlightStatus(toolCalls);
  return {
    ...session,
    status,
    entries,
    activeTurn: {
      ...turn,
      toolCalls,
      blocks: appendTurnBlock(turn.blocks, { kind: "tool_call", toolCallId }),
    },
  };
};

export const SESSION_UPDATE_HANDLERS: Readonly<Record<string, SessionUpdateHandler>> = {
  user_message_chunk: userMessageChunk,
  agent_message_chunk: agentChunk("text"),
  agent_thought_chunk: agentChunk("thought"),
  tool_call: toolCall,
  tool_call_update: toolCall,
  available_commands_update: (session, u) => {
    const commands = normalizeAvailableCommands(u.availableCommands);
    return commands ? { ...session, availableCommands: commands } : null;
  },
  usage_update: (session, u) =>
    typeof u.used === "number" && typeof u.size === "number"
      ? { ...session, contextUsage: { used: u.used, size: u.size } }
      : null,
  current_mode_update: (session, u) => {
    const modeId =
      typeof u.currentModeId === "string"
        ? u.currentModeId
        : typeof u.modeId === "string"
          ? u.modeId
          : undefined;
    return modeId !== undefined ? { ...session, modeId } : null;
  },
  config_option_update: (session, u) => {
    const patch = applyConfigOptionsUpdate(u);
    return Object.keys(patch).length > 0 ? { ...session, ...patch } : null;
  },
  session_info_update: (session, u) => {
    if (typeof u.title === "string") {
      return { ...session, title: u.title };
    }
    return u.title === null ? { ...session, title: undefined } : null;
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
export function addTurnUsage(
  prev: SessionUsageTotals | undefined,
  usage: TurnUsage,
): SessionUsageTotals {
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
    totalTokens: base.totalTokens + (usage.totalTokens ?? 0),
  };
}
