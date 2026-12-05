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
