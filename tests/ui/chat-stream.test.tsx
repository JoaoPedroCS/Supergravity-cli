import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Force truecolor output on before Ink is imported.
const savedTerm = process.env.TERM;
process.env.FORCE_COLOR = "3";
process.env.COLORTERM = "truecolor";
process.env.TERM = "xterm-256color";
delete process.env.NO_COLOR;

const { cleanup, render } = await import("ink-testing-library");
const { Box } = await import("ink");
const { Header } = await import("../../src/ui/Header.js");
const {
  ChatStream,
  stripTrailingNumberedChoices,
} = await import("../../src/ui/ChatStream.js");
const { StatusLine } = await import("../../src/ui/StatusLine.js");
const { ThemeProvider } = await import("../../src/ui/theme.js");
const { AnimationClock } = await import("../../src/ui/animation-clock.js");
const { SessionStore } = await import("../../src/store/session-store.js");

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Refactor UI",
    status: "thinking",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
    modeId: "accept-edits",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept Edits" },
    ],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

describe("Header", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("displays resolved model, mode, thinking level, cwd, status, title, and mascot", async () => {
    const session = makeSession();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Header, { session }));
    });
    const frame = instance.lastFrame() ?? "";

    expect(frame).toContain("Supergravity");
    expect(frame).toContain("Refactor UI");
    expect(frame).toContain("Gemini 2.5 Pro");
    expect(frame).toContain("Accept Edits");
    expect(frame).toContain("High");
    expect(frame).toContain("/workspace/supergravity");
    expect(frame).toContain("Thinking...");
    expect(frame).toMatch(/[▀▄█]/);
  });

  it("falls back to raw IDs when available lists are empty and renders errorMessage", async () => {
    const session = makeSession({
      title: undefined,
      status: "error",
      modelId: "custom-model-id",
      availableModels: [],
      modeId: "plan",
      availableModes: [],
      thoughtLevel: "xhigh",
      availableThoughtLevels: [],
      errorMessage: "Session load failed",
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Header, { session }));
    });
    const frame = instance.lastFrame() ?? "";

    expect(frame).toContain("custom-model-id");
    expect(frame).toContain("plan");
    expect(frame).toContain("xhigh");
    expect(frame).toContain("Error");
    expect(frame).toContain("Session load failed");
  });
});

describe("stripTrailingNumberedChoices", () => {
  it("strips bracketed and numbered trailing choices while keeping the preamble", () => {
    const bracketed = "Which color do you prefer?\n\n- [1] Red\n- [2] Blue";
    expect(stripTrailingNumberedChoices(bracketed)).toBe(
      "Which color do you prefer?",
    );

    const dotted = "Pick one:\n1. Alpha\n2. Beta\n";
    expect(stripTrailingNumberedChoices(dotted)).toBe("Pick one:");

    const parens = "Pick one:\n1) Alpha\n2) Beta";
    expect(stripTrailingNumberedChoices(parens)).toBe("Pick one:");
  });

  it("leaves normal prose and non-trailing numbered lists untouched", () => {
    const prose = "Here is a normal response with no choices.";
    expect(stripTrailingNumberedChoices(prose)).toBe(prose);

    const nonTrailing = "Steps:\n1. First step\n2. Second step\n\nAll done!";
    expect(stripTrailingNumberedChoices(nonTrailing)).toBe(nonTrailing);
  });

  it("returns empty string when the entire text is numbered choices", () => {
    expect(stripTrailingNumberedChoices("- [1] Red\n- [2] Blue")).toBe("");
  });
});

