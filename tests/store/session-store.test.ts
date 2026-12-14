import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInMemorySessionMetaStore, createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { extractQuestions, findLastPendingAskQuestion } from "../../src/store/ask-question.js";
import type { CheckoutInfo } from "../../src/acp/git-checkout.js";
import { SessionStore, type TurnCompletedEvent } from "../../src/store/session-store.js";
import { SESSION_UPDATE_HANDLERS } from "../../src/store/session-updates.js";
import {
  FORBIDDEN_CONTROL_RE,
  PROPERTY_RUNS,
  PROPERTY_SEED,
  splitIntoChunksArb,
  terminalTextArb,
} from "../helpers/terminal-text-arb.js";
import { mapStatusToBadge } from "../../src/store/session-transitions.js";
import { FIRST_PROMPT_TITLE_MAX_CHARS, resolveSessionDisplayTitle } from "../../src/store/session-title.js";
import type {
  PendingPermission,
  SessionState,
  ToolCallRecord,
  ToolCallStatus,
  TurnUsage,
} from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";
import { test } from "vitest";

function makeSession(sessionId: string, overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId,
    cwd: `/workspace/${sessionId}`,
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

const META = {
  modelId: "",
  availableModels: [],
  modeId: "",
  availableModes: [],
  thoughtLevel: "",
  availableThoughtLevels: [],
};

const tmpDirs: string[] = [];
function tmpFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-store-"));
  tmpDirs.push(dir);
  return path.join(dir, name);
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const text = (t: string) => ({ type: "text", text: t });
const userChunk = (content: unknown) => ({ sessionUpdate: "user_message_chunk", content });
const agentChunk = (t: string) => ({ sessionUpdate: "agent_message_chunk", content: text(t) });

describe("SessionStore", () => {
  it("isolates background chunk updates from subscribeActive and throttles subscribeBadges by 150ms", () => {
    vi.useFakeTimers();

    const store = new SessionStore();
    const active = makeSession("s-active");
    const background = makeSession("s-bg", { title: "Background job" });

    store.upsertSession(active);
    store.upsertSession(background);
    store.setActiveSession("s-active");

    const activeListener = vi.fn();
    const badgeListener = vi.fn();
    const unsubActive = store.subscribeActive(activeListener);
    const unsubBadges = store.subscribeBadges(badgeListener);

    store.beginTurn("s-bg", "run tests");
    store.applySessionUpdate("s-bg", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking... " },
    });
    store.applySessionUpdate("s-bg", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Chunk 1 " },
    });
    store.applySessionUpdate("s-bg", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Chunk 2" },
    });

    // Active stream listeners must never fire for background session updates.
    expect(activeListener).not.toHaveBeenCalled();
    // Badge notifications must be coalesced behind the 150ms trailing timer.
    expect(badgeListener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(149);
    expect(badgeListener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(badgeListener).toHaveBeenCalledTimes(1);

    const bgState = store.getSession("s-bg");
    expect(bgState?.status).toBe("thinking");
    expect(bgState?.activeTurn?.text).toBe("Chunk 1 Chunk 2");
    expect(bgState?.activeTurn?.blocks.find((b) => b.kind === "thought")).toMatchObject({
      kind: "thought",
      text: "Thinking... ",
    });

    // More chunks that leave the badge unchanged never emit again.
    for (let i = 0; i < 5; i++) store.applySessionUpdate("s-bg", agentChunk("x"));
    vi.advanceTimersByTime(1000);
    expect(badgeListener).toHaveBeenCalledTimes(1);

    // Subsequent background completion triggers another trailing 150ms window.
    store.completeTurn("s-bg", "end_turn", {
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(activeListener).not.toHaveBeenCalled();
    expect(badgeListener).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(150);
    expect(badgeListener).toHaveBeenCalledTimes(2);

    const badges = store.getBadgeSummaries();
    expect(badges).toEqual([
      {
        sessionId: "s-active",
        title: undefined,
        cwd: "/workspace/s-active",
        status: "idle",
        badge: "Idle",
        isActive: true,
      },
      {
        sessionId: "s-bg",
        title: "Background job",
        firstPrompt: "run tests",
        cwd: "/workspace/s-bg",
        status: "done",
        badge: "Idle",
        isActive: false,
      },
    ]);

    // Active session updates notify subscribeActive synchronously.
    store.beginTurn("s-active", "hello");
    expect(activeListener).toHaveBeenCalledTimes(1);
    store.applySessionUpdate("s-active", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hi" },
    });
    expect(activeListener).toHaveBeenCalledTimes(2);

    unsubActive();
    unsubBadges();
  });

  it.each([
    ["thinking", "Working"],
    ["working", "Working"],
    ["waiting_approval", "Needs Approval"],
    ["waiting_input", "Needs Input"],
    ["idle", "Idle"],
    ["done", "Idle"],
    ["interrupted", "Interrupted"],
    ["error", "Error"],
  ] as const)("status %s shows the %s badge", (status, badge) => {
    expect(mapStatusToBadge(status)).toBe(badge);
    const store = new SessionStore();
    store.upsertSession(makeSession("s", { status }));
    expect(store.getBadgeSummaries()[0]).toMatchObject({ status, badge });
  });

  it("handles ask_question lifecycle including restoreAskQuestionChoices and markAskQuestionAnswered", () => {
    const questions = [
      {
        question: "Pick a color",
        options: ["Red", "Blue"],
        is_multi_select: false,
      },
    ];

    // Path 1: dismiss with Esc -> restoreAskQuestionChoices()
    const store1 = new SessionStore();
    store1.upsertSession(makeSession("s1"));
    store1.setActiveSession("s1");
    store1.beginTurn("s1", "help me choose");

    store1.applySessionUpdate("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-1",
      name: "ask_question",
      title: "Ask question",
      args: { questions },
    });
    expect(store1.getActiveSession()?.status).toBe("working");

    store1.applySessionUpdate("s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ask-1",
      status: "pending",
    });
    store1.applySessionUpdate("s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Pick a color:\n- [1] Red\n- [2] Blue" },
    });
    store1.completeTurn("s1", "end_turn");

    const waitingSession = store1.getActiveSession()!;
    expect(waitingSession.status).toBe("waiting_input");
    expect(waitingSession.activeTurn).toBeNull();
    expect(waitingSession.entries).toHaveLength(2);
    expect(waitingSession.entries[1]?.hideNumberedChoices).toBe(true);
    expect(waitingSession.entries[1]?.toolCalls[0]).toMatchObject({
      toolCallId: "tc-ask-1",
      name: "ask_question",
      status: "pending",
      questions,
    });

    store1.restoreAskQuestionChoices("s1");
    const restored = store1.getActiveSession()!;
    expect(restored.status).toBe("idle");
    expect(restored.entries[1]?.hideNumberedChoices).toBe(false);
    expect(restored.entries[1]?.toolCalls[0]?.status).toBe("pending");

    // Path 2: submit answer -> markAskQuestionAnswered() (supports rawInput.questions too)
    const store2 = new SessionStore();
    store2.upsertSession(makeSession("s2"));
    store2.setActiveSession("s2");
    store2.beginTurn("s2", "choose");
    store2.applySessionUpdate("s2", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-2",
      name: "ask_question",
      title: "Ask question",
      status: "pending",
      rawInput: { questions },
    });
    store2.completeTurn("s2", "end_turn");
    expect(store2.getActiveSession()?.status).toBe("waiting_input");

    store2.markAskQuestionAnswered("s2");
    const answered = store2.getActiveSession()!;
    expect(answered.status).not.toBe("waiting_input");
    expect(answered.status).toBe("idle");
    expect(answered.entries[1]?.toolCalls[0]?.status).toBe("answered");
    expect(answered.entries[1]?.hideNumberedChoices).toBe(true);

    // Path 3: an ask with no valid questions ends the turn normally.
    const store3 = new SessionStore();
    store3.upsertSession(makeSession("s3"));
    store3.beginTurn("s3", "hi");
    store3.applySessionUpdate("s3", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-bad",
      name: "ask_question",
      title: "Ask question",
      status: "pending",
      args: { questions: [] },
    });
    store3.completeTurn("s3", "end_turn");
    expect(store3.getSession("s3")?.status).toBe("done");
    expect(store3.getSession("s3")?.entries[1]?.hideNumberedChoices).toBeUndefined();
  });

  it("transitions in-flight sessions to interrupted on markAllInFlightInterrupted while leaving idle untouched", () => {
    const store = new SessionStore();
    const perm: PendingPermission = {
      sessionId: "s-approval",
      toolCallId: "tc-perm",
      title: "Run rm",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    };

    store.upsertSession(makeSession("s-thinking", { status: "thinking" }));
    store.upsertSession(
      makeSession("s-working", {
        status: "working",
        activeTurn: assistantEntry({
          id: "turn-w",
          role: "assistant",
          text: "partial output",
          toolCalls: [],
        }),
      }),
    );
    store.upsertSession(makeSession("s-approval", { status: "idle" }));
    store.setPendingPermission("s-approval", perm);
    store.upsertSession(makeSession("s-idle", { status: "idle" }));
    store.upsertSession(makeSession("s-waiting-input", { status: "waiting_input" }));
    store.setActiveSession("s-idle");

    const activeListener = vi.fn();
    store.subscribeActive(activeListener);

    const idleBefore = store.getSession("s-idle");
    const interrupted = store.markAllInFlightInterrupted("agy acp exited unexpectedly");

    expect(interrupted).toEqual(["s-thinking", "s-working", "s-approval"]);
    // Active session was idle, so subscribeActive must not fire.
    expect(activeListener).not.toHaveBeenCalled();

    expect(store.getSession("s-thinking")?.status).toBe("interrupted");
    expect(store.getSession("s-thinking")?.entries.at(-1)).toMatchObject({
      role: "system",
      text: "agy acp exited unexpectedly",
    });

    const workingAfter = store.getSession("s-working")!;
    expect(workingAfter.status).toBe("interrupted");
    expect(workingAfter.activeTurn).toBeNull();
    expect(workingAfter.entries.map((e) => e.text)).toEqual(["partial output", "agy acp exited unexpectedly"]);

    const approvalAfter = store.getSession("s-approval")!;
    expect(approvalAfter.status).toBe("interrupted");
    expect(approvalAfter.pendingPermission).toBeNull();

    expect(store.getSession("s-idle")).toBe(idleBefore);
    expect(store.getSession("s-waiting-input")?.status).toBe("waiting_input");
  });

  it("applies commands, usage, mode, config options, permissions, and errors accurately", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1"));
    store.setActiveSession("s1");

    store.applySessionUpdate("s1", {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "goal", description: "Run goal", input: { hint: "task" } },
        { name: "plain", description: "No input" },
        { name: "odd-input", description: "Bad input", input: { hint: 5 } },
        { name: "no-description" },
        { description: "no name" },
        "not-a-command",
      ],
    });
    store.applySessionUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 14200,
      size: 1048576,
    });
    store.applySessionUpdate("s1", {
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    });
    store.applySessionUpdate("s1", {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          category: "model",
          name: "Model",
          type: "select",
          currentValue: "gemini-2.5-flash",
          options: [
            { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
          ],
        },
        {
          id: "thought_level",
          category: "model_config",
          name: "Thought Level",
          type: "select",
          currentValue: "high",
          options: [
            {
              group: "levels",
              name: "Levels",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
        },
      ],
    });
    store.applySessionUpdate("s1", {
      sessionUpdate: "session_info_update",
      title: "Refactor store",
    });

    const s1 = store.getActiveSession()!;
    // Metadata updates should not push an idle session into thinking.
    expect(s1.status).toBe("idle");
    expect(s1.availableCommands).toEqual([
      { name: "goal", description: "Run goal", input: { hint: "task" } },
      { name: "plain", description: "No input" },
      { name: "odd-input", description: "Bad input", input: null },
    ]);
    expect(s1.contextUsage).toEqual({ used: 14200, size: 1048576 });
    expect(s1.modeId).toBe("plan");
    expect(s1.modelId).toBe("gemini-2.5-flash");
    expect(s1.thoughtLevel).toBe("high");
    expect(s1.availableThoughtLevels).toEqual([
      { value: "low", name: "Low", description: null },
      { value: "high", name: "High", description: null },
    ]);
    expect(s1.title).toBe("Refactor store");

    // Tool call + permission + completion with usage
    store.beginTurn("s1", "edit file");
    store.applySessionUpdate("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      name: "write_file",
      title: "Write file",
      status: "in_progress",
      rawInput: { path: "foo.ts" },
    });
    expect(store.getActiveSession()?.status).toBe("working");

    const req: PendingPermission = {
      sessionId: "s1",
      toolCallId: "tc-1",
      title: "Write foo.ts",
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
    };
    store.setPendingPermission("s1", req);
    expect(store.getActiveSession()?.status).toBe("waiting_approval");

    store.setPendingPermission("s1", null);
    expect(store.getActiveSession()?.status).toBe("working");

    store.applySessionUpdate("s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput: { ok: true },
    });
    expect(store.getActiveSession()?.status).toBe("thinking");

    const usage: TurnUsage = {
      inputTokens: 1200,
      outputTokens: 340,
      totalTokens: 1540,
    };
    store.completeTurn("s1", "end_turn", usage);
    expect(store.getActiveSession()?.status).toBe("done");
    expect(store.getActiveSession()?.turnUsage).toEqual(usage);

    store.setSessionError("s1", "session/load failed");
    expect(store.getActiveSession()?.status).toBe("error");
    expect(store.getActiveSession()?.errorMessage).toBe("session/load failed");
  });

  it("removeSession falls back to the first remaining session and ignores unknown ids", () => {
    const store = new SessionStore();
    expect(store.getActiveSession()).toBeNull();
    expect(store.listSessions()).toEqual([]);
    expect(store.getBadgeSummaries()).toEqual([]);

    store.upsertSession(makeSession("s1"));
    store.upsertSession(makeSession("s2"));
    store.setActiveSession("s1");
    const badges = store.getBadgeSummaries();
    expect(store.getBadgeSummaries()).toBe(badges);

    store.removeSession("missing");
    expect(store.listSessions()).toHaveLength(2);
    expect(store.getBadgeSummaries()).toBe(badges);

    store.removeSession("s1");
    expect(store.getActiveSession()?.sessionId).toBe("s2");
    expect(store.listSessions()).toHaveLength(1);

    store.removeSession("s2");
    expect(store.getActiveSession()).toBeNull();
    expect(store.listSessions()).toEqual([]);
  });

  it("replays load-after-external-turn.json and multi-chunk turns cleanly on session/load", () => {
    const fixture = JSON.parse(
      fs.readFileSync(new URL("../fixtures/acp/load-after-external-turn.json", import.meta.url), "utf8"),
    ) as { updates: Array<{ params: { update: unknown } }> };
    const store = new SessionStore();
    // A load starts with an empty modelId, so updates replay history.
    store.upsertSession(makeSession("s-resume", { modelId: "" }));
    store.setActiveSession("s-resume");
    for (const frame of fixture.updates) store.applySessionUpdate("s-resume", frame.params.update);

    // Turn 3: user chunks join; a tool_call_update starts the replayed assistant turn.
    store.applySessionUpdate("s-resume", userChunk(text("Check ")));
    store.applySessionUpdate("s-resume", userChunk(text("status")));
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-replay-1",
      name: "read_file",
      title: "Read file",
      status: "completed",
    });
    store.applySessionUpdate("s-resume", agentChunk("All "));
    store.applySessionUpdate("s-resume", agentChunk("green."));
    expect(store.getSession("s-resume")!.activeTurn).toMatchObject({
      role: "assistant",
      text: "All green.",
      toolCalls: [expect.objectContaining({ toolCallId: "tc-replay-1", name: "read_file", status: "completed" })],
    });

    store.finishLoad("s-resume", { ...META, modelId: "m" }, { replayed: false });
    const replayed = store.getSession("s-resume")!;
    expect(replayed.entries.map((e) => [e.role, e.text])).toEqual([
      ["user", "Reply with exactly: ALPHA"],
      ["assistant", "ALPHA"],
      ["user", "Reply with exactly: BRAVO"],
      ["assistant", "BRAVO"],
      ["user", "Check status"],
      ["assistant", "All green."],
    ]);
    expect(replayed.activeTurn).toBeNull();
    expect(replayed.status).toBe("idle");
    // A replay whose first update is a tool_call_update opens the replayed turn for it.
    store.upsertSession(makeSession("s-replay-tc", { modelId: "" }));
    store.applySessionUpdate("s-replay-tc", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-rep",
      name: "read_file",
      title: "Read",
      status: "completed",
    });
    expect(store.getSession("s-replay-tc")?.activeTurn?.toolCalls).toHaveLength(1);
    store.finishLoad("s-replay-tc", META, { replayed: false });
    expect(store.getSession("s-replay-tc")?.entries[0]?.toolCalls[0]?.toolCallId).toBe("tc-rep");
  });

  it.each([
    {
      row: "after completeTurn: a known call updates in place",
      endState: "done",
      update: { toolCallId: "tc-1", status: "completed", rawOutput: { exitCode: 0 } },
      recorded: { toolCallId: "tc-1", status: "completed", rawOutput: { exitCode: 0 } },
    },
    {
      row: "after completeTurn: an unknown call is dropped",
      endState: "done",
      update: { toolCallId: "tc-other", status: "completed" },
      recorded: null,
    },
    {
      row: "after an answered ask: a known call updates in place",
      endState: "idle",
      update: { toolCallId: "tc-1", rawOutput: { choice: "A" } },
      recorded: { toolCallId: "tc-1", status: "answered", rawOutput: { choice: "A" } },
    },
    {
      row: "after an answered ask: an unknown call is dropped",
      endState: "idle",
      update: { toolCallId: "tc-other", status: "completed", rawOutput: { ok: true } },
      recorded: null,
    },
  ])(
    "a late tool_call_update never reopens the turn or changes the final status ($row)",
    ({ endState, update, recorded }) => {
      const store = new SessionStore();
      store.upsertSession(makeSession("s"));
      store.beginTurn("s", "run");
      store.applySessionUpdate("s", {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        ...(endState === "idle"
          ? {
              name: "ask_question",
              title: "Ask",
              status: "pending",
              args: { questions: [{ question: "Pick", options: ["A", "B"] }] },
            }
          : { name: "bash", title: "Run check", status: "in_progress" }),
      });
      store.completeTurn("s", "end_turn");
      if (endState === "idle") store.markAskQuestionAnswered("s");
      expect(store.getSession("s")?.status).toBe(endState);

      store.applySessionUpdate("s", { sessionUpdate: "tool_call_update", ...update });
      const after = store.getSession("s")!;
      expect(after.status).toBe(endState);
      expect(after.activeTurn).toBeNull();
      const calls = after.entries.flatMap((e) => e.toolCalls);
      expect(calls.find((c) => c.toolCallId === update.toolCallId) ?? null).toEqual(
        recorded === null ? null : expect.objectContaining(recorded),
      );
    },
  );

  it.each([
    {
      row: "interrupted invoke_subagent completing during turn 2",
      toolCall: { toolCallId: "sub-1", name: "invoke_subagent", title: "Subagent", status: "in_progress" },
      stopReason: "cancelled",
      lateUpdates: [{ toolCallId: "sub-1", status: "completed", rawOutput: { done: true } }],
      expectedStatus: "completed",
      expectedRawOutput: { done: true },
    },
    {
      row: "completed invoke_subagent receiving a trailing update during turn 2",
      toolCall: { toolCallId: "sub-2", name: "invoke_subagent", title: "Subagent", status: "in_progress" },
      stopReason: "end_turn",
      lateUpdates: [
        { toolCallId: "sub-2", status: "completed" },
        { toolCallId: "sub-2", status: "completed", rawOutput: { summary: "ok" } },
      ],
      expectedStatus: "completed",
      expectedRawOutput: { summary: "ok" },
    },
    {
      row: "run_workflow completing during turn 2",
      toolCall: { toolCallId: "wf-1", name: "run_workflow", title: "Workflow", status: "in_progress" },
      stopReason: "end_turn",
      lateUpdates: [{ toolCallId: "wf-1", status: "completed", rawOutput: { ok: 1 } }],
      expectedStatus: "completed",
      expectedRawOutput: { ok: 1 },
    },
  ])(
    "late subagent tool_call_update during a follow-up turn updates turn 1 without duplicating on turn 2 ($row)",
    ({ toolCall, stopReason, lateUpdates, expectedStatus, expectedRawOutput }) => {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession("s"));
      store.beginTurn("s", "first");
      store.applySessionUpdate("s", { sessionUpdate: "tool_call", ...toolCall });
      store.completeTurn("s", stopReason);

      store.beginTurn("s", "follow-up");
      for (const update of lateUpdates) {
        store.applySessionUpdate("s", { sessionUpdate: "tool_call_update", ...update });
      }

      const session = store.getSession("s")!;
      expect(session.activeTurn?.toolCalls ?? []).toEqual([]);
      const turn1Call = session.entries.flatMap((e) => e.toolCalls).find((c) => c.toolCallId === toolCall.toolCallId);
      expect(turn1Call).toMatchObject({ status: expectedStatus, rawOutput: expectedRawOutput });
    },
  );

  it("dispose cancels pending subscribeActivity timers and clears activity listeners", () => {
    vi.useFakeTimers();
    try {
      const store = new SessionStore({ badgeThrottleMs: 50 });
      store.upsertSession(makeSession("s1"));
      const onActivity = vi.fn();
      store.subscribeActivity(onActivity);

      store.applySessionUpdate("s1", agentChunk("hello"));
      store.dispose();
      vi.advanceTimersByTime(200);
      expect(onActivity).not.toHaveBeenCalled();

      // Post-dispose updates must not schedule any new timer either.
      store.applySessionUpdate("s1", agentChunk("after"));
      vi.advanceTimersByTime(200);
      expect(onActivity).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("populates firstPrompt on BadgeSummary from the first user prompt and updates cache when added", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("0b720136-543b-4c7d-9b3e-1234567890ab"));

    expect(store.getBadgeSummaries()).toEqual([
      {
        sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
        title: undefined,
        cwd: "/workspace/0b720136-543b-4c7d-9b3e-1234567890ab",
        status: "idle",
        badge: "Idle",
        isActive: false,
      },
    ]);

    store.beginTurn("0b720136-543b-4c7d-9b3e-1234567890ab", "Fix header title");
    expect(store.getBadgeSummaries()[0]).toMatchObject({
      sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
      firstPrompt: "Fix header title",
    });
  });

  it("stores and persists local session title overrides, notifies listeners, and updates badges (#33)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-store-meta-"));
    const metaPath = path.join(tmpDir, "sessions.json");
    try {
      const metaStore = createLocalSessionMetaStore(metaPath);
      const store = new SessionStore({ localMetaStore: metaStore });
      store.upsertSession(makeSession("s-1", { title: "Original" }));
      store.upsertSession(makeSession("s-2", { title: "Background" }));
      store.setActiveSession("s-1");

      const activeListener = vi.fn();
      const localMetaListener = vi.fn();
      store.subscribeActive(activeListener);
      store.subscribeLocalMeta(localMetaListener);

      const metaBefore = store.getAllLocalMeta();
      expect(store.getAllLocalMeta()).toBe(metaBefore);

      store.setSessionLocalTitle("s-1", "  My Custom Title  ");
      expect(localMetaListener).toHaveBeenCalledTimes(1);
      expect(activeListener).toHaveBeenCalledTimes(1);
      expect(store.getSessionLocalMeta("s-1")).toMatchObject({
        title: "My Custom Title",
      });
      expect(store.getAllLocalMeta()).not.toBe(metaBefore);
      expect(store.getBadgeSummaries()[0]).toMatchObject({
        sessionId: "s-1",
        overrideTitle: "My Custom Title",
      });

      // Blank titles and colors are ignored without a notification.
      store.setSessionLocalTitle("s-1", "   ");
      store.setSessionLocalColor("s-1", "  ");
      expect(localMetaListener).toHaveBeenCalledTimes(1);
      expect(store.getSessionLocalMeta("s-1")?.title).toBe("My Custom Title");
      expect(store.getSessionLocalMeta("s-1")?.color).toBeUndefined();

      // Background local title update notifies localMetaListener without firing activeListener.
      store.setSessionLocalTitle("s-2", "BG Renamed");
      expect(localMetaListener).toHaveBeenCalledTimes(2);
      expect(activeListener).toHaveBeenCalledTimes(1);

      // Fresh store backed by the same sessions.json sees persisted titles immediately.
      const reloadedStore = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      expect(reloadedStore.getSessionLocalMeta("s-1")).toMatchObject({
        title: "My Custom Title",
      });
      expect(reloadedStore.getSessionLocalMeta("s-2")).toMatchObject({
        title: "BG Renamed",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      row: "text then images, image alone",
      chunks: [text("look"), "img", "img", "|", "img"],
      users: ["look [Image #1] [Image #2]", "[Image #1]"],
    },
    { row: "text after an image", chunks: ["img", text("explain this")], users: ["[Image #1] explain this"] },
    { row: "empty text after an image", chunks: ["img", text("")], users: ["[Image #1]"] },
  ])("replayed image blocks become [Image #N] chips: $row", ({ chunks, users }) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-img"));
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    for (const chunk of [...chunks, "|"]) {
      store.applySessionUpdate("s-img", chunk === "|" ? agentChunk("ok") : userChunk(chunk === "img" ? image : chunk));
    }
    const entries = store.getSession("s-img")!.entries.filter((e) => e.role === "user");
    expect(entries.map((e) => e.text)).toEqual(users);
  });

  const levels = [
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
  ];
  it.each([
    {
      row: "applyConfig({ modelId }) keeps it",
      apply: (store: SessionStore) => store.applyConfig("s", { modelId: "x" }),
      expected: { modelId: "x", thoughtLevel: "medium", availableThoughtLevels: levels },
    },
    {
      row: "a single-option configId/value model patch keeps it",
      apply: (store: SessionStore) =>
        store.applySessionUpdate("s", {
          sessionUpdate: "config_option_update",
          configId: "model",
          value: "gemini-4-carbon",
        }),
      expected: { modelId: "gemini-4-carbon", thoughtLevel: "medium", availableThoughtLevels: levels },
    },
    {
      row: "a model option list with no thought_level clears it",
      apply: (store: SessionStore) =>
        store.applySessionUpdate("s", {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "model",
              type: "select",
              currentValue: "gemini-pro-orchestrator",
              options: [{ value: "gemini-pro-orchestrator", name: "Orchestrator" }],
            },
          ],
        }),
      expected: { modelId: "gemini-pro-orchestrator", thoughtLevel: "", availableThoughtLevels: [] },
    },
  ])("thought level: $row", ({ apply, expected }) => {
    const store = new SessionStore();
    store.upsertSession(
      makeSession("s", { modelId: "gemini-4-neon", thoughtLevel: "medium", availableThoughtLevels: levels }),
    );
    apply(store);
    expect(store.getSession("s")).toMatchObject(expected);
  });

  it("emits raw turn facts when usage is provided, skips when null/undefined, and catches callback errors", () => {
    const recorded: TurnCompletedEvent[] = [];
    const store = new SessionStore({
      onTurnCompleted: (event) => {
        recorded.push(event);
      },
    });
    store.upsertSession(
      makeSession("s-stats", {
        modelId: "gemini-4-neon",
        thoughtLevel: "high",
      }),
    );

    // 1. Null / undefined usage must not emit
    store.beginTurn("s-stats", "p1");
    store.completeTurn("s-stats", "end_turn", undefined);
    store.beginTurn("s-stats", "p2");
    store.completeTurn("s-stats", "end_turn", null);
    expect(recorded).toHaveLength(0);

    // 2. The raw usage is passed through untouched
    const usage = {
      inputTokens: 120,
      outputTokens: 80,
      thoughtTokens: 40,
      cachedReadTokens: -10,
    };
    store.beginTurn("s-stats", "p3");
    store.completeTurn("s-stats", "end_turn", usage);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      sessionId: "s-stats",
      modelId: "gemini-4-neon",
      effort: "high",
      usage,
    });
    expect(typeof recorded[0]?.ts).toBe("number");

    // Hidden keepalive turns are not recorded.
    store.beginTurn("s-stats", "keepalive", { hidden: true });
    store.completeTurn("s-stats", "end_turn", { inputTokens: 100, outputTokens: 10, totalTokens: 110 });
    expect(recorded).toHaveLength(1);

    // 3. Throwing callback never breaks completeTurn
    const throwingStore = new SessionStore({
      onTurnCompleted: () => {
        throw new Error("disk full");
      },
    });
    throwingStore.upsertSession(makeSession("s-err"));
    throwingStore.beginTurn("s-err", "hi");
    expect(() =>
      throwingStore.completeTurn("s-err", "end_turn", {
        inputTokens: 10,
        outputTokens: 5,
      }),
    ).not.toThrow();
    expect(throwingStore.getSession("s-err")?.status).toBe("done");
  });

  it.each([
    {
      row: "not replayed: a contentful active turn is flushed and the session goes idle",
      start: {
        status: "thinking" as const,
        activeTurn: assistantEntry({ id: "t", role: "assistant", text: "partial", toolCalls: [] }),
      },
      replayed: false,
      expected: { status: "idle", activeTurn: null, modelId: "m" },
      entries: ["partial"],
    },
    {
      row: "replayed: an error is cleared",
      start: { status: "error" as const, errorMessage: "boom" },
      replayed: true,
      expected: { status: "idle", errorMessage: undefined },
      entries: [],
    },
    {
      row: "replayed: any other status is kept",
      start: { status: "done" as const },
      replayed: true,
      expected: { status: "done" },
      entries: [],
    },
  ])("finishLoad $row", ({ start, replayed, expected, entries }) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1", start));
    store.finishLoad("s1", { ...META, modelId: "m" }, { replayed });
    const s = store.getSession("s1")!;
    expect(s).toMatchObject(expected);
    expect(s.entries.map((e) => e.text)).toEqual(entries);
  });

  it("persists settings on applyConfig and mode updates but never on finishLoad", () => {
    {
      const file = tmpFile("sessions.json");
      const metaStore = createLocalSessionMetaStore(file);
      const store = new SessionStore({ localMetaStore: metaStore });
      store.upsertSession(makeSession("s1", { modelId: "a", modeId: "default" }));
      expect(metaStore.getSessionMeta("s1")).toMatchObject({ modelId: "a", modeId: "default" });
      store.applyConfig("s1", { modelId: "claude-opus-5-5" });
      expect(metaStore.getSessionMeta("s1")?.modelId).toBe("claude-opus-5-5");
      store.applySessionUpdate("s1", { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      expect(metaStore.getSessionMeta("s1")?.modeId).toBe("plan");

      store.upsertSession(makeSession("s2", { modelId: "" }));
      store.applySessionUpdate("s2", { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      store.finishLoad("s2", { ...META, modelId: "other" }, { replayed: false });
      expect(metaStore.getSessionMeta("s2")).toBeUndefined();

      // Replayed updates during a load never overwrite settings saved earlier.
      metaStore.setSessionSettings("s3", { modelId: "saved", thoughtLevel: "low", modeId: "plan" });
      store.upsertSession(makeSession("s3", { modelId: "" }));
      store.applySessionUpdate("s3", { sessionUpdate: "config_option_update", modelId: "agy-model" });
      store.applySessionUpdate("s3", { sessionUpdate: "current_mode_update", currentModeId: "default" });
      store.finishLoad("s3", { ...META, modelId: "agy-model" }, { replayed: false });
      expect(metaStore.getSessionMeta("s3")).toEqual({ modelId: "saved", thoughtLevel: "low", modeId: "plan" });
      store.applyConfig("s3", { modelId: "later" });
      expect(metaStore.getSessionMeta("s3")?.modelId).toBe("later");
    }
  });

  it.each<[string, (store: SessionStore) => void]>([
    ["applyConfig", (store) => store.applyConfig("s1", { modeId: "plan" })],
    [
      "a mode update",
      (store) => store.applySessionUpdate("s1", { sessionUpdate: "current_mode_update", currentModeId: "plan" }),
    ],
  ])("%s changes the session before saving it, so a failing save loses nothing", (_name, change) => {
    const meta = createInMemorySessionMetaStore();
    const store = new SessionStore({ localMetaStore: meta });
    store.upsertSession(makeSession("s1", { modelId: "a", modeId: "default" }));
    let modeAtSave: string | undefined;
    vi.spyOn(meta, "setSessionSettings").mockImplementation(() => {
      modeAtSave = store.getSession("s1")?.modeId;
      return meta.getAll();
    });
    change(store);
    expect(modeAtSave).toBe("plan");
  });

  it("a failed load of an open session stops blocking settings persistence", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-failed-load-"));
    try {
      const metaStore = createLocalSessionMetaStore(path.join(dir, "sessions.json"));
      const store = new SessionStore({ localMetaStore: metaStore });
      store.upsertSession(makeSession("s1", { modelId: "a" }));
      // A load starts by upserting an empty state over the open session.
      store.upsertSession(makeSession("s1", { modelId: "" }));
      store.abortLoad("s1");
      store.applyConfig("s1", { modelId: "b" });
      store.applyConfig("s1", { modelId: "c" });
      expect(metaStore.getSessionMeta("s1")?.modelId).toBe("c");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["toString", "valueOf", "constructor", "hasOwnProperty", "__proto__"])(
    "Object.prototype key %s is never an update kind or a local meta entry",
    (key) => {
      const store = new SessionStore();
      store.upsertSession(makeSession("s"));
      const before = store.getSession("s");
      store.applySessionUpdate("s", { sessionUpdate: key });
      expect(store.getSession("s")).toBe(before);
      expect(store.getSessionLocalMeta(key)).toBeUndefined();
    },
  );

  it("updates for an unknown session are ignored", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("toString"));
    expect(store.getBadgeSummaries()[0]?.overrideTitle).toBeUndefined();
    const before = store.listSessions();
    store.applySessionUpdate("missing", agentChunk("x"));
    store.beginTurn("missing", "x");
    store.completeTurn("missing", "end_turn", { inputTokens: 1 });
    store.resetTranscript("missing");
    store.applySessionUpdate("toString", null);
    expect(store.listSessions()).toEqual(before);
    expect(store.getSession("missing")).toBeUndefined();
  });

  it("resetTranscript clears entries, the active turn and steps but keeps metadata; restoreTranscript puts them back", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-r", { title: "Keep me" }));
    store.beginTurn("s-r", "hello");
    const { entries, activeTurn, taskSteps } = store.getSession("s-r")!;
    store.resetTranscript("s-r");
    const s = store.getSession("s-r");
    expect(s?.entries).toEqual([]);
    expect(s?.activeTurn).toBeNull();
    expect(s?.title).toBe("Keep me");

    store.restoreTranscript("s-r", { entries, activeTurn, taskSteps });
    expect(store.getSession("s-r")).toMatchObject({ entries, activeTurn, title: "Keep me" });
  });
});

