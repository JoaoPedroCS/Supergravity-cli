import { afterEach, describe, expect, it, test, vi } from "vitest";
import type { ToolCallRecord, ToolCallStatus } from "../../src/types/acp.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { extractQuestions, findLastPendingAskQuestion } from "../../src/store/ask-question.js";
import { SessionStore, type TurnCompletedEvent } from "../../src/store/session-store.js";
import {
  FIRST_PROMPT_TITLE_MAX_CHARS,
  UNTITLED_SESSION_LABEL,
  resolveSessionDisplayTitle,
} from "../../src/store/session-title.js";
import type {
  PendingPermission,
  SessionState,
  SessionStatus,
  TurnUsage,
} from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";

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

describe("SessionStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not emit badges for chunk updates that leave the badge unchanged", () => {
    vi.useFakeTimers();
    const store = new SessionStore();
    store.upsertSession(makeSession("s-a"));
    store.upsertSession(makeSession("s-b"));
    store.setActiveSession("s-a");
    store.beginTurn("s-b", "go");
    store.applySessionUpdate("s-b", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "a" },
    });
    vi.advanceTimersByTime(1000);

    const badgeListener = vi.fn();
    store.subscribeBadges(badgeListener);
    for (let i = 0; i < 5; i++) {
      store.applySessionUpdate("s-b", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "x" },
      });
    }
    vi.advanceTimersByTime(1000);
    expect(badgeListener).not.toHaveBeenCalled();

    store.completeTurn("s-b", "end_turn", { inputTokens: 1, outputTokens: 1 });
    vi.advanceTimersByTime(150);
    expect(badgeListener).toHaveBeenCalledTimes(1);
  });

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
  });

  it("does not enter waiting_input if ask_question has invalid or missing questions", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1"));
    store.beginTurn("s1", "hi");
    store.applySessionUpdate("s1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-bad",
      name: "ask_question",
      title: "Ask question",
      status: "pending",
      args: { questions: [] },
    });
    store.completeTurn("s1", "end_turn");
    expect(store.getSession("s1")?.status).toBe("done");
    expect(store.getSession("s1")?.entries[1]?.hideNumberedChoices).toBeUndefined();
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
    expect(workingAfter.entries.map((e) => e.text)).toEqual([
      "partial output",
      "agy acp exited unexpectedly",
    ]);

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
      availableCommands: [{ name: "goal", description: "Run goal", input: { hint: "task" } }],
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

  it("maintains snapshot identity stability and handles removeSession fallback", () => {
    const store = new SessionStore();
    expect(store.getActiveSession()).toBeNull();
    expect(store.listSessions()).toEqual([]);
    expect(store.getBadgeSummaries()).toEqual([]);

    store.upsertSession(makeSession("s1"));
    store.upsertSession(makeSession("s2"));
    store.setActiveSession("s1");

    const snap1 = store.getActiveSession();
    const snap2 = store.getActiveSession();
    expect(snap1).toBe(snap2);

    const badges1 = store.getBadgeSummaries();
    const badges2 = store.getBadgeSummaries();
    expect(badges1).toBe(badges2);

    store.removeSession("s1");
    expect(store.getActiveSession()?.sessionId).toBe("s2");
    expect(store.listSessions()).toHaveLength(1);

    store.removeSession("s2");
    expect(store.getActiveSession()).toBeNull();
    expect(store.listSessions()).toEqual([]);
  });

  it("replays multi-turn user_message_chunk and agent_message_chunk updates cleanly on session/load", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-resume"));
    store.setActiveSession("s-resume");

    // Turn 1: user chunks -> assistant chunks
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Hello " },
    });
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "world" },
    });
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hi " },
    });
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "there!" },
    });

    // Turn 2: user chunk -> tool_call + assistant chunk
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Check status" },
    });
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-replay-1",
      name: "read_file",
      title: "Read file",
      status: "completed",
    });
    store.applySessionUpdate("s-resume", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "All green." },
    });

    const replayed = store.getSession("s-resume")!;
    expect(replayed.entries).toHaveLength(3);
    expect(replayed.entries[0]).toMatchObject({
      role: "user",
      text: "Hello world",
    });
    expect(replayed.entries[1]).toMatchObject({
      role: "assistant",
      text: "Hi there!",
    });
    expect(replayed.entries[2]).toMatchObject({
      role: "user",
      text: "Check status",
    });
    expect(replayed.activeTurn).toMatchObject({
      role: "assistant",
      text: "All green.",
      toolCalls: [
        expect.objectContaining({
          toolCallId: "tc-replay-1",
          name: "read_file",
          status: "completed",
        }),
      ],
    });
  });

  it("applies late tool_call_update after completeTurn without reopening activeTurn or changing final status", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-late"));
    store.beginTurn("s-late", "run");
    store.applySessionUpdate("s-late", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-late",
      name: "bash",
      title: "Run check",
      status: "in_progress",
    });
    store.completeTurn("s-late", "end_turn");
    expect(store.getSession("s-late")?.status).toBe("done");
    expect(store.getSession("s-late")?.activeTurn).toBeNull();

    store.applySessionUpdate("s-late", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-late",
      status: "completed",
      rawOutput: { exitCode: 0 },
    });

    const after = store.getSession("s-late")!;
    expect(after.status).toBe("done");
    expect(after.activeTurn).toBeNull();
    expect(after.entries.at(-1)?.toolCalls[0]).toMatchObject({
      toolCallId: "tc-late",
      status: "completed",
      rawOutput: { exitCode: 0 },
    });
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
});

