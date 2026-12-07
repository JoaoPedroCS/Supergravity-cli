import { describe, expect, it } from "vitest";
import {
  SESSION_UPDATE_HANDLERS,
  addTurnUsage,
  flushActiveTurn,
  type UpdateContext,
} from "../../src/store/session-updates.js";
import { createSessionState } from "../../src/store/session-store.js";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";

function makeCtx(): UpdateContext {
  let n = 0;
  return {
    nextEntryId: () => {
      n += 1;
      return `e-${n}`;
    },
  };
}

function run(
  session: SessionState,
  update: Record<string, unknown>,
): SessionState | null {
  const handler = SESSION_UPDATE_HANDLERS[update.sessionUpdate as string];
  if (!handler) {
    throw new Error("no handler");
  }
  return handler(session, update, makeCtx());
}

const base = (): SessionState => createSessionState("s1", "/w");

describe("SESSION_UPDATE_HANDLERS", () => {
  it("has exactly the documented keys", () => {
    expect(Object.keys(SESSION_UPDATE_HANDLERS).sort()).toEqual([
      "agent_message_chunk",
      "agent_thought_chunk",
      "available_commands_update",
      "config_option_update",
      "current_mode_update",
      "plan",
      "session_info_update",
      "tool_call",
      "tool_call_update",
      "usage_update",
      "user_message_chunk",
    ].sort());
  });

  it("user_message_chunk opens a user turn, joins image chips and ignores bad content", () => {
    const first = run(base(), {
      sessionUpdate: "user_message_chunk",
      content: { type: "image" },
    });
    expect(first?.activeTurn).toMatchObject({ id: "e-1", role: "user", text: "[Image #1]" });
    const second = run(first!, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "hello" },
    });
    expect(second?.activeTurn?.text).toBe("[Image #1] hello");
    expect(run(base(), { sessionUpdate: "user_message_chunk" })).toBeNull();
    expect(
      run(base(), { sessionUpdate: "user_message_chunk", content: { type: "audio" } }),
    ).toBeNull();
  });

  it("agent_message_chunk appends text blocks and flushes a user turn", () => {
    const user = run(base(), {
      sessionUpdate: "user_message_chunk",
      content: { text: "hi" },
    })!;
    const a = run(user, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "he" },
    })!;
    const b = run(a, { sessionUpdate: "agent_message_chunk", content: { text: "llo" } })!;
    expect(a.entries).toHaveLength(1);
    expect(a.status).toBe("thinking");
    expect(b.activeTurn?.text).toBe("hello");
    expect(b.activeTurn?.blocks).toEqual([{ kind: "text", text: "hello" }]);
    expect(
      run(base(), { sessionUpdate: "agent_message_chunk", content: { type: "image" } }),
    ).toBeNull();
  });

  it("agent_thought_chunk appends thought and keeps waiting_approval", () => {
    const s = run(
      { ...base(), status: "waiting_approval" },
      { sessionUpdate: "agent_thought_chunk", content: { text: "hmm" } },
    )!;
    expect(s.status).toBe("waiting_approval");
    expect(s.activeTurn?.blocks).toEqual([{ kind: "thought", text: "hmm" }]);
  });

  it("tool_call adds a record and marks the session working", () => {
    const s = run(base(), {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "run",
      status: "in_progress",
    })!;
    expect(s.status).toBe("working");
    expect(s.activeTurn?.toolCalls).toEqual([
      { toolCallId: "t1", name: "run", title: "run", status: "in_progress", locations: [] },
    ]);
    expect(s.activeTurn?.blocks).toEqual([{ kind: "tool_call", toolCallId: "t1" }]);
    expect(run(base(), { sessionUpdate: "tool_call" })).toBeNull();
  });

  it("tool_call_update merges into the active record", () => {
    const s1 = run(base(), { sessionUpdate: "tool_call", toolCallId: "t1", name: "run" })!;
    const s2 = run(s1, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
    })!;
    expect(s2.activeTurn?.toolCalls).toHaveLength(1);
    expect(s2.activeTurn?.toolCalls[0]).toMatchObject({ name: "run", status: "completed" });
    expect(s2.status).toBe("thinking");
  });

  it("late tool_call_update patches a flushed entry without reopening a turn", () => {
    const entry: TranscriptEntry = assistantEntry({
      id: "x",
      role: "assistant",
      text: "",
      toolCalls: [{ toolCallId: "t1", name: "run", title: "run", status: "in_progress" }],
    });
    const done: SessionState = { ...base(), status: "done", entries: [entry] };
    const s = run(done, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
    })!;
    expect(s.activeTurn).toBeNull();
    expect(s.status).toBe("done");
    expect(s.entries[0]?.toolCalls[0]?.status).toBe("completed");
    expect(
      run(done, { sessionUpdate: "tool_call_update", toolCallId: "nope" }),
    ).toBeNull();
  });

  it("available_commands_update replaces commands or returns null for non-arrays", () => {
    const s = run(base(), {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "a", description: "A", input: { hint: "h" } },
        { bogus: true },
      ],
    })!;
    expect(s.availableCommands).toEqual([
      { name: "a", description: "A", input: { hint: "h" } },
    ]);
    expect(run(base(), { sessionUpdate: "available_commands_update" })).toBeNull();
  });

  it("usage_update sets contextUsage only for numeric payloads", () => {
    expect(run(base(), { sessionUpdate: "usage_update", used: 5, size: 10 })?.contextUsage).toEqual({
      used: 5,
      size: 10,
    });
    expect(run(base(), { sessionUpdate: "usage_update", used: "5", size: 10 })).toBeNull();
  });

  it("current_mode_update accepts currentModeId or modeId", () => {
    expect(
      run(base(), { sessionUpdate: "current_mode_update", currentModeId: "plan" })?.modeId,
    ).toBe("plan");
    expect(run(base(), { sessionUpdate: "current_mode_update", modeId: "x" })?.modeId).toBe("x");
    expect(run(base(), { sessionUpdate: "current_mode_update" })).toBeNull();
  });

  it("config_option_update patches metadata or returns null when empty", () => {
    const s = run(base(), {
      sessionUpdate: "config_option_update",
      modelId: "m1",
      thoughtLevel: "high",
    })!;
    expect(s.modelId).toBe("m1");
    expect(s.thoughtLevel).toBe("high");
    expect(run(base(), { sessionUpdate: "config_option_update" })).toBeNull();
  });

  it("session_info_update sets or clears the title", () => {
    const titled = run(base(), { sessionUpdate: "session_info_update", title: "T" })!;
    expect(titled.title).toBe("T");
    expect(
      run(titled, { sessionUpdate: "session_info_update", title: null })?.title,
    ).toBeUndefined();
    expect(run(base(), { sessionUpdate: "session_info_update" })).toBeNull();
  });
});