describe("ask_question helpers", () => {
  const questions = [{ question: "Q?", options: ["a", "b"] }];
  const ask = (toolCallId: string, status: ToolCallStatus): ToolCallRecord => ({
    toolCallId,
    name: "ask_question",
    title: "ask_question",
    status,
    locations: [],
    questions,
  });

  it("only the latest ask counts: a newer answered ask masks an older pending one", () => {
    expect(findLastPendingAskQuestion([ask("old", "pending")])?.toolCallId).toBe("old");
    expect(findLastPendingAskQuestion([ask("old", "pending"), ask("new", "answered")])).toBeUndefined();
  });

  it.each([
    {
      row: "rawInput, multi-select kept",
      raw: { rawInput: { questions: [{ ...questions[0], is_multi_select: true }] } },
      expected: [{ question: "Q?", options: ["a", "b"], is_multi_select: true }],
    },
    { row: "args", raw: { args: { questions } }, expected: questions },
    {
      row: "args before rawInput",
      raw: { args: { questions }, rawInput: { questions: [{ question: "R?", options: ["x"] }] } },
      expected: questions,
    },
    { row: "non-string option", raw: { args: { questions: [{ question: "Q?", options: [1] }] } }, expected: undefined },
    { row: "empty list", raw: { args: { questions: [] } }, expected: undefined },
    { row: "no input", raw: {}, expected: undefined },
  ])("extractQuestions: $row", ({ raw, expected }) => {
    expect(extractQuestions(raw)).toEqual(expected);
  });
});

