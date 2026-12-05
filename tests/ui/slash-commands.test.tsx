import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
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
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [
      { name: "compact", description: "Compact context" },
      { name: "goal", description: "Run a goal", input: { hint: "objective" } },
    ],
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

describe("slash command gating (#17)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("blocks unknown slash commands and bare '/' from reaching sendPrompt", async () => {
    const store = new SessionStore();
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
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/unknowncmd");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Unknown command: /unknowncmd");

    // A bare '/' with space or without matching menu item must never reach the model.
    await act(async () => {
      instance.stdin.write("/ ");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Unknown command: /");
  });

  it("forwards slash commands advertised in available_commands_update to sendPrompt", async () => {
    const store = new SessionStore();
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
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/compact");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).toHaveBeenCalledTimes(1);
    expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "/compact");
  });
});

describe("/clear and /new (#18)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("handles /clear and /new locally by creating a new session in the same cwd and keeping the old session open", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ sessionId: "s-1", cwd: "/workspace/app" }));
    store.setActiveSession("s-1");

    let seq = 2;
    const client = makeMockClient({
      createSession: vi.fn(async (cwd: string) => {
        const id = `s-${seq++}`;
        store.upsertSession(makeSession({ sessionId: id, cwd, title: `Session ${id}` }));
        return id;
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/clear");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(client.createSession).toHaveBeenCalledWith("/workspace/app");
    expect(store.getActiveSession()?.sessionId).toBe("s-2");
    // Old session remains in the open sessions list.
    expect(store.getSession("s-1")).toBeDefined();

    // Alias /new works the same way.
    await act(async () => {
      instance.stdin.write("/new");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(client.createSession).toHaveBeenCalledTimes(2);
    expect(store.getActiveSession()?.sessionId).toBe("s-3");
    expect(store.getSession("s-1")).toBeDefined();
    expect(store.getSession("s-2")).toBeDefined();
  });
});

describe("/help (#19)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders TUI commands and agent-advertised commands locally without calling sendPrompt", async () => {
    const store = new SessionStore();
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
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/help");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    const entries = store.getActiveSession()?.entries ?? [];
    const helpEntry = [...entries].reverse().find((e) => e.role === "system");
    expect(helpEntry).toBeDefined();
    const helpText = helpEntry!.text;
    expect(helpText).toContain("/clear");
    expect(helpText).toContain("/new");
    expect(helpText).toContain("/model");
    expect(helpText).toContain("/mode");
    expect(helpText).toContain("/thought");
    expect(helpText).toContain("/usage");
    expect(helpText).toContain("/help");
    expect(helpText).toContain("/compact");
    expect(helpText).toContain("/goal");
    expect(helpText).toContain("Shift+drag");
    expect(helpText).toContain("--no-mouse");
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("/compact");
    expect(frame).toContain("/goal");
  });
});

describe("/usage (#20)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("accumulates session token totals across turns and renders /usage locally with context and quota notice", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

    // Simulate two completed turns with usage + context update.
    store.beginTurn("s-1", "first");
    store.completeTurn("s-1", "end_turn", {
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 500,
      thoughtTokens: 50,
      totalTokens: 1200,
    });
    store.beginTurn("s-1", "second");
    store.completeTurn("s-1", "end_turn", {
      inputTokens: 1500,
      outputTokens: 300,
      cachedReadTokens: 700,
      thoughtTokens: 100,
      totalTokens: 1800,
    });
    store.applySessionUpdate("s-1", {
      sessionUpdate: "usage_update",
      used: 25000,
      size: 100000,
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
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/usage");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    const entries = store.getActiveSession()?.entries ?? [];
    const lastSystem = [...entries].reverse().find((e) => e.role === "system");
    expect(lastSystem).toBeDefined();
    const text = lastSystem!.text;
    // Cumulative totals: 2500 in, 500 out, 1200 cached, 150 thought across 2 turns.
    expect(text).toContain("2.5k in");
    expect(text).toContain("500 out");
    expect(text).toContain("1.2k cached");
    expect(text).toContain("150 thought");
    expect(text).toContain("25k / 100k (25%)");
    expect(text.toLowerCase()).toContain("quota");
  });
});
