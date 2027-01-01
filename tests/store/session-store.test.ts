import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import type { CheckoutInfo } from "../../src/acp/git-checkout.js";
import type { SessionId } from "../../src/domain/ids.js";
import { parseSessionId } from "../../src/domain/ids.js";
import { extractQuestions, findLastPendingAskQuestion } from "../../src/store/ask-question.js";
import { completedBreakdown, contextBreakdown } from "../../src/store/context-breakdown.js";
import { createInMemorySessionMetaStore, createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { sessionViolation } from "../../src/store/session-invariants.js";
import { SessionStore, type TurnCompletedEvent } from "../../src/store/session-store.js";
import { FIRST_PROMPT_TITLE_MAX_CHARS, resolveSessionDisplayTitle } from "../../src/store/session-title.js";
import { mapStatusToBadge } from "../../src/store/session-transitions.js";
import { SESSION_UPDATE_HANDLERS } from "../../src/store/session-updates.js";
import { parseToolCall } from "../../src/store/tool-call-model.js";
import {
  exportTranscriptHtml,
  exportTranscriptJson,
  exportTranscriptMarkdown,
  writeTranscript,
} from "../../src/store/transcript-export.js";
import type {
  PendingPermission,
  SessionState,
  ToolCallRecord,
  ToolCallStatus,
  TurnUsage,
} from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";
import { absPath, sid } from "../helpers/ids.js";
import { longCommands, modelClock, modelRunOptions } from "../helpers/model-runs.js";
import {
  FORBIDDEN_CONTROL_RE,
  PROPERTY_RUNS,
  PROPERTY_SEED,
  splitIntoChunksArb,
  terminalTextArb,
} from "../helpers/terminal-text-arb.js";

it.each([true, false])("exports retained tool blocks in order with loss markers (raw output %s)", (raw) => {
  const session = makeSession("large");
  const newText = "kept-line\x1b[31m\n" + ("d".repeat(239) + "\n").repeat(300);
  const output = "start" + "x".repeat(66000) + "end";
  const tool = parseToolCall({
    toolCallId: "t",
    name: "execute",
    rawInput: { command: output },
    rawOutput: { output: raw ? output : " " },
    content: [
      { type: "diff", path: "file", newText },
      { type: "content", content: { type: "text", text: "fallback" + output } },
    ],
  });
  const diff = tool.diffs![0]!.precomputed!;
  expect(diff.omittedOps).toBeGreaterThan(0);
  session.entries = [
    assistantEntry({
      text: "firstsecond",
      blocks: [
        { kind: "text", text: "first" },
        { kind: "tool_call", toolCallId: "t" },
        { kind: "text", text: "second" },
        { kind: "tool_call", toolCallId: "t" },
      ],
      toolCalls: [tool],
    }),
  ];
  expect(contextBreakdown(session)).toMatchObject({
    diff: "kept-line".length + (diff.ops.length - 1) * 239,
    tool: (raw ? tool.outputText : tool.resultText)!.length,
  });
  for (const format of [exportTranscriptHtml, exportTranscriptJson, exportTranscriptMarkdown]) {
    const result = format(session);
    expect(result.match(/kept-line/g)).toHaveLength(1);
    expect(result.indexOf("first")).toBeLessThan(result.indexOf("kept-line"));
    expect(result.indexOf("second")).toBeGreaterThan(result.indexOf("kept-line"));
    expect(result.includes("31m")).toBe(false);
    expect(result.includes("fallback")).toBe(!raw);
    expect(result.match(/middle not kept/g)).toHaveLength(2);
    expect(result.includes(String(diff.omittedOps))).toBe(true);
  }
});

it("reuses completed counts across streaming chunks and resets on transcript replacement", () => {
  const history = assistantEntry({ id: "old", text: "old" });
  const read = vi.fn(() => history.text);
  const entries = [
    {
      ...history,
      get text() {
        return read();
      },
    },
    assistantEntry({ id: "live", text: "stale" }),
  ];
  const completed = completedBreakdown(entries, "live");
  expect(read).toHaveBeenCalledTimes(1);
  for (const text of ["a", "ab", "abc"]) {
    const activeTurn = assistantEntry({ id: "live", text });
    expect(contextBreakdown({ entries, activeTurn }, completed).reply).toBe(3 + text.length);
  }
  expect(read).toHaveBeenCalledTimes(1);
  expect(contextBreakdown({ entries: [], activeTurn: null }).reply).toBe(0);
});

it("exports only visible text and counts an active reply once", async () => {
  const session = makeSession("s");
  expect(contextBreakdown(session).reply).toBe(0);
  session.entries.push({ role: "system", id: "hidden", hidden: true, text: "secret", blocks: [], toolCalls: [] });
  session.activeTurn = {
    role: "assistant",
    id: "live",
    text: "<script>",
    blocks: [
      { kind: "text", text: "<script>" },
      { kind: "thought", text: "idea" },
    ],
    toolCalls: [
      {
        toolCallId: "t",
        title: "tool",
        name: "tool",
        locations: [],
        status: "completed",
        rawInput: "secret",
        outputText: "done",
        diffs: [{ path: "a", oldText: "old", newText: "new" }],
      },
    ],
  };
  expect(contextBreakdown(session)).toMatchObject({ reply: 8, thought: 4, tool: 4, diff: 6 });
  for (const format of [exportTranscriptHtml, exportTranscriptJson, exportTranscriptMarkdown]) {
    const result = format(session, { title: "abc\x1b[31m" });
    expect(result).not.toMatch(/secret|31m/);
    for (const word of ["script", "idea", "done", "old"])
      expect(result.match(new RegExp("\\b" + word + "\\b", "g"))).toHaveLength(1);
  }
  expect(exportTranscriptHtml(session)).not.toContain("<script>");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-export-"));
  try {
    session.cwd = absPath(dir);
    session.sessionId = sid("../../escape");
    await expect(writeTranscript(session, undefined, "md", "missing/foo")).rejects.toThrow();
    const file = await writeTranscript(session, undefined, "md");
    expect(path.dirname(file)).toBe(dir);
    await expect(writeTranscript(session, undefined, "md")).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function makeSession(sessionId: string, overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid(sessionId),
    cwd: absPath(`/workspace/${sessionId}`),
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

type TurnPhase = "idle" | "thinking" | "waiting_approval" | "interrupted" | "done";
interface SessionModel {
  open: Map<SessionId, TurnPhase>;
  closed: Set<SessionId>;
  active: SessionId | null;
  executed: number;
  trace: string[];
  clock: ReturnType<typeof modelClock>;
}

const actions = {
  closed: ["open"],
  idle: ["send", "send", "switch", "replay", "close", "crash"],
  thinking: ["permission", "permission", "switch", "cancel", "finish", "crash", "close"],
  waiting_approval: ["answer", "answer", "switch", "cancel", "crash", "close"],
} as const;

function sessionCommand(
  id: SessionId,
  choice: number,
): fc.Command<SessionModel, SessionStore> & { [fc.cloneMethod](): fc.Command<SessionModel, SessionStore> } {
  let label = "";
  return {
    [fc.cloneMethod]: () => sessionCommand(id, choice),
    check: () => true,
    toString: () => label,
    run(model, store) {
      const phase = model.open.get(id);
      const options = actions[phase === "interrupted" || phase === "done" ? "idle" : (phase ?? "closed")];
      const action = options[choice % options.length]!;
      label = `${action}(${id},${choice})`;
      model.executed++;
      model.trace.push(label);
      model.clock.advance(1);
      switch (action) {
        case "open":
          model.closed.delete(id);
          model.open.set(id, "idle");
          store.upsertSession(makeSession(id));
          break;
        case "switch":
          model.active = id;
          store.setActiveSession(id);
          break;
        case "send":
          model.open.set(id, "thinking");
          store.beginTurn(id, `prompt ${model.executed}`);
          break;
        case "permission":
          model.open.set(id, "waiting_approval");
          store.setPendingPermission(id, { sessionId: id, toolCallId: "tool", title: "Run", options: [] });
          break;
        case "answer":
          model.open.set(id, "thinking");
          store.setPendingPermission(id, null);
          break;
        case "finish":
        case "cancel":
          model.open.set(id, action === "finish" ? "done" : "interrupted");
          store.completeTurn(id, action === "finish" ? "end_turn" : "cancelled");
          break;
        case "replay":
          model.open.set(id, "idle");
          store.resetTranscript(id);
          store.beginLoad(id);
          store.applySessionUpdate(id, userChunk(text("history")));
          store.applySessionUpdate(id, agentChunk("reply"));
          store.finishLoad(id, META, { replayed: false });
          expect(store.getSession(id)?.entries.map((entry) => entry.text)).toEqual(["history", "reply"]);
          break;
        case "crash":
          store.markAllInFlightInterrupted("crash");
          for (const [key, state] of model.open) {
            if (state === "thinking" || state === "waiting_approval") model.open.set(key, "interrupted");
          }
          for (const closed of model.closed) {
            store.applySessionUpdate(closed, agentChunk("late reply"));
            store.finishLoad(closed, META, { replayed: true });
            assert.equal(store.getSession(closed), undefined);
          }
          for (const session of store.listSessions()) {
            store.beginLoad(session.sessionId);
            store.finishLoad(session.sessionId, META, { replayed: true });
          }
          break;
        case "close":
          model.open.delete(id);
          model.closed.add(id);
          if (model.active === id) model.active = model.open.keys().next().value ?? null;
          store.removeSession(id);
          break;
      }
      store.assertInvariants();
      assert.equal(store.getActiveSessionId(), model.active);
      assert.deepEqual(
        store.listSessions().map((s) => [s.sessionId, s.status, s.activeTurn !== null, s.pendingPermission?.sessionId]),
        Array.from(model.open, ([key, state]) => [
          key,
          state,
          state === "thinking" || state === "waiting_approval",
          state === "waiting_approval" ? key : undefined,
        ]),
      );
    },
  };
}

describe("SessionStore", () => {
  it("matches an independent model of open sessions and turns through crash recovery", () => {
    const command = fc
      .tuple(fc.constantFrom("a", "b", "c"), fc.nat(41))
      .map(([id, choice]) => sessionCommand(sid(id), choice));
    const counts: number[] = [];
    const traces: string[][] = [];
    const runModel = (options: ReturnType<typeof modelRunOptions>) =>
      fc.assert(
        fc.property(longCommands(command), (commands) => {
          const clock = modelClock();
          const model: SessionModel = {
            open: new Map(),
            closed: new Set(),
            active: null,
            executed: 0,
            trace: [],
            clock,
          };
          const real = new SessionStore({
            now: clock.now,
            onInvariantViolation(message) {
              throw new Error(message);
            },
          });
          try {
            fc.modelRun(() => ({ model, real }), commands);
            counts.push(model.executed);
            traces.push(model.trace);
          } finally {
            real.dispose();
          }
        }),
        options,
      );
    runModel(modelRunOptions());
    if (!process.env.FC_PATH) {
      expect(Math.min(...counts)).toBeGreaterThanOrEqual(50);
      expect(Math.max(...counts)).toBeLessThanOrEqual(100);
      const firstTrace = traces[0];
      traces.length = 0;
      runModel(modelRunOptions({ numRuns: 1 }));
      expect(traces[0]).toEqual(firstTrace);
    }
  });

  it.fails("attributes a violation in a completed async callback to the owning test", async () => {
    const store = new SessionStore();
    await Promise.resolve()
      .then(() => {
        store.upsertSession(
          makeSession("s", {
            pendingPermission: {
              sessionId: sid("other"),
              toolCallId: "t",
              title: "Run",
              options: [],
            },
          }),
        );
      })
      .catch(() => {});
  });

  it("checks the active ID after removal and permits selecting a Builder for approval", () => {
    const report = vi.fn();
    const store = new SessionStore({ onInvariantViolation: report });
    const builder = makeSession("builder", { role: "builder", parentSessionId: sid("planner") });
    store.upsertSession(makeSession("planner", { role: "planner" }));
    store.upsertSession(builder);
    store.setPendingPermission(builder.sessionId, {
      sessionId: builder.sessionId,
      toolCallId: "t",
      title: "Run",
      options: [],
    });
    store.setActiveSession(builder.sessionId);
    store.assertInvariants();
    store.removeSession(builder.sessionId);
    expect(store.getActiveSessionId()).toBe("planner");
    expect(report).not.toHaveBeenCalled();
    Object.assign(store, { activeSessionId: sid("missing") });
    store.removeSession(sid("planner"));
    expect(report).toHaveBeenCalledOnce();
    expect(() => store.assertInvariants()).toThrow(/active/i);
  });

  it("reports an invalid snapshot once even when the diagnostic listener updates the store", () => {
    const report = vi.fn(() => store.appendSystemMessage(sid("s"), "notice"));
    const store = new SessionStore({ onInvariantViolation: report });
    store.upsertSession(
      makeSession("s", {
        pendingPermission: {
          sessionId: sid("other"),
          toolCallId: "t",
          title: "Run",
          options: [],
        },
      }),
    );
    expect(report).toHaveBeenCalledOnce();
    expect(() => store.assertInvariants()).toThrow(/permission/i);
  });

  it("checks a completed batch once and leaves historical tools untouched while streaming", () => {
    const report = vi.fn(() => store.listSessions().map((session) => session.status));
    const store = new SessionStore({ onInvariantViolation: report });
    const readTools = vi.fn(() => []);
    const history = assistantEntry();
    Object.defineProperty(history, "toolCalls", { get: readTools });
    for (const id of ["first", "second"]) {
      store.upsertSession(makeSession(id, { entries: [history] }));
      store.beginTurn(sid(id), "go");
      store.applySessionUpdate(sid(id), agentChunk("chunk"));
    }
    expect(readTools).not.toHaveBeenCalled();
    Object.assign(store, { activeSessionId: sid("missing") });
    store.markAllInFlightInterrupted("crash");
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveReturnedWith(["interrupted", "interrupted"]);
  });

  it("isolates background chunk updates from subscribeActive and throttles subscribeBadges by 150ms", () => {
    vi.useFakeTimers();

    const store = new SessionStore();
    const active = makeSession("s-active");
    const background = makeSession("s-bg", { title: "Background job" });

    store.upsertSession(active);
    store.upsertSession(background);
    store.setActiveSession(sid("s-active"));

    const activeListener = vi.fn();
    const badgeListener = vi.fn();
    const unsubActive = store.subscribeActive(activeListener);
    const unsubBadges = store.subscribeBadges(badgeListener);

    store.beginTurn(sid("s-bg"), "run tests");
    store.applySessionUpdate(sid("s-bg"), {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking... " },
    });
    store.applySessionUpdate(sid("s-bg"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Chunk 1 " },
    });
    store.applySessionUpdate(sid("s-bg"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Chunk 2" },
    });

    expect(activeListener).not.toHaveBeenCalled();
    expect(badgeListener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(149);
    expect(badgeListener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(badgeListener).toHaveBeenCalledTimes(1);

    const bgState = store.getSession(sid("s-bg"));
    expect(bgState?.status).toBe("thinking");
    expect(bgState?.activeTurn?.text).toBe("Chunk 1 Chunk 2");
    expect(bgState?.activeTurn?.blocks.find((b) => b.kind === "thought")).toMatchObject({
      kind: "thought",
      text: "Thinking... ",
    });

    for (let i = 0; i < 5; i++) store.applySessionUpdate(sid("s-bg"), agentChunk("x"));
    vi.advanceTimersByTime(1000);
    expect(badgeListener).toHaveBeenCalledTimes(1);

    store.completeTurn(sid("s-bg"), "end_turn", {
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

    store.beginTurn(sid("s-active"), "hello");
    expect(activeListener).toHaveBeenCalledTimes(1);
    store.applySessionUpdate(sid("s-active"), {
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

    const store1 = new SessionStore();
    store1.upsertSession(makeSession("s1"));
    store1.setActiveSession(sid("s1"));
    store1.beginTurn(sid("s1"), "help me choose");

    store1.applySessionUpdate(sid("s1"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-1",
      name: "ask_question",
      title: "Ask question",
      args: { questions },
    });
    expect(store1.getActiveSession()?.status).toBe("working");

    store1.applySessionUpdate(sid("s1"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ask-1",
      status: "pending",
    });
    store1.applySessionUpdate(sid("s1"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Pick a color:\n- [1] Red\n- [2] Blue" },
    });
    store1.completeTurn(sid("s1"), "end_turn");

    store1.assertInvariants();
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

    store1.restoreAskQuestionChoices(sid("s1"));
    const restored = store1.getActiveSession()!;
    expect(restored.status).toBe("idle");
    expect(restored.entries[1]?.hideNumberedChoices).toBe(false);
    expect(restored.entries[1]?.toolCalls[0]?.status).toBe("pending");

    const store2 = new SessionStore();
    store2.upsertSession(makeSession("s2"));
    store2.setActiveSession(sid("s2"));
    store2.beginTurn(sid("s2"), "choose");
    store2.applySessionUpdate(sid("s2"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-2",
      name: "ask_question",
      title: "Ask question",
      status: "pending",
      rawInput: { questions },
    });
    store2.completeTurn(sid("s2"), "end_turn");
    expect(store2.getActiveSession()?.status).toBe("waiting_input");

    store2.markAskQuestionAnswered(sid("s2"));
    const answered = store2.getActiveSession()!;
    expect(answered.status).not.toBe("waiting_input");
    expect(answered.status).toBe("idle");
    expect(answered.entries[1]?.toolCalls[0]?.status).toBe("answered");
    expect(answered.entries[1]?.hideNumberedChoices).toBe(true);

    const store3 = new SessionStore();
    store3.upsertSession(makeSession("s3"));
    store3.beginTurn(sid("s3"), "hi");
    store3.applySessionUpdate(sid("s3"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-bad",
      name: "ask_question",
      title: "Ask question",
      status: "pending",
      args: { questions: [] },
    });
    store3.completeTurn(sid("s3"), "end_turn");
    expect(store3.getSession(sid("s3"))?.status).toBe("done");
    expect(store3.getSession(sid("s3"))?.entries[1]?.hideNumberedChoices).toBeUndefined();
  });

  it("transitions in-flight sessions to interrupted on markAllInFlightInterrupted while leaving idle untouched", () => {
    const store = new SessionStore();
    const perm: PendingPermission = {
      sessionId: sid("s-approval"),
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
    store.setPendingPermission(sid("s-approval"), perm);
    store.upsertSession(makeSession("s-idle", { status: "idle" }));
    store.upsertSession(makeSession("s-waiting-input", { status: "waiting_input" }));
    store.setActiveSession(sid("s-idle"));

    const activeListener = vi.fn();
    store.subscribeActive(activeListener);

    const idleBefore = store.getSession(sid("s-idle"));
    const interrupted = store.markAllInFlightInterrupted("agy acp exited unexpectedly");

    expect(interrupted).toEqual(["s-thinking", "s-working", "s-approval"]);
    expect(activeListener).not.toHaveBeenCalled();

    expect(store.getSession(sid("s-thinking"))?.status).toBe("interrupted");
    expect(store.getSession(sid("s-thinking"))?.entries.at(-1)).toMatchObject({
      role: "system",
      text: "agy acp exited unexpectedly",
    });

    const workingAfter = store.getSession(sid("s-working"))!;
    expect(workingAfter.status).toBe("interrupted");
    expect(workingAfter.activeTurn).toBeNull();
    expect(workingAfter.entries.map((e) => e.text)).toEqual(["partial output", "agy acp exited unexpectedly"]);

    const approvalAfter = store.getSession(sid("s-approval"))!;
    expect(approvalAfter.status).toBe("interrupted");
    expect(approvalAfter.pendingPermission).toBeNull();

    expect(store.getSession(sid("s-idle"))).toBe(idleBefore);
    expect(store.getSession(sid("s-waiting-input"))?.status).toBe("waiting_input");
  });

  it("applies commands, usage, mode, config options, permissions, and errors accurately", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1"));
    store.setActiveSession(sid("s1"));

    store.applySessionUpdate(sid("s1"), {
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
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "usage_update",
      used: 14200,
      size: 1048576,
    });
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    });
    store.applySessionUpdate(sid("s1"), {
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
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "session_info_update",
      title: "Refactor store",
    });

    const s1 = store.getActiveSession()!;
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

    store.beginTurn(sid("s1"), "edit file");
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      name: "write_file",
      title: "Write file",
      status: "in_progress",
      rawInput: { path: "foo.ts" },
    });
    expect(store.getActiveSession()?.status).toBe("working");

    const req: PendingPermission = {
      sessionId: sid("s1"),
      toolCallId: "tc-1",
      title: "Write foo.ts",
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
    };
    store.setPendingPermission(sid("s1"), req);
    expect(store.getActiveSession()?.status).toBe("waiting_approval");

    store.setPendingPermission(sid("s1"), null);
    expect(store.getActiveSession()?.status).toBe("working");

    store.applySessionUpdate(sid("s1"), {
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
    store.completeTurn(sid("s1"), "end_turn", usage);
    expect(store.getActiveSession()?.status).toBe("done");
    expect(store.getActiveSession()?.turnUsage).toEqual(usage);

    store.setSessionError(sid("s1"), "session/load failed");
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
    store.setActiveSession(sid("s1"));
    const badges = store.getBadgeSummaries();
    expect(store.getBadgeSummaries()).toBe(badges);

    store.removeSession(sid("missing"));
    expect(store.listSessions()).toHaveLength(2);
    expect(store.getBadgeSummaries()).toBe(badges);

    store.removeSession(sid("s1"));
    expect(store.getActiveSession()?.sessionId).toBe("s2");
    expect(store.listSessions()).toHaveLength(1);

    store.removeSession(sid("s2"));
    expect(store.getActiveSession()).toBeNull();
    expect(store.listSessions()).toEqual([]);
  });

  it("tracks open-session MRU through setActiveSession and removeSession separately from badge order", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1"));
    store.upsertSession(makeSession("s2"));
    store.upsertSession(makeSession("s3"));

    store.setActiveSession(sid("s1"));
    expect(store.getSessionMru()).toEqual(["s1"]);
    expect(store.getPreviousSessionId()).toBeNull();

    store.setActiveSession(sid("s3"));
    expect(store.getSessionMru()).toEqual(["s3", "s1"]);
    expect(store.getPreviousSessionId()).toBe("s1");
    expect(store.getBadgeSummaries().map((b) => b.sessionId)).toEqual(["s1", "s2", "s3"]);

    store.setActiveSession(sid("s2"));
    expect(store.getSessionMru()).toEqual(["s2", "s3", "s1"]);
    expect(store.getPreviousSessionId()).toBe("s3");

    store.removeSession(sid("s3"));
    expect(store.getActiveSessionId()).toBe("s2");
    expect(store.getSessionMru()).toEqual(["s2", "s1"]);
    expect(store.getPreviousSessionId()).toBe("s1");

    store.upsertSession(makeSession("s3"));
    store.setActiveSession(sid("s3"));
    store.setActiveSession(sid("s2"));
    expect(store.getSessionMru()).toEqual(["s2", "s3", "s1"]);
    store.removeSession(sid("s2"));
    expect(store.getActiveSessionId()).toBe("s1");
    expect(store.getSessionMru()).toEqual(["s1", "s3"]);
    expect(store.getPreviousSessionId()).toBe("s3");

    store.removeSession(sid("s3"));
    expect(store.getPreviousSessionId()).toBeNull();
    store.removeSession(sid("s1"));
    expect(store.getSessionMru()).toEqual([]);
    expect(store.getPreviousSessionId()).toBeNull();
  });

  it("replays load-after-external-turn.json and multi-chunk turns cleanly on session/load", () => {
    const fixture = JSON.parse(
      fs.readFileSync(new URL("../fixtures/acp/load-after-external-turn.json", import.meta.url), "utf8"),
    ) as { updates: Array<{ params: { update: unknown } }> };
    const store = new SessionStore();
    store.upsertSession(makeSession("s-resume", { modelId: "" }));
    store.setActiveSession(sid("s-resume"));
    for (const frame of fixture.updates) store.applySessionUpdate(sid("s-resume"), frame.params.update);

    store.applySessionUpdate(sid("s-resume"), userChunk(text("Check ")));
    store.applySessionUpdate(sid("s-resume"), userChunk(text("status")));
    store.applySessionUpdate(sid("s-resume"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-replay-1",
      name: "read_file",
      title: "Read file",
      status: "completed",
    });
    store.applySessionUpdate(sid("s-resume"), agentChunk("All "));
    store.applySessionUpdate(sid("s-resume"), agentChunk("green."));
    expect(store.getSession(sid("s-resume"))!.activeTurn).toMatchObject({
      role: "assistant",
      text: "All green.",
      toolCalls: [expect.objectContaining({ toolCallId: "tc-replay-1", name: "read_file", status: "completed" })],
    });

    store.finishLoad(sid("s-resume"), { ...META, modelId: "m" }, { replayed: false });
    const replayed = store.getSession(sid("s-resume"))!;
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
    store.upsertSession(makeSession("s-replay-tc", { modelId: "" }));
    store.applySessionUpdate(sid("s-replay-tc"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-rep",
      name: "read_file",
      title: "Read",
      status: "completed",
    });
    expect(store.getSession(sid("s-replay-tc"))?.activeTurn?.toolCalls).toHaveLength(1);
    store.finishLoad(sid("s-replay-tc"), META, { replayed: false });
    expect(store.getSession(sid("s-replay-tc"))?.entries[0]?.toolCalls[0]?.toolCallId).toBe("tc-rep");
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
      store.beginTurn(sid("s"), "run");
      store.applySessionUpdate(sid("s"), {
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
      store.completeTurn(sid("s"), "end_turn");
      if (endState === "idle") store.markAskQuestionAnswered(sid("s"));
      expect(store.getSession(sid("s"))?.status).toBe(endState);

      store.applySessionUpdate(sid("s"), { sessionUpdate: "tool_call_update", ...update });
      const after = store.getSession(sid("s"))!;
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
      store.beginTurn(sid("s"), "first");
      store.applySessionUpdate(sid("s"), { sessionUpdate: "tool_call", ...toolCall });
      const startedAt = store.getSession(sid("s"))?.activeTurn?.toolCalls[0]?.startedAt;
      store.completeTurn(sid("s"), stopReason);

      store.beginTurn(sid("s"), "follow-up");
      for (const update of lateUpdates) {
        store.applySessionUpdate(sid("s"), { sessionUpdate: "tool_call_update", ...update });
      }

      const session = store.getSession(sid("s"))!;
      expect(session.activeTurn?.toolCalls ?? []).toEqual([]);
      const turn1Call = session.entries.flatMap((e) => e.toolCalls).find((c) => c.toolCallId === toolCall.toolCallId);
      expect(turn1Call).toMatchObject({ status: expectedStatus, rawOutput: expectedRawOutput, startedAt });
    },
  );

  it("dispose cancels pending subscribeActivity timers and clears activity listeners", () => {
    vi.useFakeTimers();
    try {
      const store = new SessionStore({ badgeThrottleMs: 50 });
      store.upsertSession(makeSession("s1"));
      const onActivity = vi.fn();
      store.subscribeActivity(onActivity);

      store.applySessionUpdate(sid("s1"), agentChunk("hello"));
      store.dispose();
      vi.advanceTimersByTime(200);
      expect(onActivity).not.toHaveBeenCalled();

      store.applySessionUpdate(sid("s1"), agentChunk("after"));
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

    store.beginTurn(sid("0b720136-543b-4c7d-9b3e-1234567890ab"), "Fix header title");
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
      store.setActiveSession(sid("s-1"));

      const activeListener = vi.fn();
      const localMetaListener = vi.fn();
      store.subscribeActive(activeListener);
      store.subscribeLocalMeta(localMetaListener);

      const metaBefore = store.getAllLocalMeta();
      expect(store.getAllLocalMeta()).toBe(metaBefore);

      store.setSessionLocalTitle(sid("s-1"), "  My Custom Title  ");
      expect(localMetaListener).toHaveBeenCalledTimes(1);
      expect(activeListener).toHaveBeenCalledTimes(1);
      expect(store.getSessionLocalMeta(sid("s-1"))).toMatchObject({
        title: "My Custom Title",
      });
      expect(store.getAllLocalMeta()).not.toBe(metaBefore);
      expect(store.getBadgeSummaries()[0]).toMatchObject({
        sessionId: "s-1",
        overrideTitle: "My Custom Title",
      });

      store.setSessionLocalTitle(sid("s-1"), "   ");
      store.setSessionLocalColor(sid("s-1"), "  ");
      expect(localMetaListener).toHaveBeenCalledTimes(1);
      expect(store.getSessionLocalMeta(sid("s-1"))?.title).toBe("My Custom Title");
      expect(store.getSessionLocalMeta(sid("s-1"))?.color).toBeUndefined();

      store.setSessionLocalTitle(sid("s-2"), "BG Renamed");
      expect(localMetaListener).toHaveBeenCalledTimes(2);
      expect(activeListener).toHaveBeenCalledTimes(1);

      const reloadedStore = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      expect(reloadedStore.getSessionLocalMeta(sid("s-1"))).toMatchObject({
        title: "My Custom Title",
      });
      expect(reloadedStore.getSessionLocalMeta(sid("s-2"))).toMatchObject({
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
      store.applySessionUpdate(
        sid("s-img"),
        chunk === "|" ? agentChunk("ok") : userChunk(chunk === "img" ? image : chunk),
      );
    }
    const entries = store.getSession(sid("s-img"))!.entries.filter((e) => e.role === "user");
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
      apply: (store: SessionStore) => store.applyConfig(sid("s"), { modelId: "x" }),
      expected: { modelId: "x", thoughtLevel: "medium", availableThoughtLevels: levels },
    },
    {
      row: "a single-option configId/value model patch keeps it",
      apply: (store: SessionStore) =>
        store.applySessionUpdate(sid("s"), {
          sessionUpdate: "config_option_update",
          configId: "model",
          value: "gemini-4-carbon",
        }),
      expected: { modelId: "gemini-4-carbon", thoughtLevel: "medium", availableThoughtLevels: levels },
    },
    {
      row: "a model option list with no thought_level clears it",
      apply: (store: SessionStore) =>
        store.applySessionUpdate(sid("s"), {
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
    expect(store.getSession(sid("s"))).toMatchObject(expected);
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

    store.beginTurn(sid("s-stats"), "p1");
    store.completeTurn(sid("s-stats"), "end_turn", undefined);
    store.beginTurn(sid("s-stats"), "p2");
    store.completeTurn(sid("s-stats"), "end_turn", null);
    expect(recorded).toHaveLength(0);

    const usage = {
      inputTokens: 120,
      outputTokens: 80,
      thoughtTokens: 40,
      cachedReadTokens: -10,
    };
    store.beginTurn(sid("s-stats"), "p3");
    store.completeTurn(sid("s-stats"), "end_turn", usage);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      sessionId: "s-stats",
      modelId: "gemini-4-neon",
      effort: "high",
      usage,
    });
    expect(typeof recorded[0]?.ts).toBe("number");

    store.beginTurn(sid("s-stats"), "keepalive", { hidden: true });
    store.completeTurn(sid("s-stats"), "end_turn", { inputTokens: 100, outputTokens: 10, totalTokens: 110 });
    expect(recorded).toHaveLength(1);

    const throwingStore = new SessionStore({
      onTurnCompleted: () => {
        throw new Error("disk full");
      },
    });
    throwingStore.upsertSession(makeSession("s-err"));
    throwingStore.beginTurn(sid("s-err"), "hi");
    expect(() =>
      throwingStore.completeTurn(sid("s-err"), "end_turn", {
        inputTokens: 10,
        outputTokens: 5,
      }),
    ).not.toThrow();
    expect(throwingStore.getSession(sid("s-err"))?.status).toBe("done");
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
    store.finishLoad(sid("s1"), { ...META, modelId: "m" }, { replayed });
    const s = store.getSession(sid("s1"))!;
    expect(s).toMatchObject(expected);
    expect(s.entries.map((e) => e.text)).toEqual(entries);
  });

  it("persists settings on applyConfig and mode updates but never on finishLoad", () => {
    {
      const file = tmpFile("sessions.json");
      const metaStore = createLocalSessionMetaStore(file);
      const store = new SessionStore({ localMetaStore: metaStore });
      store.upsertSession(makeSession("s1", { modelId: "a", modeId: "default" }));
      expect(metaStore.getSessionMeta(sid("s1"))).toMatchObject({ modelId: "a", modeId: "default" });
      store.applyConfig(sid("s1"), { modelId: "claude-opus-5-5" });
      expect(metaStore.getSessionMeta(sid("s1"))?.modelId).toBe("claude-opus-5-5");
      store.applySessionUpdate(sid("s1"), { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      expect(metaStore.getSessionMeta(sid("s1"))?.modeId).toBe("plan");

      store.upsertSession(makeSession("s2", { modelId: "" }));
      store.applySessionUpdate(sid("s2"), { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      store.finishLoad(sid("s2"), { ...META, modelId: "other" }, { replayed: false });
      expect(metaStore.getSessionMeta(sid("s2"))).toBeUndefined();

      metaStore.setSessionSettings(sid("s3"), { modelId: "saved", thoughtLevel: "low", modeId: "plan" });
      store.upsertSession(makeSession("s3", { modelId: "" }));
      store.applySessionUpdate(sid("s3"), { sessionUpdate: "config_option_update", modelId: "agy-model" });
      store.applySessionUpdate(sid("s3"), { sessionUpdate: "current_mode_update", currentModeId: "default" });
      store.finishLoad(sid("s3"), { ...META, modelId: "agy-model" }, { replayed: false });
      expect(metaStore.getSessionMeta(sid("s3"))).toEqual({ modelId: "saved", thoughtLevel: "low", modeId: "plan" });
      store.applyConfig(sid("s3"), { modelId: "later" });
      expect(metaStore.getSessionMeta(sid("s3"))?.modelId).toBe("later");
    }
  });

  it.each<[string, (store: SessionStore) => void]>([
    ["applyConfig", (store) => store.applyConfig(sid("s1"), { modeId: "plan" })],
    [
      "a mode update",
      (store) => store.applySessionUpdate(sid("s1"), { sessionUpdate: "current_mode_update", currentModeId: "plan" }),
    ],
  ])("%s changes the session before saving it, so a failing save loses nothing", (_name, change) => {
    const meta = createInMemorySessionMetaStore();
    const store = new SessionStore({ localMetaStore: meta });
    store.upsertSession(makeSession("s1", { modelId: "a", modeId: "default" }));
    let modeAtSave: string | undefined;
    vi.spyOn(meta, "setSessionSettings").mockImplementation(() => {
      modeAtSave = store.getSession(sid("s1"))?.modeId;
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
      store.upsertSession(makeSession("s1", { modelId: "" }));
      store.abortLoad(sid("s1"));
      store.applyConfig(sid("s1"), { modelId: "b" });
      store.applyConfig(sid("s1"), { modelId: "c" });
      expect(metaStore.getSessionMeta(sid("s1"))?.modelId).toBe("c");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["toString", "valueOf", "constructor", "hasOwnProperty", "__proto__"])(
    "Object.prototype key %s is never an update kind or a local meta entry",
    (key) => {
      const store = new SessionStore();
      store.upsertSession(makeSession("s"));
      const before = store.getSession(sid("s"));
      store.applySessionUpdate(sid("s"), { sessionUpdate: key });
      expect(store.getSession(sid("s"))).toBe(before);
      const parsed = parseSessionId(key);
      if (parsed !== null) {
        expect(store.getSessionLocalMeta(parsed)).toBeUndefined();
      } else {
        expect(parsed).toBeNull();
      }
    },
  );

  it("updates for an unknown session are ignored", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("toString"));
    expect(store.getBadgeSummaries()[0]?.overrideTitle).toBeUndefined();
    const before = store.listSessions();
    store.applySessionUpdate(sid("missing"), agentChunk("x"));
    store.beginTurn(sid("missing"), "x");
    store.completeTurn(sid("missing"), "end_turn", { inputTokens: 1 });
    store.resetTranscript(sid("missing"));
    store.applySessionUpdate(sid("toString"), null);
    expect(store.listSessions()).toEqual(before);
    expect(store.getSession(sid("missing"))).toBeUndefined();
  });

  it("resetTranscript clears entries, the active turn and steps but keeps metadata; restoreTranscript puts them back", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-r", { title: "Keep me" }));
    store.beginTurn(sid("s-r"), "hello");
    const { entries, activeTurn, taskSteps } = store.getSession(sid("s-r"))!;
    store.resetTranscript(sid("s-r"));
    const s = store.getSession(sid("s-r"));
    expect(s?.entries).toEqual([]);
    expect(s?.activeTurn).toBeNull();
    expect(s?.title).toBe("Keep me");

    store.restoreTranscript(sid("s-r"), { entries, activeTurn, taskSteps });
    expect(store.getSession(sid("s-r"))).toMatchObject({ entries, activeTurn, title: "Keep me" });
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
    store.beginTurn(sid("s1"), "go");
    store.setPendingPermission(sid("s1"), {
      requestId: "p1",
      sessionId: sid("s1"),
      toolCallId: "t1",
      title: "Run",
      options: [],
    });
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "agent_thought_chunk",
      content: { text: "hmm" },
    });
    expect(store.getSession(sid("s1"))?.status).toBe("waiting_approval");
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "tool_call",
      toolCallId: "t2",
      name: "read_file",
      title: "Read",
      status: "in_progress",
    });
    expect(store.getSession(sid("s1"))?.status).toBe("waiting_approval");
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
    store.applySessionUpdate(sid("s1"), { sessionUpdate: "session_info_update", title: "Old" });
    expect(store.getSession(sid("s1"))?.title).toBe("Old");
    store.applySessionUpdate(sid("s1"), { sessionUpdate: "session_info_update", title });
    expect(store.getSession(sid("s1"))?.title).toBe(expected);
  });

  it("sums token usage across turns into sessionUsage", () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession("s1"));
    store.beginTurn(sid("s1"), "a");
    store.completeTurn(sid("s1"), "end_turn", {
      inputTokens: 2,
      totalTokens: 3,
    } as TurnUsage);
    store.beginTurn(sid("s1"), "b");
    store.completeTurn(sid("s1"), "end_turn", { inputTokens: 1 } as TurnUsage);
    store.beginTurn(sid("s1"), "c");
    store.completeTurn(sid("s1"), "end_turn", {
      inputTokens: 10,
      outputTokens: 5,
      thoughtTokens: 2,
      totalTokens: 0,
    } as TurnUsage);
    expect(store.getSession(sid("s1"))?.sessionUsage).toMatchObject({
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
    store.beginTurn(sid("s1"), "go");
    store.applySessionUpdate(sid("s1"), agentChunk("partial"));
    const permission = {
      sessionId: "s1",
      toolCallId: "t1",
      title: "Run",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    } as PendingPermission;
    store.setPendingPermission(sid("s1"), permission);
    store.completeTurn(sid("s1"), stopReason);
    const s = store.getSession(sid("s1"))!;
    expect(s.status).toBe(status);
    expect(s.activeTurn).toBeNull();
    expect(s.entries.map((e) => e.text)).toEqual(["go", "partial", ...notice]);
    expect(s.pendingPermission).toEqual(permissionKept ? permission : null);
  });

  it("rejects invalid usage_update payloads (NaN, Infinity, negative, or zero size)", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-usage"));
    store.applySessionUpdate(sid("s-usage"), {
      sessionUpdate: "usage_update",
      used: 500,
      size: 1000,
    });
    const validSnap = store.getSession(sid("s-usage"));
    expect(validSnap?.contextUsage).toEqual({ used: 500, size: 1000 });

    for (const bad of [
      { used: Number.NaN, size: 1000 },
      { used: 100, size: Number.POSITIVE_INFINITY },
      { used: -1, size: 1000 },
      { used: 100, size: -5 },
      { used: 100, size: 0 },
    ]) {
      store.applySessionUpdate(sid("s-usage"), { sessionUpdate: "usage_update", ...bad });
      expect(store.getSession(sid("s-usage"))).toBe(validSnap);
    }

    store.applySessionUpdate(sid("s-usage"), {
      sessionUpdate: "usage_update",
      used: 0,
      size: 2000,
    });
    expect(store.getSession(sid("s-usage"))?.contextUsage).toEqual({ used: 0, size: 2000 });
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
    store.upsertSession(makeSession("s1", { cwd: absPath("/repo") }));
    store.setActiveSession(sid("s1"));
    store.beginTurn(sid("s1"), "hello");

    let activeCalls = 0;
    const unsub = store.subscribeActive(() => {
      activeCalls += 1;
    });
    for (let i = 0; i < 50; i += 1) {
      store.applySessionUpdate(sid("s1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `tok${i} ` },
      });
    }
    expect(activeCalls).toBeLessThanOrEqual(2);
    expect(store.getActiveSession()?.activeTurn?.text).toContain("tok49");

    store.setPendingPermission(sid("s1"), {
      sessionId: sid("s1"),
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
    store.upsertSession(makeSession("s1", { cwd: absPath("/repo"), modelId: "gemini-4-neon", modeId: "auto" }));
    expect(metaEmits).toBeGreaterThan(0);

    store.setSessionAdditionalDirectories(sid("s1"), [absPath("/extra")]);
    store.setSessionLocalColor(sid("s1"), "cyan");
    store.setSessionLocalColor(sid("s1"), undefined);
    expect(store.getSessionLocalMeta(sid("s1"))?.additionalDirectories).toEqual(["/extra"]);
    expect(store.getSessionLocalMeta(sid("s1"))?.modelId).toBe("gemini-4-neon");
    unsub();
  });

  it("empty chunks, unchanged usage_update, and status-only update_steps preserve identities", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1", { cwd: absPath("/repo") }));
    store.setActiveSession(sid("s1"));
    store.beginTurn(sid("s1"), "hi");
    store.applySessionUpdate(sid("s1"), { sessionUpdate: "usage_update", used: 100, size: 1000 });
    const snap = store.getActiveSession();

    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
    });
    store.applySessionUpdate(sid("s1"), { sessionUpdate: "usage_update", used: 100, size: 1000 });
    expect(store.getActiveSession()).toBe(snap);

    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-steps",
      name: "update_steps",
      title: "update_steps",
      rawInput: { steps: [{ title: "Step A", status: "in_progress" }] },
    });
    const firstSteps = store.getSession(sid("s1"))?.taskSteps;
    store.applySessionUpdate(sid("s1"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps",
      status: "completed",
    });
    expect(store.getSession(sid("s1"))?.taskSteps).toBe(firstSteps);
    expect(store.getSession(sid("s1"))?.activeTurn?.toolCalls[0]?.hasValidSteps).toBe(true);
  });

  it("stamps live turns with timestamps and thought durations but never replayed history", () => {
    let now = 1_700_000_000_000;
    const store = new SessionStore({ now: () => now });
    store.upsertSession(makeSession("s-ts"));
    store.beginTurn(sid("s-ts"), "hello");

    const during = store.getSession(sid("s-ts"))!;
    expect(during.entries[0]?.timestamp).toBe(1_700_000_000_000);
    expect(during.activeTurn?.timestamp).toBeUndefined();

    now = 1_700_000_060_000;
    store.applySessionUpdate(sid("s-ts"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "world" },
    });
    store.completeTurn(sid("s-ts"), "end_turn");

    const after = store.getSession(sid("s-ts"))!;
    expect(after.entries[1]?.timestamp).toBe(1_700_000_060_000);

    store.upsertSession(makeSession("s-replay"));
    store.applySessionUpdate(sid("s-replay"), {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "old user" },
    });
    store.applySessionUpdate(sid("s-replay"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "old assistant" },
    });
    store.finishLoad(sid("s-replay"), META, { replayed: true });
    const replayed = store.getSession(sid("s-replay"))!;
    for (const entry of replayed.entries) {
      expect(entry.timestamp).toBeUndefined();
    }

    now = 10_000;
    store.upsertSession(makeSession("s-thought"));
    store.beginTurn(sid("s-thought"), "think about this");

    now = 12_000;
    store.applySessionUpdate(sid("s-thought"), {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "step 1 " },
    });
    now = 15_000;
    store.applySessionUpdate(sid("s-thought"), {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "step 2" },
    });
    now = 20_000;
    store.applySessionUpdate(sid("s-thought"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Done." },
    });
    store.completeTurn(sid("s-thought"), "end_turn");

    const assistant = store.getSession(sid("s-thought"))!.entries[1]!;
    const thought = assistant.blocks[0]!;
    expect(thought.kind).toBe("thought");
    if (thought.kind === "thought") {
      expect(thought.startedAt).toBe(12_000);
      expect(thought.endedAt).toBe(20_000);
    }

    store.upsertSession(makeSession("s-replay-thought"));
    store.beginLoad(sid("s-replay-thought"));
    store.applySessionUpdate(sid("s-replay-thought"), {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "old thought" },
    });
    store.applySessionUpdate(sid("s-replay-thought"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "old answer" },
    });
    store.finishLoad(sid("s-replay-thought"), META, { replayed: false });
    const replayedThought = store.getSession(sid("s-replay-thought"))!.entries[0]?.blocks[0];
    expect(replayedThought?.kind).toBe("thought");
    if (replayedThought?.kind === "thought") {
      expect(replayedThought.startedAt).toBeUndefined();
      expect(replayedThought.endedAt).toBeUndefined();
    }
  });

  it("timestamps live tool starts once and never synthesizes replay times", () => {
    let now = 1234;
    const store = new SessionStore({ now: () => now });
    const id = sid("timed");
    store.upsertSession(makeSession("timed"));
    store.beginTurn(id, "start");
    const call = { sessionUpdate: "tool_call", toolCallId: "a", name: "read_file", status: "in_progress" };
    store.applySessionUpdate(id, call);
    now = 9999;
    store.applySessionUpdate(id, call);
    store.applySessionUpdate(id, { ...call, sessionUpdate: "tool_call_update", status: "completed" });
    expect(store.getSession(id)?.activeTurn?.toolCalls[0]?.startedAt).toBe(1234);
    store.completeTurn(id, "end_turn");
    store.beginLoad(id);
    store.applySessionUpdate(id, call);
    expect(store.getSession(id)?.activeTurn?.toolCalls[0]).toBeDefined();
    expect(store.getSession(id)?.activeTurn?.toolCalls[0]?.startedAt).toBeUndefined();
  });

  it("captures bounded tool call diffs and precomputes oversized diffs above 64KB", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-diff"));
    store.beginTurn(sid("s-diff"), "edit");

    store.applySessionUpdate(sid("s-diff"), {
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

    store.applySessionUpdate(sid("s-diff"), {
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

    const active = store.getSession(sid("s-diff"))!.activeTurn!;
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
    store.beginTurn(sid("s-big"), "go");
    const old = Array.from({ length: 2_000 }, (_, i) => `const line_${i} = ${i};`).join("\n");
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc",
      title: "Edit huge.ts",
      kind: "edit",
      status: "completed",
      content: [{ type: "diff", path: "/repo/huge.ts", oldText: old, newText: edit(old) }],
    });
    const pre = store.getSession(sid("s-big"))!.activeTurn!.toolCalls[0]!.diffs![0]!.precomputed!;
    expect(pre.omittedOps ?? 0).toBe(omitted);
    expect(pre.ops.length).toBeLessThanOrEqual(250);
    expect(pre.ops.some((op) => /more diff lines/.test(op.line))).toBe(false);
  });

  it("setSessionRole clears parentSessionId for non-builder roles and setSessionMetaBatch mirrors role/parentSessionId", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-role"));
    store.setSessionRole(sid("s-role"), "builder", sid("parent-1"));
    expect(store.getSession(sid("s-role"))?.role).toBe("builder");
    expect(store.getSession(sid("s-role"))?.parentSessionId).toBe("parent-1");
    expect(store.getSessionLocalMeta(sid("s-role"))?.parentSessionId).toBe("parent-1");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBe("parent-1");

    store.setSessionRole(sid("s-role"), "planner");
    expect(store.getSession(sid("s-role"))?.role).toBe("planner");
    expect(store.getSession(sid("s-role"))?.parentSessionId).toBeUndefined();
    expect(store.getSessionLocalMeta(sid("s-role"))?.parentSessionId).toBeUndefined();
    expect(store.getBadgeSummaries()[0]?.role).toBe("planner");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBeUndefined();

    store.setSessionMetaBatch(sid("s-role"), { role: "builder", parentSessionId: sid("parent-2") });
    expect(store.getSession(sid("s-role"))?.role).toBe("builder");
    expect(store.getSession(sid("s-role"))?.parentSessionId).toBe("parent-2");
    expect(store.getBadgeSummaries()[0]?.role).toBe("builder");
    expect(store.getBadgeSummaries()[0]?.parentSessionId).toBe("parent-2");

    store.setSessionMetaBatch(sid("s-role"), { parentSessionId: sid("parent-3") });
    expect(store.getSession(sid("s-role"))?.parentSessionId).toBe("parent-3");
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
      store.setActiveSession(sid("s-cfg"));
      store.beginTurn(sid("s-cfg"), "hi");
      store.applySessionUpdate(sid("s-cfg"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "a" },
      });
      expect(unrefSpy).toHaveBeenCalledTimes(2);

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
      store.applySessionUpdate(sid("s-cfg"), configPayload);
      const activeListener = vi.fn();
      store.subscribeActive(activeListener);
      const snapBefore = store.getSession(sid("s-cfg"));

      store.applySessionUpdate(sid("s-cfg"), structuredClone(configPayload));
      expect(activeListener).not.toHaveBeenCalled();
      expect(store.getSession(sid("s-cfg"))).toBe(snapBefore);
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
    store.finishLoad(sid("s1"), META, { replayed: false });
    const replay = store.getSession(sid("s1"))!;
    const calls = replay.entries.flatMap((e) => e.toolCalls);
    expect(Object.fromEntries(calls.map((tc) => [tc.toolCallId, tc.interrupted ?? false]))).toEqual({
      cancelled: true,
      done: false,
      cut: true,
    });
    expect(sessionViolation(replay, "replay")).toBeUndefined();
    delete calls[0]!.interrupted;
    expect(sessionViolation(replay, "replay")).toMatch(/tool/i);
  });
});