describe("session updates through the store", () => {
  it("a thought chunk during an approval keeps the session waiting_approval", () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession("s1"));
    store.beginTurn("s1", "go");
    store.setPendingPermission("s1", {
      requestId: "p1",
      toolCall: { toolCallId: "t1", title: "Run" },
      options: [],
    } as unknown as PendingPermission);
    store.applySessionUpdate("s1", {
      sessionUpdate: "agent_thought_chunk",
      content: { text: "hmm" },
    });
    expect(store.getSession("s1")?.status).toBe("waiting_approval");
    store.applySessionUpdate("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      name: "read_file",
      title: "Read",
      status: "in_progress",
    });
    expect(store.getSession("s1")?.status).toBe("waiting_approval");
  });

  it.each([
    { row: "a plain title is stored", title: "T", expected: "T" },
    { row: "null clears the agent title", title: null, expected: undefined },
    {
      row: "ANSI/OSC/C1 escape sequences and C0/C1 control characters are stripped",
      title:
        "Safe\u0007\u001b]52;c;aGVsbG8=\u0007\u001b[31mTitle\u001b]9;evil\u001b\\\u009b1m\u009d0;pwn\u009c\u0085\u0080\u009f!",
      expected: "SafeTitle!",
    },
  ])("session_info_update over an existing title: $row", ({ title, expected }) => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession("s1"));
    store.applySessionUpdate("s1", { sessionUpdate: "session_info_update", title: "Old" });
    expect(store.getSession("s1")?.title).toBe("Old");
    store.applySessionUpdate("s1", { sessionUpdate: "session_info_update", title });
    expect(store.getSession("s1")?.title).toBe(expected);
  });

  it("sums token usage across turns into sessionUsage", () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession("s1"));
    store.beginTurn("s1", "a");
    store.completeTurn("s1", "end_turn", {
      inputTokens: 2,
      totalTokens: 3,
    } as TurnUsage);
    store.beginTurn("s1", "b");
    store.completeTurn("s1", "end_turn", { inputTokens: 1 } as TurnUsage);
    store.beginTurn("s1", "c");
    store.completeTurn("s1", "end_turn", {
      inputTokens: 10,
      outputTokens: 5,
      thoughtTokens: 2,
      totalTokens: 0,
    } as TurnUsage);
    expect(store.getSession("s1")?.sessionUsage).toMatchObject({
      turns: 3,
      inputTokens: 13,
      outputTokens: 5,
      thoughtTokens: 2,
      totalTokens: 21,
    });
  });

  it.each([
    { stopReason: "end_turn", status: "done", permissionKept: true, notice: [] },
    { stopReason: " Cancelled ", status: "interrupted", permissionKept: false, notice: ["Interrupted"] },
    { stopReason: "error", status: "error", permissionKept: false, notice: ["Turn failed"] },
    { stopReason: null, status: "done", permissionKept: true, notice: [] },
  ])("completeTurn($stopReason) ends in $status", ({ stopReason, status, permissionKept, notice }) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1"));
    store.beginTurn("s1", "go");
    store.applySessionUpdate("s1", agentChunk("partial"));
    const permission = {
      sessionId: "s1",
      toolCallId: "t1",
      title: "Run",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    } as PendingPermission;
    store.setPendingPermission("s1", permission);
    store.completeTurn("s1", stopReason);
    const s = store.getSession("s1")!;
    expect(s.status).toBe(status);
    expect(s.activeTurn).toBeNull();
    expect(s.entries.map((e) => e.text)).toEqual(["go", "partial", ...notice]);
    expect(s.pendingPermission).toEqual(permissionKept ? permission : null);
  });

  it("rejects invalid usage_update payloads (NaN, Infinity, negative, or zero size)", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-usage"));
    store.applySessionUpdate("s-usage", {
      sessionUpdate: "usage_update",
      used: 500,
      size: 1000,
    });
    const validSnap = store.getSession("s-usage");
    expect(validSnap?.contextUsage).toEqual({ used: 500, size: 1000 });

    for (const bad of [
      { used: Number.NaN, size: 1000 },
      { used: 100, size: Number.POSITIVE_INFINITY },
      { used: -1, size: 1000 },
      { used: 100, size: -5 },
      { used: 100, size: 0 },
    ]) {
      store.applySessionUpdate("s-usage", { sessionUpdate: "usage_update", ...bad });
      expect(store.getSession("s-usage")).toBe(validSnap);
    }

    store.applySessionUpdate("s-usage", {
      sessionUpdate: "usage_update",
      used: 0,
      size: 2000,
    });
    expect(store.getSession("s-usage")?.contextUsage).toEqual({ used: 0, size: 2000 });
  });
});