describe("pure helpers", () => {
  it("flushActiveTurn only keeps turns with content", () => {
    const empty: TranscriptEntry = assistantEntry({ id: "a", role: "assistant", text: "", toolCalls: [] });
    expect(flushActiveTurn([], empty)).toEqual([]);
    expect(flushActiveTurn([], { ...empty, text: "x" })).toHaveLength(1);
  });

  it("addTurnUsage accumulates and counts turns", () => {
    const one = addTurnUsage(undefined, { inputTokens: 2, totalTokens: 3 });
    const two = addTurnUsage(one, { inputTokens: 1 });
    expect(two).toMatchObject({ turns: 2, inputTokens: 3, totalTokens: 3, outputTokens: 0 });
  });
});

describe("tool call handlers use parseToolCall", () => {
  it("stores summary, kind, locations and exit code on the record", () => {
    let s: SessionState | null = base();
    s = run(s, {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      name: "run_command",
      kind: "execute",
      title: "ls",
      args: { toolSummary: "List" },
    });
    s = run(s!, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      rawOutput: { exit_code: 3 },
      locations: [{ path: "/w/a" }],
    });
    expect(s!.activeTurn!.toolCalls[0]).toMatchObject({
      summary: "List",
      kind: "execute",
      exitCode: 3,
      locations: ["/w/a"],
    });
  });
});
