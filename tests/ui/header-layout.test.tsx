import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { SessionStore } from "../../src/store/session-store.js";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";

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
    title: "Long chat session",
    status: "done",
    modelId: "gemini-2.5-pro",
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: Array.from({ length: 20 }, (_, i): TranscriptEntry => ({
      id: `e-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Message ${i + 1}`,
      toolCalls: [],
    })),
    activeTurn: null,
    pendingPermission: null,
    turnUsage: { inputTokens: 500, outputTokens: 100 },
    contextUsage: { used: 5000, size: 100000 },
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

describe("header mascot protection and compact fallback (#42)", () => {
  beforeEach(() => {
    process.env.COLORTERM = "truecolor";
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("switches to a compact header without mascot when terminal is too short for full header + 8 chat rows", async () => {
    windowSize.columns = 100;
    windowSize.rows = 18;

    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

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

    const frame = instance.lastFrame() ?? "";
    const lines = frame.split("\n");
    const mascotRows = lines.filter((l) => HALF_BLOCK_ROW.test(l)).length;
    // Never draw a partial mascot; compact mode omits mascot entirely.
    expect(mascotRows).toBe(0);
    // Compact header still shows title, status, and Model info in 1–2 lines.
    expect(frame).toContain("Anti-Friction");
    expect(frame).toContain("Gemini 2.5 Pro");
    expect(frame).toContain("Done");
    // Compact header height (border + 2 lines) must be <= 4 rows.
    const headerCloseIdx = lines.findIndex((l) => l.startsWith("╰"));
    expect(headerCloseIdx).toBeGreaterThan(0);
    expect(headerCloseIdx + 1).toBeLessThanOrEqual(4);
  });

  it("draws the full uncropped 13-row small mascot and Model line when terminal is tall enough", async () => {
    windowSize.columns = 100;
    windowSize.rows = 40;

    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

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

    const frame = instance.lastFrame() ?? "";
    const lines = frame.split("\n");
    const mascotRows = lines.filter((l) => HALF_BLOCK_ROW.test(l)).length;
    expect(mascotRows).toBe(13);
    expect(frame).toContain("Model: Gemini 2.5 Pro");
  });

  it("uses MASCOT_SMALL_ROWS (13) for the compact/full switching boundary", async () => {
    const { computeFullHeaderRows, MIN_CHAT_ROWS } = await import(
      "../../src/ui/Header.js"
    );
    const { MASCOT_SMALL_ROWS } = await import(
      "../../src/mascot/sprites.generated.js"
    );
    expect(MASCOT_SMALL_ROWS).toBe(13);
    expect(computeFullHeaderRows(true, false)).toBe(15);

    const minFullTerminalRows = computeFullHeaderRows(true, false) + MIN_CHAT_ROWS + 4;
    expect(minFullTerminalRows).toBe(27);

    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

    // 1 row short of full header + 8 chat rows + 4 prompt/status rows => compact.
    windowSize.columns = 100;
    windowSize.rows = minFullTerminalRows - 1;
    let compactInstance!: ReturnType<typeof render>;
    await act(async () => {
      compactInstance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });
    expect(
      (compactInstance.lastFrame() ?? "")
        .split("\n")
        .filter((l) => HALF_BLOCK_ROW.test(l)),
    ).toHaveLength(0);
    await act(async () => {
      compactInstance.unmount();
    });

    // Exactly at threshold => full header with 13-row small genie.
    windowSize.rows = minFullTerminalRows;
    let fullInstance!: ReturnType<typeof render>;
    await act(async () => {
      fullInstance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });
    expect(
      (fullInstance.lastFrame() ?? "")
        .split("\n")
        .filter((l) => HALF_BLOCK_ROW.test(l)),
    ).toHaveLength(13);
  });

  it("renders the exact status label for every SessionStatus without mislabeling any as Interrupted", async () => {
    const { Header } = await import("../../src/ui/Header.js");
    const cases: Array<[SessionState["status"], string]> = [
      ["idle", "Idle"],
      ["thinking", "Thinking..."],
      ["working", "Working..."],
      ["waiting_approval", "Needs Approval"],
      ["waiting_input", "Needs Input"],
      ["done", "Done"],
      ["interrupted", "Interrupted"],
      ["error", "Error"],
    ];

    for (const [status, label] of cases) {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Header, {
            session: makeSession({ status }),
            showMascot: false,
          }),
        );
      });
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain(label);
      if (status !== "interrupted") {
        expect(frame).not.toContain("Interrupted");
      }
      await act(async () => {
        instance.unmount();
      });
    }
  });

  it("keeps the header pinned at the top while scrolling a long chat with PgUp/PgDn (#31b)", async () => {
    windowSize.columns = 100;
    windowSize.rows = 30;

    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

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
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const initialLines = (instance.lastFrame() ?? "").split("\n");
    const headerTop = initialLines[0];
    expect(headerTop).toMatch(/^╭/);
    expect(initialLines.slice(0, 15).join("\n")).toContain("Anti-Friction");
    expect(initialLines.slice(0, 15).join("\n")).toContain("Model: Gemini 2.5 Pro");
    expect(initialLines.join("\n")).toContain("Message 20");
    expect(initialLines.join("\n")).not.toContain("Message 1\n");

    // Scroll up with PgUp — earlier messages appear while header stays pinned at top
    await act(async () => {
      instance.stdin.write("\u001b[5~");
    });
    await act(async () => {
      instance.stdin.write("\u001b[5~");
    });
    await act(async () => {
      instance.stdin.write("\u001b[5~");
    });

    const scrolledUpLines = (instance.lastFrame() ?? "").split("\n");
    expect(scrolledUpLines[0]).toBe(headerTop);
    expect(scrolledUpLines.slice(0, 15).join("\n")).toContain("Anti-Friction");
    expect(scrolledUpLines.slice(0, 15).join("\n")).toContain("Model: Gemini 2.5 Pro");
    expect(scrolledUpLines.join("\n")).toContain("Message 1");
    expect(scrolledUpLines.join("\n")).toContain("PgDn to scroll");

    // Scroll back down with PgDn — tail returns and header stays pinned at top
    await act(async () => {
      instance.stdin.write("\u001b[6~");
    });
    await act(async () => {
      instance.stdin.write("\u001b[6~");
    });
    await act(async () => {
      instance.stdin.write("\u001b[6~");
    });

    const scrolledDownLines = (instance.lastFrame() ?? "").split("\n");
    expect(scrolledDownLines[0]).toBe(headerTop);
    expect(scrolledDownLines.slice(0, 15).join("\n")).toContain("Anti-Friction");
    expect(scrolledDownLines.join("\n")).toContain("Message 20");
  });
});