describe("session display title", () => {
  it("prefers the local override, then a real agent title, then the first prompt, then a placeholder", () => {
    const uuid = "0b720136-543b-4c7d-9b3e-1234567890ab";
    expect(
      resolveSessionDisplayTitle({
        sessionId: uuid,
        title: "Agent",
        firstPrompt: "First",
        overrideTitle: "  Mine  ",
      }),
    ).toEqual({ text: "Mine", isPlaceholder: false });
    expect(
      resolveSessionDisplayTitle({
        sessionId: uuid,
        title: "Agent",
        firstPrompt: "First",
      }).text,
    ).toBe("Agent");
    // Raw ids (UUID-like or equal to the session id) are never shown as titles.
    expect(
      resolveSessionDisplayTitle({
        sessionId: uuid,
        title: uuid,
        firstPrompt: "First",
      }).text,
    ).toBe("First");
    expect(
      resolveSessionDisplayTitle({
        sessionId: "raw",
        title: "raw",
        firstPrompt: "First",
      }).text,
    ).toBe("First");
    const placeholder = resolveSessionDisplayTitle({ sessionId: uuid, title: uuid, firstPrompt: "   " });
    expect(placeholder.isPlaceholder).toBe(true);
    expect(placeholder.text.trim()).not.toBe("");
    expect(placeholder.text).not.toContain(uuid);
    expect(resolveSessionDisplayTitle({ sessionId: "s" })).toEqual(placeholder);
  });

  it.each([
    {
      row: "whitespace collapses",
      prompt: "Refactor   the\nauthentication   middleware   for   sessions",
      expected: "Refactor the authentication middleware …",
    },
    {
      row: "emoji are never split",
      prompt: "🚀".repeat(45),
      expected: `${"🚀".repeat(FIRST_PROMPT_TITLE_MAX_CHARS - 1)}…`,
    },
    {
      row: "a 200 KB prompt",
      prompt: `   ${"a".repeat(200_000)}`,
      expected: `${"a".repeat(FIRST_PROMPT_TITLE_MAX_CHARS - 1)}…`,
    },
    { row: "a short prompt is kept", prompt: "  Fix   it  ", expected: "Fix it" },
    { row: "terminal escapes are stripped (restored rows)", prompt: "a\u001b[2Jb", expected: "ab" },
  ])("first-prompt titles truncate by codepoint: $row", ({ prompt, expected }) => {
    const title = resolveSessionDisplayTitle({ sessionId: "s", firstPrompt: prompt });
    expect(title.text).toBe(expected);
    expect(Array.from(title.text).length).toBeLessThanOrEqual(FIRST_PROMPT_TITLE_MAX_CHARS);
  });
});

