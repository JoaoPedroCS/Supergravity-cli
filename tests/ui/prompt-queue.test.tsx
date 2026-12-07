import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { SessionStore } from "../../src/store/session-store.js";
import { queuedPromptRows } from "../../src/ui/QueuedPrompts.js";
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
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [{ name: "compact", description: "Compact context" }],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

/** A client whose turns stay open until `finish` ends them, like a real agy turn. */
function makeTurnClient(store: SessionStore) {
  const open = new Map<string, () => void>();
  const sendPrompt = vi.fn(async (sessionId: string, text: string) => {
    store.beginTurn(sessionId, text);
    await new Promise<void>((resolve) => open.set(sessionId, resolve));
  });
  const client: AcpClientLike = {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    reloadSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => "s-fork"),
    addDirectory: vi.fn(async () => {}),
    sendPrompt,
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
  };
  const finish = async (sessionId: string, stopReason = "end_turn"): Promise<void> => {
    await act(async () => {
      store.completeTurn(sessionId, stopReason);
      const resolve = open.get(sessionId);
      open.delete(sessionId);
      resolve?.();
      await new Promise((r) => setTimeout(r, 0));
    });
  };
  return { client, sendPrompt, finish };
}

async function type(instance: ReturnType<typeof render>, text: string): Promise<void> {
  await act(async () => {
    instance.stdin.write(text);
  });
}

async function submit(instance: ReturnType<typeof render>, text: string): Promise<void> {
  await type(instance, text);
  await type(instance, "\r");
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function mount(store: SessionStore, client: AcpClientLike): ReturnType<typeof render> {
  let instance!: ReturnType<typeof render>;
  act(() => {
    instance = render(
      React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      { columns: 100, rows: 35 },
    );
  });
  return instance;
}

describe("prompt queue", () => {
  afterEach(() => {
    cleanup();
  });

  it("queues prompts typed during a turn and sends them verbatim, one per turn, in order", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const { client, sendPrompt, finish } = makeTurnClient(store);
    const instance = mount(store, client);

    await submit(instance, "first");
    expect(sendPrompt).toHaveBeenCalledTimes(1);

    await submit(instance, "second");
    await submit(instance, "third");
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("2 queued");
    expect(frame).toContain("› second");
    expect(frame).toContain("› third");

    await finish("s-1");
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenNthCalledWith(2, "s-1", "second");
    expect(instance.lastFrame() ?? "").toContain("1 queued");

    await finish("s-1");
    expect(sendPrompt).toHaveBeenCalledTimes(3);
    expect(sendPrompt).toHaveBeenNthCalledWith(3, "s-1", "third");
    expect(instance.lastFrame() ?? "").not.toContain("queued");

    await finish("s-1");
    expect(sendPrompt).toHaveBeenCalledTimes(3);
  });

  it("pauses after an interrupted turn; Enter on an empty prompt sends the next one", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const { client, sendPrompt, finish } = makeTurnClient(store);
    const instance = mount(store, client);

    await submit(instance, "first");
    await submit(instance, "later");
    await finish("s-1", "cancelled");

    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("paused");

    await submit(instance, "");
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenNthCalledWith(2, "s-1", "later");
  });

  it("↑ on an empty prompt moves the newest queued prompt back into the input", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const { client, sendPrompt, finish } = makeTurnClient(store);
    const instance = mount(store, client);

    await submit(instance, "first");
    await submit(instance, "edit me");
    await type(instance, "\u001b[A");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("queued");
    expect(frame).toContain("edit me");

    await finish("s-1");
    expect(sendPrompt).toHaveBeenCalledTimes(1);
  });

  it("drains a background session's queue when its own turn ends", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.upsertSession(makeSession({ sessionId: "s-2", title: "Other" }));
    store.setActiveSession("s-1");
    const { client, sendPrompt, finish } = makeTurnClient(store);
    const instance = mount(store, client);

    await submit(instance, "first");
    await submit(instance, "queued for s-1");
    await act(async () => {
      store.setActiveSession("s-2");
    });

    await finish("s-1");
    expect(sendPrompt).toHaveBeenCalledTimes(2);
    expect(sendPrompt).toHaveBeenNthCalledWith(2, "s-1", "queued for s-1");
    expect(instance.lastFrame() ?? "").not.toContain("queued");
  });

  it("puts a queued prompt back and pauses when sending it fails", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const { client, sendPrompt, finish } = makeTurnClient(store);
    const instance = mount(store, client);

    await submit(instance, "first");
    await submit(instance, "will fail");
    sendPrompt.mockImplementationOnce(async () => {
      throw new Error("agy went away");
    });
    await finish("s-1");

    expect(sendPrompt).toHaveBeenCalledTimes(2);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Failed to send queued prompt: agy went away");
    expect(frame).toContain("1 queued · paused");
    expect(frame).toContain("› will fail");
  });

  it("queuedPromptRows counts the title, up to three prompts and an overflow row", () => {
    expect(queuedPromptRows(0)).toBe(0);
    expect(queuedPromptRows(1)).toBe(2);
    expect(queuedPromptRows(3)).toBe(4);
    expect(queuedPromptRows(7)).toBe(5);
  });
});