describe("ChatStream", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("is memoized and streams activeTurn updates while entries stay unchanged", async () => {
    expect((ChatStream as unknown as { $$typeof: symbol }).$$typeof).toBe(
      Symbol.for("react.memo"),
    );
    const entries: TranscriptEntry[] = [
      { id: "e1", role: "user", text: "History line", toolCalls: [], blocks: [] },
    ];
    const turn = (text: string): TranscriptEntry => (assistantEntry({
      id: "e2",
      role: "assistant",
      text,
      toolCalls: [],
    }));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries,
          activeTurn: turn("first"),
          hideTrailingChoices: false,
          workspaceRoot: "/ws",
          hyperlinksEnabled: false,
        }),
      );
    });
    expect(instance.lastFrame()).toContain("first");
    await act(async () => {
      instance.rerender(
        React.createElement(ChatStream, {
          entries,
          activeTurn: turn("first second"),
          hideTrailingChoices: false,
          workspaceRoot: "/ws",
          hyperlinksEnabled: false,
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("History line");
    expect(frame).toContain("first second");
  });

  it("does not re-render unchanged historical entries while activeTurn streams", async () => {
    let textReads = 0;
    const historical = {
      id: "e1",
      role: "user",
      toolCalls: [],
      blocks: [],
      get text(): string {
        textReads += 1;
        return "History line";
      },
    } as unknown as TranscriptEntry;
    const entries = [historical];
    const turn = (text: string): TranscriptEntry => (assistantEntry({
      id: "e2",
      role: "assistant",
      text,
      toolCalls: [],
    }));
    const el = (text: string) =>
      React.createElement(ChatStream, {
        entries,
        activeTurn: turn(text),
        hideTrailingChoices: false,
        workspaceRoot: "/ws",
      });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(el("a"));
    });
    const readsAfterMount = textReads;
    expect(readsAfterMount).toBeGreaterThan(0);
    for (const t of ["ab", "abc", "abcd"]) {
      await act(async () => {
        instance.rerender(el(t));
      });
    }
    expect(instance.lastFrame()).toContain("abcd");
    expect(textReads).toBe(readsAfterMount);
  });

  it("renders completed entries and activeTurn with tool-call pills below", async () => {
    const entries: TranscriptEntry[] = [
      {
        id: "e1",
        role: "user",
        text: "Fix the bug",
        toolCalls: [],
        blocks: [],
      },
      assistantEntry({
        id: "e2",
        role: "assistant",
        text: "Done fixing.",
        toolCalls: [
          {
            toolCallId: "tc-1",
            name: "edit_file",
            title: "Edit file",
            status: "completed",
          },
        ],
      }),
    ];
    const activeTurn: TranscriptEntry = assistantEntry({
      id: "e3",
      role: "assistant",
      text: "Running checks now",
      toolCalls: [
        {
          toolCallId: "tc-2",
          name: "run_command",
          title: "Run tests",
          status: "in_progress",
        },
        {
          toolCallId: "tc-3",
          name: "lint",
          title: "Lint code",
          status: "pending",
        },
        {
          toolCallId: "tc-4",
          name: "old_tool",
          title: "Old tool",
          status: "failed",
        },
      ],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries,
          activeTurn,
          hideTrailingChoices: false,
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";

    expect(frame).toContain("Fix the bug");
    expect(frame).toContain("Done fixing.");
    expect(frame).toContain("[completed]");
    expect(frame).toContain("Running checks now");
    expect(frame).toContain("[in_progress]");
    expect(frame).toContain("[pending]");
    expect(frame).toContain("[failed]");
  });

  it("renders thoughts in a separate Thinking block, never glued to the answer", async () => {
    const activeTurn: TranscriptEntry = assistantEntry({
      id: "t1",
      role: "assistant",
      thought: "let me check the file.",
      text: "Here is the fix",
      toolCalls: [],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [],
          activeTurn,
          hideTrailingChoices: false,
        }),
      );
    });
    const lines = (instance.lastFrame() ?? "").split("\n");

    const headerIdx = lines.findIndex((l) => l.includes("Thinking…"));
    const thoughtIdx = lines.findIndex((l) => l.includes("let me check the file."));
    const answerIdx = lines.findIndex((l) => l.includes("Here is the fix"));
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(thoughtIdx).toBeGreaterThan(headerIdx);
    expect(answerIdx).toBeGreaterThan(thoughtIdx);
    expect(lines[answerIdx]).not.toContain("let me check");
  });

  it("renders an explicit [thought, text] blocks timeline as Thinking then the answer", async () => {
    const entry = assistantEntry({
      text: "Final answer",
      blocks: [
        { kind: "thought", text: "pondering" },
        { kind: "text", text: "Final answer" },
      ],
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    const lines = (instance.lastFrame() ?? "").split("\n");
    const headerIdx = lines.findIndex((l) => l.includes("Thinking…"));
    const thoughtIdx = lines.findIndex((l) => l.includes("pondering"));
    const answerIdx = lines.findIndex((l) => l.includes("Final answer"));
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(thoughtIdx).toBeGreaterThan(headerIdx);
    expect(answerIdx).toBeGreaterThan(thoughtIdx);
  });

  it("renders a tool-call pill for an entry with empty blocks", async () => {
    const entry: TranscriptEntry = {
      id: "t-empty",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [
        { toolCallId: "tc-x", name: "run_command", title: "Run tests", status: "completed" },
      ],
    };
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("[completed]");
  });

  it("renders a replayed assistant entry identically to a live one", async () => {
    const chunks = ["Hello ", "there"];
    const build = (): TranscriptEntry => {
      const store = new SessionStore();
      store.upsertSession(makeSession({ sessionId: "r1" }));
      for (const text of chunks) {
        store.applySessionUpdate("r1", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        });
      }
      return store.getSession("r1")!.activeTurn!;
    };
    const frameOf = async (entry: TranscriptEntry): Promise<string> => {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(ChatStream, {
            entries: [entry],
            activeTurn: null,
            hideTrailingChoices: false,
          }),
        );
      });
      return inst.lastFrame() ?? "";
    };
    const replayed = build();
    const live = assistantEntry({ id: replayed.id, text: chunks.join("") });
    expect(replayed.blocks).toEqual([{ kind: "text", text: "Hello there" }]);
    expect(await frameOf(replayed)).toBe(await frameOf(live));
    expect(await frameOf(replayed)).toContain("Hello there");
  });

  it("scrolls with PageUp/PageDown and follows the tail while streaming", async () => {
    const entries: TranscriptEntry[] = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      role: "user" as const,
      text: `message ${i}`,
      toolCalls: [],
      blocks: [],
    }));
    const view = (activeTurn: TranscriptEntry | null) =>
      React.createElement(
        Box,
        { height: 8, flexDirection: "column" },
        React.createElement(ChatStream, {
          entries,
          activeTurn,
          hideTrailingChoices: false,
        }),
      );
    const tick = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(view(null));
      await tick();
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("message 19");
    expect(frame).not.toContain("message 0\n");

    await act(async () => {
      instance.stdin.write("\u001b[5~");
      await tick();
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("message 19");
    expect(frame).toMatch(/↓ \d+ more lines/);

    // New streamed content does not yank a scrolled-up view.
    const streaming: TranscriptEntry = assistantEntry({ id: "a1", role: "assistant", text: "streamed reply", toolCalls: [] });
    await act(async () => {
      instance.rerender(view(streaming));
      await tick();
    });
    expect(instance.lastFrame() ?? "").not.toContain("streamed reply");

    // Scrolling back to the bottom resumes following the tail.
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[6~");
        await tick();
      });
    }
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("streamed reply");
    expect(frame).not.toMatch(/more lines/);

    await act(async () => {
      instance.rerender(view(assistantEntry({ id: "a1", text: "streamed reply\nline two\nline three" })));
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("line three");
  });

  it("hides trailing numbered choices when hideTrailingChoices is true and restores them on Esc", async () => {
    const pendingEntry: TranscriptEntry = assistantEntry({
      id: "e1",
      role: "assistant",
      text: "Choose a theme:\n\n- [1] Red\n- [2] Blue",
      toolCalls: [
        {
          toolCallId: "tc-ask",
          name: "ask_question",
          title: "Ask question",
          status: "pending",
        },
      ],
      hideNumberedChoices: true,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [pendingEntry],
          activeTurn: null,
          hideTrailingChoices: true,
        }),
      );
    });
    const hiddenFrame = instance.lastFrame() ?? "";
    expect(hiddenFrame).toContain("Choose a theme:");
    expect(hiddenFrame).not.toContain("- [1] Red");
    expect(hiddenFrame).not.toContain("- [2] Blue");

    const restoredEntry: TranscriptEntry = {
      ...pendingEntry,
      hideNumberedChoices: false,
    };
    await act(async () => {
      instance.rerender(
        React.createElement(ChatStream, {
          entries: [restoredEntry],
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    const restoredFrame = instance.lastFrame() ?? "";
    expect(restoredFrame).toContain("Choose a theme:");
    expect(restoredFrame).toContain("- [1] Red");
    expect(restoredFrame).toContain("- [2] Blue");
  });

  it("keeps choices hidden and renders [answered] pill after ask_question submission", async () => {
    const pendingEntry: TranscriptEntry = assistantEntry({
      id: "e1",
      role: "assistant",
      text: "Choose a theme:\n\n- [1] Red\n- [2] Blue",
      toolCalls: [
        {
          toolCallId: "tc-ask",
          name: "ask_question",
          title: "Ask question",
          status: "pending",
        },
      ],
      hideNumberedChoices: true,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [pendingEntry],
          activeTurn: null,
          hideTrailingChoices: true,
        }),
      );
    });

    const answeredEntry: TranscriptEntry = {
      ...pendingEntry,
      toolCalls: [
        {
          toolCallId: "tc-ask",
          name: "ask_question",
          title: "Ask question",
          status: "answered",
        },
      ],
      hideNumberedChoices: true,
    };

    await act(async () => {
      instance.rerender(
        React.createElement(ChatStream, {
          entries: [answeredEntry],
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    const answeredFrame = instance.lastFrame() ?? "";
    expect(answeredFrame).toContain("Choose a theme:");
    expect(answeredFrame).toContain("[answered]");
    expect(answeredFrame).not.toContain("- [1] Red");
    expect(answeredFrame).not.toContain("- [2] Blue");
  });

  it("renders thought, tool calls, and text chunks in arrival order (#44)", async () => {
    const store = new SessionStore();
    store.upsertSession({
      sessionId: "s-order",
      cwd: "/workspace/app",
      status: "idle",
      modelId: "m",
      availableModels: [],
      modeId: "default",
      availableModes: [],
      thoughtLevel: "low",
      availableThoughtLevels: [],
      availableCommands: [],
      entries: [],
      activeTurn: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    });
    store.setActiveSession("s-order");
    store.beginTurn("s-order", "Check files");
    store.applySessionUpdate("s-order", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Let me inspect first." },
    });
    store.applySessionUpdate("s-order", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Checking " },
    });
    store.applySessionUpdate("s-order", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "now." },
    });
    store.applySessionUpdate("s-order", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      name: "read_file",
      title: "Read package.json",
      status: "in_progress",
    });
    store.applySessionUpdate("s-order", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
    });
    store.applySessionUpdate("s-order", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "All done after reading." },
    });
    store.completeTurn("s-order", "end_turn");

    const session = store.getActiveSession()!;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: session.entries,
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    const thoughtIdx = frame.indexOf("Let me inspect first.");
    const firstTextIdx = frame.indexOf("Checking now.");
    const toolIdx = frame.indexOf("Read package.json");
    const finalTextIdx = frame.indexOf("All done after reading.");

    expect(thoughtIdx).toBeGreaterThan(-1);
    expect(firstTextIdx).toBeGreaterThan(thoughtIdx);
    expect(toolIdx).toBeGreaterThan(firstTextIdx);
    expect(finalTextIdx).toBeGreaterThan(toolIdx);
  });

  it("scrolls ~3 lines on SGR mouse wheel up/down and ignores other mouse events (#45)", async () => {
    const entries: TranscriptEntry[] = Array.from({ length: 15 }, (_, i) => ({
      id: `m-${i}`,
      role: "user" as const,
      text: `WheelRow ${i + 1}`,
      toolCalls: [],
      blocks: [],
    }));
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 8, width: 60 },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
          }),
        ),
      );
      await tick();
    });

    // At the tail initially: no "more lines" banner.
    expect(instance.lastFrame() ?? "").not.toMatch(/more lines/);

    // Mouse click (button 0) must not scroll.
    await act(async () => {
      instance.stdin.write("\u001b[<0;10;5M");
      await tick();
    });
    expect(instance.lastFrame() ?? "").not.toMatch(/more lines/);

    // Wheel up (button 64) scrolls up by 3 lines -> 3 more lines below.
    await act(async () => {
      instance.stdin.write("\u001b[<64;10;5M");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("3 more lines");

    // Wheel down (button 65) scrolls back to the tail.
    await act(async () => {
      instance.stdin.write("\u001b[<65;10;5M");
      await tick();
    });
    expect(instance.lastFrame() ?? "").not.toMatch(/more lines/);
  });

  it("renders markdown links with OSC 8 hyperlinks and shows file:// links relative to workspaceRoot (#46)", async () => {
    const entry: TranscriptEntry = assistantEntry({
      id: "link-1",
      role: "assistant",
      text: "See [Docs](https://example.com/docs) and [App.tsx](file:///workspace/app/src/ui/App.tsx#L10-L20). [Evil](https://x.test/\u0007\u001b[2Jpwn)",
      toolCalls: [],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot: "/workspace/app",
          hyperlinksEnabled: true,
        }),
      );
    });
    const oscFrame = instance.lastFrame() ?? "";
    expect(oscFrame).not.toContain("[Docs](");
    // A BEL or ESC inside the URL must not end the OSC 8 sequence early.
    expect(oscFrame).toContain("\u001b]8;;https://x.test/[2Jpwn\u0007Evil\u001b]8;;\u0007");
    expect(oscFrame).not.toContain("\u001b[2J");
    expect(oscFrame).toContain("\u001b]8;;https://example.com/docs\u0007Docs\u001b]8;;\u0007");
    expect(oscFrame).toContain(
      "\u001b]8;;file:///workspace/app/src/ui/App.tsx#L10-L20\u0007src/ui/App.tsx#L10-L20\u001b]8;;\u0007",
    );

    // Fallback when terminal does not support OSC 8.
    await act(async () => {
      instance.rerender(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot: "/workspace/app",
          hyperlinksEnabled: false,
        }),
      );
    });
    const plainFrame = instance.lastFrame() ?? "";
    expect(plainFrame).not.toContain("\u001b]8;;");
    expect(plainFrame).toContain("Docs (https://example.com/docs)");
    expect(plainFrame).toContain("src/ui/App.tsx#L10-L20");
  });

  it("renders headerNode at the top of the scrollable content when provided", async () => {
    const session = makeSession({ title: "Scrollable Header Session" });
    const entries: TranscriptEntry[] = Array.from({ length: 12 }, (_, i) => ({
      id: `h-${i}`,
      role: "user" as const,
      text: `Transcript item ${i + 1}`,
      toolCalls: [],
      blocks: [],
    }));
    const tick = () => new Promise((r) => setTimeout(r, 20));

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 10, width: 80, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            headerNode: React.createElement(Header, {
              session,
              showMascot: false,
              compact: true,
            }),
          }),
        ),
      );
      await tick();
    });

    // At the tail, header has scrolled off the top and latest message is visible.
    const tailFrame = instance.lastFrame() ?? "";
    expect(tailFrame).toContain("Transcript item 12");
    expect(tailFrame).not.toContain("Scrollable Header Session");

    // Scrolling up to the top reveals headerNode at the very top of the transcript.
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[5~");
        await tick();
      });
    }
    const topFrame = instance.lastFrame() ?? "";
    expect(topFrame).toContain("Scrollable Header Session");
    expect(topFrame).toContain("Transcript item 1");
    expect(topFrame.indexOf("Scrollable Header Session")).toBeLessThan(
      topFrame.indexOf("Transcript item 1"),
    );
  });
});

