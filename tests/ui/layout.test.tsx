import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { StatusLine, STATUS_HINT_INTERVAL_MS } from "../../src/ui/StatusLine.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Long chat session",
    status: "done",
    modelId: "gemini-2.5-pro",
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: { inputTokens: 1200, outputTokens: 340 },
    contextUsage: { used: 10000, size: 100000 },
    ...overrides,
  };
}

function makeMockClient(): AcpClientLike {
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
  };
}

function makeLongEntries(count: number): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (let i = 1; i <= count; i += 1) {
    entries.push({
      id: `e-${i}`,
      role: i % 2 === 1 ? "user" : "assistant",
      text: `Message line ${i}\nSecond line of message ${i}`,
      toolCalls: [],
    });
  }
  return entries;
}

describe("fixed chrome layout (#31c)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("keeps header, full 3-row prompt box borders, and status line intact in a long chat", async () => {
    const store = new SessionStore();
    store.upsertSession(makeSession({ entries: makeLongEntries(30) }));
    store.setActiveSession("s-1");

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: makeMockClient(),
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 24 },
      );
    });

    const frame = instance.lastFrame() ?? "";
    const lines = frame.split("\n");
    expect(lines.length).toBeLessThanOrEqual(24);

    // Status line must remain visible on the last line.
    const lastLine = lines[lines.length - 1] ?? "";
    expect(lastLine).toContain("Turn:");
    expect(lastLine).toContain("Ctx:");

    // Prompt box sits directly above the status line with intact top/middle/bottom rows.
    const promptBottom = lines[lines.length - 2] ?? "";
    const promptMiddle = lines[lines.length - 3] ?? "";
    const promptTop = lines[lines.length - 4] ?? "";
    expect(promptTop).toMatch(/^╭─+╮$/);
    expect(promptMiddle).toContain("> ");
    expect(promptMiddle).toContain("Type a message");
    expect(promptBottom).toMatch(/^╰─+╯$/);
  });
});

describe("StatusLine rotating hint (#43)", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      cleanup();
    });
  });

  it("renders left usage, right context, and a short rotating hint", async () => {
    vi.useFakeTimers();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(StatusLine, {
          turnUsage: { inputTokens: 1200, outputTokens: 300 },
          contextUsage: { used: 10000, size: 100000 },
        }),
        { columns: 120 },
      );
    });

    const first = instance.lastFrame() ?? "";
    expect(first).toContain("Turn: 1.2k in / 300 out");
    expect(first).toContain("Ctx: 10k / 100k (10%)");
    expect(first).toContain("← sessions");
    expect(first).toContain("/help");

    await act(async () => {
      vi.advanceTimersByTime(STATUS_HINT_INTERVAL_MS);
    });

    const second = instance.lastFrame() ?? "";
    expect(second).not.toBe(first);
    expect(second).toContain("Turn: 1.2k in / 300 out");
    expect(second).toContain("Ctx: 10k / 100k (10%)");
  });
});
