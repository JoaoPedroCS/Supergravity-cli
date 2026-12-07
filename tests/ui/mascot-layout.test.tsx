import { assistantEntry } from "../helpers/entries.js";
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { SessionStore } from "../../src/store/session-store.js";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const windowSize = { columns: 100, rows: 50 };

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  return { ...actual, useWindowSize: () => windowSize };
});

const { App } = await import("../../src/ui/App.js");

const HALF_BLOCK_ROW = /[▀▄]/;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Main session",
    status: "idle",
    modelId: "",
    availableModels: [],
    modeId: "",
    availableModes: [],
    thoughtLevel: "",
    availableThoughtLevels: [],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

const client = {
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

async function renderApp(session: SessionState): Promise<string[]> {
  const store = new SessionStore({ badgeThrottleMs: 0 });
  store.upsertSession(session);
  store.setActiveSession(session.sessionId);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }));
  });
  // Let useBoxMetrics measure and re-render.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return (instance.lastFrame() ?? "").split("\n");
}

function spriteRowCount(lines: string[]): number {
  return lines.filter((line) => HALF_BLOCK_ROW.test(line)).length;
}

const chatEntries = [
  { id: "u1", role: "user" as const, text: "hello", toolCalls: [], blocks: [] },
  assistantEntry({ id: "a1", role: "assistant" as const, text: "hi there", toolCalls: [] }),
];

describe("mascot layout", () => {
  beforeEach(() => {
    process.env.COLORTERM = "truecolor";
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("shows the full 24-row sprite as the welcome screen before the first message", async () => {
    windowSize.columns = 100;
    windowSize.rows = 50;
    const lines = await renderApp(makeSession());
    expect(spriteRowCount(lines)).toBe(24);
    expect(lines.join("\n")).toContain("Type a message to start");
  });

  it("shows the 13-row small genie in the header once the chat has started", async () => {
    windowSize.columns = 100;
    windowSize.rows = 50;
    const lines = await renderApp(makeSession({ entries: chatEntries }));
    expect(spriteRowCount(lines)).toBe(13);
    expect(lines.join("\n")).not.toContain("Type a message to start");
    expect(lines.join("\n")).toContain("hi there");
  });

  it("hides the mascot entirely below 70 columns", async () => {
    windowSize.columns = 69;
    windowSize.rows = 50;
    expect(spriteRowCount(await renderApp(makeSession()))).toBe(0);
    await act(async () => {
      cleanup();
    });
    expect(spriteRowCount(await renderApp(makeSession({ entries: chatEntries })))).toBe(0);
  });

  it("keeps the welcome text but drops the sprite when it does not fit vertically", async () => {
    windowSize.columns = 100;
    windowSize.rows = 24;
    const lines = await renderApp(makeSession());
    expect(spriteRowCount(lines)).toBe(0);
    expect(lines.join("\n")).toContain("Type a message to start");
  });

  it("adapts the Home Screen mascot (full -> small -> hidden) to terminal size when opened with left arrow", async () => {
    const openHomeAt = async (columns: number, rows: number) => {
      windowSize.columns = columns;
      windowSize.rows = rows;
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession({ entries: chatEntries }));
      store.setActiveSession("s-1");
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
        );
      });
      await act(async () => {
        instance.stdin.write("\u001b[D");
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const frame = instance.lastFrame() ?? "";
      await act(async () => {
        instance.unmount();
      });
      return frame.split("\n");
    };

    const tallLines = await openHomeAt(100, 50);
    expect(spriteRowCount(tallLines)).toBe(24);
    expect(tallLines).toHaveLength(50);
    expect(tallLines[tallLines.length - 2]).toContain("↑/↓ navigate");
    expect(tallLines.join("\n")).toContain("Open Sessions");

    const mediumLines = await openHomeAt(100, 30);
    expect(spriteRowCount(mediumLines)).toBe(13);
    expect(mediumLines.join("\n")).toContain("Open Sessions");

    const shortLines = await openHomeAt(100, 24);
    expect(spriteRowCount(shortLines)).toBe(0);
    expect(shortLines.join("\n")).toContain("Open Sessions");

    const narrowLines = await openHomeAt(69, 50);
    expect(spriteRowCount(narrowLines)).toBe(0);
    expect(narrowLines.join("\n")).toContain("Open Sessions");
  });
});