describe("user_message_chunk image replay", () => {
  it("shows [Image #N] chips for replayed image blocks, alone or with text", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-img"));
    store.setActiveSession("s-img");
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    store.applySessionUpdate("s-img", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "look" },
    });
    store.applySessionUpdate("s-img", {
      sessionUpdate: "user_message_chunk",
      content: image,
    });
    store.applySessionUpdate("s-img", {
      sessionUpdate: "user_message_chunk",
      content: image,
    });
    store.applySessionUpdate("s-img", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    });
    store.applySessionUpdate("s-img", {
      sessionUpdate: "user_message_chunk",
      content: image,
    });
    store.applySessionUpdate("s-img", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok2" },
    });
    const entries = store.getSession("s-img")!.entries.filter((e) => e.role === "user");
    expect(entries.map((e) => e.text)).toEqual(["look [Image #1] [Image #2]", "[Image #1]"]);
  });

  it("separates replayed text that follows an image with a space", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-img2"));
    store.setActiveSession("s-img2");
    store.applySessionUpdate("s-img2", {
      sessionUpdate: "user_message_chunk",
      content: { type: "image", data: "AAAA", mimeType: "image/png" },
    });
    store.applySessionUpdate("s-img2", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "explain this" },
    });
    store.applySessionUpdate("s-img2", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    });
    const user = store.getSession("s-img2")!.entries.find((e) => e.role === "user");
    expect(user?.text).toBe("[Image #1] explain this");
  });

  it("does not append a trailing space for an empty text chunk after an image", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-img3"));
    store.setActiveSession("s-img3");
    store.applySessionUpdate("s-img3", {
      sessionUpdate: "user_message_chunk",
      content: { type: "image", data: "AAAA", mimeType: "image/png" },
    });
    store.applySessionUpdate("s-img3", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "" },
    });
    store.applySessionUpdate("s-img3", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok" },
    });
    const user = store.getSession("s-img3")!.entries.find((e) => e.role === "user");
    expect(user?.text).toBe("[Image #1]");
  });
});

describe("config_option_update orchestrator thought_level clearing", () => {
  it("does NOT wipe availableThoughtLevels on a single-option configId/value model patch", () => {
    const store = new SessionStore();
    const initialLevels = [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ];
    store.upsertSession(
      makeSession("s-single", {
        modelId: "gemini-4-neon",
        thoughtLevel: "medium",
        availableThoughtLevels: initialLevels,
      }),
    );

    store.applySessionUpdate("s-single", {
      sessionUpdate: "config_option_update",
      configId: "model",
      value: "gemini-4-carbon",
    });

    const updated = store.getSession("s-single")!;
    expect(updated.modelId).toBe("gemini-4-carbon");
    expect(updated.thoughtLevel).toBe("medium");
    expect(updated.availableThoughtLevels).toEqual(initialLevels);
  });
});

describe("SessionStore onTurnCompleted stats hook", () => {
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
});

const META = {
  modelId: "",
  availableModels: [],
  modeId: "",
  availableModes: [],
  thoughtLevel: "",
  availableThoughtLevels: [],
};

