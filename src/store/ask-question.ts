import type { AskQuestionItem, SessionState, ToolCallRecord } from "../types/acp.js";
import { isRecord } from "../util/guards.js";

export function extractQuestions(payload: Record<string, unknown>): AskQuestionItem[] | undefined {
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

export function isAskQuestionToolCall(tc: ToolCallRecord): boolean {
  return tc.name === "ask_question" || (tc.name === "" && tc.title === "ask_question");
}

function findLastAskQuestion(toolCalls: readonly ToolCallRecord[]): ToolCallRecord | undefined {
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = toolCalls[i];
    if (tc && isAskQuestionToolCall(tc)) {
      return tc;
    }
  }
  return undefined;
}

function asPendingWithQuestions(tc: ToolCallRecord | undefined): ToolCallRecord | undefined {
  return tc && tc.status === "pending" && tc.questions && tc.questions.length > 0 ? tc : undefined;
}

export function findLastPendingAskQuestion(
  toolCalls: ToolCallRecord[],
): ToolCallRecord | undefined {
  return asPendingWithQuestions(findLastAskQuestion(toolCalls));
}

/** Questions of the latest pending `ask_question` in a session waiting for input. */
export function findPendingAskQuestions(
  session: SessionState | null,
): AskQuestionItem[] | null {
  if (!session || session.status !== "waiting_input") {
    return null;
  }

  for (let i = session.entries.length - 1; i >= 0; i -= 1) {
    const entry = session.entries[i];
    if (!entry) {
      continue;
    }
    const latest = findLastAskQuestion(entry.toolCalls);
    if (latest) {
      return asPendingWithQuestions(latest)?.questions ?? null;
    }
  }
  return null;
}
