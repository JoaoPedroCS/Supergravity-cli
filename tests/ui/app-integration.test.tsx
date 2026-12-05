import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { parseCliFlags } from "../../src/cli.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Main session",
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
    availableCommands: [{ name: "compact", description: "Compact context" }],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<AcpClientLike> = {}): AcpClientLike {
  return {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
    ...overrides,
  };
}

function seedPendingAskQuestion(store: SessionStore, sessionId = "s-1"): void {
  store.upsertSession(makeSession({ sessionId }));
  store.setActiveSession(sessionId);
  store.beginTurn(sessionId, "Pick a color");
  store.applySessionUpdate(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-ask-1",
    name: "ask_question",
    title: "ask_question",
    status: "pending",
    args: {
      questions: [
        {
          question: "Which color?",
          options: ["Red", "Blue"],
          is_multi_select: false,
        },
      ],
    },
  });
  store.applySessionUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: "Which color?\n- [1] Red\n- [2] Blue",
    },
  });
  store.completeTurn(sessionId, "end_turn");
}

describe("parseCliFlags", () => {
  it("parses --isolated and --debug flags", () => {
    expect(parseCliFlags(["--isolated", "--debug"])).toEqual({
      isolated: true,
      debug: true,
    });
    expect(parseCliFlags([])).toEqual({
      isolated: false,
      debug: false,
    });
  });
});

describe("<App /> integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("hides numbered choices during ask_question, submits plain text, and marks tool call answered", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    seedPendingAskQuestion(store);
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    const initialFrame = instance.lastFrame() ?? "";
    expect(initialFrame).toContain("Which color?");
    expect(initialFrame).not.toContain("[1] Red");
    expect(initialFrame).not.toContain("[2] Blue");

    // Move down to "Blue" and submit
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).toHaveBeenCalledTimes(1);
    expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "Blue");

    const updated = store.getSession("s-1");
    const askCall = updated?.entries
      .flatMap((e) => e.toolCalls)
      .find((tc) => tc.toolCallId === "tc-ask-1");
    expect(askCall?.status).toBe("answered");
  });

  it("restores hidden numbered choices and returns to idle when pressing Esc in ask_question picker", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    seedPendingAskQuestion(store);
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    expect(instance.lastFrame() ?? "").not.toContain("[1] Red");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(store.getSession("s-1")?.status).toBe("idle");
    const restoredFrame = instance.lastFrame() ?? "";
    expect(restoredFrame).toContain("[1] Red");
    expect(restoredFrame).toContain("[2] Blue");
    expect(client.sendPrompt).not.toHaveBeenCalled();
  });

  it("cancels permission request and turn on Esc during waiting_approval", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    store.setPendingPermission("s-1", {
      sessionId: "s-1",
      toolCallId: "tc-perm-1",
      title: "Run shell command",
      name: "bash",
      rawInput: { command: "ls" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
      ],
    });
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("Allow once");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(client.resolvePermission).toHaveBeenCalledWith("s-1", {
      outcome: "cancelled",
    });
    expect(client.cancelTurn).toHaveBeenCalledWith("s-1");
  });

  it("resolves permission with selected optionId on Enter during waiting_approval", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    store.setPendingPermission("s-1", {
      sessionId: "s-1",
      toolCallId: "tc-perm-2",
      title: "Edit file",
      name: "edit_file",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
      ],
    });
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.resolvePermission).toHaveBeenCalledWith("s-1", {
      outcome: "selected",
      optionId: "allow-once",
    });
  });

  it("opens SessionSwitcher on left arrow and loads listSessions filtered by workspaceRoot", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

    const client = makeMockClient({
      listSessions: vi.fn(async () => [
        {
          sessionId: "past-in",
          cwd: "/workspace/app/packages/ui",
          title: "In-workspace session",
        },
        {
          sessionId: "past-out",
          cwd: "/workspace/app-other",
          title: "Other project session",
        },
      ]),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    // Press Left Arrow on empty prompt to open SessionSwitcher
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    // Flush async listSessions() promise
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.listSessions).toHaveBeenCalledTimes(1);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Open Sessions");
    expect(frame).toContain("In-workspace session");
    expect(frame).not.toContain("Other project session");
  });

  it("opens ConfigPicker on /model and calls client.setModel without sending a prompt", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(instance.lastFrame() ?? "").toContain("Select Model");
    expect(client.sendPrompt).not.toHaveBeenCalled();

    // Move to second model (gemini-2.5-flash) and select
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.setModel).toHaveBeenCalledWith("s-1", "gemini-2.5-flash");
    expect(client.sendPrompt).not.toHaveBeenCalled();
  });
});