describe("SessionStore local config and load helpers", () => {
  it("applyConfig({ modelId }) leaves thoughtLevel unchanged", () => {
    const store = new SessionStore();
    store.upsertSession(
      makeSession("s1", {
        modelId: "a",
        thoughtLevel: "high",
        availableThoughtLevels: [{ value: "high", name: "High" }],
      }),
    );
    store.applyConfig("s1", { modelId: "x" });
    const s = store.getSession("s1")!;
    expect(s.modelId).toBe("x");
    expect(s.thoughtLevel).toBe("high");
    expect(s.availableThoughtLevels).toHaveLength(1);
  });

  it("a config_option_update with a model option and no thought_level clears thought level", () => {
    const store = new SessionStore();
    store.upsertSession(
      makeSession("s1", {
        thoughtLevel: "high",
        availableThoughtLevels: [{ value: "high", name: "High" }],
      }),
    );
    store.applySessionUpdate("s1", {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          type: "select",
          currentValue: "gemini-pro-orchestrator",
          options: [{ value: "gemini-pro-orchestrator", name: "Orchestrator" }],
        },
      ],
    });
    const s = store.getSession("s1")!;
    expect(s.modelId).toBe("gemini-pro-orchestrator");
    expect(s.thoughtLevel).toBe("");
    expect(s.availableThoughtLevels).toEqual([]);
  });

  it("finishLoad flushes a contentful active turn and goes idle when not replayed", () => {
    const store = new SessionStore();
    store.upsertSession(
      makeSession("s1", {
        status: "thinking",
        activeTurn: assistantEntry({
          id: "t",
          role: "assistant",
          text: "partial",
          toolCalls: [],
        }),
      }),
    );
    store.finishLoad("s1", { ...META, modelId: "m" }, { replayed: false });
    const s = store.getSession("s1")!;
    expect(s.status).toBe("idle");
    expect(s.activeTurn).toBeNull();
    expect(s.entries.map((e) => e.text)).toEqual(["partial"]);
    expect(s.modelId).toBe("m");
  });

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
        entries: [assistantEntry({ id: "old", toolCalls: [call("cancelled", "in_progress"), call("done", "completed")] })],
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

  it("persists settings on applyConfig and mode updates but never on finishLoad", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-settings-"));
    try {
      const file = path.join(dir, "sessions.json");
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
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replayed updates during a load never overwrite saved settings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-replay-"));
    try {
      const metaStore = createLocalSessionMetaStore(path.join(dir, "sessions.json"));
      metaStore.setSessionSettings("s1", { modelId: "saved", thoughtLevel: "low", modeId: "plan" });
      const store = new SessionStore({ localMetaStore: metaStore });
      store.upsertSession(makeSession("s1", { modelId: "" }));
      store.applySessionUpdate("s1", { sessionUpdate: "config_option_update", modelId: "agy-model" });
      store.applySessionUpdate("s1", { sessionUpdate: "current_mode_update", currentModeId: "plan" });
      store.finishLoad("s1", { ...META, modelId: "agy-model" }, { replayed: false });
      expect(metaStore.getSessionMeta("s1")).toEqual({
        modelId: "saved",
        thoughtLevel: "low",
        modeId: "plan",
      });
      store.applyConfig("s1", { modelId: "later" });
      expect(metaStore.getSessionMeta("s1")?.modelId).toBe("later");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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

  it("finishLoad on a replayed session clears error only", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s1", { status: "error", errorMessage: "boom" }));
    store.finishLoad("s1", META, { replayed: true });
    const s = store.getSession("s1")!;
    expect(s.status).toBe("idle");
    expect(s.errorMessage).toBeUndefined();

    store.upsertSession(makeSession("s2", { status: "done" }));
    store.finishLoad("s2", META, { replayed: true });
    expect(store.getSession("s2")!.status).toBe("done");
  });
});

describe("SessionStore handler lookup", () => {
  it("ignores inherited Object.prototype keys as session update kinds", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-proto"));
    const before = store.getSession("s-proto");
    for (const kind of ["toString", "valueOf", "constructor", "hasOwnProperty"]) {
      store.applySessionUpdate("s-proto", { sessionUpdate: kind });
    }
    expect(store.getSession("s-proto")).toBe(before);
  });
});