describe("StatusLine", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders auto-compact context percent", async () => {

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(StatusLine, {
          contextUsage: { used: 14200, size: 1048576 },
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("Turn:");
    expect(frame).toContain("Ctx: 4%");
  });

  it("handles zero context size without NaN", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(StatusLine, { contextUsage: { used: 0, size: 0 } }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Ctx: 0%");
    expect(frame).not.toContain("NaN");
  });
});

describe("ToolCallPill rich lines", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  async function frameFor(
    toolCalls: TranscriptEntry["toolCalls"],
    workspaceRoot?: string,
  ): Promise<string> {
    const entry: TranscriptEntry = { id: "t-rich", role: "assistant", text: "", blocks: [], toolCalls };
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot,
        }),
      );
    });
    return instance.lastFrame() ?? "";
  }

  it("labels a subagent pill with its role", async () => {
    const frame = await frameFor([
      {
        toolCallId: "sa1",
        name: "invoke_subagent",
        title: "Run invoke_subagent",
        status: "completed",
        kind: "other",
        locations: [],
        subagent: { role: "Directory Lister" },
      },
    ]);
    expect(frame).toContain("Directory Lister");
    expect(frame).not.toContain("Run invoke_subagent");
  });

  it("shows kind glyph, summary and dim raw title", async () => {
    const frame = await frameFor([
      {
        toolCallId: "r1",
        name: "run_command",
        title: "ls -la",
        status: "completed",
        kind: "execute",
        summary: "List files in workspace",
        locations: [],
        exitCode: 0,
      },
    ]);
    expect(frame).toContain("$ List files in workspace");
    expect(frame).toContain("ls -la");
    expect(frame).not.toContain("exit 0");
  });

  it("shows a red failure marker for a non-zero exit code", async () => {
    const frame = await frameFor([
      { toolCallId: "r2", name: "run_command", title: "false", status: "completed", kind: "execute", locations: [], exitCode: 2 },
    ]);
    expect(frame).toContain("✗ exit 2");
  });

  it("shows edit paths relative to the workspace root", async () => {
    const frame = await frameFor(
      [
        {
          toolCallId: "r3",
          name: "write_file",
          title: "File summary.txt",
          status: "completed",
          kind: "edit",
          locations: ["/ws/summary.txt"],
          diffPaths: ["/ws/summary.txt"],
        },
      ],
      "/ws",
    );
    expect(frame).toContain("✎ File summary.txt");
    expect(frame).toContain("summary.txt");
    expect(frame).not.toContain("/ws/summary.txt");
  });

  it("renders a pill without extra fields exactly as before", async () => {
    const frame = await frameFor([{ toolCallId: "r4", name: "x", title: "Plain", status: "completed", locations: [] }]);
    expect(frame).toContain("Plain");
    expect(frame).not.toContain("·");
  });

  it("hides update_steps pills and renders a frozen checklist block", async () => {
    const entry: TranscriptEntry = {
      id: "t-steps",
      role: "assistant",
      text: "",
      toolCalls: [
        { toolCallId: "u1", name: "update_steps", title: "Run update_steps", status: "completed", locations: [], rawInput: { steps: [{ title: "one", status: "done" }] } },
      ],
      blocks: [
        { kind: "tool_call", toolCallId: "u1" },
        { kind: "steps", steps: [{ title: "one", status: "done" }, { title: "two", status: "done" }] },
      ],
    };
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, { entries: [entry], activeTurn: null, hideTrailingChoices: false }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("update_steps");
    expect(frame).toContain("2/2 steps");
    expect(frame).toContain("✓ one");
  });
});

