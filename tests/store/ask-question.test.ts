import { assistantEntry } from "../helpers/entries.js";
import { describe, expect, it } from "vitest";
import {
  extractQuestions,
  findLastPendingAskQuestion,
  findPendingAskQuestions,
  isAskQuestionToolCall,
} from "../../src/store/ask-question.js";
import { createSessionState } from "../../src/store/session-store.js";
import type { SessionState, ToolCallRecord } from "../../src/types/acp.js";

const questions = [{ question: "Q?", options: ["a", "b"] }];

function tc(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    toolCallId: "t1",
    name: "ask_question",
    title: "ask_question",
    status: "pending",
    questions,
    ...overrides,
  };
}

function sessionWith(
  status: SessionState["status"],
  toolCalls: ToolCallRecord[],
): SessionState {
  return {
    ...createSessionState("s", "/w"),
    status,
    entries: [assistantEntry({ id: "e", role: "assistant", text: "", toolCalls })],
  };
}

describe("ask-question helpers", () => {
  it("isAskQuestionToolCall matches by name or by title when name is empty", () => {
    expect(isAskQuestionToolCall(tc())).toBe(true);
    expect(isAskQuestionToolCall(tc({ name: "" }))).toBe(true);
    expect(isAskQuestionToolCall(tc({ name: "run", title: "ask_question" }))).toBe(false);
  });

  it("extractQuestions validates args/rawInput shapes", () => {
    expect(
      extractQuestions({ rawInput: { questions: [{ ...questions[0], is_multi_select: true }] } }),
    ).toEqual([{ question: "Q?", options: ["a", "b"], is_multi_select: true }]);
    expect(extractQuestions({ args: { questions } })).toEqual(questions);
    expect(extractQuestions({ args: { questions: [{ question: "Q?", options: [1] }] } })).toBeUndefined();
    expect(extractQuestions({})).toBeUndefined();
  });

  it("findLastPendingAskQuestion returns only a pending latest ask", () => {
    expect(findLastPendingAskQuestion([tc()])?.toolCallId).toBe("t1");
    expect(findLastPendingAskQuestion([tc({ status: "answered" })])).toBeUndefined();
    expect(findLastPendingAskQuestion([])).toBeUndefined();
  });

  it("findPendingAskQuestions requires waiting_input and a pending ask", () => {
    expect(findPendingAskQuestions(null)).toBeNull();
    expect(findPendingAskQuestions(sessionWith("idle", [tc()]))).toBeNull();
    expect(findPendingAskQuestions(sessionWith("waiting_input", [tc()]))).toEqual(questions);
    expect(
      findPendingAskQuestions(sessionWith("waiting_input", [tc({ status: "answered" })])),
    ).toBeNull();
    expect(findPendingAskQuestions(sessionWith("waiting_input", []))).toBeNull();
  });
});