describe("SessionStore.resetTranscript", () => {
  it("clears entries and the active turn but keeps metadata", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-r", { title: "Keep me" }));
    store.beginTurn("s-r", "hello");
    store.resetTranscript("s-r");
    const s = store.getSession("s-r");
    expect(s?.entries).toEqual([]);
    expect(s?.activeTurn).toBeNull();
    expect(s?.title).toBe("Keep me");
    expect(() => store.resetTranscript("missing")).not.toThrow();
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
    expect(
      findLastPendingAskQuestion([ask("old", "pending"), ask("new", "answered")]),
    ).toBeUndefined();
  });

  it("extractQuestions accepts args or rawInput and rejects malformed options", () => {
    expect(
      extractQuestions({
        rawInput: { questions: [{ ...questions[0], is_multi_select: true }] },
      }),
    ).toEqual([{ question: "Q?", options: ["a", "b"], is_multi_select: true }]);
    expect(extractQuestions({ args: { questions } })).toEqual(questions);
    expect(
      extractQuestions({
        args: { questions: [{ question: "Q?", options: [1] }] },
      }),
    ).toBeUndefined();
    expect(extractQuestions({})).toBeUndefined();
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
  });

  it("session_info_update with title null clears the agent title", () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession("s1"));
    store.applySessionUpdate("s1", {
      sessionUpdate: "session_info_update",
      title: "T",
    });
    expect(store.getSession("s1")?.title).toBe("T");
    store.applySessionUpdate("s1", {
      sessionUpdate: "session_info_update",
      title: null,
    });
    expect(store.getSession("s1")?.title).toBeUndefined();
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
});

describe("session display title", () => {
  it("prefers the local override, then a real agent title, then the first prompt", () => {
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
    expect(UNTITLED_SESSION_LABEL).toBe("Current chat");
    expect(resolveSessionDisplayTitle({ sessionId: "s" })).toEqual({
      text: "Current chat",
      isPlaceholder: true,
    });
  });

  it("collapses whitespace and truncates by codepoint without splitting emoji", () => {
    const over = resolveSessionDisplayTitle({
      sessionId: "s",
      firstPrompt: "Refactor   the\nauthentication   middleware   for   sessions",
    });
    expect(over.text).toBe("Refactor the authentication middleware …");
    const emoji = resolveSessionDisplayTitle({
      sessionId: "s",
      firstPrompt: "🚀".repeat(45),
    });
    expect(Array.from(emoji.text)).toHaveLength(FIRST_PROMPT_TITLE_MAX_CHARS);
    expect(emoji.text).toBe(`${"🚀".repeat(39)}…`);
  });
});

describe("task checklist statuses in SessionStore", () => {
  it("preserves failed, skipped, and cancelled statuses and tolerates malformed updates", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-steps"));
    store.beginTurn("s-steps", "work");

    store.applySessionUpdate("s-steps", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-steps",
      name: "update_steps",
      title: "Run update_steps",
      status: "in_progress",
      args: {
        steps: [
          { title: "one", status: "done" },
          { title: "two", status: "failed" },
          { title: "three", status: "skipped" },
          { title: "four", status: "cancelled" },
          { title: "five", status: "bogus_status" },
        ],
      },
    });

    expect(store.getSession("s-steps")?.taskSteps).toEqual([
      { title: "one", status: "done" },
      { title: "two", status: "failed" },
      { title: "three", status: "skipped" },
      { title: "four", status: "cancelled" },
      { title: "five", status: "pending" },
    ]);

    store.completeTurn("s-steps", "end_turn");
    const s = store.getSession("s-steps")!;
    expect(s.taskSteps).toBeNull();
    const stepBlock = s.entries.flatMap((e) => e.blocks).find((b) => b.kind === "steps");
    expect(stepBlock).toEqual({
      kind: "steps",
      steps: [
        { title: "one", status: "done" },
        { title: "two", status: "failed" },
        { title: "three", status: "skipped" },
        { title: "four", status: "cancelled" },
        { title: "five", status: "pending" },
      ],
    });
  });
});