describe("focused / detailed chat view and file icons", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const thoughtEntry: TranscriptEntry = {
    id: "t-th",
    role: "assistant",
    text: "final answer",
    blocks: [
      { kind: "thought", text: "secret reasoning about things" },
      { kind: "text", text: "final answer" },
    ],
    toolCalls: [],
  };

  async function frame(props: Record<string, unknown>): Promise<string> {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [],
          activeTurn: null,
          hideTrailingChoices: false,
          ...props,
        } as never),
      );
    });
    return instance.lastFrame() ?? "";
  }

  it("focused hides thought text of a finished turn; detailed shows it", async () => {
    const focused = await frame({ entries: [thoughtEntry], chatDetail: "focused" });
    expect(focused).not.toContain("secret reasoning");
    expect(focused).not.toContain("Thinking");
    expect(focused).toContain("final answer");
    const detailed = await frame({ entries: [thoughtEntry], chatDetail: "detailed" });
    expect(detailed).toContain("secret reasoning");
  });

  it("focused shows one dim Thinking line while the turn runs", async () => {
    const out = await frame({ activeTurn: { ...thoughtEntry, text: "" }, chatDetail: "focused" });
    expect(out).toContain("✻ Thinking…");
    expect(out).not.toContain("secret reasoning");
  });

  const execCall = {
    toolCallId: "e1",
    name: "run_command",
    title: "ls -la",
    status: "completed" as const,
    kind: "execute" as const,
    summary: "List files",
    locations: [],
    rawInput: { CommandLine: "ls -la" },
    rawOutput: {
      output: "Command exited with code 0.\n\nCommand output:\na\r\nb\r\nc\r\nd\r\n",
      exit_code: 0,
    },
  };

  it("detailed shows raw command and first 3 output lines; focused is one line", async () => {
    const entry: TranscriptEntry = { id: "t-e", role: "assistant", text: "", blocks: [], toolCalls: [execCall] };
    const detailed = await frame({ entries: [entry], chatDetail: "detailed" });
    const stripAnsiDetailed = detailed.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    expect(stripAnsiDetailed).toContain("ls -la");
    expect(stripAnsiDetailed).toMatch(/a\n[^\n]*b\n[^\n]*c/);
    expect(stripAnsiDetailed).not.toMatch(/\bd\b/);
    expect(stripAnsiDetailed).not.toContain("Command exited");
    const focused = await frame({ entries: [entry], chatDetail: "focused" });
    expect(focused).toContain("List files");
    expect(focused).not.toContain("ls -la");
  });

  it("ignores a non-string rawOutput.output", async () => {
    const entry: TranscriptEntry = {
      id: "t-n",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [{ ...execCall, rawOutput: { output: 42 } }],
    };
    expect(await frame({ entries: [entry] })).toContain("List files");
  });

  it("prefixes paths with file icons and honors off", async () => {
    const entry: TranscriptEntry = {
      id: "t-i",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [
        { toolCallId: "w1", name: "write_file", title: "Write", status: "completed", kind: "edit", locations: ["/ws/a.py"], diffPaths: ["/ws/a.py"] },
      ],
    };
    const on = await frame({ entries: [entry], workspaceRoot: "/ws", fileIcons: "unicode" });
    expect(on).toContain("π a.py");
    const off = await frame({ entries: [entry], workspaceRoot: "/ws", fileIcons: "off" });
    expect(off).toContain("a.py");
    expect(off).not.toContain("π");
  });
});