describe("SessionStore task 4 optimizations and atomicity", () => {
  test("keeps the duration of a thought cut off by an error or a crash", () => {
    let now = 10_000;
    const store = new SessionStore({ now: () => now });
    for (const id of ["s-err", "s-crash"]) {
      store.upsertSession(makeSession(id));
      store.beginTurn(sid(id), "think");
      store.applySessionUpdate(sid(id), {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking" },
      });
    }
    now = 14_000;
    store.setSessionError(sid("s-err"), "boom");
    store.markAllInFlightInterrupted("agy exited");
    for (const id of ["s-err", "s-crash"]) {
      const thought = store
        .getSession(sid(id))!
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
    store.beginTurn(sid(id), "run");
    store.applySessionUpdate(sid(id), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-run",
      name: "bash",
      title: "Run build",
      status: "in_progress",
    });
    store.applySessionUpdate(sid(id), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-done",
      name: "bash",
      title: "Run lint",
      status: "completed",
    });
    return store;
  }

  it.each(["cancelled", "error", "max_tokens", "max_turn_requests", "refusal"])(
    "detects an unsettled %s snapshot while accepting local work and late completion",
    (reason) => {
      const store = storeWithRunningTool("s");
      store.appendLocalCommand(sid("s"), "pwd");
      store.completeTurn(sid("s"), reason);
      store.assertInvariants();
      const call = store.getSession(sid("s"))!.entries.find((e) => e.role === "assistant")!.toolCalls[0]!;
      delete call.interrupted;
      expect(() => store.assertInvariants()).toThrow(/tool/i);
      store.applySessionUpdate(sid("s"), {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-run",
        status: "completed",
      });
      store.assertInvariants();
    },
  );

  it("marks unfinished tool calls interrupted when agy goes away mid-turn", () => {
    const store = storeWithRunningTool("s-crash");
    store.markAllInFlightInterrupted("agy exited");
    const turn = store.getSession(sid("s-crash"))!.entries.find((e) => e.role === "assistant")!;
    expect(turn.toolCalls.map((tc) => tc.interrupted)).toEqual([true, undefined]);
  });

  it.each(["max_tokens", "max_turn_requests", "refusal"])(
    "settles unfinished calls and notes the cut-off turn when it stops with %s",
    (stopReason) => {
      const store = storeWithRunningTool(`s-${stopReason}`);
      store.completeTurn(sid(`s-${stopReason}`), stopReason);
      const entries = store.getSession(sid(`s-${stopReason}`))!.entries;
      const turn = entries.find((e) => e.role === "assistant")!;
      expect(turn.toolCalls.map((tc) => tc.interrupted)).toEqual([true, undefined]);
      expect(entries.filter((e) => e.role === "system")).toHaveLength(1);
      expect(entries.at(-1)!.role).toBe("system");
      expect(entries.at(-1)!.tone).toBeUndefined();
    },
  );

  it("marks unfinished tool calls interrupted and appends a notice when the turn is cancelled", () => {
    const store = storeWithRunningTool("s-cancel");
    store.completeTurn(sid("s-cancel"), "cancelled");
    const entries = store.getSession(sid("s-cancel"))!.entries;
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
    store.setSessionError(sid("s-err"), "agy went away");
    const entries = store.getSession(sid("s-err"))!.entries;
    expect(entries.find((e) => e.role === "assistant")!.toolCalls[0]!.interrupted).toBe(true);
    expect(entries.at(-1)).toMatchObject({
      role: "system",
      tone: "error",
      text: "Turn failed: agy went away",
    });
  });

  it("adds no marker for an error outside a turn or a normal end", () => {
    const store = storeWithRunningTool("s-ok");
    store.completeTurn(sid("s-ok"), "end_turn");
    store.setSessionError(sid("s-ok"), "session/load failed");
    store.assertInvariants();
    store.markAllLoggedOut("logged out");
    const entries = store.getSession(sid("s-ok"))!.entries;
    expect(entries.some((e) => e.role === "system")).toBe(false);
    expect(entries.at(-1)!.toolCalls[0]!.interrupted).toBeUndefined();
  });
});