describe("SessionStore task 4 optimizations and atomicity", () => {
  test("Review Focus #2: coalesces burst streaming emits while flushing permission/turn boundaries synchronously", () => {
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

  test("in-memory meta store preserves sibling fields on color clear and emits localMeta on persistSettings", () => {
    const store = new SessionStore();
    let metaEmits = 0;
    const unsub = store.subscribeLocalMeta(() => {
      metaEmits += 1;
    });
    store.upsertSession(
      makeSession("s1", { cwd: "/repo", modelId: "gemini-4-neon", modeId: "auto" }),
    );
    expect(metaEmits).toBeGreaterThan(0);

    store.setSessionAdditionalDirectories("s1", ["/extra"]);
    store.setSessionLocalColor("s1", "cyan");
    store.setSessionLocalColor("s1", undefined);
    expect(store.getSessionLocalMeta("s1")?.additionalDirectories).toEqual(["/extra"]);
    expect(store.getSessionLocalMeta("s1")?.modelId).toBe("gemini-4-neon");
    unsub();
  });

  test("empty chunks, unchanged usage_update, and status-only update_steps preserve identities", () => {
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

  test("resolveSessionDisplayTitle truncates 200KB prompts in O(1) time (<10 ms)", () => {
    const start = performance.now();
    const title = resolveSessionDisplayTitle({ firstPrompt: "   " + "a".repeat(200_000) });
    expect(performance.now() - start).toBeLessThan(10);
    expect(title.text.length).toBe(40);
    expect(title.text.endsWith("…")).toBe(true);
  });

  test("records timestamps on beginTurn and completeTurn while omitting them on replayed history", () => {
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
  });

  test("captures bounded tool call diffs and precomputes oversized diffs above 64KB", () => {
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

  test("tracks thought duration on live turns and omits it on replayed history", () => {
    let now = 10_000;
    const store = new SessionStore({ now: () => now });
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

  test("setSessionRole clears parentSessionId for non-builder roles and setSessionMetaBatch mirrors role/parentSessionId", () => {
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

  it("skips onTurnCompleted for hidden keepalive turns", () => {
    const recorded: TurnCompletedEvent[] = [];
    const store = new SessionStore({
      onTurnCompleted: (event) => {
        recorded.push(event);
      },
    });
    store.upsertSession(makeSession("s-keepalive", { modelId: "gemini-4-neon" }));
    store.beginTurn("s-keepalive", "keepalive", { hidden: true });
    store.completeTurn("s-keepalive", "end_turn", {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    });
    expect(recorded).toHaveLength(0);

    store.beginTurn("s-keepalive", "visible");
    store.completeTurn("s-keepalive", "end_turn", {
      inputTokens: 50,
      outputTokens: 20,
      totalTokens: 70,
    });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.usage.totalTokens).toBe(70);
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

  it("does not reopen phantom activeTurn on late tool_call_update after waiting_input -> idle, while keeping replay intact", () => {
    const store = new SessionStore();
    store.upsertSession(makeSession("s-ask"));
    store.beginTurn("s-ask", "choose");
    store.applySessionUpdate("s-ask", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask",
      name: "ask_question",
      title: "Ask",
      status: "pending",
      args: { questions: [{ question: "Pick", options: ["A", "B"] }] },
    });
    store.completeTurn("s-ask", "end_turn");
    expect(store.getSession("s-ask")?.status).toBe("waiting_input");

    store.markAskQuestionAnswered("s-ask");
    expect(store.getSession("s-ask")?.status).toBe("idle");
    expect(store.getSession("s-ask")?.activeTurn).toBeNull();

    // Late tool_call_update for a known or unknown tool call while idle must not open activeTurn
    store.applySessionUpdate("s-ask", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-other-late",
      status: "completed",
      rawOutput: { ok: true },
    });
    expect(store.getSession("s-ask")?.activeTurn).toBeNull();
    expect(store.getSession("s-ask")?.status).toBe("idle");

    store.applySessionUpdate("s-ask", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ask",
      rawOutput: { choice: "A" },
    });
    expect(store.getSession("s-ask")?.activeTurn).toBeNull();
    expect(store.getSession("s-ask")?.status).toBe("idle");
    expect(store.getSession("s-ask")?.entries[1]?.toolCalls[0]?.rawOutput).toEqual({ choice: "A" });

    // During replay (loadingSessions), tool_call_update when activeTurn === null still opens the replayed turn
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

  it("guards localMeta lookups against Object.prototype keys", () => {
    const store = new SessionStore();
    for (const key of ["toString", "valueOf", "constructor", "__proto__"]) {
      expect(store.getSessionLocalMeta(key)).toBeUndefined();
    }
    store.upsertSession(makeSession("toString"));
    expect(store.getBadgeSummaries()[0]?.overrideTitle).toBeUndefined();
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

  it("joins an escape sequence split across chunks before stripping it", () => {
    const store = storeWithSession();
    const send = (text: string) =>
      store.applySessionUpdate("s-1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    send("one \u001b]52;c;cHdu");
    send("ZWQ=\u0007two \u001b");
    send("[8mthree\u001b[");
    send("0m four");
    expect(store.getSession("s-1")!.activeTurn!.text).toBe("one two three four");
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
      content: [{ type: "diff", path: "a.ts", oldText: "a\n", newText: `b ${OSC52_IN_LINK}\n` }],
    });
    const session = store.getSession("s-1")!;
    expect(session.title).toBe("Title X");
    expect(session.taskSteps?.[0]?.title).toBe("Step HID");
    const diff = session.activeTurn!.toolCalls[0]!.diffs![0]!;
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
    store.setSessionError("s-1", `boom ${CONCEAL}`);
    expect(store.getSession("s-1")!.entries.at(-1)?.text).toBe("Turn failed: boom HID");
    expect(store.getSession("s-1")!.errorMessage).toBe("boom HID");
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