describe("SessionStore task 4 optimizations and atomicity", () => {
  it("Review Focus #2: coalesces burst streaming emits while flushing permission/turn boundaries synchronously", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1", { cwd: "/repo" }));
    store.setActiveSession("s1");
    store.beginTurn("s1", "hello");

    let activeCalls = 0;
    const unsub = store.subscribeActive(() => {
      activeCalls += 1;
    });
    for (let i = 0; i < 50; i += 1) {
      store.applySessionUpdate("s1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `tok${i} ` },
      });
    }
    expect(activeCalls).toBeLessThanOrEqual(2);
    expect(store.getActiveSession()?.activeTurn?.text).toContain("tok49");

    store.setPendingPermission("s1", {
      sessionId: "s1",
      toolCallId: "t1",
      title: "Run cmd",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    expect(activeCalls).toBeGreaterThanOrEqual(1);
    expect(store.getActiveSession()?.status).toBe("waiting_approval");
    unsub();
    store.dispose();
  });

  it("in-memory meta store preserves sibling fields on color clear and emits localMeta on persistSettings", () => {
    const store = new SessionStore();
    let metaEmits = 0;
    const unsub = store.subscribeLocalMeta(() => {
      metaEmits += 1;
    });
    store.upsertSession(makeSession("s1", { cwd: "/repo", modelId: "gemini-4-neon", modeId: "auto" }));
    expect(metaEmits).toBeGreaterThan(0);

    store.setSessionAdditionalDirectories("s1", ["/extra"]);
    store.setSessionLocalColor("s1", "cyan");
    store.setSessionLocalColor("s1", undefined);
    expect(store.getSessionLocalMeta("s1")?.additionalDirectories).toEqual(["/extra"]);
    expect(store.getSessionLocalMeta("s1")?.modelId).toBe("gemini-4-neon");
    unsub();
  });

  it("empty chunks, unchanged usage_update, and status-only update_steps preserve identities", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1", { cwd: "/repo" }));
    store.setActiveSession("s1");
    store.beginTurn("s1", "hi");
    store.applySessionUpdate("s1", { sessionUpdate: "usage_update", used: 100, size: 1000 });
    const snap = store.getActiveSession();

    store.applySessionUpdate("s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
    });
    store.applySessionUpdate("s1", { sessionUpdate: "usage_update", used: 100, size: 1000 });
    expect(store.getActiveSession()).toBe(snap);

    store.applySessionUpdate("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-steps",
      name: "update_steps",
      title: "update_steps",
      rawInput: { steps: [{ title: "Step A", status: "in_progress" }] },
    });
    const firstSteps = store.getSession("s1")?.taskSteps;
    store.applySessionUpdate("s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps",
      status: "completed",
    });
    expect(store.getSession("s1")?.taskSteps).toBe(firstSteps);
    expect(store.getSession("s1")?.activeTurn?.toolCalls[0]?.hasValidSteps).toBe(true);
  });

  it("stamps live turns with timestamps and thought durations but never replayed history", () => {
    let now = 1_700_000_000_000;
    const store = new SessionStore({ now: () => now });
    store.upsertSession(makeSession("s-ts"));
    store.beginTurn("s-ts", "hello");

    const during = store.getSession("s-ts")!;
    expect(during.entries[0]?.timestamp).toBe(1_700_000_000_000);
    expect(during.activeTurn?.timestamp).toBeUndefined();

    now = 1_700_000_060_000;
    store.applySessionUpdate("s-ts", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "world" },
    });
    store.completeTurn("s-ts", "end_turn");

    const after = store.getSession("s-ts")!;
    expect(after.entries[1]?.timestamp).toBe(1_700_000_060_000);

    // Replayed history never fabricates timestamps
    store.upsertSession(makeSession("s-replay"));
    store.applySessionUpdate("s-replay", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "old user" },
    });
    store.applySessionUpdate("s-replay", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "old assistant" },
    });
    store.finishLoad("s-replay", META, { replayed: true });
    const replayed = store.getSession("s-replay")!;
    for (const entry of replayed.entries) {
      expect(entry.timestamp).toBeUndefined();
    }

    now = 10_000;
    store.upsertSession(makeSession("s-thought"));
    store.beginTurn("s-thought", "think about this");

    now = 12_000;
    store.applySessionUpdate("s-thought", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "step 1 " },
    });
    now = 15_000;
    store.applySessionUpdate("s-thought", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "step 2" },
    });
    now = 20_000;
    store.applySessionUpdate("s-thought", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done." },
    });
    store.completeTurn("s-thought", "end_turn");

    const assistant = store.getSession("s-thought")!.entries[1]!;
    const thought = assistant.blocks[0]!;
    expect(thought.kind).toBe("thought");
    if (thought.kind === "thought") {
      expect(thought.startedAt).toBe(12_000);
      expect(thought.endedAt).toBe(20_000);
    }

    // Replayed history does not fabricate thought timestamps
    store.upsertSession(makeSession("s-replay-thought"));
    store.beginLoad("s-replay-thought");
    store.applySessionUpdate("s-replay-thought", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "old thought" },
    });
    store.applySessionUpdate("s-replay-thought", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "old answer" },
    });
    store.finishLoad("s-replay-thought", META, { replayed: false });
    const replayedThought = store.getSession("s-replay-thought")!.entries[0]?.blocks[0];
    expect(replayedThought?.kind).toBe("thought");
    if (replayedThought?.kind === "thought") {
      expect(replayedThought.startedAt).toBeUndefined();
      expect(replayedThought.endedAt).toBeUndefined();
    }
  });

  it("captures bounded tool call diffs and precomputes oversized diffs above 64KB", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-diff"));
    store.beginTurn("s-diff", "edit");

    store.applySessionUpdate("s-diff", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-small",
      name: "edit_file",
      title: "Edit theme.ts",
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "/repo/src/ui/theme.ts",
          oldText: "const a = 1;\nconst b = 2;\n",
          newText: "const a = 1;\nconst b = 3;\nconst c = 4;\n",
        },
      ],
    });

    const bigOld = Array.from({ length: 2_000 }, (_, i) => `const line_${i} = ${i};`).join("\n");
    const bigNew = `${bigOld}\nconst addedLine = 9999;\n`;
    expect(bigOld.length + bigNew.length).toBeGreaterThan(64_000);

    store.applySessionUpdate("s-diff", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-big",
      name: "edit_file",
      title: "Edit huge.ts",
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "/repo/src/huge.ts",
          oldText: bigOld,
          newText: bigNew,
        },
      ],
    });

    const active = store.getSession("s-diff")!.activeTurn!;
    const smallTc = active.toolCalls.find((tc) => tc.toolCallId === "tc-small")!;
    expect(smallTc.diffPaths).toEqual(["/repo/src/ui/theme.ts"]);
    expect(smallTc.diffs).toHaveLength(1);
    expect(smallTc.diffs![0]!.precomputed).toBeUndefined();
    expect(smallTc.diffs![0]!.oldText).toContain("const b = 2;");

    const bigTc = active.toolCalls.find((tc) => tc.toolCallId === "tc-big")!;
    expect(bigTc.diffs).toHaveLength(1);
    expect(bigTc.diffs![0]!.oldText).toBeNull();
    expect(bigTc.diffs![0]!.newText).toBe("");
    expect(bigTc.diffs![0]!.precomputed).toBeDefined();
    expect(bigTc.diffs![0]!.precomputed!.added).toBeGreaterThanOrEqual(1);
  });

  it.each<[string, (old: string) => string, number]>([
    ["one changed line keeps every collapsed op", (old) => `${old}\nconst addedLine = 9999;\n`, 0],
    ["every line changed keeps 250 ops and counts the rest", (old) => old.replaceAll("const", "let"), 3_750],
  ])("a diff over the memory cap: %s", (_row, edit, omitted) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-big"));
    store.beginTurn("s-big", "go");
    const old = Array.from({ length: 2_000 }, (_, i) => `const line_${i} = ${i};`).join("\n");
    store.applySessionUpdate("s-big", {
      sessionUpdate: "tool_call",
      toolCallId: "tc",
      title: "Edit huge.ts",
      kind: "edit",
      status: "completed",
      content: [{ type: "diff", path: "/repo/huge.ts", oldText: old, newText: edit(old) }],
    });
    const pre = store.getSession("s-big")!.activeTurn!.toolCalls[0]!.diffs![0]!.precomputed!;
    expect(pre.omittedOps ?? 0).toBe(omitted);
    expect(pre.ops.length).toBeLessThanOrEqual(250);
    // No synthetic "more diff lines" op: the loss is a count, not a line.
    expect(pre.ops.some((op) => /more diff lines/.test(op.line))).toBe(false);
  });

  it("setSessionRole clears parentSessionId for non-builder roles and setSessionMetaBatch mirrors role/parentSessionId", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-role"));
    store.setSessionRole("s-role", "builder", "parent-1");
    expect(store.getSession("s-role")?.role).toBe("builder");
    expect(store.getSession("s-role")?.parentSessionId).toBe("parent-1");
    expect(store.getSessionLocalMeta("s-role")?.parentSessionId).toBe("parent-1");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBe("parent-1");

    // Switching to planner (or undefined) without parentSessionId strips parentSessionId everywhere
    store.setSessionRole("s-role", "planner");
    expect(store.getSession("s-role")?.role).toBe("planner");
    expect(store.getSession("s-role")?.parentSessionId).toBeUndefined();
    expect(store.getSessionLocalMeta("s-role")?.parentSessionId).toBeUndefined();
    expect(store.getBadgeSummaries()[0]?.role).toBe("planner");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBeUndefined();

    // setSessionMetaBatch mirrors role & parentSessionId onto SessionState and invalidates badges
    store.setSessionMetaBatch("s-role", { role: "builder", parentSessionId: "parent-2" });
    expect(store.getSession("s-role")?.role).toBe("builder");
    expect(store.getSession("s-role")?.parentSessionId).toBe("parent-2");
    expect(store.getBadgeSummaries()[0]?.role).toBe("builder");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBe("parent-2");

    // Changing only parentSessionId via setSessionMetaBatch invalidates badge cache
    store.setSessionMetaBatch("s-role", { parentSessionId: "parent-3" });
    expect(store.getSession("s-role")?.parentSessionId).toBe("parent-3");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBe("parent-3");
  });

  it("unrefs activeTimer and badgeTimer and skips redundant config_option_update emits", () => {
    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
    ) => {
      const handle = realSetTimeout(fn, ms);
      const originalUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefSpy();
        return originalUnref?.() ?? handle;
      };
      return handle;
    }) as typeof setTimeout);

    const store = new SessionStore();
    try {
      store.upsertSession(makeSession("s-cfg"));
      store.setActiveSession("s-cfg");
      store.beginTurn("s-cfg", "hi");
      store.applySessionUpdate("s-cfg", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "a" },
      });
      expect(unrefSpy).toHaveBeenCalledTimes(2); // badgeTimer + activeTimer

      // First config_option_update establishes canonical option lists
      const configPayload = {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-2.5-pro",
            options: [
              { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
              { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
            ],
          },
          {
            id: "mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "plan", name: "Plan" },
            ],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      };
      store.applySessionUpdate("s-cfg", configPayload);
      const activeListener = vi.fn();
      store.subscribeActive(activeListener);
      const snapBefore = store.getSession("s-cfg");

      // Re-sending structurally identical config_option_update must not emit or allocate new session state
      store.applySessionUpdate("s-cfg", structuredClone(configPayload));
      expect(activeListener).not.toHaveBeenCalled();
      expect(store.getSession("s-cfg")).toBe(snapBefore);
    } finally {
      store.dispose();
      setTimeoutSpy.mockRestore();
    }
  });
});

describe("SessionStore local config and load helpers", () => {
  it("finishLoad settles calls a replayed history left unfinished as interrupted", () => {
    const store = new SessionStore();
    const call = (id: string, status: "in_progress" | "completed") => ({
      toolCallId: id,
      name: "bash",
      title: id,
      kind: "execute" as const,
      status,
      locations: [],
    });
    store.upsertSession(
      makeSession("s1", {
        status: "thinking",
        entries: [
          assistantEntry({ id: "old", toolCalls: [call("cancelled", "in_progress"), call("done", "completed")] }),
        ],
        activeTurn: assistantEntry({ id: "t", text: "partial", toolCalls: [call("cut", "in_progress")] }),
      }),
    );
    store.finishLoad("s1", META, { replayed: false });
    const calls = store.getSession("s1")!.entries.flatMap((e) => e.toolCalls);
    expect(Object.fromEntries(calls.map((tc) => [tc.toolCallId, tc.interrupted ?? false]))).toEqual({
      cancelled: true,
      done: false,
      cut: true,
    });
  });
});

describe("SessionStore task 4 optimizations and atomicity", () => {
  test("keeps the duration of a thought cut off by an error or a crash", () => {
    let now = 10_000;
    const store = new SessionStore({ now: () => now });
    for (const id of ["s-err", "s-crash"]) {
      store.upsertSession(makeSession(id));
      store.beginTurn(id, "think");
      store.applySessionUpdate(id, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" },
      });
    }
    now = 14_000;
    store.setSessionError("s-err", "boom");
    store.markAllInFlightInterrupted("agy exited");
    for (const id of ["s-err", "s-crash"]) {
      const thought = store
        .getSession(id)!
        .entries.flatMap((e) => e.blocks)
        .find((b) => b.kind === "thought");
      expect(thought).toMatchObject({ startedAt: 10_000, endedAt: 14_000 });
    }
  });
});

describe("turn end state", () => {
  function storeWithRunningTool(id: string): SessionStore {
    const store = new SessionStore();
    store.upsertSession(makeSession(id));
    store.beginTurn(id, "run");
    store.applySessionUpdate(id, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-run",
      name: "bash",
      title: "Run build",
      status: "in_progress",
    });
    store.applySessionUpdate(id, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-done",
      name: "bash",
      title: "Run lint",
      status: "completed",
    });
    return store;
  }

  it("marks unfinished tool calls interrupted when agy goes away mid-turn", () => {
    const store = storeWithRunningTool("s-crash");
    store.markAllInFlightInterrupted("agy exited");
    const turn = store.getSession("s-crash")!.entries.find((e) => e.role === "assistant")!;
    expect(turn.toolCalls.map((tc) => tc.interrupted)).toEqual([true, undefined]);
  });

  it.each(["max_tokens", "max_turn_requests", "refusal"])(
    "settles unfinished calls and notes the cut-off turn when it stops with %s",
    (stopReason) => {
      const store = storeWithRunningTool(`s-${stopReason}`);
      store.completeTurn(`s-${stopReason}`, stopReason);
      const entries = store.getSession(`s-${stopReason}`)!.entries;
      const turn = entries.find((e) => e.role === "assistant")!;
      expect(turn.toolCalls.map((tc) => tc.interrupted)).toEqual([true, undefined]);
      expect(entries.filter((e) => e.role === "system")).toHaveLength(1);
      expect(entries.at(-1)!.role).toBe("system");
      expect(entries.at(-1)!.tone).toBeUndefined();
    },
  );

  it("marks unfinished tool calls interrupted and appends a notice when the turn is cancelled", () => {
    const store = storeWithRunningTool("s-cancel");
    store.completeTurn("s-cancel", "cancelled");
    const entries = store.getSession("s-cancel")!.entries;
    const turn = entries.find((e) => e.role === "assistant")!;
    expect(turn.toolCalls.map((tc) => [tc.status, tc.interrupted])).toEqual([
      ["in_progress", true],
      ["completed", undefined],
    ]);
    expect(entries.at(-1)).toMatchObject({ role: "system", text: "Interrupted" });
    expect(entries.at(-1)!.tone).toBeUndefined();
  });

  it("appends an error marker with the message when a running turn fails", () => {
    const store = storeWithRunningTool("s-err");
    store.setSessionError("s-err", "agy went away");
    const entries = store.getSession("s-err")!.entries;
    expect(entries.find((e) => e.role === "assistant")!.toolCalls[0]!.interrupted).toBe(true);
    expect(entries.at(-1)).toMatchObject({
      role: "system",
      tone: "error",
      text: "Turn failed: agy went away",
    });
  });

  it("adds no marker for an error outside a turn or a normal end", () => {
    const store = storeWithRunningTool("s-ok");
    store.completeTurn("s-ok", "end_turn");
    store.setSessionError("s-ok", "session/load failed");
    const entries = store.getSession("s-ok")!.entries;
    expect(entries.some((e) => e.role === "system")).toBe(false);
    expect(entries.at(-1)!.toolCalls[0]!.interrupted).toBeUndefined();
  });
});