describe("tool result text", () => {
  it("keeps the text content of a tool call update, stripped of control codes and capped", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-res"));
    store.beginTurn(sid("s-res"), "read");
    store.applySessionUpdate(sid("s-res"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-view",
      name: "view_file",
      title: "Read file",
      status: "in_progress",
    });
    store.applySessionUpdate(sid("s-res"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-view",
      status: "failed",
      content: [
        { type: "content", content: { type: "text", text: "\u001b[31mError: file not found\u001b[0m\nsrc/x.ts" } },
        { type: "content", content: { type: "text", text: "x".repeat(10_000) } },
      ],
    });
    const tc = store.getSession(sid("s-res"))!.activeTurn!.toolCalls[0]!;
    expect(tc.resultText?.startsWith("Error: file not found\nsrc/x.ts\n")).toBe(true);
    expect(tc.resultText!.length).toBeLessThanOrEqual(4096);
    expect(tc.resultText!.endsWith("x".repeat(100))).toBe(true);
    expect(tc.resultTextCut).toBe(2048);
  });

  it("fills the cap with text when most of the output is colour codes", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-col"));
    store.beginTurn(sid("s-col"), "read");
    const token = "\u001b[38;2;255;100;50mab\u001b[0m";
    store.applySessionUpdate(sid("s-col"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-cat",
      title: "cat",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: token.repeat(5_000) } }],
    });
    const tc = store.getSession(sid("s-col"))!.activeTurn!.toolCalls[0]!;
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
      `\u202e${"a".repeat(2036)}\u202e${"m".repeat(3000)}\u2066${"t".repeat(2036)}\u2066`,
      { head: "\\u202e", tail: "t\\u2066", cut: 2048, cutStartsWith: "\\u2066t", maxLength: 4096 },
    ],
  ])("tool result text bounds: %s", (_row, raw, expected) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-b"));
    store.beginTurn(sid("s-b"), "go");
    store.applySessionUpdate(sid("s-b"), {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "run",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: raw } }],
    });
    const tc = store.getSession(sid("s-b"))!.activeTurn!.toolCalls[0]!;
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
    store.beginTurn(sid("s-c"), "go");
    const tc = () => store.getSession(sid("s-c"))!.activeTurn!.toolCalls[0]!;
    store.applySessionUpdate(sid("s-c"), {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Run",
      kind: "execute",
      status: "pending",
      args: { CommandLine: "npm test -- a.ts" },
    });
    expect(tc().command).toBe("npm test -- a.ts");
    store.applySessionUpdate(sid("s-c"), { sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" });
    expect(tc().command).toBe("npm test -- a.ts");
    store.applySessionUpdate(sid("s-c"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      rawInput: { command: "npm test -- b.ts" },
    });
    expect(tc().command).toBe("npm test -- b.ts");
  });

  it("keeps a cut result through an update without text and drops the cut on a short replacement", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-u"));
    store.beginTurn(sid("s-u"), "go");
    const content = (text: string) => [{ type: "content", content: { type: "text", text } }];
    store.applySessionUpdate(sid("s-u"), {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "run",
      status: "in_progress",
      content: content("q".repeat(9000)),
    });
    store.applySessionUpdate(sid("s-u"), { sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed" });
    expect(store.getSession(sid("s-u"))!.activeTurn!.toolCalls[0]!.resultTextCut).toBe(2048);
    store.applySessionUpdate(sid("s-u"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "t",
      content: content("short"),
    });
    const tc = store.getSession(sid("s-u"))!.activeTurn!.toolCalls[0]!;
    expect(tc.resultText).toBe("short");
    expect(tc.resultTextCut).toBeUndefined();
  });

  it.each<
    [string, string, { absent?: true; text?: string; head?: string; tail?: string; cut?: number; maxLength?: number }]
  >([
    ["blank raw output is omitted", "", { absent: true }],
    ["whitespace and ANSI only raw output is omitted", " \n\t\u001b[31m\u001b[0m ", { absent: true }],
    [
      "preamble-only raw output is omitted",
      "Command exited with code 1.\nCommand output:\n\u001b[0m  ",
      { absent: true },
    ],
    [
      "preamble stripped while preserving indentation and blank lines",
      "Command exited with code 0.\n\nCommand output:\n    start\n\nend\n\n",
      { text: "    start\n\nend\n\n" },
    ],
    [
      "hidden controls and ANSI stripped at ingest",
      "Command exited with code 1.\nCommand output:\n\u001b[31mFAIL\u001b[0m \u2066x\u2069\nend",
      { text: "FAIL \\u2066x\\u2069\nend" },
    ],
    [
      "exact 65,536 display cap kept whole after preamble",
      `Command exited with code 0.\nCommand output:\n${"y".repeat(65_536)}`,
      { text: "y".repeat(65_536) },
    ],
    [
      "oversized raw output keeps head and tail with surrogate-safe cut",
      `Command exited with code 1.\nCommand output:\na${"😀".repeat(40_000)}b`,
      { head: "a😀", tail: "😀b", cut: 32_767, maxLength: 65_536 },
    ],
    [
      "oversized raw output drops lone low surrogate at tail slice boundary",
      `${"x".repeat(150_000)}😀${"z".repeat(32_767)}`,
      { head: "x", tail: "z".repeat(32_767), cut: 32_768, maxLength: 65_536 },
    ],
    [
      "long DCS spanning head window stays hidden without duplicating visible text",
      `start\u001bP${"H".repeat(160_000)}\u001b\\end`,
      { text: "startend" },
    ],
    [
      "long DCS between oversized head and tail stays hidden across both windows",
      `${"A".repeat(40_000)}\u001bP${"H".repeat(160_000)}\u001b\\${"B".repeat(40_000)}`,
      { head: "A".repeat(32_768), tail: "B".repeat(32_768), cut: 32_768, maxLength: 65_536 },
    ],
    [
      "long CSI and OSC spanning head window stay hidden",
      `start\u001b[${"0".repeat(160_000)}m\u001b]0;${"H".repeat(160_000)}\u0007end`,
      { text: "startend" },
    ],
    [
      "whitespace plus long hidden DCS past display cap is omitted",
      `${" ".repeat(70_000)}\u001bP${"H".repeat(160_000)}\u001b\\`,
      { absent: true },
    ],
    ["whitespace-only raw output past display cap is omitted", " ".repeat(65_537), { absent: true }],
    [
      "many short lines keep head and tail linearly",
      `${"x\n".repeat(50_000)}tail`,
      { head: "x\nx\n", tail: "x\ntail", cut: 32_768, maxLength: 65_536 },
    ],
    [
      "many short lines with CR/control sequences and tail surrogate stay bounded and clean",
      `${"x\u001b[31m\n".repeat(40_000)}😀${"z".repeat(32_767)}`,
      { head: "x\nx\n", tail: "z".repeat(32_767), cut: 32_768, maxLength: 65_536 },
    ],
  ])("ingested rawOutput.output sanitization and bounds: %s", (_row, raw, expected) => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-ro"));
    store.beginTurn(sid("s-ro"), "go");
    store.applySessionUpdate(sid("s-ro"), {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      name: "run_command",
      title: "run",
      status: "completed",
      rawOutput: { output: raw, exit_code: 1 },
    });
    const tc = store.getSession(sid("s-ro"))!.activeTurn!.toolCalls[0]!;
    expect(tc.exitCode).toBe(1);
    expect(tc.rawOutput).toBeUndefined();
    if (expected.absent) {
      expect(tc.outputText).toBeUndefined();
      expect(tc.outputTextCut).toBeUndefined();
      return;
    }
    if (expected.text !== undefined) {
      expect(tc.outputText).toBe(expected.text);
      expect(tc.outputTextCut).toBeUndefined();
    }
    if (expected.head !== undefined) expect(tc.outputText!.startsWith(expected.head)).toBe(true);
    if (expected.tail !== undefined) expect(tc.outputText!.endsWith(expected.tail)).toBe(true);
    if (expected.cut !== undefined) expect(tc.outputTextCut).toBe(expected.cut);
    expect(tc.outputText!.length).toBeLessThanOrEqual(expected.maxLength ?? 65_536);
    expect(tc.outputText).not.toMatch(LONE_SURROGATE);
    expect(tc.outputText).not.toMatch(/[\u001b\u0007\u202e\u2066\u2069]/);
  });

  it("omits oversized rawInput while preserving command, summary, questions, steps and subagent across partial updates", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-big"));
    store.beginTurn(sid("s-big"), "go");

    const hugeCommand = `echo start\n${"c".repeat(70_000)}\necho end`;
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-cmd",
      name: "run_command",
      title: "Run",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: hugeCommand, toolSummary: "Run build", blob: "x".repeat(70_000) },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-cmd",
      status: "completed",
      rawOutput: { output: `head\n${"o".repeat(70_000)}\ntail`, exit_code: 0 },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-cmd",
      status: "completed",
    });

    const cmdCall = store.getSession(sid("s-big"))!.activeTurn!.toolCalls[0]!;
    expect(cmdCall.rawInput).toBeUndefined();
    expect(cmdCall.rawInputOmitted).toBe(true);
    expect(cmdCall.rawOutput).toBeUndefined();
    expect(cmdCall.summary).toBe("Run build");
    expect(cmdCall.command?.startsWith("echo start\n")).toBe(true);
    expect(cmdCall.command?.endsWith("\necho end")).toBe(true);
    expect(cmdCall.commandCut).toBe(32_768);
    expect(cmdCall.outputText?.startsWith("head\n")).toBe(true);
    expect(cmdCall.outputText?.endsWith("\ntail")).toBe(true);
    expect(cmdCall.outputTextCut).toBe(32_768);
    expect(cmdCall.exitCode).toBe(0);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-cmd",
      rawInput: { CommandLine: "echo short" },
      rawOutput: { output: "short" },
    });
    const replaced = store.getSession(sid("s-big"))!.activeTurn!.toolCalls[0]!;
    expect(replaced.rawInput).toEqual({ CommandLine: "echo short" });
    expect(replaced.rawInputOmitted).toBeUndefined();
    expect(replaced.command).toBe("echo short");
    expect(replaced.commandCut).toBeUndefined();
    expect(replaced.outputText).toBe("short");
    expect(replaced.outputTextCut).toBeUndefined();

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-sub",
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Codebase Researcher", Prompt: "p".repeat(70_000) },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-sub",
      status: "completed",
    });
    const subCall = store.getSession(sid("s-big"))!.activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-sub")!;
    expect(subCall.rawInput).toBeUndefined();
    expect(subCall.rawInputOmitted).toBe(true);
    expect(subCall.subagent).toEqual({ role: "Codebase Researcher" });

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-swarm-title",
      name: "swarm",
      title: "Run swarm",
      status: "in_progress",
      rawInput: { action: "title", title: "x".repeat(70_000) },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-swarm-title",
      status: "completed",
    });
    const swarmTitle = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-swarm-title")!;
    expect(swarmTitle.subagent).toBeUndefined();

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-unnamed-sub",
      status: "in_progress",
      rawInput: { Role: "Auditor", Prompt: "p".repeat(70_000) },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-unnamed-sub",
      name: "invoke_subagent",
      status: "completed",
    });
    const unnamedSub = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-unnamed-sub")!;
    expect(unnamedSub.rawInput).toBeUndefined();
    expect(unnamedSub.rawInputOmitted).toBe(true);
    expect(unnamedSub.subagent).toEqual({ role: "Auditor" });

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-unnamed-swarm-title",
      status: "in_progress",
      rawInput: { action: "title", title: "x".repeat(70_000) },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-unnamed-swarm-title",
      name: "swarm",
      status: "completed",
    });
    const unnamedSwarmTitle = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-unnamed-swarm-title")!;
    expect(unnamedSwarmTitle.rawInput).toBeUndefined();
    expect(unnamedSwarmTitle.rawInputOmitted).toBe(true);
    expect(unnamedSwarmTitle.subagent).toBeUndefined();

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-unnamed-swarm-add",
      status: "in_progress",
      rawInput: { action: "add", name: "worker-7", brief: "b".repeat(70_000) },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-unnamed-swarm-add",
      name: "swarm",
      status: "completed",
    });
    const unnamedSwarmAdd = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-unnamed-swarm-add")!;
    expect(unnamedSwarmAdd.subagent).toEqual({ role: "worker-7" });

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-steps",
      status: "in_progress",
      rawInput: { steps: [{ title: "Step 1", status: "in_progress", description: "d".repeat(70_000) }] },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps",
      name: "update_steps",
      status: "completed",
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps",
      args: { toolSummary: "Plan" },
    });
    const stepsCall = store.getSession(sid("s-big"))!.activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-steps")!;
    expect(stepsCall.rawInput).toBeUndefined();
    expect(stepsCall.rawInputOmitted).toBe(true);
    expect(stepsCall.summary).toBe("Plan");
    expect(stepsCall.steps).toHaveLength(1);
    expect(stepsCall.steps?.[0]?.title).toBe("Step 1");
    expect(stepsCall.hasValidSteps).toBe(true);
    expect(store.getSession(sid("s-big"))!.taskSteps?.[0]?.title).toBe("Step 1");

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps",
      args: { steps: [{ title: "Step 2", status: "done" }] },
    });
    const replacedStepsCall = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-steps")!;
    expect(replacedStepsCall.steps).toEqual([{ title: "Step 2", status: "done" }]);
    expect(replacedStepsCall.hasValidSteps).toBe(true);
    expect(store.getSession(sid("s-big"))!.taskSteps).toEqual([{ title: "Step 2", status: "done" }]);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask",
      name: "ask_question",
      status: "in_progress",
      rawInput: {
        questions: [{ question: "Proceed?", options: ["Yes", "No"] }],
        padding: "q".repeat(70_000),
      },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ask",
      status: "pending",
    });
    const askCall = store.getSession(sid("s-big"))!.activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-ask")!;
    expect(askCall.rawInput).toBeUndefined();
    expect(askCall.rawInputOmitted).toBe(true);
    expect(askCall.questions).toEqual([{ question: "Proceed?", options: ["Yes", "No"] }]);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-bidi",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: "\u202e".repeat(65_536) },
      rawOutput: { output: "\u202e".repeat(65_536), exit_code: 0 },
      content: [{ type: "content", content: { type: "text", text: "\u202e".repeat(4096) } }],
    });
    const bidiCall = store.getSession(sid("s-big"))!.activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-bidi")!;
    expect(bidiCall.command!.length).toBeLessThanOrEqual(65_536);
    expect(bidiCall.commandCut).toBeGreaterThan(0);
    expect(bidiCall.commandCut).toBeLessThan(bidiCall.command!.length);
    expect(bidiCall.command!.slice(0, bidiCall.commandCut!).endsWith("\\u202e")).toBe(true);
    expect(bidiCall.command!.slice(bidiCall.commandCut!).startsWith("\\u202e")).toBe(true);
    expect(bidiCall.outputText!.length).toBeLessThanOrEqual(65_536);
    expect(bidiCall.outputTextCut).toBeGreaterThan(0);
    expect(bidiCall.outputText!.slice(0, bidiCall.outputTextCut!).endsWith("\\u202e")).toBe(true);
    expect(bidiCall.outputText!.slice(bidiCall.outputTextCut!).startsWith("\\u202e")).toBe(true);
    expect(bidiCall.resultText!.length).toBeLessThanOrEqual(4096);
    expect(bidiCall.resultTextCut).toBeGreaterThan(0);
    expect(bidiCall.resultText!.slice(0, bidiCall.resultTextCut!).endsWith("\\u202e")).toBe(true);
    expect(bidiCall.resultText!.slice(bidiCall.resultTextCut!).startsWith("\\u202e")).toBe(true);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-result-surrogate",
      name: "read_file",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `${"x".repeat(150_000)}😀${"z".repeat(2_047)}` } }],
    });
    const resultSurrogateCall = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-result-surrogate")!;
    expect(resultSurrogateCall.resultText).not.toMatch(LONE_SURROGATE);
    expect(resultSurrogateCall.resultText!.endsWith("z".repeat(2_047))).toBe(true);
    expect(resultSurrogateCall.resultTextCut).toBe(2_048);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-huge-fields",
      name: "invoke_subagent",
      title: "t".repeat(1_000_000),
      status: "in_progress",
      rawInput: {
        Role: "r".repeat(1_000_000),
        toolSummary: "s".repeat(1_000_000),
      },
    });
    const hugeFieldsCall = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-huge-fields")!;
    expect(hugeFieldsCall.rawInput).toBeUndefined();
    expect(hugeFieldsCall.rawInputOmitted).toBe(true);
    expect(hugeFieldsCall.title.length).toBeLessThanOrEqual(4096);
    expect(hugeFieldsCall.summary!.length).toBeLessThanOrEqual(4096);
    expect(hugeFieldsCall.subagent!.role.length).toBeLessThanOrEqual(4096);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-late-surrogate",
      status: "in_progress",
      rawInput: {
        Role: `${"a".repeat(4095)}😀`,
        toolSummary: `${"b".repeat(4095)}😀`,
        padding: "p".repeat(70_000),
      },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-late-surrogate",
      name: "invoke_subagent",
      status: "completed",
    });
    const lateSurrogate = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-late-surrogate")!;
    expect(lateSurrogate.rawInputOmitted).toBe(true);
    expect(lateSurrogate.subagent).toEqual({ role: "a".repeat(4095) });
    expect(lateSurrogate.subagent!.role).not.toMatch(LONE_SURROGATE);
    expect(lateSurrogate.summary).toBe("b".repeat(4095));
    expect(lateSurrogate.summary).not.toMatch(LONE_SURROGATE);

    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-late-action-surrogate",
      status: "in_progress",
      rawInput: {
        action: `${"c".repeat(63)}😀`,
        Role: "\u202e".repeat(4096),
        padding: "p".repeat(70_000),
      },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-late-action-surrogate",
      name: "swarm",
      status: "completed",
    });
    const lateAction = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-late-action-surrogate")!;
    expect(lateAction.subagent).toBeUndefined();
    expect(lateAction.subagentHints?.action).toBe("c".repeat(63));
    expect(lateAction.subagentHints?.action).not.toMatch(LONE_SURROGATE);
    expect(lateAction.subagentHints?.role!.length).toBeLessThanOrEqual(4096);
    expect(lateAction.subagentHints?.role!.endsWith("\\u202e")).toBe(true);
    expect(resultSurrogateCall.resultText!.slice(resultSurrogateCall.resultTextCut!)).toBe("z".repeat(2_047));

    const manyLineCmd = `${"x\n".repeat(50_000)}end`;
    const bigCrCmd = `${"x\r".repeat(266_500)}\u001bP${"H".repeat(4_096)}\u001b\\done\u202e`;
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-many-lines-cmd",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: manyLineCmd },
    });
    store.applySessionUpdate(sid("s-big"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-big-cr-cmd",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: bigCrCmd },
    });
    const manyLineCall = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-many-lines-cmd")!;
    expect(manyLineCall.command!.length).toBe(65_536);
    expect(manyLineCall.commandCut).toBe(32_768);
    expect(manyLineCall.command!.startsWith("x\nx\n")).toBe(true);
    expect(manyLineCall.command!.endsWith("x\nend")).toBe(true);

    const bigCrCall = store
      .getSession(sid("s-big"))!
      .activeTurn!.toolCalls.find((c) => c.toolCallId === "tc-big-cr-cmd")!;
    expect(bigCrCall.command!.length).toBeLessThanOrEqual(65_536);
    expect(bigCrCall.commandCut).toBe(32_768);
    expect(bigCrCall.command!.startsWith("x\nx\n")).toBe(true);
    expect(bigCrCall.command!.endsWith("x\ndone\\u202e")).toBe(true);
    expect(bigCrCall.command).not.toContain("HHHH");
    expect(bigCrCall.command).not.toMatch(LONE_SURROGATE);
  });
});