describe("ChatStream user message accent bar", () => {
  const stripAnsi = (s: string): string =>
    s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\]8;;[^\u0007]*\u0007/g, "");

  afterEach(async () => {
    delete process.env.NO_COLOR;
    process.env.TERM = savedTerm ?? "xterm-256color";
    await act(async () => {
      cleanup();
    });
  });

  it("renders single-line user message with ▌ (not >) and bold text while keeping ◆ and [system]", async () => {
    const entries: TranscriptEntry[] = [
      { id: "u1", role: "user", text: "Hello there", toolCalls: [], blocks: [] },
      { id: "s1", role: "system", text: "System notice", toolCalls: [], blocks: [] },
      assistantEntry({ id: "a1", role: "assistant", text: "Assistant reply", toolCalls: [] }),
    ];

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries,
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot: "/ws",
          hyperlinksEnabled: false,
        }),
      );
    });

    const raw = instance.lastFrame() ?? "";
    const plain = stripAnsi(raw);
    const userLine = plain.split("\n").find((l) => l.includes("Hello there")) ?? "";

    expect(userLine).toMatch(/^▌\s+Hello there/);
    expect(userLine).not.toContain(">");
    expect(raw).toContain("\x1b[1mHello there\x1b[22m");
    expect(plain).toContain("◆");
    expect(plain).toContain("[system]");
  });

  it("shows ▌ on every rendered line of a multi-line paste and wrapped long message at 30 columns without overflow", async () => {
    const pasteEntry: TranscriptEntry = {
      id: "u-paste",
      role: "user",
      text: "line 1\nline 2\n[Image #1]",
      toolCalls: [],
      blocks: [],
    };
    const longEntry: TranscriptEntry = {
      id: "u-long",
      role: "user",
      text: "This is a much longer user prompt that must wrap cleanly inside thirty columns",
      toolCalls: [],
      blocks: [],
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 30, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries: [pasteEntry, longEntry],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
          }),
        ),
        { columns: 30, rows: 30 },
      );
    });

    const plainLines = stripAnsi(instance.lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    expect(plainLines.length).toBeGreaterThanOrEqual(6);
    for (const line of plainLines) {
      expect(line.startsWith("▌ ")).toBe(true);
      expect(Array.from(line).length).toBeLessThanOrEqual(30);
    }
    const joined = plainLines.join("\n");
    expect(joined).toContain("line 1");
    expect(joined).toContain("line 2");
    expect(joined).toContain("[Image #1]");
    expect(joined).toContain("thirty");
    expect(joined).toContain("columns");
  });

  it("emits neon-red RGB ANSI on ▌ under truecolor and no color or background ANSI under colorMode='none'", async () => {
    const entry: TranscriptEntry = {
      id: "u-theme",
      role: "user",
      text: "Themed prompt",
      toolCalls: [],
      blocks: [],
    };

    let neonInst!: ReturnType<typeof render>;
    await act(async () => {
      neonInst = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", colorMode: "truecolor" },
          React.createElement(ChatStream, {
            entries: [entry],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
          }),
        ),
      );
    });
    const neonFrame = neonInst.lastFrame() ?? "";
    expect(neonFrame).toContain("\x1b[38;2;255;46;77m▌");
    expect(neonFrame).not.toMatch(/\x1b\[(?:4[0-9]|48;|10[0-7])/);

    process.env.NO_COLOR = "1";
    let noneInst!: ReturnType<typeof render>;
    await act(async () => {
      noneInst = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", colorMode: "none" },
          React.createElement(ChatStream, {
            entries: [entry],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
          }),
        ),
      );
    });
    const noneFrame = noneInst.lastFrame() ?? "";
    expect(stripAnsi(noneFrame)).toContain("▌ Themed prompt");
    expect(noneFrame).not.toMatch(/\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7]|38;|48;)/);
  });

  it("renders resumed history user entries identically to live user turns", async () => {
    const liveStore = new SessionStore();
    liveStore.upsertSession(makeSession({ sessionId: "s-live" }));
    liveStore.beginTurn("s-live", "Resume check\nsecond line");

    const resumedStore = new SessionStore();
    resumedStore.upsertSession(makeSession({ sessionId: "s-resumed" }));
    resumedStore.applySessionUpdate("s-resumed", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Resume check\nsecond line" },
    });

    const liveEntries = liveStore.getSession("s-live")!.entries.filter((e) => e.role === "user");
    const resumedEntries = [resumedStore.getSession("s-resumed")!.activeTurn!];

    const renderEntries = async (entries: TranscriptEntry[]) => {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(
            ThemeProvider,
            { modelId: "gemini-4-neon", colorMode: "truecolor" },
            React.createElement(ChatStream, {
              entries,
              activeTurn: null,
              hideTrailingChoices: false,
              workspaceRoot: "/ws",
              hyperlinksEnabled: false,
            }),
          ),
        );
      });
      return inst.lastFrame() ?? "";
    };

    const liveFrame = await renderEntries(liveEntries);
    const resumedFrame = await renderEntries(resumedEntries);
    expect(resumedFrame).toBe(liveFrame);
    expect(stripAnsi(resumedFrame)).toContain("▌ Resume check");
    expect(stripAnsi(resumedFrame)).toContain("▌ second line");
  });

  it("renders themed thinking indicator for streaming empty assistant turn and drops subscribers on completion", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 100 });
    const emptyStreamingTurn: TranscriptEntry = {
      id: "turn-streaming",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [],
    };

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "high", colorMode: "truecolor" },
          React.createElement(ChatStream, {
            entries: [],
            activeTurn: emptyStreamingTurn,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
            clock,
          } as never),
        ),
      );
    });

    const streamingFrame = inst.lastFrame() ?? "";
    expect(stripAnsi(streamingFrame)).toContain("✦ Thinking…");
    expect(streamingFrame).toContain("\x1b[38;2;");
    expect(clock.getSubscriberCount()).toBe(1);

    const finishedTurn: TranscriptEntry = {
      id: "turn-streaming",
      role: "assistant",
      text: "Done.",
      blocks: [
        { kind: "thought", text: "Completed reasoning" },
        { kind: "text", text: "Done." },
      ],
      toolCalls: [],
    };

    await act(async () => {
      inst.rerender(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "high", colorMode: "truecolor" },
          React.createElement(ChatStream, {
            entries: [finishedTurn],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
            clock,
          } as never),
        ),
      );
    });

    const finishedFrame = inst.lastFrame() ?? "";
    expect(stripAnsi(finishedFrame)).toContain("✻ Thinking…");
    expect(stripAnsi(finishedFrame)).toContain("Done.");
    expect(clock.getSubscriberCount()).toBe(0);
  });
});