describe("tool result text", () => {
  it("keeps the text content of a tool call update, stripped of control codes and capped", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-res"));
    store.beginTurn("s-res", "read");
    store.applySessionUpdate("s-res", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-view",
      name: "view_file",
      title: "Read file",
      status: "in_progress",
    });
    store.applySessionUpdate("s-res", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-view",
      status: "failed",
      content: [
        { type: "content", content: { type: "text", text: "\u001b[31mError: file not found\u001b[0m\nsrc/x.ts" } },
        { type: "content", content: { type: "text", text: "x".repeat(10_000) } },
      ],
    });
    const tc = store.getSession("s-res")!.activeTurn!.toolCalls[0]!;
    expect(tc.resultText?.startsWith("Error: file not found\nsrc/x.ts\n")).toBe(true);
    expect(tc.resultText!.length).toBeLessThanOrEqual(4096);
    // The end survives too: the middle is what is dropped, at a recorded offset.
    expect(tc.resultText!.endsWith("x".repeat(100))).toBe(true);
    expect(tc.resultTextCut).toBe(2048);
  });

  it("fills the cap with text when most of the output is colour codes", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-col"));
    store.beginTurn("s-col", "read");
    const token = "\u001b[38;2;255;100;50mab\u001b[0m";
    store.applySessionUpdate("s-col", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-cat",
      title: "cat",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: token.repeat(5_000) } }],
    });
    const tc = store.getSession("s-col")!.activeTurn!.toolCalls[0]!;
    expect(tc.resultText).toBe("ab".repeat(2048));
    expect(tc.resultTextCut).toBe(2048);
  });

  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  it.each<
    [
      string,
      string,
      { text?: string; head?: string; tail?: string; cut?: number; cutStartsWith?: string; maxLength?: number },
    ]
  >([
    ["exactly the cap is kept whole", "y".repeat(4096), { text: "y".repeat(4096) }],
    [
      "a failing run keeps its summary line",
      `${"noise\n".repeat(2000)}FAILED: 3 tests`,
      { head: "noise\n", tail: "FAILED: 3 tests", cut: 2048 },
    ],
    ["emoji are never split at either cut", `a${"😀".repeat(3000)}b`, { head: "a😀", tail: "😀b" }],
    [
      "the tail scan starts inside a long OSC",
      `${"z".repeat(5000)}\u001b]8;;${"x".repeat(5000)}hidden.example\u0007last line`,
      { tail: "last line" },
    ],
    [
      "the entire bounded tail window is inside an OSC",
      `${"z".repeat(5000)}\u001b]8;;${"x".repeat(300_000)}hidden.example\u001b\\last line`,
      { tail: "last line" },
    ],
    [
      "a partial escape at the tail cut leaks nothing",
      `${"z".repeat(4000)}\u001b]8;;http://hidden.example\u0007${"w".repeat(2040)}\nlast line`,
      { tail: "last line" },
    ],
    ["a hidden mark well before the cut is spelled out", `x\u200by\u202e`, { text: "x\\u200by\\u202e" }],
    [
      "hidden marks on both sides of the cut keep the cut at the real boundary",
      `\u202e${"a".repeat(2046)}\u202e${"m".repeat(3000)}\u2066${"t".repeat(2046)}\u2066`,
      { head: "\\u202e", tail: "t\\u2066", cut: 2058, cutStartsWith: "\\u2066t", maxLength: 4096 + 20 },
    ],
  ])("tool result text bounds: %s", (_row, raw, expected) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-b"));
    store.beginTurn("s-b", "go");
    store.applySessionUpdate("s-b", {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "run",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: raw } }],
    });
    const tc = store.getSession("s-b")!.activeTurn!.toolCalls[0]!;
    if (expected.text !== undefined) expect(tc.resultText).toBe(expected.text);
    if (expected.head !== undefined) expect(tc.resultText!.startsWith(expected.head)).toBe(true);
    if (expected.tail !== undefined) expect(tc.resultText!.endsWith(expected.tail)).toBe(true);
    if (expected.cut !== undefined) expect(tc.resultTextCut).toBe(expected.cut);
    if (expected.text !== undefined) expect(tc.resultTextCut).toBeUndefined();
    if (expected.cutStartsWith !== undefined) {
      expect(tc.resultText!.slice(tc.resultTextCut).startsWith(expected.cutStartsWith)).toBe(true);
      expect(tc.resultText!.slice(0, tc.resultTextCut).endsWith("a\\u202e")).toBe(true);
    }
    expect(tc.resultText!.length).toBeLessThanOrEqual(expected.maxLength ?? 4096);
    expect(tc.resultText).not.toMatch(/[\u202e\u2066]/);
    expect(tc.resultText).not.toMatch(LONE_SURROGATE);
    expect(tc.resultText).not.toMatch(/hidden\.example|[\u001b\u0007]/);
  });

  it("keeps the command from args or rawInput across partial updates, newest input first", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-c"));
    store.beginTurn("s-c", "go");
    const tc = () => store.getSession("s-c")!.activeTurn!.toolCalls[0]!;
    store.applySessionUpdate("s-c", {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Run",
      kind: "execute",
      status: "pending",
      args: { CommandLine: "npm test -- a.ts" },
    });
    expect(tc().command).toBe("npm test -- a.ts");
    store.applySessionUpdate("s-c", { sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" });
    expect(tc().command).toBe("npm test -- a.ts");
    store.applySessionUpdate("s-c", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      rawInput: { command: "npm test -- b.ts" },
    });
    expect(tc().command).toBe("npm test -- b.ts");
  });

  it("keeps a cut result through an update without text and drops the cut on a short replacement", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-u"));
    store.beginTurn("s-u", "go");
    const content = (text: string) => [{ type: "content", content: { type: "text", text } }];
    store.applySessionUpdate("s-u", {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "run",
      status: "in_progress",
      content: content("q".repeat(9000)),
    });
    store.applySessionUpdate("s-u", { sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed" });
    expect(store.getSession("s-u")!.activeTurn!.toolCalls[0]!.resultTextCut).toBe(2048);
    store.applySessionUpdate("s-u", { sessionUpdate: "tool_call_update", toolCallId: "t", content: content("short") });
    const tc = store.getSession("s-u")!.activeTurn!.toolCalls[0]!;
    expect(tc.resultText).toBe("short");
    expect(tc.resultTextCut).toBeUndefined();
  });
});

describe("turn end state edge cases", () => {
  it("keeps a call interrupted when a late update still reports it running", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-late-int"));
    store.beginTurn("s-late-int", "run");
    store.applySessionUpdate("s-late-int", {
      sessionUpdate: "tool_call",
      toolCallId: "tc",
      name: "bash",
      title: "Run",
      status: "in_progress",
    });
    store.completeTurn("s-late-int", "cancelled");
    store.applySessionUpdate("s-late-int", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc",
      status: "in_progress",
    });
    const turn = store.getSession("s-late-int")!.entries.find((e) => e.role === "assistant")!;
    expect(turn.toolCalls[0]!.interrupted).toBe(true);
  });

  it("adds no marker for a hidden internal turn", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-hidden"));
    store.beginTurn("s-hidden", "keepalive", { hidden: true });
    store.completeTurn("s-hidden", "cancelled");
    expect(store.getSession("s-hidden")!.entries.some((e) => e.role === "system")).toBe(false);
  });

  it("marks a crash notice as an error and a planned restart as a plain notice", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-crash", { status: "working" }));
    store.markAllInFlightInterrupted("agy acp exited unexpectedly", { tone: "error" });
    expect(store.getSession("s-crash")?.entries.at(-1)).toMatchObject({
      role: "system",
      text: "agy acp exited unexpectedly",
      tone: "error",
    });

    store.upsertSession(makeSession("s-restart", { status: "working" }));
    store.markAllInFlightInterrupted("Restarting agy acp...");
    expect(store.getSession("s-restart")?.entries.at(-1)?.tone).toBeUndefined();
  });
});