describe("turn end state edge cases", () => {
  it("keeps a call interrupted when a late update still reports it running", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-late-int"));
    store.beginTurn(sid("s-late-int"), "run");
    store.applySessionUpdate(sid("s-late-int"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc",
      name: "bash",
      title: "Run",
      status: "in_progress",
    });
    store.completeTurn(sid("s-late-int"), "cancelled");
    store.applySessionUpdate(sid("s-late-int"), {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc",
      status: "in_progress",
    });
    const turn = store.getSession(sid("s-late-int"))!.entries.find((e) => e.role === "assistant")!;
    expect(turn.toolCalls[0]!.interrupted).toBe(true);
  });

  it("adds no marker for a hidden internal turn", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-hidden"));
    store.beginTurn(sid("s-hidden"), "keepalive", { hidden: true });
    store.completeTurn(sid("s-hidden"), "cancelled");
    expect(store.getSession(sid("s-hidden"))!.entries.some((e) => e.role === "system")).toBe(false);
  });

  it("marks a crash notice as an error and a planned restart as a plain notice", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-crash", { status: "working" }));
    store.markAllInFlightInterrupted("agy acp exited unexpectedly", { tone: "error" });
    expect(store.getSession(sid("s-crash"))?.entries.at(-1)).toMatchObject({
      role: "system",
      text: "agy acp exited unexpectedly",
      tone: "error",
    });

    store.upsertSession(makeSession("s-restart", { status: "working" }));
    store.markAllInFlightInterrupted("Restarting agy acp...");
    expect(store.getSession(sid("s-restart"))?.entries.at(-1)?.tone).toBeUndefined();
  });
});

