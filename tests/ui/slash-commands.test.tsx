import React, { act } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { SessionStore } from "../../src/store/session-store.js";
import {
  formatCompactFeedback,
  formatContextText,
  formatHelpText,
  formatUsageText,
} from "../../src/ui/slash-commands.js";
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
    expect(helpText).toContain("/effort");
    expect(helpText).toContain("/rename <name>");
    expect(helpText).toContain("/resume");
    expect(helpText).toContain("/color");
    expect(helpText).toContain("/usage");
    expect(helpText).toContain("/context");
    expect(helpText).toContain("/config");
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

  it("accumulates session token totals across turns and opens Usage tab locally without appending [system]", async () => {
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
    expect(entries.some((e) => e.role === "system")).toBe(false);

    const frame = instance.lastFrame() ?? "";
    // Cumulative totals: 2500 in, 500 out, 1200 cached, 150 thought across 2 turns.
    expect(frame).toContain("2.5k in");
    expect(frame).toContain("500 out");
    expect(frame).toContain("1.2k cached");
    expect(frame).toContain("150 thought");
    expect(frame).toContain("25k / 100k (25%)");
    expect(frame).toContain("Auto-compact (100K): 25%");
    expect(frame.toLowerCase()).toContain("quota");
  });
});

describe("/rename (#33)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("shows usage for bare /rename without calling sendPrompt or changing title", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ sessionId: "s-1", title: "Initial Title" }));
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

    // Submit bare "/rename " (with trailing space so PromptInput submits instead of completing).
    await act(async () => {
      instance.stdin.write("/rename ");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(store.getSessionLocalMeta("s-1")).toBeUndefined();
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Usage: /rename <name>");
    expect(frame).toContain("Initial Title");
  });

  it("completes '/ren' + Enter to '/rename ' in the input bar instead of sending partial text", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ sessionId: "s-1", title: "Initial" }));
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
      instance.stdin.write("/ren");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /rename ");

    await act(async () => {
      instance.stdin.write("Sprint 42");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Sprint 42");
    expect(store.getSessionLocalMeta("s-1")).toEqual({ title: "Sprint 42" });
  });

  it("renames locally, persists to sessions.json, and renders everywhere across restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-rename-app-"));
    const metaPath = path.join(tmpDir, "supergravity", "sessions.json");
    try {
      const store = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      const sessionUuid = "0b720136-543b-4c7d-9b3e-1234567890ab";
      const pastUuid = "99999999-aaaa-bbbb-cccc-dddddddddddd";
      store.upsertSession(makeSession({ sessionId: sessionUuid, title: sessionUuid }));
      store.setActiveSession(sessionUuid);

      const client = makeMockClient({
        listSessions: vi.fn(async () => [
          {
            sessionId: pastUuid,
            cwd: "/workspace/app",
            title: pastUuid,
            updatedAt: "2026-12-05T02:00:00Z",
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
          { columns: 100, rows: 35 },
        );
      });

      await act(async () => {
        instance.stdin.write("/rename Auth Overhaul");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      const headerFrame = instance.lastFrame() ?? "";
      expect(headerFrame).toContain("Auth Overhaul");
      expect(headerFrame).toContain('Renamed session to "Auth Overhaul".');

      // Open SessionSwitcher (Left arrow on empty input) and verify Open Sessions shows it.
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(instance.lastFrame() ?? "").toContain("Auth Overhaul");

      await act(async () => {
        instance.unmount();
      });

      // Fresh SessionStore + App reading from the same sessions.json sees it in Resume Past Session
      // and in Header once resumed.
      const store2 = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      store2.upsertSession(makeSession({ sessionId: "s-fresh", title: "Fresh" }));
      store2.setActiveSession("s-fresh");

      const client2 = makeMockClient({
        listSessions: vi.fn(async () => [
          {
            sessionId: sessionUuid,
            cwd: "/workspace/app",
            title: sessionUuid,
            updatedAt: "2026-12-05T03:00:00Z",
          },
        ]),
        loadSession: vi.fn(async (id: string, cwd: string) => {
          store2.upsertSession(makeSession({ sessionId: id, cwd, title: id }));
        }),
      });

      let instance2!: ReturnType<typeof render>;
      await act(async () => {
        instance2 = render(
          React.createElement(App, {
            store: store2,
            client: client2,
            workspaceRoot: "/workspace/app",
          }),
          { columns: 100, rows: 35 },
        );
      });

      // Open SessionSwitcher -> Resume Past Session must show "Auth Overhaul" instead of UUID.
      await act(async () => {
        instance2.stdin.write("\u001b[D");
      });
      await act(async () => {
        await Promise.resolve();
      });
      const switcherFrame = instance2.lastFrame() ?? "";
      expect(switcherFrame).toContain("Resume Past Session");
      expect(switcherFrame).toContain("Auth Overhaul");
      expect(switcherFrame).not.toContain(sessionUuid);

      // Navigate down past Open Sessions (s-fresh) + New Session to the past session and press Enter.
      await act(async () => {
        instance2.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance2.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance2.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });

      const resumedHeaderFrame = instance2.lastFrame() ?? "";
      expect(resumedHeaderFrame).toContain("Auth Overhaul");
      expect(resumedHeaderFrame).not.toContain(sessionUuid);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("/resume (#35)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens Home Screen with cursor on the first past session, never calls sendPrompt, and resumes on Enter", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ sessionId: "s-1", title: "Active Work" }));
    store.setActiveSession("s-1");

    const client = makeMockClient({
      listSessions: vi.fn(async () => [
        {
          sessionId: "past-1",
          cwd: "/workspace/app",
          title: "First Past Session",
          updatedAt: "2026-12-05T03:00:00Z",
        },
        {
          sessionId: "past-2",
          cwd: "/workspace/app/sub",
          title: "Second Past Session",
          updatedAt: "2026-12-05T02:00:00Z",
        },
      ]),
      loadSession: vi.fn(async (id: string, cwd: string) => {
        store.upsertSession(makeSession({ sessionId: id, cwd, title: "First Past Session" }));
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
      instance.stdin.write("/resume");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(client.listSessions).toHaveBeenCalledTimes(1);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Resume Past Session");
    expect(frame).toContain("› First Past Session");

    // Pressing Enter immediately resumes the first past session.
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.loadSession).toHaveBeenCalledTimes(1);
    expect(client.loadSession).toHaveBeenCalledWith("past-1", "/workspace/app");
    expect(store.getActiveSession()?.sessionId).toBe("past-1");
  });

  it("handles async listSessions resolution under /resume by jumping cursor to the first past session once loaded", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ sessionId: "s-1", title: "Active Work" }));
    store.setActiveSession("s-1");

    let resolveList!: (
      sessions: Array<{ sessionId: string; cwd: string; title?: string }>,
    ) => void;
    const listPromise = new Promise<
      Array<{ sessionId: string; cwd: string; title?: string }>
    >((resolve) => {
      resolveList = resolve;
    });

    const client = makeMockClient({
      listSessions: vi.fn(() => listPromise),
      loadSession: vi.fn(async (id: string, cwd: string) => {
        store.upsertSession(makeSession({ sessionId: id, cwd, title: "Loaded Async" }));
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
      instance.stdin.write("/res");
    });
    // One Enter on highlighted /resume in the slash menu runs /resume immediately.
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Sessions");
    expect(instance.lastFrame() ?? "").toContain("› + New Session");

    await act(async () => {
      resolveList([
        {
          sessionId: "past-async",
          cwd: "/workspace/app",
          title: "Loaded Async",
        },
      ]);
      await Promise.resolve();
    });

    expect(instance.lastFrame() ?? "").toContain("› Loaded Async");

    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(client.loadSession).toHaveBeenCalledWith("past-async", "/workspace/app");
  });

  it("filters past sessions case-insensitively with /resume <text> (including /rename overrides) and clears filter on Esc", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-resume-filter-"));
    const metaPath = path.join(tmpDir, "supergravity", "sessions.json");
    try {
      const store = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      store.upsertSession(makeSession({ sessionId: "s-1", title: "Active Work" }));
      store.setActiveSession("s-1");
      store.setSessionLocalTitle("past-renamed", "Sprint 42 Auth");

      const client = makeMockClient({
        listSessions: vi.fn(async () => [
          {
            sessionId: "past-1",
            cwd: "/workspace/app",
            title: "Build Pipeline",
          },
          {
            sessionId: "past-renamed",
            cwd: "/workspace/app",
            title: "past-renamed",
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
          { columns: 100, rows: 35 },
        );
      });

      await act(async () => {
        instance.stdin.write("/resume auth");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      const filteredFrame = instance.lastFrame() ?? "";
      expect(filteredFrame).toContain('Resume Past Session (filter: "auth")');
      expect(filteredFrame).toContain("› Sprint 42 Auth");
      expect(filteredFrame).not.toContain("Build Pipeline");

      // Esc closes the Home Screen.
      await act(async () => {
        instance.stdin.write("\u001b");
        await new Promise((resolve) => setTimeout(resolve, 35));
      });
      expect(instance.lastFrame() ?? "").not.toContain("Open Sessions");

      // Reopening with Left arrow shows unfiltered list with cursor back on Open Sessions.
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
      await act(async () => {
        await Promise.resolve();
      });
      const normalFrame = instance.lastFrame() ?? "";
      expect(normalFrame).toContain("› Active Work");
      expect(normalFrame).toContain("Build Pipeline");
      expect(normalFrame).toContain("Sprint 42 Auth");
      expect(normalFrame).not.toContain("filter:");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Tab completion from '/res' to '/resume ' followed by filter text", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ sessionId: "s-1", title: "Active Work" }));
    store.setActiveSession("s-1");

    const client = makeMockClient({
      listSessions: vi.fn(async () => [
        { sessionId: "past-1", cwd: "/workspace/app", title: "Alpha Bug" },
        { sessionId: "past-2", cwd: "/workspace/app", title: "Beta Feature" },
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
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/res");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    await act(async () => {
      instance.stdin.write("beta");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain('Resume Past Session (filter: "beta")');
    expect(frame).toContain("› Beta Feature");
    expect(frame).not.toContain("Alpha Bug");
  });
});

describe("formatContextText auto-compact line", () => {
  it("uses the 400K window for large model windows", () => {
    const text = formatContextText(
      makeSession({ contextUsage: { used: 40000, size: 1048576 } }),
    );
    expect(text).toContain("40,000 / 1,048,576 tokens (3.8%)");
    expect(text).toContain("Auto-compact (400K): 10%");
  });

  it("omits the Auto-compact line in formatUsageText when contextUsage.size <= 0", () => {
    const text = formatUsageText(
      makeSession({ contextUsage: { used: 100, size: 0 } }),
    );
    expect(text).not.toContain("Auto-compact");
  });

  it("uses autoCompactOverride in formatContextText and formatUsageText and ignores invalid overrides", () => {
    const session = makeSession({ contextUsage: { used: 300_000, size: 1_048_576 } });
    expect(formatContextText(session, "600K")).toContain("Auto-compact (600K): 50%");
    expect(formatUsageText(session, null, undefined, "600K")).toContain(
      "Auto-compact (600K): 50%",
    );

    const pctSession = makeSession({
      contextUsage: { used: Math.round(1_048_576 * 0.4), size: 1_048_576 },
    });
    expect(formatContextText(pctSession, "80%")).toContain("Auto-compact (80%): 50%");
    expect(formatUsageText(pctSession, null, undefined, "80%")).toContain(
      "Auto-compact (80%): 50%",
    );

    expect(formatContextText(session, "off")).toContain("Auto-compact (400K): 75%");
    expect(formatUsageText(session, null, undefined, "off")).toContain(
      "Auto-compact (400K): 75%",
    );
  });
});

describe("formatContextText (#37)", () => {
  it("formats context window tokens/% and full last-turn in/out/thought/cached breakdown including cached read/write", () => {
    const session = makeSession({
      contextUsage: { used: 12500, size: 200000 },
      turnUsage: {
        inputTokens: 1500,
        outputTokens: 350,
        thoughtTokens: 120,
        cachedReadTokens: 800,
        cachedWriteTokens: 200,
        totalTokens: 1850,
      },
    });

    const text = formatContextText(session);
    expect(text).toContain("Context window: 12,500 / 200,000 tokens (6.3%)");
    expect(text).toContain("Auto-compact (200K): 6%");
    expect(text).toContain("Last turn:");
    expect(text).toContain("1,500 in");
    expect(text).toContain("350 out");
    expect(text).toContain("120 thought");
    expect(text).toContain("1,000 cached (800 read, 200 write)");
  });

  it("formats exact integer percentages and cached count when cachedWriteTokens is absent or 0", () => {
    const session = makeSession({
      contextUsage: { used: 25000, size: 100000 },
      turnUsage: {
        inputTokens: 1000,
        outputTokens: 200,
        thoughtTokens: 50,
        cachedReadTokens: 500,
      },
    });

    const text = formatContextText(session);
    expect(text).toContain("Context window: 25,000 / 100,000 tokens (25%)");
    expect(text).toContain("1,000 in");
    expect(text).toContain("200 out");
    expect(text).toContain("50 thought");
    expect(text).toContain("500 cached");
    expect(text).not.toContain("write");
  });

  it("handles only contextUsage present (no completed turns yet)", () => {
    const session = makeSession({
      contextUsage: { used: 4200, size: 128000 },
      turnUsage: null,
    });

    const text = formatContextText(session);
    expect(text).toContain("Context window: 4,200 / 128,000 tokens (3.3%)");
    expect(text).toContain("Last turn: no completed turns yet");
  });

  it("handles only turnUsage present (no usage_update yet or size <= 0) and defaults missing optional breakdown fields to 0", () => {
    const session = makeSession({
      contextUsage: null,
      turnUsage: {
        inputTokens: 800,
        outputTokens: 150,
      },
    });

    const text = formatContextText(session);
    expect(text).toContain("Context window: not yet reported by agent");
    expect(text).toContain("800 in");
    expect(text).toContain("150 out");
    expect(text).toContain("0 thought");
    expect(text).toContain("0 cached");

    const zeroWindowSession = makeSession({
      contextUsage: { used: 100, size: 0 },
      turnUsage: { inputTokens: 10, outputTokens: 20 },
    });
    expect(formatContextText(zeroWindowSession)).toContain(
      "Context window: not yet reported by agent",
    );
  });

  it("handles fresh session with neither contextUsage nor turnUsage", () => {
    const session = makeSession({
      contextUsage: null,
      turnUsage: null,
    });

    const text = formatContextText(session);
    expect(text).toContain("Context window: not yet reported by agent");
    expect(text).toContain("Last turn: no completed turns yet");
  });
});

describe("/context (#37)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens ContextPanel locally with context occupancy, last-turn breakdown, and session totals without appending a [system] entry or calling sendPrompt", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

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
      cachedWriteTokens: 100,
      thoughtTokens: 90,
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

    const entriesBefore = store.getActiveSession()?.entries.length ?? 0;

    await act(async () => {
      instance.stdin.write("/context");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    const entriesAfter = store.getActiveSession()?.entries ?? [];
    expect(entriesAfter).toHaveLength(entriesBefore);
    expect(entriesAfter.some((e) => e.role === "system")).toBe(false);

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Context Usage — Gemini 2.5 Pro");
    expect(frame).toContain("25,000 / 100,000 tokens (25%)");
    expect(frame).toContain("Free: 75,000 tokens (75%)");
    // Shows last turn's breakdown AND cumulative session totals in the panel
    expect(frame).toContain("1,500 in");
    expect(frame).toContain("300 out");
    expect(frame).toContain("90 thought");
    expect(frame).toContain("800 cached (700 read, 100 write)");
    expect(frame).toContain("Session totals (2 turns):");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(instance.lastFrame() ?? "").not.toContain("Context Usage —");
  });
});

describe("/color (#38)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("sets color locally via /color magenta, persists to sessions.json, updates Header/PromptInput/SessionSwitcher, and survives reload", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-color-app-"));
    const metaPath = path.join(tmpDir, "supergravity", "sessions.json");
    try {
      const store = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      store.upsertSession(makeSession({ sessionId: "s-1", title: "Color Test" }));
      store.setActiveSession("s-1");
      store.setSessionLocalTitle("s-1", "Renamed Colored");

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
        instance.stdin.write("/color magenta");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(client.setModel).not.toHaveBeenCalled();
      expect(client.setConfigOption).not.toHaveBeenCalled();
      expect(store.getSessionLocalMeta("s-1")).toEqual({
        title: "Renamed Colored",
        color: "magenta",
      });
      expect(instance.lastFrame() ?? "").toContain("Set session color to magenta.");

      // Open SessionSwitcher and confirm colored indicator renders in Open Sessions.
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(instance.lastFrame() ?? "").toContain("●");

      await act(async () => {
        instance.unmount();
      });

      // Reload into a fresh SessionStore from the same sessions.json.
      const store2 = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      expect(store2.getSessionLocalMeta("s-1")).toEqual({
        title: "Renamed Colored",
        color: "magenta",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("opens color picker with bare /color and applies chosen color on Enter without ACP RPCs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-color-picker-"));
    const metaPath = path.join(tmpDir, "supergravity", "sessions.json");
    try {
      const store = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      store.upsertSession(makeSession({ sessionId: "s-1" }));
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
        instance.stdin.write("/color");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      const pickerFrame = instance.lastFrame() ?? "";
      expect(pickerFrame).toContain("Select session color");
      expect(pickerFrame).toContain("default");
      expect(pickerFrame).toContain("green");

      // Move down twice: default (0) -> cyan (1) -> green (2), then Enter.
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(client.setModel).not.toHaveBeenCalled();
      expect(client.setConfigOption).not.toHaveBeenCalled();
      expect(store.getSessionLocalMeta("s-1")).toEqual({ color: "green" });
      expect(instance.lastFrame() ?? "").not.toContain("Select session color");

      const reloaded = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      expect(reloaded.getSessionLocalMeta("s-1")).toEqual({ color: "green" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resets color with /color default while preserving title, and lists available colors on invalid input", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-color-reset-"));
    const metaPath = path.join(tmpDir, "supergravity", "sessions.json");
    try {
      const store = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      store.upsertSession(makeSession({ sessionId: "s-1" }));
      store.setActiveSession("s-1");
      store.setSessionLocalTitle("s-1", "Keep Title");
      store.setSessionLocalColor("s-1", "blue");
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

      // Invalid color prints available colors without mutating state or calling sendPrompt.
      await act(async () => {
        instance.stdin.write("/color nope");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(store.getSessionLocalMeta("s-1")).toEqual({
        title: "Keep Title",
        color: "blue",
      });
      const invalidFrame = instance.lastFrame() ?? "";
      expect(invalidFrame).toContain('Unknown color "nope"');
      expect(invalidFrame).toContain("default, cyan, green, yellow, magenta, blue, red, white");

      // /color default resets color while keeping title.
      await act(async () => {
        instance.stdin.write("/color default");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(store.getSessionLocalMeta("s-1")).toEqual({
        title: "Keep Title",
      });
      expect(instance.lastFrame() ?? "").toContain("Reset session color to default.");

      const reloaded = new SessionStore({
        localMetaStore: createLocalSessionMetaStore(metaPath),
      });
      expect(reloaded.getSessionLocalMeta("s-1")).toEqual({
        title: "Keep Title",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("formatCompactFeedback and /compact help hint", () => {
  it("formats before -> after auto-compact percentages, after-only percentage, and fallback", () => {
    expect(
      formatCompactFeedback(
        { used: 244_000, size: 1_048_576 },
        { used: 36_000, size: 1_048_576 },
      ),
    ).toBe("Conversation compacted · context 61% → 9%");

    expect(
      formatCompactFeedback(null, { used: 36_000, size: 1_048_576 }),
    ).toBe("Conversation compacted · context 9%");

    expect(
      formatCompactFeedback(
        { used: 244_000, size: 0 },
        { used: 36_000, size: 1_048_576 },
      ),
    ).toBe("Conversation compacted · context 9%");

    expect(formatCompactFeedback(null, null)).toBe("Conversation compacted.");
    expect(
      formatCompactFeedback({ used: 244_000, size: 1_048_576 }, null),
    ).toBe("Conversation compacted.");
  });

  it("respects custom autoCompactOverride in formatCompactFeedback", () => {
    expect(
      formatCompactFeedback(
        { used: 300_000, size: 1_048_576 },
        { used: 60_000, size: 1_048_576 },
        "600K",
      ),
    ).toBe("Conversation compacted · context 50% → 10%");
  });

  it("includes a /compact hint in formatHelpText even before agent commands load", () => {
    expect(formatHelpText([])).toContain("/compact");
  });
});