describe("agent text reaching the store is free of terminal escapes", () => {
  const OSC52_IN_LINK = "\u001b]8;;http://e\u001b]52;c;cHduZWQ=\u0007X\u0007";

  const CONCEAL = "\u001b[8mHID\u001b[0m";

  const DANGEROUS = /[\u001b\u0007\u009b]/;

  function storeWithSession(): SessionStore {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.beginTurn("s-1", "go");
    return store;
  }

  it("strips escapes from message and thought chunks but keeps layout", () => {
    const store = storeWithSession();
    store.applySessionUpdate("s-1", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `think ${OSC52_IN_LINK}\n${CONCEAL}` },
    });
    store.applySessionUpdate("s-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `a\n\`\`\`\ncode ${CONCEAL}\tx\n\`\`\`` },
    });
    const turn = store.getSession("s-1")!.activeTurn!;
    expect(turn.text).toBe("a\n```\ncode HID\tx\n```");
    for (const block of turn.blocks) {
      if (block.kind === "text" || block.kind === "thought") {
        expect(block.text).not.toMatch(DANGEROUS);
      }
    }
  });

  it("rejects altered command identifiers and cleans descriptions and hints", () => {
    const store = storeWithSession();
    store.applySessionUpdate("s-1", {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "pl\u0000an", description: "invalid" },
        { name: "pl\u001b[31man", description: "invalid" },
        { name: "pl\u202ean", description: "invalid" },
        {
          name: "plan",
          description: `Run ${CONCEAL} plan\u0007`,
          input: { hint: `arg ${OSC52_IN_LINK}` },
        },
      ],
    });
    expect(store.getSession("s-1")!.availableCommands).toEqual([
      { name: "plan", description: "Run HID plan", input: { hint: "arg X" } },
    ]);
  });

  it("strips escapes and controls from tool_call title, summary, command, and subagent role", () => {
    const store = storeWithSession();
    store.applySessionUpdate("s-1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-clean",
      name: "invoke_subagent",
      title: `Run ${CONCEAL}\u0000`,
      args: { Role: `Agent\u001b[31m`, command: `ls\u0007`, toolSummary: `List ${OSC52_IN_LINK}` },
      status: "completed",
    });
    const tc = store.getSession("s-1")!.activeTurn!.toolCalls[0]!;
    expect(tc.title).toBe("Run HID");
    expect(tc.summary).toBe("List X");
    expect(tc.command).toBe("ls");
    expect(tc.subagent).toEqual({ role: "Agent" });
  });

  // Closed sequences in every introducer form, each wrapped as "a<seq>b".
  const CLOSED_SEQUENCES = [
    "\u009b31m",
    "\u001b[31m",
    "\u009d52;c;cHduZWQ=\u0007",
    "\u001b]0;title\u001b\\",
    "\u001b]52;c;cHduZWQ=\u009c",
    "\u001bPq#0;2;0\u001b\\",
    "\u0090q#0;2;0\u009c",
    "\u001b_apc\u001b\\",
    "\u009fapc\u009c",
  ];
  const everySplit = CLOSED_SEQUENCES.flatMap((seq) => {
    const whole = `a${seq}b`;
    const rows: string[][] = [];
    for (let i = 1; i < whole.length; i++) rows.push([whole.slice(0, i), whole.slice(i)]);
    const st = whole.lastIndexOf("\u001b\\");
    if (st > 0) rows.push([whole.slice(0, st), "\u001b", whole.slice(st + 1)]);
    return rows;
  });

  it.each<[string, string[], string]>([
    [
      "7-bit OSC, SGR and CSI",
      ["one \u001b]52;c;cHdu", "ZWQ=\u0007two \u001b", "[8mthree\u001b[", "0m four"],
      "one two three four",
    ],
    ["8-bit CSI", ["a\u009b3", "1mb"], "ab"],
    ["8-bit OSC 52", ["a\u009d52;c;cHdu", "ZWQ=\u0007b"], "ab"],
    ["7-bit DCS", ["a\u001bPq#0;", "2;0\u001b\\b"], "ab"],
    ["8-bit DCS", ["a\u0090q#0;", "2;0\u009cb"], "ab"],
    ["7-bit OSC, 8-bit ST", ["a\u001b]52;c;cHdu", "ZWQ=\u009cb"], "ab"],
    ["8-bit DCS split inside its 7-bit ST", ["a\u0090q\u001b", "\\b"], "ab"],
    ...everySplit.map((chunks): [string, string[], string] => [`split ${JSON.stringify(chunks)}`, chunks, "ab"]),
  ])("joins an escape sequence split across chunks before stripping it (%s)", (_name, chunks, expected) => {
    const store = storeWithSession();
    for (const chunk of chunks) {
      store.applySessionUpdate("s-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
    }
    const turn = store.getSession("s-1")!.activeTurn!;
    expect(turn.text).toBe(expected);
    for (const block of turn.blocks) {
      if (block.kind === "text") expect(block.text).not.toMatch(/[\u001b\u0007\u0090-\u009f]/);
    }
  });

  it.each<[string, "agent_message_chunk" | "agent_thought_chunk", string[], string]>([
    ["an 8-bit CSI", "agent_message_chunk", ["a\u009b31"], "a"],
    ["a 7-bit CSI", "agent_message_chunk", ["a\u001b[31;"], "a"],
    ["an ESC with intermediates", "agent_message_chunk", ["a\u001b("], "a"],
    ["an 8-bit CSI in a thought", "agent_thought_chunk", ["t\u009b3"], "t"],
    ["an unclosed DCS (its body shows)", "agent_message_chunk", ["a\u0090q#0"], "aq#0"],
  ])("releases %s held at the end of the turn", (_name, sessionUpdate, chunks, expected) => {
    const store = storeWithSession();
    for (const chunk of chunks) {
      store.applySessionUpdate("s-1", { sessionUpdate, content: { type: "text", text: chunk } });
    }
    store.completeTurn("s-1", "end_turn");
    const done = store.getSession("s-1")!.entries.at(-1)!;
    const shown =
      sessionUpdate === "agent_thought_chunk"
        ? done.blocks
            .filter((b) => b.kind === "thought")
            .map((b) => b.text)
            .join("")
        : done.text;
    expect(shown).toBe(expected);
  });

  it("joins an 8-bit CSI split across user message chunks", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.applySessionUpdate("s-1", userChunk(text("a\u009b3")));
    store.applySessionUpdate("s-1", userChunk(text("1mb")));
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("ab");
  });

  it("strips escapes from titles, plan entries and diff previews", () => {
    const store = storeWithSession();
    store.applySessionUpdate("s-1", {
      sessionUpdate: "session_info_update",
      title: `Title ${OSC52_IN_LINK}`,
    });
    store.applySessionUpdate("s-1", {
      sessionUpdate: "plan",
      entries: [{ content: `Step ${CONCEAL}`, status: "pending", priority: "high" }],
    });
    store.applySessionUpdate("s-1", {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Edit",
      kind: "edit",
      status: "completed",
      content: [{ type: "diff", path: `a${OSC52_IN_LINK}.ts`, oldText: "a\n", newText: `b ${OSC52_IN_LINK}\n` }],
    });
    const session = store.getSession("s-1")!;
    expect(session.title).toBe("Title X");
    expect(session.taskSteps?.[0]?.title).toBe("Step HID");
    const diff = session.activeTurn!.toolCalls[0]!.diffs![0]!;
    expect(diff.path).toBe("aX.ts");
    expect(session.activeTurn!.toolCalls[0]!.diffPaths).toEqual(["aX.ts"]);
    expect(diff.newText).toBe("b X\n");
  });

  it("strips escapes from config option names and turn errors", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.applySessionUpdate("s-1", {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "m1",
          options: [{ value: "m1", name: `Model ${CONCEAL}`, description: `d ${OSC52_IN_LINK}` }],
        },
      ],
    });
    const model = store.getSession("s-1")!.availableModels?.[0];
    expect(model).toMatchObject({ name: "Model HID", description: "d X" });
    store.beginTurn("s-1", "go");
    store.setSessionError("s-1", `boom \u202e${CONCEAL}`);
    expect(store.getSession("s-1")!.entries.at(-1)?.text).toBe("Turn failed: boom \\u202eHID");
    expect(store.getSession("s-1")!.errorMessage).toBe("boom \\u202eHID");
    store.appendSystemMessage("s-1", "path\u200b");
    expect(store.getSession("s-1")!.entries.at(-1)?.text).toBe("path\\u200b");
  });

  it("keeps text after an unterminated OSC that arrives in its own chunk", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate("s-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("look: \u001b]");
    send(" here is the rest of my answer");
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("look:  here is the rest of my answer");
  });

  it("keeps the lines after an unterminated OSC title once the turn ends", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate("s-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("Setting title \u001b]0;build");
    send("\nAll tests pass");
    store.completeTurn("s-1", "end_turn");
    expect(store.getSession("s-1")!.entries.at(-1)?.text).toBe("Setting title \nAll tests pass");
  });

  it("ends the turn cleanly when a chunk stops inside an escape sequence", () => {
    const store = storeWithSession();
    store.applySessionUpdate("s-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "done \u001b]0;tail text" },
    });
    store.completeTurn("s-1", "end_turn");
    const last = store.getSession("s-1")!.entries.at(-1)!;
    expect(last.text).toBe("done ");
    expect(store.getSession("s-1")!.activeTurn).toBeNull();
  });

  it("joins an escape split around a tool call update", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate("s-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("red \u001b[");
    store.applySessionUpdate("s-1", {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Read",
      kind: "read",
      status: "in_progress",
    });
    send("31mtext");
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("red text");
  });

  it("joins a split escape when the first chunk opens the assistant turn", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    const send = (text: string) =>
      store.applySessionUpdate("s-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("\u001b[");
    send("31mHello");
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("Hello");
  });

  it.each<[string, Record<string, unknown>, (session: SessionState) => string | undefined, string]>([
    ["a message chunk", agentChunk("ls \u202etxt.exe"), (x) => x.activeTurn!.text, "ls \\u202etxt.exe"],
    [
      "a thought chunk",
      { sessionUpdate: "agent_thought_chunk", content: text("hid\u200bden") },
      (x) => x.activeTurn!.blocks.find((b) => b.kind === "thought")?.text,
      "hid\\u200bden",
    ],
    [
      "a plan step",
      { sessionUpdate: "plan", entries: [{ content: "Step \u2066x\u2069", status: "pending", priority: "high" }] },
      (x) => x.taskSteps?.[0]?.title,
      "Step \\u2066x\\u2069",
    ],
    ["a session title", { sessionUpdate: "session_info_update", title: "T\u202eitle" }, (x) => x.title, "T\\u202eitle"],
    [
      "a diff",
      {
        sessionUpdate: "tool_call",
        toolCallId: "d",
        title: "Edit",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "a.ts", oldText: "a\n", newText: "b\ufeff\n" }],
      },
      (x) => x.activeTurn!.toolCalls[0]!.diffs![0]!.newText,
      "b\\ufeff\n",
    ],
    ["Persian prose keeps its ZWNJ", agentChunk("می\u200cخواهم"), (x) => x.activeTurn!.text, "می\u200cخواهم"],
    [
      "the same ZWNJ in a tool result",
      {
        sessionUpdate: "tool_call",
        toolCallId: "r",
        title: "run",
        status: "completed",
        content: [{ type: "content", content: text("می\u200cخواهم") }],
      },
      (x) => x.activeTurn!.toolCalls[0]!.resultText,
      "می\\u200cخواهم",
    ],
  ])("spells out hidden format characters in %s", (_row, update, read, expected) => {
    const store = storeWithSession();
    store.applySessionUpdate("s-1", update);
    expect(read(store.getSession("s-1")!)).toBe(expected);
  });

  it("keeps the prompt the user sent as typed, with its hidden characters, for recall", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.beginTurn("s-1", "rename \u202efdp.exe");
    store.applySessionUpdate("s-1", userChunk(text("replayed \u202ex")));
    const session = store.getSession("s-1")!;
    expect(session.entries.at(-1)?.text).toBe("rename \u202efdp.exe");
    expect(session.activeTurn?.text).toBe("replayed \u202ex");
    // Only the title, a display string, spells it out.
    expect(session.title ?? "").not.toMatch(/\u202e/);
  });

  it("strips escapes from the prompt the user sent but keeps link text and layout", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.beginTurn("s-1", "see \u001b]8;;http://e\u0007link\u001b]8;;\u0007\n\t\u001b[8mHID\u001b[0m");
    const session = store.getSession("s-1")!;
    expect(session.entries.at(-1)?.text).toBe("see link\n\tHID");
    expect(session.firstPrompt).toBe("see link\n\tHID");
  });

  it.each<[string, Array<string | "img" | "agent">, string]>([
    ["OSC 52 and clear-screen in one chunk", ["hi \u001b]52;c;cHduZWQ=\u0007\u001b[2J"], "hi "],
    ["an OSC split across chunks", ["a \u001b]52;c;cHdu", "ZWQ=\u0007b"], "a b"],
    ["a first chunk that is only an unfinished escape", ["\u001b[", "31mHello"], "Hello"],
    ["an unfinished escape before an image", ["look \u001b[", "img", "\u001b[1mafter"], "look [Image #1] after"],
    ["an unfinished escape when the agent answers", ["q \u001b]0;ti", "agent"], "q "],
  ])("strips escapes from replayed user text: %s", (_row, chunks, expected) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    for (const chunk of chunks) {
      store.applySessionUpdate(
        "s-1",
        chunk === "agent"
          ? agentChunk("answer")
          : userChunk(chunk === "img" ? { type: "image", data: "AA", mimeType: "image/png" } : text(chunk)),
      );
    }
    store.completeTurn("s-1", "end_turn");
    const session = store.getSession("s-1")!;
    const user = [...session.entries, ...(session.activeTurn ? [session.activeTurn] : [])].find(
      (e) => e.role === "user",
    )!;
    expect(user.text).toBe(expected);
    expect(user.text).not.toMatch(DANGEROUS);
    if (expected.trim()) expect(session.firstPrompt).toBe(expected);
  });

  it("drops a held user escape when the transcript is reset", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.applySessionUpdate("s-1", userChunk(text("a \u001b[")));
    const turnId = store.getSession("s-1")!.activeTurn!.id;
    store.resetTranscript("s-1");
    store.restoreTranscript("s-1", {
      entries: [],
      activeTurn: { id: turnId, role: "user", text: "", toolCalls: [], blocks: [] },
      taskSteps: null,
    });
    store.applySessionUpdate("s-1", userChunk(text("31mb")));
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("31mb");
  });

  type HeldRow = "user" | "agent_message_chunk" | "agent_thought_chunk";
  const heldUpdate = (kind: HeldRow, chunk: string) =>
    kind === "user" ? userChunk(text(chunk)) : { sessionUpdate: kind, content: { type: "text", text: chunk } };
  const shownText = (store: SessionStore, kind: HeldRow) => {
    const turn = store.getSession("s-1")!.activeTurn!;
    return kind === "agent_thought_chunk"
      ? turn.blocks
          .filter((b) => b.kind === "thought")
          .map((b) => b.text)
          .join("")
      : turn.text;
  };
  const storeFor = (kind: HeldRow) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    if (kind !== "user") store.beginTurn("s-1", "go");
    return store;
  };

  it.each<[HeldRow, "nothing" | "reset" | "remove"]>([
    ["user", "nothing"],
    ["agent_message_chunk", "nothing"],
    ["agent_thought_chunk", "nothing"],
    ["user", "reset"],
    ["agent_message_chunk", "remove"],
  ])("keeps a %s tail to its own store when another store with the same ids does %s", (kind, other) => {
    const a = storeFor(kind);
    const b = storeFor(kind);
    a.applySessionUpdate("s-1", heldUpdate(kind, "x \u001b["));
    b.applySessionUpdate("s-1", heldUpdate(kind, "31mred"));
    expect(shownText(b, kind)).toBe("31mred");
    if (other === "reset") b.resetTranscript("s-1");
    if (other === "remove") b.removeSession("s-1");
    a.applySessionUpdate("s-1", heldUpdate(kind, "31mok"));
    expect(shownText(a, kind)).toBe("x ok");
  });

  it.each<HeldRow>(["user", "agent_message_chunk", "agent_thought_chunk"])(
    "a %s chunk that only finishes a held escape keeps the next first character",
    (kind) => {
      const store = storeFor(kind);
      for (const chunk of ["a \u001b[", "31m", "red"]) store.applySessionUpdate("s-1", heldUpdate(kind, chunk));
      expect(shownText(store, kind)).toBe("a red");
    },
  );

  it("a failed reload drops the replay's held tail when the snapshot comes back", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.resetTranscript("s-1");
    store.applySessionUpdate("s-1", userChunk(text("q \u001b[")));
    const replayTurn = store.getSession("s-1")!.activeTurn!;
    store.restoreTranscript("s-1", { entries: [], activeTurn: { ...replayTurn, text: "" }, taskSteps: null });
    store.applySessionUpdate("s-1", userChunk(text("31mb")));
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("31mb");
  });

  it("forgets a held escape when the transcript is reset", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate("s-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("a \u001b[");
    const turnId = store.getSession("s-1")!.activeTurn!.id;
    store.resetTranscript("s-1");
    store.restoreTranscript("s-1", {
      entries: [],
      activeTurn: { id: turnId, role: "assistant", text: "", toolCalls: [], blocks: [] },
      taskSteps: null,
    });
    send("31mb");
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("31mb");
  });
});