describe("agent text reaching the store is free of terminal escapes", () => {
  const OSC52_IN_LINK = "\u001b]8;;http://e\u001b]52;c;cHduZWQ=\u0007X\u0007";

  const CONCEAL = "\u001b[8mHID\u001b[0m";

  const DANGEROUS = /[\u001b\u0007\u009b]/;

  function storeWithSession(): SessionStore {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.beginTurn(sid("s-1"), "go");
    return store;
  }

  it("strips escapes from message and thought chunks but keeps layout", () => {
    const store = storeWithSession();
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `think ${OSC52_IN_LINK}\n${CONCEAL}` },
    });
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `a\n\`\`\`\ncode ${CONCEAL}\tx\n\`\`\`` },
    });
    const turn = store.getSession(sid("s-1"))!.activeTurn!;
    expect(turn.text).toBe("a\n```\ncode HID\tx\n```");
    for (const block of turn.blocks) {
      if (block.kind === "text" || block.kind === "thought") {
        expect(block.text).not.toMatch(DANGEROUS);
      }
    }
  });

  it("rejects altered command identifiers and cleans descriptions and hints", () => {
    const store = storeWithSession();
    store.applySessionUpdate(sid("s-1"), {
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
    expect(store.getSession(sid("s-1"))!.availableCommands).toEqual([
      { name: "plan", description: "Run HID plan", input: { hint: "arg X" } },
    ]);
  });

  it("strips escapes and controls from tool_call title, summary, command, and subagent role", () => {
    const store = storeWithSession();
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-clean",
      name: "invoke_subagent",
      title: `Run ${CONCEAL}\u0000`,
      args: { Role: `Agent\u001b[31m`, command: `ls\u0007`, toolSummary: `List ${OSC52_IN_LINK}` },
      status: "completed",
    });
    const tc = store.getSession(sid("s-1"))!.activeTurn!.toolCalls[0]!;
    expect(tc.title).toBe("Run HID");
    expect(tc.summary).toBe("List X");
    expect(tc.command).toBe("ls");
    expect(tc.subagent).toEqual({ role: "Agent" });
  });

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
      store.applySessionUpdate(sid("s-1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: chunk },
      });
    }
    const turn = store.getSession(sid("s-1"))!.activeTurn!;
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
      store.applySessionUpdate(sid("s-1"), { sessionUpdate, content: { type: "text", text: chunk } });
    }
    store.completeTurn(sid("s-1"), "end_turn");
    const done = store.getSession(sid("s-1"))!.entries.at(-1)!;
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
    store.applySessionUpdate(sid("s-1"), userChunk(text("a\u009b3")));
    store.applySessionUpdate(sid("s-1"), userChunk(text("1mb")));
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("ab");
  });

  it("strips escapes from titles, plan entries and diff previews", () => {
    const store = storeWithSession();
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "session_info_update",
      title: `Title ${OSC52_IN_LINK}`,
    });
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "plan",
      entries: [{ content: `Step ${CONCEAL}`, status: "pending", priority: "high" }],
    });
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Edit",
      kind: "edit",
      status: "completed",
      content: [{ type: "diff", path: `a${OSC52_IN_LINK}.ts`, oldText: "a\n", newText: `b ${OSC52_IN_LINK}\n` }],
    });
    const session = store.getSession(sid("s-1"))!;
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
    store.applySessionUpdate(sid("s-1"), {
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
    const model = store.getSession(sid("s-1"))!.availableModels?.[0];
    expect(model).toMatchObject({ name: "Model HID", description: "d X" });
    store.beginTurn(sid("s-1"), "go");
    store.setSessionError(sid("s-1"), `boom \u202e${CONCEAL}`);
    expect(store.getSession(sid("s-1"))!.entries.at(-1)?.text).toBe("Turn failed: boom \\u202eHID");
    expect(store.getSession(sid("s-1"))!.errorMessage).toBe("boom \\u202eHID");
    store.appendSystemMessage(sid("s-1"), "path\u200b");
    expect(store.getSession(sid("s-1"))!.entries.at(-1)?.text).toBe("path\\u200b");
  });

  it("keeps text after an unterminated OSC that arrives in its own chunk", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate(sid("s-1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("look: \u001b]");
    send(" here is the rest of my answer");
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("look:  here is the rest of my answer");
  });

  it("keeps the lines after an unterminated OSC title once the turn ends", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate(sid("s-1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("Setting title \u001b]0;build");
    send("\nAll tests pass");
    store.completeTurn(sid("s-1"), "end_turn");
    expect(store.getSession(sid("s-1"))!.entries.at(-1)?.text).toBe("Setting title \nAll tests pass");
  });

  it("ends the turn cleanly when a chunk stops inside an escape sequence", () => {
    const store = storeWithSession();
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "done \u001b]0;tail text" },
    });
    store.completeTurn(sid("s-1"), "end_turn");
    const last = store.getSession(sid("s-1"))!.entries.at(-1)!;
    expect(last.text).toBe("done ");
    expect(store.getSession(sid("s-1"))!.activeTurn).toBeNull();
  });

  it("joins an escape split around a tool call update", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate(sid("s-1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("red \u001b[");
    store.applySessionUpdate(sid("s-1"), {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Read",
      kind: "read",
      status: "in_progress",
    });
    send("31mtext");
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("red text");
  });

  it("joins a split escape when the first chunk opens the assistant turn", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    const send = (text: string) =>
      store.applySessionUpdate(sid("s-1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("\u001b[");
    send("31mHello");
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("Hello");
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
    store.applySessionUpdate(sid("s-1"), update);
    expect(read(store.getSession(sid("s-1"))!)).toBe(expected);
  });

  it("keeps the prompt the user sent as typed, with its hidden characters, for recall", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.beginTurn(sid("s-1"), "rename \u202efdp.exe");
    store.applySessionUpdate(sid("s-1"), userChunk(text("replayed \u202ex")));
    const session = store.getSession(sid("s-1"))!;
    expect(session.entries.at(-1)?.text).toBe("rename \u202efdp.exe");
    expect(session.activeTurn?.text).toBe("replayed \u202ex");
    expect(session.title ?? "").not.toMatch(/\u202e/);
  });

  it("strips escapes from the prompt the user sent but keeps link text and layout", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.beginTurn(sid("s-1"), "see \u001b]8;;http://e\u0007link\u001b]8;;\u0007\n\t\u001b[8mHID\u001b[0m");
    const session = store.getSession(sid("s-1"))!;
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
        sid("s-1"),
        chunk === "agent"
          ? agentChunk("answer")
          : userChunk(chunk === "img" ? { type: "image", data: "AA", mimeType: "image/png" } : text(chunk)),
      );
    }
    store.completeTurn(sid("s-1"), "end_turn");
    const session = store.getSession(sid("s-1"))!;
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
    store.applySessionUpdate(sid("s-1"), userChunk(text("a \u001b[")));
    const turnId = store.getSession(sid("s-1"))!.activeTurn!.id;
    store.resetTranscript(sid("s-1"));
    store.restoreTranscript(sid("s-1"), {
      entries: [],
      activeTurn: { id: turnId, role: "user", text: "", toolCalls: [], blocks: [] },
      taskSteps: null,
    });
    store.applySessionUpdate(sid("s-1"), userChunk(text("31mb")));
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("31mb");
  });

  type HeldRow = "user" | "agent_message_chunk" | "agent_thought_chunk";
  const heldUpdate = (kind: HeldRow, chunk: string) =>
    kind === "user" ? userChunk(text(chunk)) : { sessionUpdate: kind, content: { type: "text", text: chunk } };
  const shownText = (store: SessionStore, kind: HeldRow) => {
    const turn = store.getSession(sid("s-1"))!.activeTurn!;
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
    if (kind !== "user") store.beginTurn(sid("s-1"), "go");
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
    a.applySessionUpdate(sid("s-1"), heldUpdate(kind, "x \u001b["));
    b.applySessionUpdate(sid("s-1"), heldUpdate(kind, "31mred"));
    expect(shownText(b, kind)).toBe("31mred");
    if (other === "reset") b.resetTranscript(sid("s-1"));
    if (other === "remove") b.removeSession(sid("s-1"));
    a.applySessionUpdate(sid("s-1"), heldUpdate(kind, "31mok"));
    expect(shownText(a, kind)).toBe("x ok");
  });

  it.each<HeldRow>(["user", "agent_message_chunk", "agent_thought_chunk"])(
    "a %s chunk that only finishes a held escape keeps the next first character",
    (kind) => {
      const store = storeFor(kind);
      for (const chunk of ["a \u001b[", "31m", "red"]) store.applySessionUpdate(sid("s-1"), heldUpdate(kind, chunk));
      expect(shownText(store, kind)).toBe("a red");
    },
  );

  it("a failed reload drops the replay's held tail when the snapshot comes back", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-1"));
    store.resetTranscript(sid("s-1"));
    store.applySessionUpdate(sid("s-1"), userChunk(text("q \u001b[")));
    const replayTurn = store.getSession(sid("s-1"))!.activeTurn!;
    store.restoreTranscript(sid("s-1"), { entries: [], activeTurn: { ...replayTurn, text: "" }, taskSteps: null });
    store.applySessionUpdate(sid("s-1"), userChunk(text("31mb")));
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("31mb");
  });

  it("forgets a held escape when the transcript is reset", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate(sid("s-1"), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("a \u001b[");
    const turnId = store.getSession(sid("s-1"))!.activeTurn!.id;
    store.resetTranscript(sid("s-1"));
    store.restoreTranscript(sid("s-1"), {
      entries: [],
      activeTurn: { id: turnId, role: "assistant", text: "", toolCalls: [], blocks: [] },
      taskSteps: null,
    });
    send("31mb");
    expect(store.getSession(sid("s-1"))!.activeTurn!.text).toBe("31mb");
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
    { row: "a removed session", end: (store: SessionStore) => store.removeSession(sid("s1")) },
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
    expect(reader.read).toHaveBeenCalledTimes(1);
  });

  it("refreshes a reopened folder even if its discarded lookup is still running", async () => {
    const reader = heldReader();
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: reader.read });
    store.upsertSession(makeSession("s1"));
    store.refreshCheckouts();
    store.removeSession(sid("s1"));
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
    store.removeSession(sid("c"));
    expect(store.getCheckout("/launch")).toBeDefined();
    const before = reader.calls.length;
    store.beginTurn(sid("a"), "go");
    store.completeTurn(sid("a"), "end_turn");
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

    store.ensureCheckouts(["/saved/b"]);
    expect(reader.calls.map((c) => c.cwd)).toEqual(["/workspace/a", "/saved/b"]);

    reader.calls[0]!.resolve(onBranch("/workspace/a", "main"));
    reader.calls[1]!.resolve(onBranch("/saved/b", "main"));
    await vi.waitFor(() => expect(store.getCheckout("/saved/b")).toBeDefined());

    store.ensureCheckouts(["/saved/b"]);
    expect(reader.calls).toHaveLength(2);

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
        store.applySessionUpdate(sid("s1"), { sessionUpdate, content: { type: "text", text } }),
      fields: streamFields,
    })),
    {
      name: "beginTurn",
      feed: (store, text) => store.beginTurn(sid("s1"), text),
      fields: (session) => [session.entries[0]!.text],
    },
    ...(["tool_call", "tool_call_update"] as const).map((sessionUpdate) => ({
      name: sessionUpdate,
      handlerKey: sessionUpdate,
      feed: (store: SessionStore, text: string) => {
        if (sessionUpdate === "tool_call_update") {
          store.applySessionUpdate(sid("s1"), { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "initial" });
        }
        store.applySessionUpdate(sid("s1"), {
          sessionUpdate,
          toolCallId: "tc-1",
          name: "invoke_subagent",
          title: text,
          rawInput: { Role: text, command: text, toolSummary: text },
          rawOutput: { output: text },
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
          call.outputText,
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
        store.applySessionUpdate(sid("s1"), {
          sessionUpdate: "plan",
          entries: [{ content: text, description: text, status: "in_progress" }],
        }),
      fields: stepFields,
    },
    {
      name: "update_steps",
      handlerKey: "tool_call",
      feed: (store, text) =>
        store.applySessionUpdate(sid("s1"), {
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
      feed: (store, text) => store.applySessionUpdate(sid("s1"), { sessionUpdate: "session_info_update", title: text }),
      fields: (session) => [session.title],
    },
    {
      name: "available_commands_update",
      handlerKey: "available_commands_update",
      feed: (store, text) =>
        store.applySessionUpdate(sid("s1"), {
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
        feed(store, `marker${input}`);
        store.completeTurn(sid("s1"), "end_turn");
        const session = store.getSession(sid("s1"))!;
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
        wholeStore.applySessionUpdate(sid("s1"), { sessionUpdate: updateKind, content: { type: "text", text: full } });
        wholeStore.completeTurn(sid("s1"), "end_turn");

        const splitStore = new SessionStore({ badgeThrottleMs: 0 });
        splitStore.upsertSession(makeSession("s1"));
        for (const chunk of chunks) {
          splitStore.applySessionUpdate(sid("s1"), {
            sessionUpdate: updateKind,
            content: { type: "text", text: chunk },
          });
        }
        splitStore.completeTurn(sid("s1"), "end_turn");

        const wholeText = streamFields(wholeStore.getSession(sid("s1"))!);
        const splitText = streamFields(splitStore.getSession(sid("s1"))!);
        expect(splitText).toEqual(wholeText);
        for (const text of splitText) expect(text).not.toMatch(FORBIDDEN_CONTROL_RE);
      }),
      { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
    );
  });
});
