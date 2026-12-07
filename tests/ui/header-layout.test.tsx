import { assistantEntry } from "../helpers/entries.js";
import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { SessionStore } from "../../src/store/session-store.js";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const windowSize = { columns: 100, rows: 50 };
const renderedTextProps: Array<{
  dimColor?: boolean;
  color?: string;
  children: unknown;
}> = [];

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  const TrackedText: typeof actual.Text = (props) => {
    renderedTextProps.push({
      dimColor: props.dimColor,
      color: props.color,
      children: props.children,
    });
    return React.createElement(actual.Text, props);
  };
  return { ...actual, Text: TrackedText, useWindowSize: () => windowSize };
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
    entries: Array.from({ length: 20 }, (_, i): TranscriptEntry =>
      i % 2 === 0
        ? { id: `e-${i}`, role: "user", text: `Message ${i + 1}`, toolCalls: [], blocks: [] }
        : assistantEntry({ id: `e-${i}`, text: `Message ${i + 1}` }),
    ),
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

describe("header extra folders", () => {
  it("shows +N dirs next to the CWD when folders were added", async () => {
    windowSize.rows = 50;
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession({ additionalDirectories: ["/a", "/b"] }));
    store.setActiveSession("s-1");
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("+2 dirs");
    cleanup();
  });
});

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
    expect(frame).toContain("Supergravity");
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

    const minFullTerminalRows = computeFullHeaderRows(true, false) + MIN_CHAT_ROWS + 5;
    expect(minFullTerminalRows).toBe(28);

    const store = new SessionStore();
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

    // 1 row short of full header + 8 chat rows + 5 prompt/mode/status rows => compact.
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
    windowSize.rows = 31;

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
    expect(initialLines.slice(0, 15).join("\n")).toContain("Supergravity");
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
    expect(scrolledUpLines.slice(0, 15).join("\n")).toContain("Supergravity");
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
    expect(scrolledDownLines.slice(0, 15).join("\n")).toContain("Supergravity");
    expect(scrolledDownLines.join("\n")).toContain("Message 20");
  });

  it("never displays raw UUIDs in the header, falling back to first prompt or dim 'New session' (#32)", async () => {
    const { Header } = await import("../../src/ui/Header.js");
    const uuid = "0b720136-543b-4c7d-9b3e-1234567890ab";

    // 1. Empty untitled session (even if title echoes raw UUID): shows dim "New session".
    for (const compact of [false, true]) {
      renderedTextProps.length = 0;
      let emptyInst!: ReturnType<typeof render>;
      await act(async () => {
        emptyInst = render(
          React.createElement(Header, {
            session: makeSession({
              sessionId: uuid,
              title: uuid,
              entries: [],
            }),
            showMascot: false,
            compact,
          }),
        );
      });
      const frame = emptyInst.lastFrame() ?? "";
      expect(frame).not.toContain(uuid);
      expect(frame).toContain("New session");
      expect(
        renderedTextProps.some(
          (t) => t.children === "New session" && t.dimColor === true,
        ),
      ).toBe(true);
      await act(async () => {
        emptyInst.unmount();
      });
    }

    // 2. Untitled session with a user prompt: shows truncated ~40-char first prompt instead of UUID.
    renderedTextProps.length = 0;
    let promptInst!: ReturnType<typeof render>;
    await act(async () => {
      promptInst = render(
        React.createElement(Header, {
          session: makeSession({
            sessionId: uuid,
            title: undefined,
            entries: [
              {
                id: "u-1",
                role: "user",
                text: "Refactor   the\nauthentication   middleware   for   sessions",
                toolCalls: [],
                blocks: [],
              },
            ],
          }),
          showMascot: false,
        }),
      );
    });
    const promptFrame = promptInst.lastFrame() ?? "";
    expect(promptFrame).not.toContain(uuid);
    expect(promptFrame).not.toContain("New session");
    expect(promptFrame).toContain("Refactor the authentication middleware …");
    expect(
      renderedTextProps.some(
        (t) =>
          t.children === "Refactor the authentication middleware …" &&
          t.dimColor === false,
      ),
    ).toBe(true);
    await act(async () => {
      promptInst.unmount();
    });

    // 3. Once agy sets a real title, it replaces the first-prompt fallback.
    let titledInst!: ReturnType<typeof render>;
    await act(async () => {
      titledInst = render(
        React.createElement(Header, {
          session: makeSession({
            sessionId: uuid,
            title: "Auth refactor",
            entries: [
              {
                id: "u-1",
                role: "user",
                text: "Refactor the authentication middleware for sessions",
                toolCalls: [],
                blocks: [],
              },
            ],
          }),
          showMascot: false,
        }),
      );
    });
    const titledFrame = titledInst.lastFrame() ?? "";
    expect(titledFrame).not.toContain(uuid);
    expect(titledFrame).toContain("Auth refactor");
    expect(titledFrame).not.toContain("Refactor the authentication");
  });

  it("displays overrideTitle over ACP title and firstPrompt in both full and compact headers (#33)", async () => {
    const { Header } = await import("../../src/ui/Header.js");
    for (const compact of [false, true]) {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(Header, {
            session: makeSession({
              sessionId: "s-1",
              title: "Original ACP Title",
            }),
            overrideTitle: "Local Custom Name",
            showMascot: false,
            compact,
          }),
        );
      });
      const frame = inst.lastFrame() ?? "";
      expect(frame).toContain("Local Custom Name");
      expect(frame).not.toContain("Original ACP Title");
      await act(async () => {
        inst.unmount();
      });
    }
  });

  it("applies accentColor to the session title in both full and compact headers and ignores invalid values (#38)", async () => {
    const { Header } = await import("../../src/ui/Header.js");
    for (const compact of [false, true]) {
      renderedTextProps.length = 0;
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(Header, {
            session: makeSession({ sessionId: "s-1", title: "Color Session" }),
            accentColor: "magenta",
            showMascot: false,
            compact,
          }),
        );
      });
      expect(
        renderedTextProps.some(
          (t) => t.children === " Color Session " && t.color === "white",
        ),
      ).toBe(true);
      await act(async () => {
        inst.unmount();
      });
    }

    // Invalid accentColor safely falls back to undefined.
    renderedTextProps.length = 0;
    let invalidInst!: ReturnType<typeof render>;
    await act(async () => {
      invalidInst = render(
        React.createElement(Header, {
          session: makeSession({ sessionId: "s-1", title: "Fallback Session" }),
          accentColor: "not-a-color",
          showMascot: false,
        }),
      );
    });
    expect(
      renderedTextProps.some(
        (t) => t.children === "Fallback Session" && t.color === undefined,
      ),
    ).toBe(true);
    await act(async () => {
      invalidInst.unmount();
    });
  });
});

describe("header title row shared by compact and full layouts", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders the same title text and status label in compact and full layouts", async () => {
    const { Header } = await import("../../src/ui/Header.js");
    const session = makeSession({ status: "waiting_approval", title: "Shared title" });

    let compact!: ReturnType<typeof render>;
    let full!: ReturnType<typeof render>;
    await act(async () => {
      compact = render(React.createElement(Header, { session, compact: true }));
      full = render(React.createElement(Header, { session, showMascot: false }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    const titleLine = (frame: string): string => {
      const line = frame.split("\n").find((l) => l.includes("Supergravity"));
      return (line ?? "").trim().replace(/\s+/g, " ");
    };
    const compactTitle = titleLine(compact.lastFrame() ?? "");
    const fullTitle = titleLine(full.lastFrame() ?? "");

    expect(compactTitle).toContain("Supergravity · Shared title");
    expect(compactTitle).toContain("Needs Approval");
    expect(fullTitle).toBe(compactTitle);

    await act(async () => {
      compact.unmount();
      full.unmount();
    });
  });
});