describe("checkout lookups", () => {
  type Held = { cwd: string; resolve: (info: CheckoutInfo) => void };
  function heldReader() {
    const calls: Held[] = [];
    const read = vi.fn((cwd: string) => new Promise<CheckoutInfo>((resolve) => calls.push({ cwd, resolve })));
    return { calls, read };
  }
  const onBranch = (cwd: string, branch: string): CheckoutInfo => ({
    kind: "git",
    cwd,
    toplevel: "/repo",
    commonDir: "/repo/.git",
    branch,
    head: "abc1234",
  });
  const badgeOf = (store: SessionStore, id: string) => store.getBadgeSummaries().find((b) => b.sessionId === id);

  it("coalesces a refresh while one is in flight into one more read, and subscribers see the latest", async () => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    store.upsertSession(makeSession("s1"));
    const emitted: Array<string | null | undefined> = [];
    store.subscribeBadges(() => {
      const checkout = badgeOf(store, "s1")?.checkout;
      emitted.push(checkout?.kind === "git" ? checkout.branch : undefined);
    });
    store.refreshCheckouts();
    store.refreshCheckouts();
    expect(reader.read).toHaveBeenCalledTimes(1);
    reader.calls[0]!.resolve(onBranch("/workspace/s1", "old"));
    await vi.waitFor(() => expect(reader.read).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(emitted.at(-1)).toBe("old"));
    reader.calls[1]!.resolve(onBranch("/workspace/s1", "new"));
    await vi.waitFor(() => expect(emitted.at(-1)).toBe("new"));
    expect(store.getCheckout("/workspace/s1")).toMatchObject({ branch: "new" });
  });

  it.each([
    { row: "a removed session", end: (store: SessionStore) => store.removeSession("s1") },
    { row: "a disposed store", end: (store: SessionStore) => store.dispose() },
  ])("drops the late result of $row", async ({ end }) => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    store.upsertSession(makeSession("s1"));
    store.refreshCheckouts();
    end(store);
    const listener = vi.fn();
    store.subscribeBadges(listener);
    reader.calls[0]!.resolve(onBranch("/workspace/s1", "late"));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getCheckout("/workspace/s1")).toBeUndefined();
    store.refreshCheckouts();
    // A disposed store reads nothing more; after a removal only live sessions are read.
    expect(reader.read).toHaveBeenCalledTimes(1);
  });

  it("refreshes a reopened folder even if its discarded lookup is still running", async () => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    store.upsertSession(makeSession("s1"));
    store.refreshCheckouts();
    store.removeSession("s1");
    store.upsertSession(makeSession("s1"));
    store.refreshCheckouts();
    expect(reader.calls).toHaveLength(1);
    reader.calls[0]!.resolve(onBranch("/workspace/s1", "stale"));
    await vi.waitFor(() => expect(reader.calls).toHaveLength(2));
    expect(badgeOf(store, "s1")?.checkout).toBeUndefined();
    reader.calls[1]!.resolve(onBranch("/workspace/s1", "fresh"));
    await vi.waitFor(() => expect(badgeOf(store, "s1")?.checkout).toMatchObject({ branch: "fresh" }));
  });

  it("limits concurrent reads, keeps extra folders and refreshes a session when its turn completes", async () => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    for (const id of ["a", "b", "c"]) store.upsertSession(makeSession(id));
    store.refreshCheckouts(["/launch"]);
    expect(reader.calls.map((c) => c.cwd)).toEqual(["/workspace/a", "/workspace/b"]);
    reader.calls[0]!.resolve(onBranch("/workspace/a", "x"));
    await vi.waitFor(() => expect(reader.calls).toHaveLength(3));
    for (const call of reader.calls.slice(1)) call.resolve(onBranch(call.cwd, "x"));
    await vi.waitFor(() => expect(reader.calls.map((c) => c.cwd)).toContain("/launch"));
    reader.calls.at(-1)!.resolve({ kind: "folder", cwd: "/launch" });
    await vi.waitFor(() => expect(store.getCheckout("/launch")).toEqual({ kind: "folder", cwd: "/launch" }));
    // Removing a session keeps the extra folder.
    store.removeSession("c");
    expect(store.getCheckout("/launch")).toBeDefined();
    const before = reader.calls.length;
    store.beginTurn("a", "go");
    store.completeTurn("a", "end_turn");
    expect(reader.calls.slice(before).map((c) => c.cwd)).toEqual(["/workspace/a"]);
  });

  it("refreshCheckout reads one folder and keeps the other folders' results", async () => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    store.upsertSession(makeSession("a"));
    store.refreshCheckouts(["/launch"]);
    for (const call of reader.calls) call.resolve(onBranch(call.cwd, "x"));
    await vi.waitFor(() => expect(store.getCheckout("/launch")).toBeDefined());
    store.refreshCheckout("/workspace/a");
    expect(reader.calls.slice(2).map((c) => c.cwd)).toEqual(["/workspace/a"]);
    expect(store.getCheckout("/launch")).toBeDefined();
  });

  it("ensureCheckouts reads only uncached folders without re-reading cached or in-flight ones", async () => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    store.upsertSession(makeSession("a"));
    store.refreshCheckout("/workspace/a");
    expect(reader.calls.map((c) => c.cwd)).toEqual(["/workspace/a"]);

    // Calling ensureCheckouts while /workspace/a is in flight does not schedule a rerun;
    // it only starts the uncached extra folder.
    store.ensureCheckouts(["/saved/b"]);
    expect(reader.calls.map((c) => c.cwd)).toEqual(["/workspace/a", "/saved/b"]);

    reader.calls[0]!.resolve(onBranch("/workspace/a", "main"));
    reader.calls[1]!.resolve(onBranch("/saved/b", "main"));
    await vi.waitFor(() => expect(store.getCheckout("/saved/b")).toBeDefined());

    // Calling ensureCheckouts again with the same folders triggers zero additional reads.
    store.ensureCheckouts(["/saved/b"]);
    expect(reader.calls).toHaveLength(2);

    // Dropping an extra folder retains only active sessions and discards the removed folder.
    store.ensureCheckouts([]);
    expect(store.getCheckout("/saved/b")).toBeUndefined();
    expect(store.getCheckout("/workspace/a")).toBeDefined();
    expect(reader.calls).toHaveLength(2);
  });

  it("does no lookups without a reader", () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession("s1"));
    store.refreshCheckouts(["/launch"]);
    expect(store.getCheckout("/workspace/s1")).toBeUndefined();
    expect(badgeOf(store, "s1")?.checkout).toBeUndefined();
  });
});

const STREAM_UPDATES = ["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"] as const;

function streamFields(session: SessionState): string[] {
  return session.entries.flatMap((entry) => [
    ...(entry.text ? [entry.text] : []),
    ...entry.blocks.flatMap((block) => (block.kind === "text" || block.kind === "thought" ? [block.text] : [])),
  ]);
}

function stepFields(session: SessionState) {
  const block = session.entries[0]!.blocks.find((block) => block.kind === "steps")!;
  const step = block.steps[0]!;
  return [step.title, step.description];
}

describe("property tests: store sanitization and split invariance", () => {
  const NON_TEXT_HANDLERS = new Set(["usage_update", "current_mode_update", "config_option_update"]);
  const TEXT_INGRESSES: ReadonlyArray<{
    name: string;
    handlerKey?: string;
    feed: (store: SessionStore, text: string) => void;
    fields: (session: SessionState) => (string | null | undefined)[];
  }> = [
    ...STREAM_UPDATES.map((sessionUpdate) => ({
      name: sessionUpdate,
      handlerKey: sessionUpdate,
      feed: (store: SessionStore, text: string) =>
        store.applySessionUpdate("s1", { sessionUpdate, content: { type: "text", text } }),
      fields: streamFields,
    })),
    {
      name: "beginTurn",
      feed: (store, text) => store.beginTurn("s1", text),
      fields: (session) => [session.entries[0]!.text],
    },
    ...(["tool_call", "tool_call_update"] as const).map((sessionUpdate) => ({
      name: sessionUpdate,
      handlerKey: sessionUpdate,
      feed: (store: SessionStore, text: string) => {
        if (sessionUpdate === "tool_call_update") {
          store.applySessionUpdate("s1", { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "initial" });
        }
        store.applySessionUpdate("s1", {
          sessionUpdate,
          toolCallId: "tc-1",
          name: "invoke_subagent",
          title: text,
          rawInput: { Role: text, command: text, toolSummary: text },
          status: "completed",
          content: [
            { type: "content", content: { type: "text", text } },
            { type: "diff", path: text, oldText: text, newText: text },
          ],
        });
      },
      fields: (session: SessionState) => {
        const call = session.entries[0]!.toolCalls[0]!;
        const diff = call.diffs![0]!;
        return [
          call.title,
          call.summary,
          call.command,
          call.subagent?.role,
          call.resultText,
          call.diffPaths?.[0],
          diff.path,
          diff.oldText,
          diff.newText,
        ];
      },
    })),
    {
      name: "plan",
      handlerKey: "plan",
      feed: (store, text) =>
        store.applySessionUpdate("s1", {
          sessionUpdate: "plan",
          entries: [{ content: text, description: text, status: "in_progress" }],
        }),
      fields: stepFields,
    },
    {
      name: "update_steps",
      handlerKey: "tool_call",
      feed: (store, text) =>
        store.applySessionUpdate("s1", {
          sessionUpdate: "tool_call",
          toolCallId: "steps",
          name: "update_steps",
          rawInput: { steps: [{ title: text, description: text }] },
        }),
      fields: stepFields,
    },
    {
      name: "session_info_update",
      handlerKey: "session_info_update",
      feed: (store, text) => store.applySessionUpdate("s1", { sessionUpdate: "session_info_update", title: text }),
      fields: (session) => [session.title],
    },
    {
      name: "available_commands_update",
      handlerKey: "available_commands_update",
      feed: (store, text) =>
        store.applySessionUpdate("s1", {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "cmd", description: text, input: { hint: text } }],
        }),
      fields: (session) => {
        const command = session.availableCommands[0]!;
        return [command.description, command.input?.hint];
      },
    },
  ];

  it("covers every handler registered in SESSION_UPDATE_HANDLERS", () => {
    const covered = new Set<string>([
      ...NON_TEXT_HANDLERS,
      ...TEXT_INGRESSES.map((row) => row.handlerKey).filter((k): k is string => k !== undefined),
    ]);
    for (const key of Object.keys(SESSION_UPDATE_HANDLERS)) {
      expect(covered.has(key), `Missing property row for SESSION_UPDATE_HANDLERS.${key}`).toBe(true);
    }
  });

  it.each(TEXT_INGRESSES)("sanitizes finalized display fields for $name", ({ feed, fields }) => {
    fc.assert(
      fc.property(terminalTextArb, (input) => {
        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(makeSession("s1"));
        // Keep even all-control samples observable in fields that reject empty strings.
        feed(store, `marker${input}`);
        store.completeTurn("s1", "end_turn");
        const session = store.getSession("s1")!;
        const displayed = fields(session);
        expect(displayed.length).toBeGreaterThan(0);
        for (const text of displayed) {
          expect(text).toMatch(/^marker/);
          expect(text).not.toMatch(FORBIDDEN_CONTROL_RE);
        }
      }),
      { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
    );
  });

  it.each(STREAM_UPDATES)("matches whole and split chunk delivery for %s", (updateKind) => {
    fc.assert(
      fc.property(splitIntoChunksArb(terminalTextArb, 8), ({ full, chunks }) => {
        const wholeStore = new SessionStore({ badgeThrottleMs: 0 });
        wholeStore.upsertSession(makeSession("s1"));
        wholeStore.applySessionUpdate("s1", { sessionUpdate: updateKind, content: { type: "text", text: full } });
        wholeStore.completeTurn("s1", "end_turn");

        const splitStore = new SessionStore({ badgeThrottleMs: 0 });
        splitStore.upsertSession(makeSession("s1"));
        for (const chunk of chunks) {
          splitStore.applySessionUpdate("s1", { sessionUpdate: updateKind, content: { type: "text", text: chunk } });
        }
        splitStore.completeTurn("s1", "end_turn");

        const wholeText = streamFields(wholeStore.getSession("s1")!);
        const splitText = streamFields(splitStore.getSession("s1")!);
        expect(splitText).toEqual(wholeText);
        for (const text of splitText) expect(text).not.toMatch(FORBIDDEN_CONTROL_RE);
      }),
      { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
    );
  });
});
