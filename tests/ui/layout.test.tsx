import { assistantEntry } from "../helpers/entries.js";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import {
  StatusLine,
  STATUS_HINT_INTERVAL_MS,
} from "../../src/ui/StatusLine.js";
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
    const text = `Message line ${i}\nSecond line of message ${i}`;
    entries.push(
      i % 2 === 1
        ? { id: `e-${i}`, role: "user", text, toolCalls: [], blocks: [] }
        : assistantEntry({ id: `e-${i}`, text }),
    );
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

    const n = lines.length;
    const statusLine = lines[n - 1] ?? "";
    const modeBar = lines[n - 2] ?? "";
    const promptBottom = lines[n - 3] ?? "";
    const promptMiddle = lines[n - 4] ?? "";
    const promptTop = lines[n - 5] ?? "";
    expect(statusLine).not.toContain("Turn:");
    expect(statusLine).toContain("Ctx:");
    expect(statusLine).toContain("← sessions");
    expect(modeBar).toContain("default permissions");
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

  it("renders a short rotating hint on the left and auto-compact context on the right", async () => {
    vi.useFakeTimers();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(StatusLine, {
          contextUsage: { used: 40_000, size: 1_048_576 },
        }),
        { columns: 120 },
      );
    });

    const first = instance.lastFrame() ?? "";
    expect(first).not.toContain("Turn:");
    expect(first).toContain("Ctx: 10%");
    expect(first).toContain("← sessions");
    expect(first).toContain("/help");

    await act(async () => {
      vi.advanceTimersByTime(STATUS_HINT_INTERVAL_MS);
    });

    const second = instance.lastFrame() ?? "";
    expect(second).not.toBe(first);
    expect(second).toContain("Ctx: 10%");
  });

  it("shows Ctx: — without context usage and prefers a notice", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(StatusLine, { contextUsage: null, notice: "Press Ctrl+C again to exit" }),
        { columns: 100 },
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Ctx: —");
    expect(frame).toContain("Press Ctrl+C again to exit");
    expect(frame).not.toContain("← sessions");
  });

  it("pins the checklist above the prompt, hides update_steps pills and keeps the footer at 24 rows", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        status: "working",
        entries: makeLongEntries(10),
        activeTurn: assistantEntry({
          toolCalls: [
            { toolCallId: "u1", name: "update_steps", title: "Run update_steps", status: "in_progress", locations: [], rawInput: { steps: [{ title: "alpha", status: "done" }] } },
          ],
          blocks: [{ kind: "tool_call", toolCallId: "u1" }],
        }),
        taskSteps: [
          { title: "alpha", status: "done" },
          { title: "beta", status: "in_progress" },
          { title: "gamma", status: "pending" },
        ],
      }),
    );
    store.setActiveSession("s-1");
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client: makeMockClient(), workspaceRoot: "/workspace/app" }),
        { columns: 100, rows: 24 },
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
    expect(frame).toContain("1/3 steps · Working...");
    expect(frame).toContain("● beta");
    expect(frame).not.toContain("Run update_steps");
  });

  it("keeps full untruncated permission title and prompt row visible at 50x16", async () => {
    const { PassThrough } = await import("node:stream");
    const { render: inkRender } = await import("ink");
    const longTitle =
      "Approve running a very long diagnostic shell command that wraps across multiple rows in narrow terminals";
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        status: "waiting_approval",
        entries: makeLongEntries(4),
        pendingPermission: {
          sessionId: "s-1",
          toolCallId: "p-long",
          title: longTitle,
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      }),
    );
    store.setActiveSession("s-1");
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 50, rows: 16 });
    let written = "";
    stdout.on("data", (c: Buffer) => {
      written += c.toString();
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });
    const inst = inkRender(
      React.createElement(App, { store, client: makeMockClient(), workspaceRoot: "/workspace/app" }),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
        exitOnCtrlC: false,
        interactive: true,
      },
    );
    await new Promise((r) => setTimeout(r, 150));
    inst.unmount();
    // eslint-disable-next-line no-control-regex
    const lastFrame = written.slice(written.lastIndexOf("\u001b[1;1H\u001b[J")).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    expect(lastFrame.split("\n").length).toBeLessThanOrEqual(16);
    const collapsed = lastFrame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(collapsed).toContain(longTitle);
    expect(lastFrame).toContain("Type a message");
  });
});
