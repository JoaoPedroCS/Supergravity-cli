import type { ChatDetail } from "../../src/store/local-config.js";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React, { act } from "react";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";
import { cleanup, render } from "ink-testing-library";
import { Box, Text, useStdin, type DOMElement } from "ink";
import { Header } from "../../src/ui/Header.js";
import {
  ChatStream,
  classifyToolCallCategory,
  computeUserBubbleMaxWidth,
  formatToolActivitySummary,
  resolveToolCallPillStyle,
  stripTrailingNumberedChoices,
} from "../../src/ui/ChatStream.js";
import { FormattedMarkdown, formatMessageTime } from "../../src/ui/ChatEntryView.js";
import {
  formatInlineLineText,
  parseInlineSegments,
  renderInlineLine,
  splitMarkdownBlocks,
} from "../../src/ui/chat-markdown.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";
import { layoutMarkdownTable } from "../../src/ui/markdown-table.js";
import {
  langFromFilePath,
  tokenizeCodeLines,
} from "../../src/ui/syntax-highlight.js";
import {
  computeVirtualWindow,
  estimateEntryRows,
  extractUnmountedVirtualRows,
} from "../../src/ui/chat-virtual.js";
import {
  clipContentSelectionToViewport,
  extractSelectedText,
  extractVisibleLinesFromViewport,
  getSelectionOverlaySlices,
  normalizeSelection,
  useChatMouseSelection,
  type ViewportLine,
} from "../../src/ui/chat-selection.js";
import { THINKING_GLYPHS, ThinkingIndicator } from "../../src/ui/ThinkingIndicator.js";
import { TaskChecklist, resolveTaskStepStyle } from "../../src/ui/TaskChecklist.js";
import { ActivityDock } from "../../src/ui/ActivityDock.js";
import { AnimationClock } from "../../src/ui/animation-clock.js";
import { resolveSemanticPalette, ThemeProvider } from "../../src/ui/theme.js";
import { SessionStore } from "../../src/store/session-store.js";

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
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

describe("stripTrailingNumberedChoices", () => {
  it("strips bracketed and numbered trailing choices while keeping the preamble", () => {
    const bracketed = "Which color do you prefer?\n\n- [1] Red\n- [2] Blue";
    expect(stripTrailingNumberedChoices(bracketed)).toBe("Which color do you prefer?");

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
});

test("parseInlineSegments fast-paths plain lines without markdown delimiters", () => {
  expect(parseInlineSegments("")).toEqual([]);
  expect(parseInlineSegments("Plain sentence 12345.")).toEqual([{ text: "Plain sentence 12345." }]);
  expect(parseInlineSegments("Hi **a** `b` [c](https://x.test)")).toEqual([
    { text: "Hi " },
    { text: "a", bold: true },
    { text: " " },
    { text: "b", code: true },
    { text: " " },
    { text: "c", url: "https://x.test" },
  ]);
});

describe("ChatStream", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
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
    const turn = (text: string): TranscriptEntry =>
      assistantEntry({
        id: "e2",
        role: "assistant",
        text,
        toolCalls: [],
      });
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

    const headerIdx = lines.findIndex((l) => l.includes("Thought"));
    const thoughtIdx = lines.findIndex((l) => l.includes("let me check the file."));
    const answerIdx = lines.findIndex((l) => l.includes("Here is the fix"));
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(thoughtIdx).toBeGreaterThan(headerIdx);
    expect(answerIdx).toBeGreaterThan(thoughtIdx);
    expect(lines[answerIdx]).not.toContain("let me check");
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
    const streaming: TranscriptEntry = assistantEntry({
      id: "a1",
      role: "assistant",
      text: "streamed reply",
      toolCalls: [],
    });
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
      instance.rerender(
        view(
          assistantEntry({
            id: "a1",
            text: "streamed reply\nline two\nline three",
          }),
        ),
      );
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
          locations: [],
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
    expect(restoredFrame).toContain("• [1] Red");
    expect(restoredFrame).toContain("• [2] Blue");
  });

  it("keeps choices hidden and renders the answered pill after ask_question submission", async () => {
    const pendingEntry: TranscriptEntry = assistantEntry({
      id: "e1",
      role: "assistant",
      text: "Choose a theme:\n\n- [1] Red\n- [2] Blue",
      toolCalls: [
        {
          locations: [],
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
          locations: [],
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
    expect(answeredFrame).toMatch(/✓ .*Ask/);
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
      additionalDirectories: [],
      taskSteps: null,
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
    const workspaceRoot = path.resolve("workspace-root");
    const appFileUrl = pathToFileURL(path.join(workspaceRoot, "src", "ui", "App.tsx")).href;
    const entry: TranscriptEntry = assistantEntry({
      id: "link-1",
      role: "assistant",
      text: `See [Docs](https://example.com/docs) and [App.tsx](${appFileUrl}#L10-L20). [Evil](https://x.test/\u0007\u001b[2Jpwn)`,
      toolCalls: [],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot,
          hyperlinksEnabled: true,
        }),
      );
    });
    const oscFrame = instance.lastFrame() ?? "";
    expect(oscFrame).not.toContain("[Docs](");
    // A BEL or ESC inside the URL must not end the OSC 8 sequence early.
    expect(oscFrame).toContain("\u001b]8;;https://x.test/pwn\u0007Evil\u001b]8;;\u0007");
    expect(oscFrame).not.toContain("\u001b[2J");
    expect(oscFrame).toContain("\u001b]8;;https://example.com/docs\u0007Docs\u001b]8;;\u0007");
    expect(oscFrame).toContain(
      `\u001b]8;;${appFileUrl}#L10-L20\u0007src/ui/App.tsx#L10-L20\u001b]8;;\u0007`,
    );

    // Fallback when terminal does not support OSC 8.
    await act(async () => {
      instance.rerender(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot,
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
              mode: "compact",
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
    const entry: TranscriptEntry = {
      id: "t-rich",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls,
    };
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

  it("shows a red failure marker for a non-zero exit code", async () => {
    const frame = await frameFor([
      {
        toolCallId: "r2",
        name: "run_command",
        title: "false",
        status: "completed",
        kind: "execute",
        locations: [],
        exitCode: 2,
      },
    ]);
    expect(frame).toContain("exit 2");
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

  it("hides update_steps pills and renders a frozen checklist block", async () => {
    const entry: TranscriptEntry = {
      id: "t-steps",
      role: "assistant",
      text: "",
      toolCalls: [
        {
          toolCallId: "u1",
          name: "update_steps",
          title: "Run update_steps",
          status: "completed",
          locations: [],
          rawInput: { steps: [{ title: "one", status: "done" }] },
        },
      ],
      blocks: [
        { kind: "tool_call", toolCallId: "u1" },
        {
          kind: "steps",
          steps: [
            { title: "one", status: "done" },
            { title: "two", status: "done" },
          ],
        },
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
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("update_steps");
    expect(frame).toContain("Tasks 2/2");
    expect(frame).not.toContain("✓ one");
  });

  it("differentiates completed tool-call categories and keeps completed rows muted while active/failed states stay crisp", async () => {
    const editCall = {
      toolCallId: "tc-edit",
      name: "edit_file",
      title: "Edit App.tsx",
      status: "completed" as const,
      kind: "edit" as const,
      locations: [],
    };
    const execToolCall = {
      toolCallId: "tc-exec",
      name: "run_command",
      title: "npm test",
      status: "completed" as const,
      kind: "execute" as const,
      locations: [],
    };
    const readCall = {
      toolCallId: "tc-read",
      name: "read_file",
      title: "Read package.json",
      status: "completed" as const,
      kind: "read" as const,
      locations: [],
    };
    const subagentCall = {
      toolCallId: "tc-sub",
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "completed" as const,
      kind: "other" as const,
      locations: [],
      subagent: { role: "Code Reviewer" },
    };

    expect(classifyToolCallCategory(editCall)).toBe("edit");
    expect(classifyToolCallCategory(execToolCall)).toBe("execute");
    expect(classifyToolCallCategory(readCall)).toBe("read");
    expect(classifyToolCallCategory(subagentCall)).toBe("subagent");

    const accent = "#FF2E4D";
    const semantic = resolveSemanticPalette("truecolor");
    const editStyle = resolveToolCallPillStyle(editCall, "truecolor");
    const execStyle = resolveToolCallPillStyle(execToolCall, "truecolor");
    const readStyle = resolveToolCallPillStyle(readCall, "truecolor");
    const subStyle = resolveToolCallPillStyle(subagentCall, "truecolor");

    // Completed tool calls share muted statusSuccess + neutral dimmed label/badge,
    // while keeping distinct semantic category glyphs and tints.
    for (const style of [editStyle, execStyle, readStyle, subStyle]) {
      expect(style.statusIcon).toBe("✓");
      expect(style.statusColor).toBe(semantic.statusSuccess);
      expect(style.statusDim).toBe(true);
      expect(style.labelColor).toBeUndefined();
      expect(style.labelDim).toBe(true);
      expect(style.badgeDim).toBe(true);
      expect(style.glyphDim).toBe(true);
    }

    expect(new Set([editStyle.glyph, execStyle.glyph, readStyle.glyph, subStyle.glyph]).size).toBe(
      4,
    );
    expect(
      new Set([
        editStyle.glyphColor,
        execStyle.glyphColor,
        readStyle.glyphColor,
        subStyle.glyphColor,
      ]).size,
    ).toBe(4);
    expect([
      editStyle.glyphColor,
      execStyle.glyphColor,
      readStyle.glyphColor,
      subStyle.glyphColor,
    ]).not.toContain(semantic.statusSuccess);

    // Active in_progress uses semantic statusWorking + crisp category glyph + neutral bold label (never model accent).
    const runningStyle = resolveToolCallPillStyle(
      { ...execToolCall, status: "in_progress" },
      "truecolor",
    );
    expect(runningStyle.statusColor).toBe(semantic.statusWorking);
    expect(runningStyle.statusColor).not.toBe(accent);
    expect(runningStyle.statusDim).toBe(false);
    expect(runningStyle.glyphColor).toBe(semantic.toolExecute);
    expect(runningStyle.glyphDim).toBe(false);
    expect(runningStyle.labelColor).toBeUndefined();
    expect(runningStyle.labelBold).toBe(true);
    expect(runningStyle.labelDim).toBe(false);
    expect(runningStyle.badgeColor).toBe(semantic.statusWorking);
    expect(runningStyle.badgeDim).toBe(true);

    const pendingStyle = resolveToolCallPillStyle(
      { ...readCall, status: "pending" },
      "truecolor",
    );
    expect(pendingStyle.statusColor).toBe(semantic.statusWarning);
    expect(pendingStyle.statusDim).toBe(false);
    expect(pendingStyle.labelColor).toBe(semantic.statusWarning);
    expect(pendingStyle.labelDim).toBe(false);

    const failedStyle = resolveToolCallPillStyle(
      { ...editCall, status: "failed" },
      "truecolor",
    );
    expect(failedStyle.statusColor).toBe(semantic.statusError);
    expect(failedStyle.statusDim).toBe(false);
    expect(failedStyle.labelColor).toBe(semantic.statusError);
    expect(failedStyle.labelDim).toBe(false);

    // NO_COLOR omits color tokens while keeping glyphs and dim hierarchy.
    const noColorStyle = resolveToolCallPillStyle(editCall, "none");
    expect(noColorStyle.statusColor).toBeUndefined();
    expect(noColorStyle.glyphColor).toBeUndefined();
    expect(noColorStyle.labelColor).toBeUndefined();
    expect(noColorStyle.badgeColor).toBeUndefined();
    expect(noColorStyle.statusDim).toBe(true);
    expect(noColorStyle.labelDim).toBe(true);

    // Real Ink render verifies distinct category glyphs + labels across all four kinds.
    const frame = await frameFor([editCall, execToolCall, readCall, subagentCall]);
    expect(frame).toContain("✓ ✎ Edit App.tsx");
    expect(frame).toContain("✓ $ npm test");
    expect(frame).toContain("✓ ⌕ Read package.json");
    expect(frame).toContain("✓ ◇ Code Reviewer");
  });

  it("renders markdown headings, inline code, links, and fenced code with semantic colors rather than model accent", async () => {
    const tc = resolveSemanticPalette("truecolor");
    const ansi = resolveSemanticPalette("ansi16");
    const none = resolveSemanticPalette("none");

    expect(tc.codeInline).not.toBe(tc.link);
    expect(ansi.codeInline).not.toBe(ansi.link);
    expect(none.codeInline).toBeUndefined();
    expect(none.link).toBeUndefined();
    expect(none.border).toBeUndefined();

    const linkOptions = {
      hyperlinksEnabled: false,
      fileIcons: "unicode" as const,
      chatDetail: "detailed" as const,
    };

    // Heading is bold neutral (no color prop).
    const headingEl = renderInlineLine("## Section", "h", linkOptions, tc);
    expect((headingEl.props as { color?: string; bold?: boolean }).bold).toBe(true);
    expect((headingEl.props as { color?: string }).color).toBeUndefined();

    // Render FormattedMarkdown under Neon (#FF2E4D -> RGB 255;46;77) and confirm model accent never leaks into markdown.
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <ThemeProvider modelId="gemini-4-neon" effort="medium" colorMode="truecolor">
          <FormattedMarkdown
            text={"# Heading\nUse `foo()` and [docs](https://example.com)\n```ts\nconst x = 1;\n```"}
            linkOptions={linkOptions}
          />
        </ThemeProvider>,
      );
    });
    const raw = instance.lastFrame() ?? "";
    expect(raw).not.toContain("255;46;77");
    const plain = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    expect(plain).toContain("Heading");
    expect(plain).toContain("foo()");
    expect(plain).toContain("const x = 1;");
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
    const focused = await frame({
      entries: [thoughtEntry],
      chatDetail: "minimal",
    });
    expect(focused).not.toContain("secret reasoning");
    expect(focused).not.toContain("Thinking");
    expect(focused).toContain("final answer");
    const detailed = await frame({
      entries: [thoughtEntry],
      chatDetail: "detailed",
    });
    expect(detailed).toContain("secret reasoning");
  });

  it("focused shows one dim Thinking line while the turn runs", async () => {
    const out = await frame({
      activeTurn: { ...thoughtEntry, text: "", blocks: thoughtEntry.blocks.slice(0, 1) },
      chatDetail: "minimal",
    });
    expect(out).toContain("· Thinking…");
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
    const entry: TranscriptEntry = {
      id: "t-e",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [execCall],
    };
    const detailed = await frame({ entries: [entry], chatDetail: "detailed" });
    const stripAnsiDetailed = detailed.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    expect(stripAnsiDetailed).toContain("ls -la");
    expect(stripAnsiDetailed).toMatch(/a\n[^\n]*b\n[^\n]*c/);
    expect(stripAnsiDetailed).not.toMatch(/\bd\b/);
    expect(stripAnsiDetailed).not.toContain("Command exited");
    const focused = await frame({ entries: [entry], chatDetail: "minimal" });
    expect(focused).toContain("Ran 1 shell command");
    expect(focused).not.toContain("ls -la");
    expect(focused).not.toContain("List files");
  });

  it("formatToolActivitySummary tallies visible tool calls deterministically with pluralization and failures", () => {
    const mk = (overrides: Partial<TranscriptEntry["toolCalls"][number]>): TranscriptEntry["toolCalls"][number] => ({
      toolCallId: `tc-${Math.random()}`,
      name: "tool",
      title: "tool",
      status: "completed",
      kind: "other",
      locations: [],
      ...overrides,
    });

    expect(
      formatToolActivitySummary([
        ...Array.from({ length: 8 }, () => mk({ kind: "read" })),
        mk({ kind: "execute" }),
      ]),
    ).toBe("Read 8 files, ran 1 shell command");

    expect(
      formatToolActivitySummary([
        mk({ kind: "read" }),
        mk({ kind: "edit" }),
        mk({ kind: "edit" }),
        mk({ kind: "delete" }),
        mk({ kind: "search" }),
        mk({ kind: "search" }),
        mk({ kind: "search" }),
        mk({ kind: "fetch" }),
        mk({ kind: "other", subagent: { role: "r" } }),
        mk({ kind: "execute", subagent: { role: "r2" } }),
        mk({ kind: "other" }),
      ]),
    ).toBe("Read 1 file, searched 3 times, edited 3 files, fetched 1 resource, ran 2 subagents, ran 1 tool");

    expect(formatToolActivitySummary([mk({ name: "update_steps", hasValidSteps: true })])).toBe("");
    expect(
      formatToolActivitySummary([
        mk({ kind: "read" }),
        mk({ kind: "read" }),
        mk({ kind: "execute", status: "failed", exitCode: 1 }),
      ]),
    ).toBe("Read 2 files, ran 1 shell command (1 failed)");
  });

  it("focused mode shows only active tool while streaming and collapses completed tools above text", async () => {
    const mk = (
      id: string,
      title: string,
      kind: TranscriptEntry["toolCalls"][number]["kind"],
      status: TranscriptEntry["toolCalls"][number]["status"],
    ): TranscriptEntry["toolCalls"][number] => ({
      toolCallId: id,
      name: kind ?? "tool",
      title,
      summary: title,
      status,
      kind,
      locations: [],
    });

    const streamingTurn: TranscriptEntry = {
      id: "turn-stream",
      role: "assistant",
      text: "",
      blocks: [
        { kind: "thought", text: "planning" },
        { kind: "tool_call", toolCallId: "t1" },
        { kind: "tool_call", toolCallId: "t2" },
        { kind: "tool_call", toolCallId: "t3" },
      ],
      toolCalls: [
        mk("t1", "Read a.ts", "read", "completed"),
        mk("t2", "Read b.ts", "read", "completed"),
        mk("t3", "Run tests", "execute", "in_progress"),
      ],
    };
    const streamingOut = await frame({ activeTurn: streamingTurn, chatDetail: "minimal" });
    expect(streamingOut).toContain("Working…");
    expect(streamingOut).toContain("Run tests");
    expect(streamingOut).not.toContain("Read a.ts");
    expect(streamingOut).not.toContain("Read b.ts");

    const finishedTurn: TranscriptEntry = {
      id: "turn-done",
      role: "assistant",
      text: "All checks passed.",
      blocks: [
        { kind: "tool_call", toolCallId: "t1" },
        { kind: "tool_call", toolCallId: "t2" },
        { kind: "tool_call", toolCallId: "t3" },
        { kind: "text", text: "All checks passed." },
      ],
      toolCalls: [
        mk("t1", "Read a.ts", "read", "completed"),
        mk("t2", "Read b.ts", "read", "completed"),
        mk("t3", "List files", "execute", "completed"),
      ],
    };
    const finishedOut = await frame({ entries: [finishedTurn], chatDetail: "minimal" });
    expect(finishedOut).not.toContain("Read a.ts");
    expect(finishedOut).not.toContain("Read b.ts");
    expect(finishedOut).not.toContain("List files");
    expect(finishedOut).toContain("Read 2 files, ran 1 shell command");
    expect(finishedOut).toContain("All checks passed.");
    expect(finishedOut.indexOf("Read 2 files, ran 1 shell command")).toBeLessThan(
      finishedOut.indexOf("All checks passed."),
    );

    const toolOnlyTurn: TranscriptEntry = {
      id: "turn-tool-only",
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [
        mk("t1", "Read a.ts", "read", "completed"),
        mk("t2", "Read b.ts", "read", "completed"),
        mk("t3", "Read c.ts", "read", "completed"),
        mk("t4", "Read d.ts", "read", "completed"),
      ],
    };
    const toolOnlyOut = await frame({ entries: [toolOnlyTurn], chatDetail: "minimal" });
    expect(toolOnlyOut).toContain("Read 4 files");

    const sixToolsEntry: TranscriptEntry = {
      id: "turn-6",
      role: "assistant",
      text: "Done.",
      blocks: [{ kind: "text", text: "Done." }],
      toolCalls: Array.from({ length: 6 }, (_, i) =>
        mk(`s${i}`, `Read file${i}.ts`, "read", "completed"),
      ),
    };
    const focusedRows = estimateEntryRows(sixToolsEntry, 80, {
      stripChoices: false,
      chatDetail: "minimal",
      fileIcons: "unicode",
    });
    const detailedRows = estimateEntryRows(sixToolsEntry, 80, {
      stripChoices: false,
      chatDetail: "detailed",
      fileIcons: "unicode",
    });
    expect(focusedRows).toBeLessThan(detailedRows);
    expect(focusedRows).toBe(4); // summary (1) + gap (1) + text (1) + marginBottom (1)
  });
});

describe("ChatStream user message accent bar", () => {
  const stripAnsi = (s: string): string =>
    s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\u001b\]8;;[^\u0007]*\u0007/g, "");

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("User messages are right-aligned with a bounded bubble and right-side accent bar", async () => {
    const userEntry: TranscriptEntry = {
      id: "u1",
      role: "user",
      text: "hello",
      toolCalls: [],
      blocks: [],
    };
    const replyEntry = assistantEntry({
      id: "a1",
      role: "assistant",
      text: "world",
      toolCalls: [],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 60, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries: [userEntry, replyEntry],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
          }),
        ),
      );
    });

    const plainLines = stripAnsi(instance.lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    const userLine = plainLines.find((l) => l.includes("hello"));
    const assistantLine = plainLines.find((l) => l.includes("world"));
    expect(userLine).toBeDefined();
    expect(assistantLine).toBeDefined();

    // User message is right-aligned inside a bounded rounded bubble.
    expect(userLine!.search(/\S/)).toBeGreaterThan(0);
    expect(userLine!.trimStart().startsWith("│")).toBe(true);
    expect(userLine!.trimEnd().endsWith("│")).toBe(true);
    expect(Array.from(userLine!).length).toBeLessThanOrEqual(60);
    expect(plainLines.some((l) => /^\s+╭─+╮$/.test(l))).toBe(true);
    expect(plainLines.some((l) => /^\s+╰─+╯$/.test(l))).toBe(true);

    // Assistant message remains left-aligned at column 0.
    expect(assistantLine!.startsWith("◆ world")).toBe(true);
  });

  it("Multi-line user prompts wrap cleanly within the bounded right-aligned width (<= 80% of viewport)", async () => {
    expect(computeUserBubbleMaxWidth(60)).toBe(48);
    expect(computeUserBubbleMaxWidth(24)).toBe(19);
    expect(computeUserBubbleMaxWidth(12)).toBe(12);
    expect(computeUserBubbleMaxWidth(10)).toBe(10);

    const ninetyCharPrompt =
      "This is a long user prompt that contains ninety characters so it wraps cleanly inside it";
    expect(ninetyCharPrompt.length).toBe(88);
    const prompt90 = `${ninetyCharPrompt}!!`;
    expect(prompt90.length).toBe(90);

    const longEntry: TranscriptEntry = {
      id: "u-90",
      role: "user",
      text: prompt90,
      toolCalls: [],
      blocks: [],
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 60, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries: [longEntry],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
          }),
        ),
      );
    });

    const plainLines = stripAnsi(instance.lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    // Top border + >=2 wrapped content lines + bottom border.
    expect(plainLines.length).toBeGreaterThanOrEqual(4);
    for (const line of plainLines) {
      expect(Array.from(line).length).toBeLessThanOrEqual(60);
      expect(line.search(/\S/)).toBeGreaterThan(0);
      expect(Array.from(line.trimStart()).length).toBeLessThanOrEqual(
        computeUserBubbleMaxWidth(60),
      );
    }
    const joined = plainLines.join("\n");
    expect(joined).toContain("This is a long user prompt");
    expect(joined).toContain("inside");
    expect(joined).toContain("it!!");
  });

  it("Narrow terminal (width 24) clamps user bubble cleanly without overflow", async () => {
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
      text: "This is a much longer user prompt that must wrap cleanly inside narrow columns",
      toolCalls: [],
      blocks: [],
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 24, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries: [pasteEntry, longEntry],
            activeTurn: null,
            hideTrailingChoices: false,
            workspaceRoot: "/ws",
            hyperlinksEnabled: false,
          }),
        ),
      );
    });

    const plainLines = stripAnsi(instance.lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.trim().length > 0);

    expect(plainLines.length).toBeGreaterThanOrEqual(7);
    for (const line of plainLines) {
      expect(Array.from(line).length).toBeLessThanOrEqual(24);
      expect(line.search(/\S/)).toBeGreaterThan(0);
      expect(Array.from(line.trimStart()).length).toBeLessThanOrEqual(
        computeUserBubbleMaxWidth(24),
      );
    }
    const joined = plainLines.join("\n");
    expect(joined).toContain("line 1");
    expect(joined).toContain("line 2");
    expect(joined).toContain("[Image #1]");
    expect(joined).toContain("narrow");
    expect(joined).toContain("columns");
  });
});

describe("ThinkingIndicator", () => {
  const stripAnsi = (s: string): string =>
    s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("uses crisp non-emoji braille spinner glyphs and no emoji characters", () => {
    expect(THINKING_GLYPHS).toEqual([
      "⠋",
      "⠙",
      "⠹",
      "⠸",
      "⠼",
      "⠴",
      "⠦",
      "⠧",
      "⠇",
      "⠏",
    ]);
    for (const forbidden of ["✴", "✳", "✴️", "✻"]) {
      expect(THINKING_GLYPHS).not.toContain(forbidden);
    }
  });

  it("renders a braille spinner glyph when active and a non-emoji dot fallback when inactive", async () => {
    const clock = new AnimationClock({ intervalMs: 200, enabled: true });

    let activeInst!: ReturnType<typeof render>;
    await act(async () => {
      activeInst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <ThinkingIndicator active={true} clock={clock} />
        </ThemeProvider>,
      );
    });
    const activeFrame = stripAnsi(activeInst.lastFrame() ?? "");
    activeInst.unmount();
    expect(activeFrame).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking…$/);
    expect(activeFrame).not.toMatch(/[✴✳✻]/);

    let inactiveInst!: ReturnType<typeof render>;
    await act(async () => {
      inactiveInst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <ThinkingIndicator active={false} clock={clock} />
        </ThemeProvider>,
      );
    });
    const inactiveFrame = stripAnsi(inactiveInst.lastFrame() ?? "");
    inactiveInst.unmount();
    expect(inactiveFrame).toBe("· Thinking…");
    expect(inactiveFrame).not.toMatch(/[✴✳✻]/);

    let ansi16Inst!: ReturnType<typeof render>;
    await act(async () => {
      ansi16Inst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="ansi16">
          <ThinkingIndicator active={true} clock={clock} />
        </ThemeProvider>,
      );
    });
    const ansi16Frame = stripAnsi(ansi16Inst.lastFrame() ?? "");
    ansi16Inst.unmount();
    expect(ansi16Frame).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking…$/);
  });

  test("only the trailing ThoughtBlock in a streaming activeTurn animates live ThinkingIndicator", async () => {
    const clock = new AnimationClock({ intervalMs: 200, enabled: true });
    const activeTurn: TranscriptEntry = {
      id: "turn-multi-thought",
      role: "assistant",
      text: "",
      toolCalls: [
        {
          toolCallId: "tc-mid",
          name: "read_file",
          title: "Read file.ts",
          status: "completed",
          kind: "read",
          locations: [],
        },
      ],
      blocks: [
        { kind: "thought", text: "First thought" },
        { kind: "tool_call", toolCallId: "tc-mid" },
        { kind: "thought", text: "Second thought" },
      ],
    };

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <ChatStream
            entries={[]}
            activeTurn={activeTurn}
            hideTrailingChoices={false}
            clock={clock}
          />
        </ThemeProvider>,
      );
    });

    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

      const lines = stripAnsi(inst.lastFrame() ?? "").split("\n");
      const firstThoughtIdx = lines.findIndex((l) => l.includes("First thought"));
      const secondThoughtIdx = lines.findIndex((l) => l.includes("Second thought"));
      expect(firstThoughtIdx).toBeGreaterThan(0);
      expect(secondThoughtIdx).toBeGreaterThan(firstThoughtIdx);
      expect(lines[firstThoughtIdx - 1]).toContain("Thought");
      expect(lines[secondThoughtIdx - 1]).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking…/);
      expect(clock.getSubscriberCount()).toBe(1);
    } finally {
      inst.unmount();
    }
  });
});

describe("TaskChecklist active spinner and styling", () => {
  const stripAnsi = (s: string): string =>
    s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders a styled left bar, progress summary, distinct step markers, and animates in_progress steps on clock ticks", async () => {
    const enabledClock = new AnimationClock({ intervalMs: 60, enabled: true });
    const steps = [
      { title: "Done step", status: "done" as const },
      { title: "Active step", status: "in_progress" as const },
      { title: "Pending step", status: "pending" as const },
      { title: "Failed step", status: "failed" as const },
      { title: "Skipped step", status: "skipped" as const },
    ];

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <TaskChecklist steps={steps} maxRows={6} running clock={enabledClock} />
        </ThemeProvider>,
      );
    });

    expect(enabledClock.getSubscriberCount()).toBe(1);
    const initialLines = stripAnsi(inst.lastFrame() ?? "").split("\n");
    expect(initialLines).toHaveLength(6);
    for (const line of initialLines) {
      expect(line).toMatch(/^[│┃▎] /);
    }
    const initialFrame = initialLines.join("\n");
    expect(initialFrame).toContain("1/5 steps");
    expect(initialFrame).toContain("✓ Done step");
    expect(initialFrame).toContain(`${THINKING_GLYPHS[0]} Active step`);
    expect(initialFrame).toContain("○ Pending step");
    expect(initialFrame).toContain("✗ Failed step");
    expect(initialFrame).toContain("– Skipped step");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(enabledClock.getTick()).toBeGreaterThanOrEqual(2);
    const glyphsSeen = new Set(
      inst.frames
        .map((frame) => {
          const clean = stripAnsi(frame);
          const match = clean.match(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) Active step/);
          return match?.[1];
        })
        .filter((g): g is string => g !== undefined),
    );
    expect(glyphsSeen.size).toBeGreaterThanOrEqual(2);
    for (const glyph of glyphsSeen) {
      expect(THINKING_GLYPHS).toContain(glyph);
    }

    inst.unmount();
    expect(enabledClock.getSubscriberCount()).toBe(0);
  });

  it("forwards clock and running state through ChatStream and ActivityDock", async () => {
    const enabledClock = new AnimationClock({ intervalMs: 80, enabled: true });
    const frozenEntry: TranscriptEntry = {
      id: "turn-frozen",
      role: "assistant",
      text: "Completed",
      toolCalls: [],
      blocks: [
        {
          kind: "steps",
          steps: [{ title: "Frozen step", status: "in_progress" }],
        },
      ],
    };
    const activeTurn: TranscriptEntry = {
      id: "turn-live",
      role: "assistant",
      text: "Working",
      toolCalls: [],
      blocks: [
        {
          kind: "steps",
          steps: [{ title: "Streaming step", status: "in_progress" }],
        },
      ],
    };

    let frozenInst!: ReturnType<typeof render>;
    await act(async () => {
      frozenInst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <ChatStream
            entries={[frozenEntry]}
            activeTurn={null}
            hideTrailingChoices={false}
            clock={enabledClock}
            transcriptExpanded
          />
        </ThemeProvider>,
      );
    });
    expect(enabledClock.getSubscriberCount()).toBe(0);
    expect(stripAnsi(frozenInst.lastFrame() ?? "")).toContain("▎ ◌ Frozen step");
    await act(async () => {
      frozenInst.unmount();
    });

    let chatInst!: ReturnType<typeof render>;
    await act(async () => {
      chatInst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <ChatStream
            entries={[]}
            activeTurn={activeTurn}
            hideTrailingChoices={false}
            clock={enabledClock}
          />
        </ThemeProvider>,
      );
    });
    expect(enabledClock.getSubscriberCount()).toBe(1);
    expect(stripAnsi(chatInst.lastFrame() ?? "")).toMatch(/▎ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Streaming step/);
    await act(async () => {
      chatInst.unmount();
    });
    expect(enabledClock.getSubscriberCount()).toBe(0);

    const dockSession = makeSession({
      status: "working",
      taskSteps: [{ title: "Dock step", status: "in_progress" }],
    });
    let dockInst!: ReturnType<typeof render>;
    await act(async () => {
      dockInst = render(
        <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
          <ActivityDock session={dockSession} maxRows={4} clock={enabledClock} />
        </ThemeProvider>,
      );
    });
    expect(enabledClock.getSubscriberCount()).toBe(1);
    expect(stripAnsi(dockInst.lastFrame() ?? "")).toMatch(/▎ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Dock step/);
    await act(async () => {
      dockInst.unmount();
    });
    expect(enabledClock.getSubscriberCount()).toBe(0);
  });

  it("styles done checklist steps subtly while active in_progress and failed steps stay crisp", () => {
    const semantic = resolveSemanticPalette("truecolor");
    const override = "#FB7185";
    const doneStyle = resolveTaskStepStyle("done", undefined, "truecolor");
    const activeDefaultStyle = resolveTaskStepStyle("in_progress", undefined, "truecolor");
    const activeOverrideStyle = resolveTaskStepStyle("in_progress", override, "truecolor");
    const pendingStyle = resolveTaskStepStyle("pending", undefined, "truecolor");
    const failedStyle = resolveTaskStepStyle("failed", undefined, "truecolor");

    // Done step: subtle muted statusSuccess ✓ with dimmed neutral title.
    expect(doneStyle.glyph).toBe("✓");
    expect(doneStyle.glyphColor).toBe(semantic.statusSuccess);
    expect(doneStyle.glyphDim).toBe(true);
    expect(doneStyle.titleColor).toBeUndefined();
    expect(doneStyle.titleDim).toBe(true);
    expect(doneStyle.titleBold).toBe(false);

    // Active step defaults to semantic statusWorking, or honors explicit accent override.
    expect(activeDefaultStyle.glyphColor).toBe(semantic.statusWorking);
    expect(activeDefaultStyle.glyphDim).toBe(false);
    expect(activeDefaultStyle.titleColor).toBe(semantic.statusWorking);
    expect(activeDefaultStyle.titleDim).toBe(false);
    expect(activeDefaultStyle.titleBold).toBe(true);

    expect(activeOverrideStyle.glyphColor).toBe(override);
    expect(activeOverrideStyle.titleColor).toBe(override);

    // Pending is dimmed neutral with ○; failed is clear un-dimmed statusError.
    expect(pendingStyle.glyph).toBe("○");
    expect(pendingStyle.titleColor).toBeUndefined();
    expect(pendingStyle.titleDim).toBe(true);

    expect(failedStyle.glyph).toBe("✗");
    expect(failedStyle.glyphColor).toBe(semantic.statusError);
    expect(failedStyle.titleColor).toBe(semantic.statusError);
    expect(failedStyle.titleDim).toBe(false);

    // NO_COLOR omits color tokens while preserving dim/bold distinction.
    const noColorDone = resolveTaskStepStyle("done", override, "none");
    expect(noColorDone.glyphColor).toBeUndefined();
    expect(noColorDone.titleColor).toBeUndefined();
    expect(noColorDone.glyphDim).toBe(true);
    expect(noColorDone.titleDim).toBe(true);
  });
});

describe("chat-selection and mouse drag selection", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("normalizes and extracts single-line and multi-line selections while stripping ANSI and trailing spaces", () => {
    const lines = [
      "\u001b[1mFirst line   \u001b[0m",
      "  \u001b[32mSecond line here\u001b[0m   ",
      "  Third line end  ",
      "   ",
    ];

    // Single-line forward selection
    const single = normalizeSelection({ row: 1, col: 2 }, { row: 1, col: 12 });
    expect(extractSelectedText(lines, single)).toBe("Second line");

    // Multi-line reversed drag (bottom-right to top-left), trimming trailing spaces and trailing empty line
    const reversed = normalizeSelection({ row: 3, col: 5 }, { row: 0, col: 6 });
    expect(reversed).toEqual({ startRow: 0, startCol: 6, endRow: 3, endCol: 5 });
    expect(extractSelectedText(lines, reversed)).toBe(
      "line\n  Second line here\n  Third line end",
    );

    expect(getSelectionOverlaySlices(lines, single)).toEqual([
      { row: 1, col: 2, text: "Second line" },
    ]);
  });

  it("supports mouse wheel scrolling and drag-to-copy selection while ignoring plain clicks", async () => {
    const onCopy = vi.fn();
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "sel-1",
        role: "assistant",
        text: "First row\nHelloWorld123\nThird row\nRow 4\nRow 5\nRow 6\nRow 7\nRow 8\nRow 9\nRow 10",
        toolCalls: [],
      }),
    ];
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
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    // Wheel up/down scrolling still works.
    await act(async () => {
      instance.stdin.write("\u001b[<64;10;5M");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("more lines");

    await act(async () => {
      instance.stdin.write("\u001b[<65;10;5M");
      instance.stdin.write("\u001b[<65;10;5M");
      await tick();
    });
    expect(instance.lastFrame() ?? "").not.toMatch(/more lines/);

    // Plain click without drag must NOT call onCopy.
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2M");
      instance.stdin.write("\u001b[<0;3;2m");
      await tick();
    });
    expect(onCopy).not.toHaveBeenCalled();

    // Press outside viewport bounds (y=20 > 8 rows) must be ignored.
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;20M");
      instance.stdin.write("\u001b[<32;12;20M");
      instance.stdin.write("\u001b[<0;12;20m");
      await tick();
    });
    expect(onCopy).not.toHaveBeenCalled();

    // Scroll back to top so "First row" / "HelloWorld123" are at rows 0 and 1.
    await act(async () => {
      instance.stdin.write("\u001b[<64;10;5M");
      instance.stdin.write("\u001b[<64;10;5M");
      await tick();
    });

    // Press at (x=3, y=2), drag to (x=12, y=2), release at (x=12, y=2) -> "HelloWorld".
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2M");
      instance.stdin.write("\u001b[<32;12;2M");
      await tick();
    });

    await act(async () => {
      instance.stdin.write("\u001b[<0;12;2m");
      await tick();
    });
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith("HelloWorld");

    // Pressing Escape during drag cancels selection without copying.
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2M");
      instance.stdin.write("\u001b[<32;12;2M");
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b");
      instance.stdin.write("\u001b[<0;12;2m");
      await tick();
    });
    expect(onCopy).toHaveBeenCalledTimes(1);

    // Under the kitty keyboard protocol Escape arrives as CSI-u and cancels the drag the same way.
    for (const esc of ["\u001b[27u", "\u001b[27;1u", "\u001b[27;1:1u"]) {
      await act(async () => {
        instance.stdin.write("\u001b[<0;3;2M");
        instance.stdin.write("\u001b[<32;12;2M");
        await tick();
      });
      await act(async () => {
        instance.stdin.write(esc);
        instance.stdin.write("\u001b[<0;12;2m");
        await tick();
      });
      expect(onCopy).toHaveBeenCalledTimes(1);
    }
  });

  test("mouse drag motion over unchanged cells does not re-extract viewport lines", async () => {
    const getVisibleLines = vi.fn(() => ["  First row", "  HelloWorld123"]);
    const onSelectCopy = vi.fn();
    let renderCount = 0;

    function DragHarness(): React.JSX.Element {
      renderCount += 1;
      const viewportRef = React.useRef<DOMElement>(null);
      const { stdin } = useStdin();
      const { selection } = useChatMouseSelection({
        enabled: true,
        stdin,
        viewportRef,
        getVisibleLines,
        onSelectCopy,
      });
      return (
        <Box ref={viewportRef} width={40} height={6}>
          <Text>{selection ? `${selection.startCol}-${selection.endCol}` : "idle"}</Text>
        </Box>
      );
    }

    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(DragHarness));
      await tick();
    });

    const rendersAfterMount = renderCount;
    expect(getVisibleLines).toHaveBeenCalledTimes(0);

    // Press at (x=3, y=2) -> snapshots visibleLines once on press.
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2M");
      await tick();
    });
    expect(getVisibleLines).toHaveBeenCalledTimes(1);

    // Drag to (x=12, y=2), then emit 20 identical drag packets at (x=12, y=2), then release.
    await act(async () => {
      instance.stdin.write("\u001b[<32;12;2M");
      await tick();
    });
    const rendersAfterMove = renderCount;

    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        instance.stdin.write("\u001b[<32;12;2M");
      }
      await tick();
    });
    expect(renderCount).toBe(rendersAfterMove);
    expect(getVisibleLines).toHaveBeenCalledTimes(1);

    await act(async () => {
      instance.stdin.write("\u001b[<0;12;2m");
      await tick();
    });
    expect(getVisibleLines).toHaveBeenCalledTimes(1);
    expect(onSelectCopy).toHaveBeenCalledTimes(1);
    expect(onSelectCopy).toHaveBeenCalledWith("HelloWorld");
    expect(rendersAfterMount).toBeGreaterThanOrEqual(1);
  });

  test("extractVisibleLinesFromViewport culls off-screen boxes before reading child text", () => {
    let offScreenReadCount = 0;
    const makeYoga = (left: number, top: number, width: number, height: number) => ({
      getDisplay: () => 0,
      getComputedLeft: () => left,
      getComputedTop: () => top,
      getComputedWidth: () => width,
      getComputedHeight: () => height,
      getComputedPadding: () => 0,
    });

    const offScreenTextNode = {
      nodeName: "ink-text",
      isHidden: false,
      style: {},
      yogaNode: makeYoga(0, 0, 20, 1),
      get childNodes() {
        offScreenReadCount += 1;
        return [{ nodeName: "#text", nodeValue: "Offscreen text" }];
      },
    };
    const offScreenBox = {
      nodeName: "ink-box",
      isHidden: false,
      style: {},
      yogaNode: makeYoga(0, 10, 20, 2),
      childNodes: [offScreenTextNode],
    };
    const onScreenTextNode = {
      nodeName: "ink-text",
      isHidden: false,
      style: {},
      yogaNode: makeYoga(0, 1, 20, 1),
      childNodes: [{ nodeName: "#text", nodeValue: "Visible text" }],
    };
    const viewportNode = {
      nodeName: "ink-box",
      isHidden: false,
      style: { overflow: "hidden", contentOffsetY: 0 },
      yogaNode: makeYoga(0, 0, 20, 4),
      childNodes: [onScreenTextNode, offScreenBox],
    } as unknown as DOMElement;

    const lines = extractVisibleLinesFromViewport(viewportNode);
    expect(lines[1]).toBe("Visible text");
    expect(offScreenReadCount).toBe(0);
  });

  it("clips content-space selection ranges to the current viewport", () => {
    expect(
      clipContentSelectionToViewport(
        { startRow: 2, startCol: 4, endRow: 12, endCol: 8 },
        5,
        4,
      ),
    ).toEqual({
      startRow: 0,
      startCol: 0,
      endRow: 3,
      endCol: Number.POSITIVE_INFINITY,
    });

    expect(
      clipContentSelectionToViewport(
        { startRow: 6, startCol: 3, endRow: 8, endCol: 7 },
        5,
        4,
      ),
    ).toEqual({
      startRow: 1,
      startCol: 3,
      endRow: 3,
      endCol: 7,
    });

    expect(
      clipContentSelectionToViewport(
        { startRow: 0, startCol: 0, endRow: 4, endCol: 5 },
        5,
        4,
      ),
    ).toBeNull();

    expect(
      clipContentSelectionToViewport(
        { startRow: 9, startCol: 0, endRow: 12, endCol: 5 },
        5,
        4,
      ),
    ).toBeNull();
  });

  it("anchors selection to content row when scrolling down during a drag", async () => {
    const onCopy = vi.fn();
    const linesText = Array.from({ length: 14 }, (_, i) =>
      `Line ${String(i + 1).padStart(2, "0")}`,
    ).join("\n");
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "scroll-sel-1",
        role: "assistant",
        text: linesText,
        toolCalls: [],
      }),
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 6, width: 60 },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    // Scroll to top so Line 01 is at viewport row 0 and Line 02 is at row 1.
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        instance.stdin.write("\u001b[<64;10;3M");
      }
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("Line 01");

    // Press at row 1 col 2 ("Line 02"), drag slightly to row 2 col 5, then wheel down so Line 02 scrolls off top.
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2M");
      instance.stdin.write("\u001b[<32;6;3M");
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[<65;10;3M");
      await tick();
    });
    // Release at viewport row 4 col 8 (after wheeling down by 3 rows -> Line 08).
    await act(async () => {
      instance.stdin.write("\u001b[<0;9;5m");
      await tick();
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    expect(copied.startsWith("Line 02")).toBe(true);
    expect(copied.split("\n")).toContain("  Line 05");
    expect(copied.endsWith("Line 08")).toBe(true);
  });

  it("extends selection when wheeling while mouse button is held stationary", async () => {
    const onCopy = vi.fn();
    const linesText = Array.from({ length: 14 }, (_, i) =>
      `Line ${String(i + 1).padStart(2, "0")}`,
    ).join("\n");
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "scroll-sel-stationary",
        role: "assistant",
        text: linesText,
        toolCalls: [],
      }),
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 6, width: 60 },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        instance.stdin.write("\u001b[<64;10;3M");
      }
      await tick();
    });

    // Press at viewport row 1 col 2, wheel down without any drag motion packet, then release at row 1 col 2.
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2M");
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[<65;10;3M");
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;2m");
      await tick();
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    expect(copied).toBe("Line 02\n  Line 03\n  Line 04\n  L");
  });

  it("anchors selection when scrolling up in reverse direction during a drag", async () => {
    const onCopy = vi.fn();
    const linesText = Array.from({ length: 14 }, (_, i) =>
      `Line ${String(i + 1).padStart(2, "0")}`,
    ).join("\n");
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "scroll-sel-rev",
        role: "assistant",
        text: linesText,
        toolCalls: [],
      }),
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 6, width: 60 },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    // At bottom: Line 09..Line 14 are visible (with 1 trailing blank/indicator row; scroll up once if needed).
    // Press near bottom (viewport row 4 col 8 -> Line 13), wheel up, release near top (row 0 col 2 -> Line 06).
    await act(async () => {
      instance.stdin.write("\u001b[<0;9;5M");
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[<64;10;3M");
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;1m");
      await tick();
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    const lines = copied.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines[0]).toMatch(/^Line /);
  });

  it("respects ViewportLine minCol bounds in extractSelectedText and getSelectionOverlaySlices", () => {
    const rows: ViewportLine[] = [
      { text: "                      First wrapped line", minCol: 22 },
      { text: "                      second line", minCol: 22 },
    ];

    const multi = { startRow: 0, startCol: 22, endRow: 1, endCol: 32 };
    expect(extractSelectedText(rows, multi)).toBe("First wrapped line\nsecond line");
    expect(getSelectionOverlaySlices(rows, multi)).toEqual([
      { row: 0, col: 22, text: "First wrapped line" },
      { row: 1, col: 22, text: "second line" },
    ]);

    const fromMargin = { startRow: 0, startCol: 5, endRow: 0, endCol: 26 };
    expect(extractSelectedText(rows, fromMargin)).toBe("First");
    expect(getSelectionOverlaySlices(rows, fromMargin)).toEqual([
      { row: 0, col: 22, text: "First" },
    ]);

    const marginOnly = { startRow: 0, startCol: 2, endRow: 0, endCol: 15 };
    expect(extractSelectedText(rows, marginOnly)).toBe("");
    expect(getSelectionOverlaySlices(rows, marginOnly)).toEqual([]);
  });

  it("excludes empty left margin when selecting right-aligned user bubbles and mixed assistant/user drags", async () => {
    const onCopy = vi.fn();
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "mix-a",
        role: "assistant",
        text: "Assistant reply line",
        toolCalls: [],
      }),
      {
        id: "mix-u",
        role: "user",
        text: "User first wrapped line and user second line",
        blocks: [{ kind: "text", text: "User first wrapped line and user second line" }],
        toolCalls: [],
      },
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 10, width: 50 },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    const plainLines = (instance.lastFrame() ?? "")
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
      .split("\n");
    const firstUserRow = plainLines.findIndex((l) => l.includes("User first"));
    const secondUserRow = firstUserRow + 1;
    const assistantRow = plainLines.findIndex((l) => l.includes("Assistant reply line"));
    expect(firstUserRow).toBeGreaterThan(assistantRow);

    // Drag across both wrapped lines of the right-aligned user bubble (starting from col 0 in left margin).
    await act(async () => {
      instance.stdin.write(`\u001b[<0;1;${firstUserRow + 1}M`);
      instance.stdin.write(`\u001b[<32;49;${secondUserRow + 1}M`);
      await tick();
    });
    const frameDuringDrag = instance.lastFrame() ?? "";
    const dragRowWithInverse = frameDuringDrag.split("\n")[secondUserRow] ?? "";
    // No inverse (\u001b[7m) should appear before the bubble's left border '│'.
    const borderIdx = dragRowWithInverse.indexOf("│");
    const inverseIdx = dragRowWithInverse.indexOf("\u001b[7m");
    expect(borderIdx).toBeGreaterThan(0);
    if (inverseIdx !== -1) {
      expect(inverseIdx).toBeGreaterThan(borderIdx);
    }

    await act(async () => {
      instance.stdin.write(`\u001b[<0;49;${secondUserRow + 1}m`);
      await tick();
    });
    expect(onCopy).toHaveBeenCalledTimes(1);
    const copiedBubble = onCopy.mock.calls[0]?.[0] as string;
    expect(copiedBubble).toBe("User first wrapped line and user second line");

    // Dragging solely inside the empty left margin of the user bubble copies nothing.
    await act(async () => {
      instance.stdin.write(`\u001b[<0;2;${firstUserRow + 1}M`);
      instance.stdin.write(`\u001b[<32;8;${firstUserRow + 1}M`);
      instance.stdin.write(`\u001b[<0;8;${firstUserRow + 1}m`);
      await tick();
    });
    expect(onCopy).toHaveBeenCalledTimes(1);

    // Mixed drag from indented assistant line into wrapped user bubble preserves assistant indentation
    // while stripping user bubble left margin.
    await act(async () => {
      instance.stdin.write(`\u001b[<0;1;${assistantRow + 1}M`);
      instance.stdin.write(`\u001b[<32;49;${secondUserRow + 1}M`);
      instance.stdin.write(`\u001b[<0;49;${secondUserRow + 1}m`);
      await tick();
    });
    expect(onCopy).toHaveBeenCalledTimes(2);
    const mixedCopied = (onCopy.mock.calls[1]?.[0] as string).split("\n");
    expect(mixedCopied[0]).toBe("◆ Assistant reply line");
    expect(mixedCopied[mixedCopied.length - 1]?.startsWith(" ")).toBe(false);
  });

  it("pairs same-chunk wheel + drag clipping with the committed visibleLines offset", async () => {
    let liveOffset = 0;
    const snapshots: Array<{
      selection: ReturnType<typeof useChatMouseSelection>["selection"];
      visibleLines: ReturnType<typeof useChatMouseSelection>["visibleLines"];
    }> = [];
    const allRows = Array.from({ length: 12 }, (_, i) => `Row ${String(i).padStart(2, "0")}`);

    function Harness({ scrollOffset }: { scrollOffset: number }) {
      const { stdin } = useStdin();
      const vpRef = React.useRef<DOMElement>(null);
      const res = useChatMouseSelection({
        enabled: true,
        stdin,
        viewportRef: vpRef,
        getVisibleLines: () => allRows.slice(scrollOffset, scrollOffset + 4),
        scrollOffset,
        getScrollOffset: () => liveOffset,
      });
      snapshots.push({ selection: res.selection, visibleLines: res.visibleLines });
      return (
        <Box ref={vpRef} height={4} width={20} flexDirection="column">
          {allRows.slice(scrollOffset, scrollOffset + 4).map((r) => (
            <Text key={r}>{r}</Text>
          ))}
        </Box>
      );
    }

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Harness scrollOffset={0} />);
    });

    // Press at row 0 col 0 while committed scrollOffset === 0.
    await act(async () => {
      instance.stdin.write("\u001b[<0;1;1M");
    });

    // Simulate same-chunk wheel (advancing liveOffset to 3 before React commits scrollOffset=3) + drag to viewport row 1 col 5.
    snapshots.length = 0;
    await act(async () => {
      liveOffset = 3;
      instance.stdin.write("\u001b[<65;5;2M\u001b[<32;6;2M");
    });

    // The latest snapshot before scrollOffset=3 commits must pair its selection with visibleLines at offset 0
    // (Rows 00..03), so startRow must be 0 (Row 00), NOT clipped against offset 3.
    const latest = snapshots[snapshots.length - 1];
    expect(latest?.selection).not.toBeNull();
    expect(latest?.visibleLines[0]).toBe("Row 00");
    expect(latest?.selection?.startRow).toBe(0);
    expect(latest?.selection?.endRow).toBe(3);
  });

  it("avoids redundant drag re-renders while activeTurn streams unchanged visible selection lines", async () => {
    let selectionRenders = 0;
    const baseLines = ["Line A", "Line B", "Line C", "Line D"];

    function Harness({ cacheKey }: { cacheKey: number }) {
      const { stdin } = useStdin();
      const vpRef = React.useRef<DOMElement>(null);
      const res = useChatMouseSelection({
        enabled: true,
        stdin,
        viewportRef: vpRef,
        getVisibleLines: () => baseLines.map((text) => ({ text })),
        scrollOffset: 0,
        cacheKey,
      });
      selectionRenders += 1;
      return (
        <Box ref={vpRef} height={4} width={20} flexDirection="column">
          <Text>{res.selection ? `${res.selection.startRow}-${res.selection.endRow}` : "none"}</Text>
        </Box>
      );
    }

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Harness cacheKey={0} />);
    });

    // Start dragging across rows 0..1.
    await act(async () => {
      instance.stdin.write("\u001b[<0;1;1M\u001b[<32;6;2M");
    });

    const rendersBeforeStream = selectionRenders;
    // Simulate 5 streamed token updates (cacheKey changes each time, but visible lines 0..1 are unchanged).
    for (let i = 1; i <= 5; i += 1) {
      await act(async () => {
        instance.rerender(<Harness cacheKey={i} />);
      });
    }
    // Each rerender causes 1 render from the parent prop change, and ZERO extra setResult re-renders.
    expect(selectionRenders - rendersBeforeStream).toBe(5);
  });

  it("preserves text of unmounted virtualized entries when dragging and scrolling across a long transcript", async () => {
    const onCopy = vi.fn();
    const entries: TranscriptEntry[] = Array.from({ length: 24 }, (_, i) =>
      assistantEntry({
        id: `virt-sel-${i}`,
        role: "assistant",
        text: `Entry ${String(i).padStart(2, "0")} unique payload`,
        toolCalls: [],
      }),
    );
    const tick = () => new Promise((r) => setTimeout(r, 25));

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box height={8} width={60} flexDirection="column">
          <ChatStream
            entries={entries}
            activeTurn={null}
            hideTrailingChoices={false}
            mouseScrollActive={true}
            onCopySelection={onCopy}
          />
        </Box>,
      );
      await tick();
    });

    // Scroll all the way to the top so Entry 00 is visible.
    await act(async () => {
      for (let i = 0; i < 20; i += 1) {
        instance.stdin.write("\u001b[<64;10;3M");
      }
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("Entry 00 unique payload");

    // Press on Entry 00 (row 0, col 0), then rapidly wheel down far enough that Entry 00..10 unmount
    // and intermediate entries are skipped in a single jump.
    await act(async () => {
      instance.stdin.write("\u001b[<0;1;1M");
      await tick();
    });
    await act(async () => {
      // 12 wheel-down notches = 36 rows in one burst so intermediate entries never render in viewport.
      instance.stdin.write("\u001b[<65;10;3M".repeat(12));
      await tick();
    });
    // Release near the bottom of the viewport.
    await act(async () => {
      instance.stdin.write("\u001b[<0;30;7m");
      await tick();
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    expect(copied).toContain("Entry 00 unique payload");
    expect(copied).toContain("Entry 05 unique payload");
    expect(copied).toContain("Entry 10 unique payload");
    expect(copied).toContain("Entry 18 unique payload");
  });

  it("matches Ink word-wrap row count in estimateEntryRows for user and thought blocks", async () => {
    const wrappedUser: TranscriptEntry = {
      id: "u-wordwrap",
      role: "user",
      // Ink fills "abc defghijk" before hard-wrapping the long word; a
      // word-first wrapper would use three rows here.
      text: "abc defghijklmnopq rs",
      toolCalls: [],
      blocks: [],
    };
    const width = 20; // computeUserBubbleMaxWidth(20) = 16 -> innerWidth = 12
    const estimated = estimateEntryRows(wrappedUser, width, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box width={width} flexDirection="column">
          <ChatStream
            entries={[wrappedUser]}
            activeTurn={null}
            hideTrailingChoices={false}
            columns={width}
          />
        </Box>,
      );
    });
    const renderedLines = (instance.lastFrame() ?? "").trimEnd().split("\n");
    // The frame omits the trailing marginBottom(1) row.
    expect(estimated).toBe(renderedLines.length + 1);
  });

  it("keeps narrow table card spacer rows in sync between mounted and virtual text", async () => {
    const entry = assistantEntry({ text: "| A | B | C | D | E | F |\n|---|---|---|---|---|---|\n|a|b|c|d|e|f|\n|g|h|i|j|k|l|" });
    const width = 34;
    const rows = extractUnmountedVirtualRows(
      [entry],
      {
        viewportHeight: 8,
        headerRows: 0,
        width,
        chatDetail: "detailed",
        fileIcons: "unicode",
        holdLastEntry: false,
        cache: new WeakMap(),
      },
      { startIndex: 1, endIndex: 1, virtualized: true },
      0,
      100,
    );
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box width={width} flexDirection="column">
          <ChatStream entries={[entry]} activeTurn={null} hideTrailingChoices={false} columns={width} />
        </Box>,
      );
    });
    const copied = [...rows.values()].map((row) => row.text.trim());
    const shown = (instance.lastFrame() ?? "").trimEnd().split("\n").map((row) => row.trim());
    const expectedBoundary = ["▎ F: f", "", "▎ A: g"];
    for (const lines of [copied, shown]) {
      const lastRecord = lines.findIndex((line) => line.includes("F: f"));
      expect(lastRecord).toBeGreaterThanOrEqual(0);
      expect(lines.slice(lastRecord, lastRecord + expectedBoundary.length)).toEqual(expectedBoundary);
    }
  });

  it("copies the displayed table rows and linked labels when selection skips an unmounted entry", () => {
    const entry = assistantEntry({
      id: "unmounted-markdown",
      role: "assistant",
      text: "| Label | Value |\n| --- | --- |\n| Item | 42 |\n\n[Details](https://example.com)",
      toolCalls: [],
    });
    const rows = extractUnmountedVirtualRows(
      [entry],
      {
        viewportHeight: 8,
        headerRows: 0,
        width: 60,
        chatDetail: "detailed",
        fileIcons: "unicode",
        holdLastEntry: false,
        hyperlinksEnabled: true,
        cache: new WeakMap(),
      },
      { startIndex: 1, endIndex: 1, virtualized: true },
      0,
      9,
    );

    const copied = [...rows.values()].map(({ text }) => text).join("\n");
    expect(copied).toMatch(/│ Item\s+│ 42\s+│/);
    expect(copied).toContain("Details");
    expect(copied).not.toContain("https://example.com");
  });

  it("preserves blank lines in unmounted fenced code blocks", async () => {
    const entry = assistantEntry({ text: "```ts\nconst first = 1;\n\nconst second = 2;\n```" });
    const width = 60;
    const rows = extractUnmountedVirtualRows(
      [entry],
      {
        viewportHeight: 8,
        headerRows: 0,
        width,
        chatDetail: "detailed",
        fileIcons: "unicode",
        holdLastEntry: false,
        cache: new WeakMap(),
      },
      { startIndex: 1, endIndex: 1, virtualized: true },
      0,
      9,
    );

    const copied = extractSelectedText([...rows.values()], {
      startRow: 0,
      startCol: 0,
      endRow: rows.size - 1,
      endCol: width - 1,
    });
    expect(copied).toMatch(/const first = 1;\n\n +const second = 2;/);

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box width={width} flexDirection="column">
          <ChatStream entries={[entry]} activeTurn={null} hideTrailingChoices={false} columns={width} />
        </Box>,
      );
    });
    expect(rows.size).toBe((instance.lastFrame() ?? "").trimEnd().split("\n").length + 1);
  });
});

describe("message HH:MM timestamps", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("formatMessageTime formats zero-padded 24h local HH:MM and returns empty for non-finite values", () => {
    expect(formatMessageTime(new Date(2026, 0, 1, 9, 5).getTime())).toBe("09:05");
    expect(formatMessageTime(new Date(2026, 0, 1, 17, 42).getTime())).toBe("17:42");
    expect(formatMessageTime(Number.NaN)).toBe("");
    expect(formatMessageTime(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("renders HH:MM on user and completed assistant entries, omits on streaming/replayed/system, and adjusts estimateEntryRows", async () => {
    const tUser = new Date(2026, 0, 1, 9, 5).getTime();
    const tAsst = new Date(2026, 0, 1, 17, 42).getTime();
    const onCopy = vi.fn();

    const userWithTs: TranscriptEntry = {
      id: "ts-u",
      role: "user",
      text: "Hello timestamp",
      blocks: [{ kind: "text", text: "Hello timestamp" }],
      toolCalls: [],
      timestamp: tUser,
    };
    const asstWithTs: TranscriptEntry = {
      id: "ts-a",
      role: "assistant",
      text: "Done here",
      blocks: [{ kind: "text", text: "Done here" }],
      toolCalls: [],
      timestamp: tAsst,
    };
    const replayedNoTs: TranscriptEntry = {
      id: "ts-r",
      role: "assistant",
      text: "Replayed reply",
      blocks: [{ kind: "text", text: "Replayed reply" }],
      toolCalls: [],
    };
    const sysEntry: TranscriptEntry = {
      id: "ts-s",
      role: "system",
      text: "System notice",
      blocks: [],
      toolCalls: [],
      timestamp: tUser,
    };
    const activeTurn: TranscriptEntry = {
      id: "ts-live",
      role: "assistant",
      text: "Streaming now",
      blocks: [{ kind: "text", text: "Streaming now" }],
      toolCalls: [],
      timestamp: tAsst,
    };

    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { height: 24, width: 60 },
          React.createElement(ChatStream, {
            entries: [userWithTs, asstWithTs, replayedNoTs, sysEntry],
            activeTurn,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    const plain = (instance.lastFrame() ?? "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    const lines = plain.split("\n");
    const tsUserLine = lines.find((l) => l.includes("09:05")) ?? "";
    expect(tsUserLine.trim()).toBe("09:05");
    expect(tsUserLine.indexOf("09:05")).toBeGreaterThan(30); // right-aligned under bubble

    expect(plain).toContain("17:42");
    // 17:42 appears only once (completed assistant, not streaming activeTurn)
    expect(plain.match(/17:42/g)).toHaveLength(1);
    // 09:05 appears only once (user entry, not system entry)
    expect(plain.match(/09:05/g)).toHaveLength(1);

    // User bubble selection still excludes left margin when timestamp is present
    const bubbleTextRow = lines.findIndex((l) => l.includes("Hello timestamp"));
    await act(async () => {
      instance.stdin.write(`\u001b[<0;1;${bubbleTextRow + 1}M`);
      instance.stdin.write(`\u001b[<32;60;${bubbleTextRow + 1}M`);
      instance.stdin.write(`\u001b[<0;60;${bubbleTextRow + 1}m`);
      await tick();
    });
    expect(onCopy).toHaveBeenCalledWith("Hello timestamp");

    const baseOpts = {
      stripChoices: false,
      chatDetail: "detailed" as const,
      fileIcons: "unicode" as const,
    };
    expect(estimateEntryRows(userWithTs, 80, baseOpts)).toBe(
      estimateEntryRows({ ...userWithTs, timestamp: undefined }, 80, baseOpts) + 1,
    );
    expect(estimateEntryRows(asstWithTs, 80, baseOpts)).toBe(
      estimateEntryRows({ ...asstWithTs, timestamp: undefined }, 80, baseOpts) + 1,
    );
    expect(estimateEntryRows(sysEntry, 80, baseOpts)).toBe(
      estimateEntryRows({ ...sysEntry, timestamp: undefined }, 80, baseOpts),
    );
  });
});

describe("ChatStream viewport virtualization", () => {
  const makeAssistantEntry = (id: string, text: string): TranscriptEntry =>
    assistantEntry({ id, text });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  test("computeVirtualWindow mounts only visible entries + overscan in a 200-entry transcript", () => {
    const entries = Array.from({ length: 200 }, (_, i) =>
      makeAssistantEntry(`e${i}`, `Line ${i}\nDetail ${i}`),
    );
    const win = computeVirtualWindow(entries, {
      viewportHeight: 20,
      scrollTop: null,
      headerRows: 0,
      width: 80,
      chatDetail: "detailed",
      fileIcons: "unicode",
      holdLastEntry: false,
      cache: new WeakMap(),
    });
    expect(win.endIndex - win.startIndex).toBeLessThan(20);
    expect(win.endIndex).toBe(200);
    expect(win.topSpacerRows).toBeGreaterThan(0);
    expect(win.bottomSpacerRows).toBe(0);
    expect(win.virtualized).toBe(true);
  });

  test("bypasses virtualization for tiny chats (entries.length <= 12)", () => {
    const entries = Array.from({ length: 12 }, (_, i) =>
      makeAssistantEntry(`tiny-${i}`, `Entry ${i}\nSecond line ${i}`),
    );
    const win = computeVirtualWindow(entries, {
      viewportHeight: 6,
      scrollTop: null,
      headerRows: 0,
      width: 80,
      chatDetail: "detailed",
      fileIcons: "unicode",
      holdLastEntry: false,
      cache: new WeakMap(),
    });
    expect(win.virtualized).toBe(false);
    expect(win.startIndex).toBe(0);
    expect(win.endIndex).toBe(12);
    expect(win.topSpacerRows).toBe(0);
    expect(win.bottomSpacerRows).toBe(0);
  });

  test("estimateEntryRows accounts for wrapping, markdown/code, thought, tool pills, checklists, and cache invalidation", () => {
    const cache = new WeakMap<TranscriptEntry, Map<string, number>>();
    const richEntry: TranscriptEntry = {
      id: "rich-1",
      role: "assistant",
      text: "Here is code:\n```ts\nconst x = 1;\nconst y = 2;\n```",
      toolCalls: [
        {
          toolCallId: "tc-1",
          name: "run_command",
          title: "npm test",
          summary: "Run unit tests",
          status: "completed",
          kind: "execute",
          locations: ["/ws/src/app.ts"],
          rawInput: { CommandLine: "npm test -- --run" },
          rawOutput: { output: "line 1\nline 2\nline 3\nline 4" },
        },
      ],
      blocks: [
        { kind: "thought", text: "Reasoning line 1\nReasoning line 2" },
        { kind: "tool_call", toolCallId: "tc-1" },
        { kind: "text", text: "Here is code:\n```ts\nconst x = 1;\nconst y = 2;\n```" },
        {
          kind: "steps",
          steps: [
            { title: "Step 1", status: "done" },
            { title: "Step 2", status: "in_progress" },
          ],
        },
      ],
    };

    const detailedWide = estimateEntryRows(richEntry, 80, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
    });
    const focusedWide = estimateEntryRows(richEntry, 80, {
      chatDetail: "minimal",
      fileIcons: "unicode",
      stripChoices: false,
    });
    expect(detailedWide).toBeGreaterThan(focusedWide);

    const userEntry: TranscriptEntry = {
      id: "u-wrap",
      role: "user",
      text: "This is a deliberately long prompt that wraps across multiple lines inside narrow terminals",
      toolCalls: [],
      blocks: [],
    };
    const userWide = estimateEntryRows(userEntry, 100, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
    });
    const userNarrow = estimateEntryRows(userEntry, 30, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
    });
    expect(userNarrow).toBeGreaterThan(userWide);

    // computeVirtualWindow populates and invalidates cache across width/chatDetail/fileIcons
    const entries = Array.from({ length: 20 }, (_, i) => (i === 10 ? richEntry : makeAssistantEntry(`e-${i}`, `Row ${i}`)));
    const winDetailed = computeVirtualWindow(entries, {
      viewportHeight: 10,
      scrollTop: 0,
      headerRows: 0,
      width: 80,
      chatDetail: "detailed",
      fileIcons: "unicode",
      holdLastEntry: false,
      cache,
    });
    const winFocused = computeVirtualWindow(entries, {
      viewportHeight: 10,
      scrollTop: 0,
      headerRows: 0,
      width: 80,
      chatDetail: "minimal",
      fileIcons: "unicode",
      holdLastEntry: false,
      cache,
    });
    expect(winDetailed.totalEntryRows).toBeGreaterThan(winFocused.totalEntryRows);
    expect(cache.get(richEntry)?.size).toBeGreaterThanOrEqual(2);
  });

  test("Review Focus #4: resizing width or toggling chatDetail invalidates cached heights and keeps tail pinned", async () => {
    const entries: TranscriptEntry[] = Array.from({ length: 60 }, (_, i) => ({
      id: `rf-${i}`,
      role: "assistant",
      text: `Entry ${i}: This response contains enough words to wrap across narrow terminal columns cleanly`,
      toolCalls: [
        {
          toolCallId: `tc-${i}`,
          name: "run_command",
          title: `echo ${i}`,
          summary: `Command ${i}`,
          status: "completed",
          kind: "execute",
          locations: [`/ws/file-${i}.ts`],
          rawInput: { CommandLine: `echo ${i}` },
          rawOutput: { output: `out-a-${i}\nout-b-${i}` },
        },
      ],
      blocks: [
        { kind: "thought", text: `Thought ${i} reasoning` },
        { kind: "tool_call", toolCallId: `tc-${i}` },
        {
          kind: "text",
          text: `Entry ${i}: This response contains enough words to wrap across narrow terminal columns cleanly`,
        },
      ],
    }));

    const tick = () => new Promise((r) => setTimeout(r, 30));
    const renderAt = (opts: {
      width: number;
      chatDetail: "detailed" | "minimal";
      fileIcons?: "unicode" | "nerd" | "off";
      headerNode?: React.ReactNode;
      activeTurn?: TranscriptEntry | null;
    }) =>
      React.createElement(
        Box,
        { width: opts.width, height: 20, flexDirection: "column" },
        React.createElement(ChatStream, {
          entries,
          activeTurn: opts.activeTurn ?? null,
          hideTrailingChoices: false,
          chatDetail: opts.chatDetail,
          fileIcons: opts.fileIcons ?? "unicode",
          headerNode: opts.headerNode,
          workspaceRoot: "/ws",
        }),
      );

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(renderAt({ width: 100, chatDetail: "detailed" }));
      await tick();
    });

    const assertTailPinned = (expectedMarker: string, height = 20) => {
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain(expectedMarker);
      expect(frame).not.toMatch(/more lines/);
      const lines = frame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(height);
      const lastNonEmpty = lines.findLastIndex((l) => l.trim().length > 0);
      expect(lastNonEmpty).toBeGreaterThanOrEqual(height - 3);
      return frame;
    };

    assertTailPinned("Entry 59:");

    // Resize width from 100 to 40 (wrapped lines expand entry heights)
    await act(async () => {
      instance.rerender(renderAt({ width: 40, chatDetail: "detailed" }));
      await tick();
    });
    const narrowFrame = assertTailPinned("Entry 59:");
    expect(narrowFrame).toContain("columns cleanly");
    expect(narrowFrame).toContain("Thought 59 reasoning");

    // Toggle chatDetail to "focused" (collapses thoughts & tool details)
    await act(async () => {
      instance.rerender(renderAt({ width: 40, chatDetail: "minimal" }));
      await tick();
    });
    const focusedFrame = assertTailPinned("Entry 59:");
    expect(focusedFrame).not.toContain("Thought 59 reasoning");

    // Toggle fileIcons and headerNode (simulating stickyHeader toggle)
    await act(async () => {
      instance.rerender(
        renderAt({
          width: 40,
          chatDetail: "minimal",
          fileIcons: "off",
          headerNode: React.createElement(Header, {
            session: makeSession({ title: "Non-sticky Header" }),
            showMascot: false,
            mode: "compact",
          }),
        }),
      );
      await tick();
    });
    assertTailPinned("Entry 59:");

    // Streaming activeTurn growing across wrapped lines stays pinned at true bottom
    await act(async () => {
      instance.rerender(
        renderAt({
          width: 40,
          chatDetail: "minimal",
          activeTurn: makeAssistantEntry(
            "live-turn",
            "Streaming reply that grows across several wrapped lines in a narrow 40-column viewport ending with TAIL_END_MARKER",
          ),
        }),
      );
      await tick();
    });
    assertTailPinned("TAIL_END_MARKER");

    // Scrolling up in a 60-entry virtualized stream reveals earlier entries and returns to tail on PgDn
    await act(async () => {
      instance.rerender(renderAt({ width: 80, chatDetail: "minimal" }));
      await tick();
    });
    assertTailPinned("Entry 59:");

    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[5~");
        await tick();
      });
    }
    const scrolledUpFrame = instance.lastFrame() ?? "";
    expect(scrolledUpFrame).toMatch(/↓ \d+ more lines/);
    expect(scrolledUpFrame).not.toContain("Entry 59:");

    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[6~");
        await tick();
      });
    }
    assertTailPinned("Entry 59:");
  });

  it("wraps long assistant and system messages inside the viewport without clipping trailing characters", async () => {
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "wrap-1",
        role: "assistant",
        text: "8. Footer at ~30 / 60 / 80 / 120 columns, with sticky header on and off (effort moves to prompt border when off)",
        toolCalls: [],
      }),
      {
        id: "wrap-sys",
        role: "system",
        text: "This is a long system message that wraps cleanly inside a narrow viewport",
        toolCalls: [],
        blocks: [],
      },
    ];
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { flexDirection: "column", width: 89, height: 10 },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    const collapsed = (instance.lastFrame() ?? "").replace(/\s+/g, " ");
    expect(collapsed).toContain("(effort moves to prompt border when off)");
    expect(collapsed).toContain(
      "· This is a long system message that wraps cleanly inside a narrow viewport",
    );
  });

  it("aligns selection overlay with Ink-wrapped indented markdown and wide Unicode cells", async () => {
    // 1. Indented markdown bullet wrapped across two lines
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "indent-1",
        role: "assistant",
        text: "  - item one wrapped across two lines cleanly",
        toolCalls: [],
      }),
    ];
    const onCopy = vi.fn();
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 30, height: 6, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    const baseLines = (instance.lastFrame() ?? "")
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
      .split("\n");
    const firstBulletLine = baseLines[0] ?? "";
    const dashCol = firstBulletLine.indexOf("◦");
    expect(dashCol).toBeGreaterThanOrEqual(4); // "◆ " (2) + "  " (2) = col 4

    // Drag across the indented bullet on row 0 (1-based x = dashCol+1 .. dashCol+10)
    await act(async () => {
      instance.stdin.write(`\u001b[<0;${dashCol + 1};1M`);
      instance.stdin.write(`\u001b[<32;${dashCol + 10};1M`);
      await tick();
    });
    const dragFrame = (instance.lastFrame() ?? "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    const dragFirstLine = dragFrame.split("\n")[0] ?? "";
    // Must match the exact underlying text with no shifted/duplicated characters
    expect(dragFirstLine).toBe(firstBulletLine);

    await act(async () => {
      instance.stdin.write(`\u001b[<0;${dashCol + 10};1m`);
      await tick();
    });
    expect(onCopy).toHaveBeenCalledWith("◦ item one");

    // 2. Wide Unicode characters (2-cell CJK) align by terminal cell column, not UTF-16 offset
    const wideLines = ["a界b界c"];
    // Cells: a(0), 界(1-2), b(3), 界(4-5), c(6)
    const wideRange = normalizeSelection({ row: 0, col: 3 }, { row: 0, col: 6 });
    expect(extractSelectedText(wideLines, wideRange)).toBe("b界c");
    expect(getSelectionOverlaySlices(wideLines, wideRange)).toEqual([
      { row: 0, col: 3, text: "b界c" },
    ]);
  });

  it("keeps selection highlight strictly above the scroll-below indicator when rowsBelow > 0", async () => {
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "clip-1",
        role: "assistant",
        text: Array.from({ length: 16 }, (_, i) => `Line_${String(i + 1).padStart(2, "0")}_content`).join("\n"),
        toolCalls: [],
      }),
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 60, height: 8, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: vi.fn(),
          }),
        ),
      );
      await tick();
    });

    // Scroll up so the "↓ N more lines" bar occupies the bottom row (row 7, 1-based y=8)
    await act(async () => {
      instance.stdin.write("\u001b[<64;10;4M");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("more lines");

    // Drag from top row down past the bottom row (y=8)
    await act(async () => {
      instance.stdin.write("\u001b[<0;3;1M");
      instance.stdin.write("\u001b[<32;20;8M");
      await tick();
    });
    const rawLines = (instance.lastFrame() ?? "").split("\n");
    const lastLineRaw = rawLines[rawLines.length - 1] ?? "";
    const lastLinePlain = lastLineRaw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    expect(lastLinePlain).toContain("more lines");
    // The scroll indicator row must NEVER contain inverse video (\x1b[7m)
    expect(lastLineRaw).not.toContain("\u001b[7m");
  });

  it("anchors selection to original content rows on same-chunk wheel-up + release", async () => {
    const onCopy = vi.fn();
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "anchor-1",
        role: "assistant",
        text: Array.from({ length: 14 }, (_, i) => `Row_${String(i + 1).padStart(2, "0")}_TEXT`).join("\n"),
        toolCalls: [],
      }),
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 50, height: 6, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
            onCopySelection: onCopy,
          }),
        ),
      );
      await tick();
    });

    // At tail: Row_14_TEXT is near the bottom of the 6-row viewport.
    const tailPlain = (instance.lastFrame() ?? "").replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    const tailRows = tailPlain.split("\n");
    const row14Idx = tailRows.findIndex((l) => l.includes("Row_14_TEXT"));
    expect(row14Idx).toBeGreaterThanOrEqual(0);
    const yPress = row14Idx + 1;

    // Press on Row_14_TEXT, then in a SINGLE chunk wheel-up + release at top of viewport.
    await act(async () => {
      instance.stdin.write(`\u001b[<0;13;${yPress}M`);
      await tick();
    });
    await act(async () => {
      instance.stdin.write(`\u001b[<64;3;1M\u001b[<0;3;1m`);
      await tick();
    });

    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    // Must include original anchored Row_14_TEXT and earlier scrolled-in rows
    expect(copied).toContain("Row_14_TEXT");
    expect(copied.split("\n").length).toBeGreaterThan(2);
  });

  it("renders the scroll indicator on its own full-width row without transcript bleed-through", async () => {
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "scroll-bar-bleed",
        role: "assistant",
        text: Array.from(
          { length: 18 },
          (_, i) => `Line ${String(i + 1).padStart(2, "0")}: ${"BLEED_MARKER_".repeat(6)}`,
        ).join("\n"),
        toolCalls: [],
      }),
    ];
    const tick = () => new Promise((r) => setTimeout(r, 20));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 90, height: 8, flexDirection: "column" },
          React.createElement(ChatStream, {
            entries,
            activeTurn: null,
            hideTrailingChoices: false,
            mouseScrollActive: true,
          }),
        ),
      );
      await tick();
    });

    await act(async () => {
      instance.stdin.write("\u001b[<64;10;4M");
      await tick();
    });

    const plainLines = (instance.lastFrame() ?? "")
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
      .split("\n");
    const indicatorLine = plainLines.find((line) => line.includes("more lines"));
    expect(indicatorLine).toBeDefined();
    expect(indicatorLine).not.toContain("BLEED_MARKER");
  });
});

describe("syntax highlighting, inline markdown, and GFM tables", () => {
  it("tokenizes multi-language code blocks, threads block comments, and short-circuits on colorMode=none", () => {
    const tsLines = [
      "/* multi-line",
      "   comment */ const count = 42;",
      'function greet(name: string) { return "hi"; }',
    ];
    const colored = tokenizeCodeLines(tsLines, "ts", "truecolor");
    expect(colored[0]).toEqual([{ kind: "comment", text: "/* multi-line" }]);
    expect(colored[1]?.[0]).toEqual({ kind: "comment", text: "   comment */" });
    expect(colored[1]?.some((t) => t.kind === "keyword" && t.text === "const")).toBe(true);
    expect(colored[1]?.some((t) => t.kind === "number" && t.text === "42")).toBe(true);
    expect(colored[2]?.some((t) => t.kind === "function" && t.text === "greet")).toBe(true);
    expect(colored[2]?.some((t) => t.kind === "type" && t.text === "string")).toBe(true);
    expect(colored[2]?.some((t) => t.kind === "string" && t.text === '"hi"')).toBe(true);

    const diffLines = tokenizeCodeLines(
      ["--- a/x.ts", "+++ b/x.ts", "@@ -1,2 +1,2 @@", "-old", "+new"],
      "diff",
      "ansi16",
    );
    expect(diffLines[2]?.[0]?.kind).toBe("diffHunk");
    expect(diffLines[3]?.[0]?.kind).toBe("diffRemove");
    expect(diffLines[4]?.[0]?.kind).toBe("diffAdd");

    const plain = tokenizeCodeLines(tsLines, "ts", "none");
    expect(plain[1]).toEqual([{ kind: "plain", text: tsLines[1] }]);

    expect(langFromFilePath("src/ui/App.tsx")).toBe("tsx");
    expect(langFromFilePath("scripts/run.py")).toBe("py");
    expect(langFromFilePath("README.unknown")).toBe("");
  });

  it("parses headings h1-h6, italic, strike, blockquotes, and lists without italicizing snake_case", () => {
    expect(parseInlineSegments("use *italic* and _also_ and ~~gone~~ with foo_bar_baz")).toEqual([
      { text: "use " },
      { text: "italic", italic: true },
      { text: " and " },
      { text: "also", italic: true },
      { text: " and " },
      { text: "gone", strike: true },
      { text: " with foo_bar_baz" },
    ]);

    const linkOpts = { hyperlinksEnabled: false };
    expect(formatInlineLineText("#### Heading 4", linkOpts)).toBe("Heading 4");
    expect(formatInlineLineText("> quoted *prose*", linkOpts)).toBe("│ quoted prose");
    expect(formatInlineLineText("  - bullet item", linkOpts)).toBe("  ◦ bullet item");
    expect(formatInlineLineText("1. ordered item", linkOpts)).toBe("1. ordered item");
  });

  it("parses and lays out GFM tables as Unicode grids on wide terminals and stacked cards on narrow terminals", () => {
    const md = [
      "| Name | Score | Notes |",
      "| :--- | ---: | :---: |",
      "| `a | b` | 99 | A\\|B |",
      "| Beta | 85 | OK |",
    ].join("\n");

    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(1);
    const table = blocks[0]!;
    expect(table.kind).toBe("table");
    if (table.kind === "table") {
      expect(table.headers).toEqual(["Name", "Score", "Notes"]);
      expect(table.alignments).toEqual(["left", "right", "center"]);
      expect(table.rows[0]).toEqual(["`a | b`", "99", "A|B"]);

      const wide = layoutMarkdownTable(table.headers, table.alignments, table.rows, 60);
      expect(wide.mode).toBe("grid");
      expect(wide.totalRows).toBe(6);

      const narrow = layoutMarkdownTable(table.headers, table.alignments, table.rows, 18);
      expect(narrow.mode).toBe("cards");
      expect(narrow.totalRows).toBeGreaterThan(0);
    }

    // Mid-stream incomplete table (no separator row yet) stays plain text
    const partial = splitMarkdownBlocks("| ColA | ColB |\n| val1 | val2 |");
    expect(partial).toHaveLength(1);
    expect(partial[0]?.kind).toBe("text");
  });

  it("renders syntax-highlighted code, tables, and blockquotes and matches estimateEntryRows", () => {
    const md = [
      "#### Summary",
      "> Important note",
      "",
      "| File | Status |",
      "| --- | --- |",
      "| App.tsx | Ready |",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");

    const entry = assistantEntry({ id: "md-1", role: "assistant", text: md, toolCalls: [] });
    const wideInst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
        <FormattedMarkdown
          text={md}
          contentWidth={70}
          linkOptions={{
            hyperlinksEnabled: false,
            fileIcons: "unicode",
            chatDetail: "detailed",
          }}
        />
      </ThemeProvider>,
    );
    const wideFrame = wideInst.lastFrame() ?? "";
    expect(wideFrame).toContain("Summary");
    expect(wideFrame).toContain("│ Important note");
    expect(wideFrame).toContain("┌");
    expect(wideFrame).toContain("App.tsx");
    expect(wideFrame).toContain("const ok = true;");

    const narrowInst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <FormattedMarkdown
          text={"| A | B | C | D |\n| - | - | - | - |\n| 1 | 2 | 3 | 4 |"}
          contentWidth={20}
          linkOptions={{
            hyperlinksEnabled: false,
            fileIcons: "unicode",
            chatDetail: "detailed",
          }}
        />
      </ThemeProvider>,
    );
    expect(narrowInst.lastFrame() ?? "").toContain("▎ A: 1");

    const estimated = estimateEntryRows(entry, 72, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
    });
    expect(estimated).toBeGreaterThan(8);
  });
});

describe("Inline diffs in transcript", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders +N -M counts, syntax-colored context, intra-line emphasis, and collapses >8 lines", () => {
    const oldLines = Array.from({ length: 12 }, (_, i) => `const value_${i} = ${i};`).join("\n");
    const newLines = Array.from({ length: 12 }, (_, i) => `const value_${i} = ${i + 100};`).join("\n");

    const entry: TranscriptEntry = {
      id: "diff-1",
      role: "assistant",
      text: "Updated values.",
      blocks: [
        { kind: "tool_call", toolCallId: "tc-edit" },
        { kind: "text", text: "Updated values." },
      ],
      toolCalls: [
        {
          toolCallId: "tc-edit",
          name: "edit_file",
          title: "Edit values.ts",
          kind: "edit",
          status: "completed",
          locations: ["/repo/src/values.ts"],
          diffPaths: ["/repo/src/values.ts"],
          diffs: [
            {
              path: "/repo/src/values.ts",
              oldText: oldLines,
              newText: newLines,
            },
          ],
        },
      ],
    };

    const inst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
        <ChatStream
          entries={[entry]}
          activeTurn={null}
          hideTrailingChoices={false}
          workspaceRoot="/repo"
          chatDetail="detailed"
        />
      </ThemeProvider>,
    );
    const frame = inst.lastFrame() ?? "";
    expect(frame).toContain("+12");
    expect(frame).toContain("−12");
    expect(frame).toContain("- const value_0 = 0;");
    expect(frame).toContain("more diff lines (ctrl+o to expand)");

    const estimated = estimateEntryRows(entry, 80, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      workspaceRoot: "/repo",
    });
    // Header(1) + 8 diff lines + 1 omitted hint + gap(1) + text(1) + marginBottom(1) = 13
    expect(estimated).toBeGreaterThanOrEqual(12);
  });
});

describe("3-level focus view and Ctrl+O expansion", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("groups thoughts, reads/searches, and commands in balanced mode while keeping edits and failures visible", () => {
    const entry: TranscriptEntry = {
      id: "bal-1",
      role: "assistant",
      text: "Fixed the bug.",
      blocks: [
        { kind: "thought", text: "Analyzing code", startedAt: 1000, endedAt: 19_000 },
        { kind: "tool_call", toolCallId: "r1" },
        { kind: "tool_call", toolCallId: "r2" },
        { kind: "tool_call", toolCallId: "s1" },
        { kind: "tool_call", toolCallId: "e1" },
        { kind: "tool_call", toolCallId: "c1" },
        { kind: "tool_call", toolCallId: "c2" },
        { kind: "tool_call", toolCallId: "f1" },
        { kind: "text", text: "Fixed the bug." },
      ],
      toolCalls: [
        { toolCallId: "r1", name: "read_file", title: "Read Header.tsx", kind: "read", status: "completed", locations: ["/repo/src/Header.tsx"] },
        { toolCallId: "r2", name: "read_file", title: "Read Footer.tsx", kind: "read", status: "completed", locations: ["/repo/src/Footer.tsx"] },
        { toolCallId: "s1", name: "grep", title: "Search", kind: "search", status: "completed", locations: [] },
        {
          toolCallId: "e1",
          name: "edit_file",
          title: "Edit Header.tsx",
          kind: "edit",
          status: "completed",
          locations: ["/repo/src/Header.tsx"],
          diffPaths: ["/repo/src/Header.tsx"],
          diffs: [{ path: "/repo/src/Header.tsx", oldText: "const a = 1;", newText: "const a = 2;" }],
        },
        { toolCallId: "c1", name: "run_command", title: "Run build", kind: "execute", status: "completed", locations: [], rawInput: { CommandLine: "npm run build" } },
        { toolCallId: "c2", name: "run_command", title: "Run test", kind: "execute", status: "completed", locations: [], rawInput: { CommandLine: "npm test" } },
        { toolCallId: "f1", name: "run_command", title: "Lint failed", kind: "execute", status: "failed", exitCode: 1, locations: [] },
      ],
    };

    const balancedInst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <ChatStream
          entries={[entry]}
          activeTurn={null}
          hideTrailingChoices={false}
          workspaceRoot="/repo"
          chatDetail="balanced"
        />
      </ThemeProvider>,
    );
    const balFrame = balancedInst.lastFrame() ?? "";
    expect(balFrame).toContain("Thought for 18s");
    expect(balFrame).toContain("Explored 2 files, 1 search (Header.tsx, +1)");
    expect(balFrame).toContain("Edit Header.tsx");
    expect(balFrame).toContain("+1 −1");
    expect(balFrame).toContain("Ran 2 commands (+1 · npm test)");
    expect(balFrame).toContain("Lint failed");
    expect(balFrame).toContain("Fixed the bug.");

    // Ctrl+O expanded view reveals full thought text and individual tool calls
    const expandedInst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <ChatStream
          entries={[entry]}
          activeTurn={null}
          hideTrailingChoices={false}
          workspaceRoot="/repo"
          chatDetail="balanced"
          transcriptExpanded={true}
        />
      </ThemeProvider>,
    );
    const expFrame = expandedInst.lastFrame() ?? "";
    expect(expFrame).toContain("Analyzing code");
    expect(expFrame).toContain("Read Header.tsx");
    expect(expFrame).toContain("Read Footer.tsx");

    const balancedEst = estimateEntryRows(entry, 80, {
      chatDetail: "balanced",
      fileIcons: "unicode",
      stripChoices: false,
      workspaceRoot: "/repo",
      transcriptExpanded: false,
    });
    const expandedEst = estimateEntryRows(entry, 80, {
      chatDetail: "balanced",
      fileIcons: "unicode",
      stripChoices: false,
      workspaceRoot: "/repo",
      transcriptExpanded: true,
    });
    expect(expandedEst).toBeGreaterThan(balancedEst);
  });

  it("omits hidden transcript entries and hidden active turns from the rendered chat stream", () => {
    const visibleUser: TranscriptEntry = {
      id: "u1",
      role: "user",
      text: "Visible user prompt",
      toolCalls: [],
      blocks: [],
    };
    const hiddenKeepaliveUser: TranscriptEntry = {
      id: "u-ka",
      role: "user",
      text: "KEEPALIVE_DOT_SECRET",
      toolCalls: [],
      blocks: [],
      hidden: true,
    };
    const hiddenKeepaliveAssistant: TranscriptEntry = assistantEntry({
      id: "a-ka",
      text: "KEEPALIVE_REPLY_SECRET",
      hidden: true,
    });
    const visibleAssistant = assistantEntry({
      id: "a1",
      text: "Visible assistant answer",
    });
    const hiddenActiveTurn: TranscriptEntry = assistantEntry({
      id: "a-live-ka",
      text: "KEEPALIVE_STREAMING_SECRET",
      hidden: true,
    });

    const inst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <ChatStream
          entries={[
            visibleUser,
            hiddenKeepaliveUser,
            hiddenKeepaliveAssistant,
            visibleAssistant,
          ]}
          activeTurn={hiddenActiveTurn}
          hideTrailingChoices={false}
          workspaceRoot="/repo"
        />
      </ThemeProvider>,
    );
    const frame = inst.lastFrame() ?? "";
    expect(frame).toContain("Visible user prompt");
    expect(frame).toContain("Visible assistant answer");
    expect(frame).not.toContain("KEEPALIVE_DOT_SECRET");
    expect(frame).not.toContain("KEEPALIVE_REPLY_SECRET");
    expect(frame).not.toContain("KEEPALIVE_STREAMING_SECRET");
  });
});

function renderChat(props: Partial<React.ComponentProps<typeof ChatStream>>): string {
  return (
    render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <ChatStream entries={[]} activeTurn={null} hideTrailingChoices={false} {...props} />
      </ThemeProvider>,
    ).lastFrame() ?? ""
  );
}

describe("system lines", () => {
  it("renders an error system entry with a failure mark and a notice without the [system] tag", () => {
    const entries: TranscriptEntry[] = [
      { id: "n", role: "system", text: "Interrupted", toolCalls: [], blocks: [] },
      { id: "e", role: "system", text: "Turn failed: boom", tone: "error", toolCalls: [], blocks: [] },
    ];
    const frame = renderChat({ entries });
    expect(frame).toMatch(/^· Interrupted/m);
    expect(frame).toMatch(/^✗ Turn failed: boom/m);
    expect(frame).not.toContain("[system]");
  });

  it("estimates the height of wrapping system lines", () => {
    const longText = "Turn failed: the agent backend closed the stream before the turn finished";
    for (const tone of [undefined, "error"] as const) {
      const entry: TranscriptEntry = { id: "s", role: "system", text: longText, tone, toolCalls: [], blocks: [] };
      const inst = render(
        <Box width={40} flexDirection="column">
          <ThemeProvider modelId="gemini-4-neon" colorMode="none">
            <ChatStream entries={[entry]} activeTurn={null} hideTrailingChoices={false} columns={40} />
          </ThemeProvider>
        </Box>,
      );
      const rows = (inst.lastFrame() ?? "").trimEnd().split("\n").length;
      expect(estimateEntryRows(entry, 40, { chatDetail: "balanced", fileIcons: "unicode", stripChoices: false })).toBe(rows + 1);
      inst.unmount();
    }
  });
});

describe("tool call outcomes", () => {
  it("shows a command that exited non-zero as failed, not as a success", () => {
    const entries = [
      assistantEntry({
        id: "exit",
        text: "Build ran.",
        toolCalls: [
          {
            toolCallId: "tc-exit",
            name: "bash",
            title: "npm run build",
            kind: "execute",
            status: "completed",
            exitCode: 2,
            locations: [],
          },
        ],
      }),
    ];
    const row = renderChat({ entries }).split("\n").find((l) => l.includes("npm run build"))!;
    expect(row).toContain("exit 2");
    expect(row).not.toContain("✓");
  });
});

describe("tool calls settled after an interrupt", () => {
  it("shows a call that completed after its turn was interrupted as succeeded", () => {
    const entry = assistantEntry({
      toolCalls: [
        { toolCallId: "late", name: "bash", title: "npm run build", kind: "execute", status: "completed", interrupted: true, locations: [] },
      ],
    });
    const row = renderChat({ entries: [entry], chatDetail: "detailed" })
      .split("\n")
      .find((l) => l.includes("npm run build"))!;
    expect(row).toContain("✓");
    expect(row).not.toContain("interrupted");
  });
});

describe("minimal tool summary", () => {
  it("counts only settled calls and marks a turn with unfinished calls as interrupted", () => {
    const entries = [
      assistantEntry({
        id: "min",
        text: "Stopped.",
        toolCalls: [
          { toolCallId: "r", name: "view", title: "Read a.ts", kind: "read", status: "completed", locations: [] },
          { toolCallId: "e", name: "edit", title: "Edit a.ts", kind: "edit", status: "pending", interrupted: true, locations: [] },
        ],
      }),
    ];
    const frame = renderChat({ entries, chatDetail: "minimal" });
    expect(frame).toContain("Read 1 file");
    expect(frame).not.toMatch(/edited|✓/);
    expect(frame).toContain("⊘");
  });

  it("still summarizes a turn whose calls were all interrupted", () => {
    const entry = assistantEntry({
      id: "cut",
      text: "",
      toolCalls: [
        { toolCallId: "a", name: "bash", title: "npm run build", kind: "execute", status: "in_progress", interrupted: true, locations: [] },
      ],
    });
    const frame = renderChat({ entries: [entry], chatDetail: "minimal" });
    expect(frame).toMatch(/1 interrupted/);
    expect(estimateEntryRows(entry, 80, { chatDetail: "minimal", fileIcons: "unicode", stripChoices: false })).toBe(
      frame.trimEnd().split("\n").length + 1,
    );
  });
});

describe("collapsed command labels", () => {
  it("never cuts a long command label inside a surrogate pair", () => {
    const command = `${"a".repeat(30)}😀😀 and more`;
    const entry = assistantEntry({
      toolCalls: [
        { toolCallId: "x", name: "bash", title: "Run", kind: "execute", status: "completed", rawInput: { CommandLine: command }, locations: [] },
      ],
    });
    const frame = renderChat({ entries: [entry], chatDetail: "balanced" });
    expect(frame).toContain("Ran 1 command");
    expect(frame).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|\uFFFD/);
  });

  it("keeps a collapsed command on one row when its title spans lines", () => {
    const entry = assistantEntry({
      toolCalls: [
        { toolCallId: "x", name: "bash", title: "cat <<EOF\nhello\nEOF", kind: "execute", status: "completed", locations: [] },
      ],
    });
    const frame = renderChat({ entries: [entry], chatDetail: "balanced" });
    expect(frame.split("\n").filter((l) => l.includes("Ran 1 command"))).toHaveLength(1);
    expect(frame).not.toMatch(/^\s*(hello|EOF)/m);
  });
});

describe("tool row header", () => {
  const longPath = "/workspace/app/src/ui/very/deep/nested/directory/ComponentWithALongName.tsx";
  const toolsEntry = assistantEntry({
    id: "hdr",
    text: "Done.",
    toolCalls: [
      {
        toolCallId: "t-run",
        name: "bash",
        title: "npm test -- --reporter verbose",
        summary: "Run the whole test suite with the verbose reporter",
        kind: "execute",
        status: "completed",
        exitCode: 1,
        resultText: "2 tests failed\nsee the log above",
        rawInput: { CommandLine: "npm test -- --reporter verbose" },
        locations: [],
      },
      { toolCallId: "t-read", name: "view", title: "Read", kind: "read", status: "completed", locations: [longPath] },
      {
        toolCallId: "t-heredoc",
        name: "bash",
        title: "cat <<EOF\nhello\nEOF",
        kind: "execute",
        status: "completed",
        locations: [],
      },
      {
        toolCallId: "t-script",
        name: "bash",
        title: "sh",
        summary: "Write a config file",
        kind: "execute",
        status: "completed",
        rawInput: { CommandLine: "cat > cfg <<EOF\nkey=1\nEOF" },
        locations: [],
      },
      {
        toolCallId: "t-edit",
        name: "edit",
        title: "Edit ComponentWithALongName.tsx",
        summary: "Update the component",
        kind: "edit",
        status: "pending",
        locations: [longPath],
      },
    ],
  });

  async function renderAt(width: number, chatDetail: "minimal" | "balanced" | "detailed") {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box width={width} flexDirection="column">
          <ChatStream
            entries={[toolsEntry]}
            activeTurn={null}
            hideTrailingChoices={false}
            columns={width}
            chatDetail={chatDetail}
            workspaceRoot="/workspace/app"
          />
        </Box>,
      );
    });
    return (instance.lastFrame() ?? "").trimEnd().split("\n");
  }

  it("keeps each tool header on one row with its status words and no raw status badge", async () => {
    const lines = await renderAt(40, "detailed");
    expect(lines.every((l) => l.length <= 40)).toBe(true);
    const pending = lines.filter((l) => l.includes("Update") || l.includes("Edit"));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toContain("awaiting approval");
    expect(lines.find((l) => l.includes("Run the whole"))).toContain("exit 1");
    expect(lines.join("\n")).not.toMatch(/\[(completed|pending|failed|in_progress)\]/);
    expect(lines.filter((l) => l.includes("npm test"))).toHaveLength(1);
  });

  it("copies off-screen tool rows as they render", async () => {
    for (const chatDetail of ["minimal", "balanced", "detailed"] as const) {
      const rows = extractUnmountedVirtualRows(
        [toolsEntry],
        {
          viewportHeight: 40,
          headerRows: 0,
          width: 50,
          chatDetail,
          fileIcons: "unicode",
          workspaceRoot: "/workspace/app",
          holdLastEntry: false,
          cache: new WeakMap(),
        },
        { startIndex: 1, endIndex: 1, virtualized: true },
        0,
        100,
      );
      const copied = [...rows.values()].map((row) => row.text.trimEnd());
      const shown = await renderAt(50, chatDetail);
      expect({ chatDetail, rows: copied }).toEqual({ chatDetail, rows: [...shown.map((l) => l.trimEnd()), ""] });
      cleanup();
    }
  });

  it("estimates the rendered height of tool rows at every width and detail level", async () => {
    for (const width of [32, 50, 80]) {
      for (const chatDetail of ["minimal", "balanced", "detailed"] as const) {
        const estimated = estimateEntryRows(toolsEntry, width, {
          chatDetail,
          fileIcons: "unicode",
          stripChoices: false,
          workspaceRoot: "/workspace/app",
        });
        const lines = await renderAt(width, chatDetail);
        expect({ width, chatDetail, rows: estimated }).toEqual({
          width,
          chatDetail,
          rows: lines.length + 1,
        });
        cleanup();
      }
    }
  });
});

describe("thinking labels", () => {

  it("labels a finished thought with its duration in detailed mode", () => {
    const frame = renderChat({
      chatDetail: "detailed",
      entries: [
        assistantEntry({
          text: "Answer.",
          blocks: [
            { kind: "thought", text: "Pondering", startedAt: 1_000, endedAt: 13_000 },
            { kind: "text", text: "Answer." },
          ],
        }),
      ],
    });
    expect(frame).toContain("Thought for 12s");
    expect(frame).not.toContain("Thinking");
  });

  it("says Working while a tool runs in minimal mode and hides once text streams", () => {
    const running = { toolCallId: "t", name: "bash", title: "npm test", kind: "execute" as const, status: "in_progress" as const, locations: [] };
    const working = renderChat({
      chatDetail: "minimal",
      activeTurn: assistantEntry({ id: "live", toolCalls: [running] }),
    });
    expect(working).toContain("Working…");
    const awaiting = renderChat({
      chatDetail: "minimal",
      activeTurn: assistantEntry({ id: "live", toolCalls: [{ ...running, status: "pending" }] }),
    });
    expect(awaiting).toContain("awaiting approval");
    expect(awaiting).not.toContain("Working");
    const writing = renderChat({
      chatDetail: "minimal",
      activeTurn: assistantEntry({
        id: "live",
        toolCalls: [{ ...running, status: "completed" }],
        blocks: [
          { kind: "tool_call", toolCallId: "t" },
          { kind: "text", text: "Here is" },
        ],
      }),
    });
    expect(writing).toContain("Here is");
    expect(writing).not.toMatch(/Thinking|Working/);
  });
});

describe("failure reasons under tool rows", () => {
  const failedRead = {
    toolCallId: "f",
    name: "view_file",
    title: "Read file",
    kind: "read" as const,
    status: "failed" as const,
    resultText: "Error: file not found\nsecond line\nthird line\nfourth line",
    locations: [],
  };

  it.each(["minimal", "balanced", "detailed"] as const)(
    "shows the first lines of a failed call's result in %s mode",
    (chatDetail) => {
      const frame = renderChat({
        entries: [assistantEntry({ text: "Could not read it.", toolCalls: [failedRead] })],
        chatDetail,
      });
      expect(frame).toContain("Error: file not found");
      expect(frame).toContain("third line");
      expect(frame).not.toContain("fourth line");
    },
  );

  it("strips terminal controls from failed command output", () => {
    const failedRun = {
      toolCallId: "r",
      name: "bash",
      title: "npm test",
      kind: "execute" as const,
      status: "completed" as const,
      exitCode: 1,
      rawOutput: { output: "\u001b[31mFAIL\u001b[0m\u009b2J src/a.test.ts\n\u001b]8;;http://x\u0007link\u001b]8;;\u0007" },
      locations: [],
    };
    const frame = renderChat({
      entries: [assistantEntry({ text: "Tests failed.", toolCalls: [failedRun] })],
      chatDetail: "balanced",
    });
    expect(frame).toContain("FAIL");
    expect(frame).toContain("link");
    expect(frame).not.toMatch(/[\u001b\u009b]/);
  });
});

describe("finished checklists", () => {
  const entry = assistantEntry({
    text: "Done.",
    blocks: [
      {
        kind: "steps",
        steps: [
          { title: "Write the parser", status: "done" },
          { title: "Wire the CLI", status: "done" },
          { title: "Ship the docs", status: "failed" },
        ],
      },
      { kind: "text", text: "Done." },
    ],
  });
  const frameFor = (transcriptExpanded: boolean) =>
    renderChat({ entries: [entry], chatDetail: "detailed", transcriptExpanded });

  it("collapses to one summary line and expands with the transcript", () => {
    const collapsed = frameFor(false);
    expect(collapsed).toContain("Tasks 2/3 · 1 failed");
    expect(collapsed).not.toContain("Write the parser");
    expect(frameFor(true)).toContain("Write the parser");
  });

  it("estimates the collapsed checklist as one row", () => {
    const options = { chatDetail: "detailed" as const, fileIcons: "unicode" as const, stripChoices: false };
    const lines = frameFor(false).trimEnd().split("\n");
    expect(estimateEntryRows(entry, 100, options)).toBe(lines.length + 1);
  });
});

describe("transcript viewport and markdown", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  const userEntry = (id: string, text: string): TranscriptEntry => ({
    id,
    role: "user",
    text,
    toolCalls: [],
    blocks: [],
  });

  it("follows the tail again when a new prompt is submitted while scrolled up", async () => {
    const history = Array.from({ length: 20 }, (_, i) => userEntry(`m${i}`, `message ${i}`));
    const view = (entries: TranscriptEntry[], activeTurn: TranscriptEntry | null) =>
      React.createElement(
        Box,
        { height: 8, flexDirection: "column" },
        React.createElement(ChatStream, { entries, activeTurn, hideTrailingChoices: false }),
      );
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(view(history, null));
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[5~");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toMatch(/↓ \d+ more lines/);

    const reply = assistantEntry({ id: "a1", text: "streamed reply", toolCalls: [] });
    await act(async () => {
      instance.rerender(view([...history, userEntry("new", "NEW PROMPT")], reply));
      await tick();
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("NEW PROMPT");
    expect(frame).toContain("streamed reply");
    expect(frame).not.toMatch(/more lines/);
  });

  const renderEntryFrame = async (entry: TranscriptEntry, width: number): Promise<string[]> => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box width={width} flexDirection="column">
          <ChatStream entries={[entry]} activeTurn={null} hideTrailingChoices={false} columns={width} />
        </Box>,
      );
    });
    return (instance.lastFrame() ?? "").trimEnd().split("\n");
  };
  const detailedOptions = { chatDetail: "detailed", fileIcons: "unicode", stripChoices: false } as const;
  // The frame is trimmed, so the blank row that separates entries is not in it.
  const ENTRY_GAP_ROWS = 1;
  const expectEstimateMatchesFrame = (entry: TranscriptEntry, width: number, frameRows: readonly string[]) =>
    expect(estimateEntryRows(entry, width, detailedOptions)).toBe(frameRows.length + ENTRY_GAP_ROWS);

  it("keeps one blank row between paragraphs, lists and code blocks, and the estimate agrees", async () => {
    const text = [
      "",
      "Para one line.",
      "",
      "",
      "Para two line.",
      "- item",
      "```ts",
      "const a = 1;",
      "```",
      "end",
      "",
    ].join("\n");
    const entry = assistantEntry({ id: "spacing", text, toolCalls: [] });
    const lines = await renderEntryFrame(entry, 40);
    const rowOf = (needle: string) => lines.findIndex((line) => line.includes(needle));
    expect(rowOf("Para two line.") - rowOf("Para one line.")).toBe(2);
    expect(lines[rowOf("Para one line.") + 1]!.trim()).toBe("");
    expect(rowOf("item") - rowOf("Para two line.")).toBe(1);
    expect(lines[rowOf("item") + 1]!.trim()).toBe("");
    expect(rowOf("end") - rowOf("const a = 1;")).toBe(2);
    expect(rowOf("Para one line.")).toBe(0);
    expectEstimateMatchesFrame(entry, 40, lines);
  });

  it("keeps drag-copied text over unmounted rows identical to the mounted text with blank rows", async () => {
    const entry = assistantEntry({
      id: "copy",
      text: "alpha\n\n\nbeta\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nafter",
      toolCalls: [],
    });
    const width = 40;
    const rows = extractUnmountedVirtualRows(
      [entry],
      {
        viewportHeight: 4,
        headerRows: 0,
        width,
        chatDetail: "detailed",
        fileIcons: "unicode",
        holdLastEntry: false,
        cache: new WeakMap(),
      },
      { startIndex: 1, endIndex: 1, virtualized: true },
      0,
      100,
    );
    const copied = [...rows.values()].map((row) => row.text.trim());
    const shown = (await renderEntryFrame(entry, width)).map((row) => row.trim());
    expect(copied.slice(0, shown.length)).toEqual(shown);
    expectEstimateMatchesFrame(entry, width, shown);
  });

  const renderSqueezed = async (
    chatRows: number,
    mouseInput = "",
    onCopySelection?: (text: string) => void,
  ): Promise<string[]> => {
    const entries = [userEntry("u", "please refactor the thing")];
    const activeTurn = assistantEntry({ id: "a", thought: "The user wants a refactor", text: "", toolCalls: [] });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box flexDirection="column" width={60} height={chatRows + 1}>
          <Box flexDirection="column" height={chatRows}>
            <ChatStream
              entries={entries}
              activeTurn={activeTurn}
              hideTrailingChoices={false}
              columns={60}
              onCopySelection={onCopySelection}
            />
          </Box>
          <Text>FOOTER</Text>
        </Box>,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    if (mouseInput) {
      await act(async () => {
        instance.stdin.write(mouseInput);
        await tick();
      });
    }
    return (instance.lastFrame() ?? "").split("\n");
  };

  it("renders nothing in a chat viewport under three rows", async () => {
    for (const chatRows of [1, 2]) {
      const lines = await renderSqueezed(chatRows);
      expect(lines.slice(0, chatRows).every((line) => line.trim() === "")).toBe(true);
      expect(lines[chatRows]).toBe("FOOTER");
    }
    expect((await renderSqueezed(3)).join("\n")).toContain("Thinking");
  });

  it("neither shows nor copies masked rows under a drag selection", async () => {
    const lines = await renderSqueezed(2, "\u001b[<0;1;1M\u001b[<32;60;2M");
    expect(lines.slice(0, 2).every((line) => line.trim() === "")).toBe(true);
    const onCopy = vi.fn();
    await renderSqueezed(2, "\u001b[<0;1;1M\u001b[<32;60;2M\u001b[<0;60;2m", onCopy);
    expect(onCopy.mock.calls.flat().join("").trim()).toBe("");
  });

  it("never shows the bottom border of a prompt bubble without its text", async () => {
    for (const chatRows of [3, 4, 5, 6, 7]) {
      const lines = await renderSqueezed(chatRows);
      lines.forEach((line, row) => {
        if (line.includes("╰")) expect(lines[row - 1] ?? "").toContain("please refactor");
      });
      expect(lines.join("\n")).toContain("Thinking");
    }
  });

  it("pages by the viewport height minus two rows of overlap", async () => {
    const entries = Array.from({ length: 30 }, (_, i) => userEntry(`p${i}`, `message ${i}`));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box height={10} flexDirection="column">
          <ChatStream entries={entries} activeTurn={null} hideTrailingChoices={false} />
        </Box>,
      );
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[5~");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("↓ 8 more lines");
    await act(async () => {
      instance.stdin.write("\u001b[5~");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("↓ 16 more lines");
  });

  it("jumps to the top with Ctrl+Home and back to the followed tail with Ctrl+End", async () => {
    const entries = Array.from({ length: 30 }, (_, i) => userEntry(`j${i}`, `message ${i}`));
    const view = (activeTurn: TranscriptEntry | null) => (
      <Box height={10} flexDirection="column">
        <ChatStream entries={entries} activeTurn={activeTurn} hideTrailingChoices={false} />
      </Box>
    );
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(view(null));
      await tick();
    });
    await act(async () => {
      instance.stdin.write("\u001b[1;5H");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("message 0");

    await act(async () => {
      instance.rerender(view(assistantEntry({ id: "r", text: "first chunk", toolCalls: [] })));
      await tick();
    });
    expect(instance.lastFrame() ?? "").toMatch(/↓ \d+ more lines · new output/);

    await act(async () => {
      instance.stdin.write("\u001b[1;5F");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("first chunk");
    await act(async () => {
      instance.rerender(view(assistantEntry({ id: "r", text: "first chunk\nsecond chunk", toolCalls: [] })));
      await tick();
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("second chunk");
    expect(frame).not.toMatch(/more lines/);
  });

  it("parses CommonMark fences: tildes, longer runs and unclosed streaming fences", async () => {
    expect(splitMarkdownBlocks("~~~python\nx = 1\n~~~")).toEqual([
      { kind: "code", lang: "python", lines: ["x = 1"] },
    ]);
    const nested = "````md\n```js\ninner\n```\n````\nafter";
    expect(splitMarkdownBlocks(nested)).toEqual([
      { kind: "code", lang: "md", lines: ["```js", "inner", "```"] },
      { kind: "text", lines: ["", "after"] },
    ]);
    expect(splitMarkdownBlocks("```ts\nconst a = 1;\n~~~\n``")).toEqual([
      { kind: "code", lang: "ts", lines: ["const a = 1;", "~~~", "``"] },
    ]);

    const targets = extractCopyTargets([assistantEntry({ id: "n", text: `${nested}\n~~~\ntilde\n~~~`, toolCalls: [] })]);
    expect(targets.filter((target) => target.kind === "code").map((target) => target.text)).toEqual([
      "```js\ninner\n```",
      "tilde",
    ]);
  });

  it("parses nested inline spans, escapes, __bold__ and matching backtick runs", () => {
    expect(parseInlineSegments("**use `x`** now")).toEqual([
      { text: "use ", bold: true },
      { text: "x", bold: true, code: true },
      { text: " now" },
    ]);
    expect(parseInlineSegments("\\*a\\* and \\_b\\_")).toEqual([{ text: "*a* and _b_" }]);
    expect(parseInlineSegments("__very strong__ and *it **both** here*")).toEqual([
      { text: "very strong", bold: true },
      { text: " and " },
      { text: "it ", italic: true },
      { text: "both", italic: true, bold: true },
      { text: " here", italic: true },
    ]);
    expect(parseInlineSegments("``a `tick` b`` and `unclosed")).toEqual([
      { text: "a `tick` b", code: true },
      { text: " and `unclosed" },
    ]);
    expect(parseInlineSegments("see [`cfg` file](https://x.test) for a_b_c")).toEqual([
      { text: "see " },
      { text: "cfg file", url: "https://x.test" },
      { text: " for a_b_c" },
    ]);
    expect(parseInlineSegments("    indented  `a  b`")).toEqual([{ text: "    indented " }, { text: "a  b", code: true }]);
    const linkOpts = { hyperlinksEnabled: false };
    expect(formatInlineLineText("- **use `x`**", linkOpts)).toBe("• use x");
    expect(formatInlineLineText("2 * 3 * 4 and 5*6", linkOpts)).toBe("2 * 3 * 4 and 5*6");
  });

  it("draws block quotes with a light rail distinct from code blocks", async () => {
    const lines = await renderEntryFrame(
      assistantEntry({ id: "q", text: "> quoted line\n\n```\ncode line\n```", toolCalls: [] }),
      40,
    );
    expect(lines.find((line) => line.includes("quoted line"))).toContain("│ quoted line");
    expect(lines.find((line) => line.includes("code line"))).not.toContain("│");
  });

  it("turns only a finished underline under a one-line paragraph into a setext heading", () => {
    for (const text of ["Steps:\n-", "Steps:\n--", "Steps:\n---", "Steps:\n--\nmore", "one\ntwo\n===\nmore"]) {
      const [block] = splitMarkdownBlocks(text);
      expect(block?.kind === "text" && block.lines.some((line) => line.startsWith("#"))).toBe(false);
    }
  });

  it("renders rules, task lists, nested bullets and spaced headings, and the estimate agrees", async () => {
    expect(splitMarkdownBlocks("Intro\n## Title\nbody\n\nSetext\n---\n\nafter\n\n---\n\nend")).toEqual([
      { kind: "text", lines: ["Intro", "", "## Title", "body", "", "## Setext", "", "after", "", "---", "", "end"] },
    ]);
    const entry = assistantEntry({
      id: "blocks",
      text: "- [ ] todo\n- [x] done\n+ plus\n  - nested\n\n---\n\n### Third",
      toolCalls: [],
    });
    const lines = await renderEntryFrame(entry, 40);
    const frame = lines.join("\n");
    expect(frame).toContain("☐ todo");
    expect(frame).toContain("☑ done");
    expect(frame).toContain("• plus");
    expect(frame).toContain("◦ nested");
    expect(frame).not.toContain("---");
    expect(frame).toMatch(/─{20}/);
    expectEstimateMatchesFrame(entry, 40, lines);
  });

  it("estimates an empty heading as the one row it renders", async () => {
    const entry = assistantEntry({ id: "empty-heading", text: "#\n\n## \ntext", toolCalls: [] });
    for (const width of [24, 40]) {
      expectEstimateMatchesFrame(entry, width, await renderEntryFrame(entry, width));
    }
  });

  it("starts wrapped prose rows without a stray leading space", async () => {
    const entry = assistantEntry({ id: "wrap", text: "aaaa bbbbbb  cccc dddd", toolCalls: [] });
    const lines = await renderEntryFrame(entry, 14);
    expect(lines.slice(0, 2).map((line) => line.trimEnd())).toEqual(["◆ aaaa bbbbbb", "  cccc dddd"]);
    expectEstimateMatchesFrame(entry, 14, lines);
  });

  it("stacks a table as cards rather than splitting words inside a column", async () => {
    const text = "| Status | Description |\n|---|---|\n| ✅ done | emoji rendering works |";
    expect(layoutMarkdownTable(["Status", "Description"], ["left", "left"], [["✅ done", "emoji rendering works"]], 24).mode).toBe("cards");
    expect(layoutMarkdownTable(["Status", "Description"], ["left", "left"], [["✅ done", "emoji rendering works"]], 40).mode).toBe("grid");
    const longUrl = `https://x.test/${"a".repeat(70)}`;
    expect(layoutMarkdownTable(["Name", "Link"], ["left", "left"], [["docs", longUrl]], 40).mode).toBe("grid");
    const entry = assistantEntry({ id: "cards", text, toolCalls: [] });
    const lines = await renderEntryFrame(entry, 24);
    expect(lines.join("\n")).toContain("Status: ✅ done");
    expectEstimateMatchesFrame(entry, 24, lines);
  });

  it("joins soft-wrapped rows when drag-copying but keeps real line breaks", async () => {
    const onCopy = vi.fn();
    const entry = assistantEntry({
      id: "soft",
      text: "first sentence wraps across rows here\n```\nconst value = compute(alpha,    betaGammaDeltaEpsilon);\n```",
      toolCalls: [],
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Box width={24} height={14} flexDirection="column">
          <ChatStream entries={[entry]} activeTurn={null} hideTrailingChoices={false} onCopySelection={onCopy} />
        </Box>,
      );
      await tick();
    });
    const rows = (instance.lastFrame() ?? "").split("\n").length;
    await act(async () => {
      instance.stdin.write("\u001b[<0;1;1M");
      instance.stdin.write(`\u001b[<32;24;${rows}M`);
      instance.stdin.write(`\u001b[<0;24;${rows}m`);
      await tick();
    });
    expect(onCopy).toHaveBeenCalledWith(
      "◆ first sentence wraps across rows here\n\n    const value = compute(alpha,    betaGammaDeltaEpsilon);",
    );
  });

  it("leaves delimiters literal when they cannot open or close a span", () => {
    expect(parseInlineSegments("price is 5*3 and *em*")).toEqual([
      { text: "price is 5*3 and " },
      { text: "em", italic: true },
    ]);
    expect(parseInlineSegments("[](x) and [a](b)")).toEqual([
      { text: "[](x) and " },
      { text: "a", url: "b" },
    ]);
    expect(parseInlineSegments("***both*** done")).toEqual([
      { text: "both", bold: true, italic: true },
      { text: " done" },
    ]);
    for (const line of ["the __init__ method", 'if __name__ == "__main__":', "path.join(__dirname, x)"]) {
      expect(parseInlineSegments(line)).toEqual([{ text: line }]);
    }
  });

  it("parses long lines of unmatched delimiters in linear time", () => {
    const n = 100_000;
    for (const unit of ["*a ", "_a ", "~~a ", "[a ", "**a ", "*a *b "]) {
      const line = unit.repeat(n / unit.length);
      const text = parseInlineSegments(line).map((seg) => seg.text).join("");
      expect(text.length).toBeGreaterThan(0);
    }
  });

  it("links bare URLs and keeps balanced parentheses in link targets", () => {
    expect(parseInlineSegments("see https://x.test/a_(b). ok")).toEqual([
      { text: "see " },
      { text: "https://x.test/a_(b)", url: "https://x.test/a_(b)" },
      { text: ". ok" },
    ]);
    expect(parseInlineSegments("[wiki](https://w.test/Foo_(bar)), done")).toEqual([
      { text: "wiki", url: "https://w.test/Foo_(bar)" },
      { text: ", done" },
    ]);
    expect(formatInlineLineText("go https://x.test now", { hyperlinksEnabled: false })).toBe("go https://x.test now");
  });

  it.each([
    ["the width", { width: 50 }],
    ["the detail level", { chatDetail: "detailed" as const }],
    ["Ctrl+O expansion", { transcriptExpanded: true }],
  ])("keeps the entry at the top of a scrolled-up view in place when %s changes", async (_, change) => {
    const entries = Array.from({ length: 8 }, (_, i) => [
      userEntry(`u${i}`, `marker ${i}`),
      assistantEntry({ id: `a${i}`, text: "word ".repeat(30).trim(), toolCalls: [] }),
    ]).flat();
    const view = ({
      width = 80,
      chatDetail = "balanced",
      transcriptExpanded = false,
    }: { width?: number; chatDetail?: ChatDetail; transcriptExpanded?: boolean }) => (
      <Box width={width} height={10} flexDirection="column">
        <ChatStream
          entries={entries}
          activeTurn={null}
          hideTrailingChoices={false}
          columns={width}
          chatDetail={chatDetail}
          transcriptExpanded={transcriptExpanded}
        />
      </Box>
    );
    const topRow = () => (instance.lastFrame() ?? "").split("\n")[0];
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(view({}));
      await tick();
    });
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[5~");
        await tick();
      });
    }
    expect(topRow()).toContain("marker 3");
    await act(async () => {
      instance.rerender(view(change));
      await tick();
    });
    expect(topRow()).toContain("marker 3");
    expect(instance.lastFrame() ?? "").not.toContain("new output");
  });

  it("stays scrolled up when the terminal is widened and then narrowed back", async () => {
    const entries = Array.from({ length: 8 }, (_, i) => [
      userEntry(`u${i}`, `marker ${i}`),
      assistantEntry({ id: `a${i}`, text: "word ".repeat(30).trim(), toolCalls: [] }),
    ]).flat();
    const view = (width: number) => (
      <Box width={width} height={10} flexDirection="column">
        <ChatStream entries={entries} activeTurn={null} hideTrailingChoices={false} columns={width} />
      </Box>
    );
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(view(40));
      await tick();
    });
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[5~");
        await tick();
      });
    }
    expect(instance.lastFrame() ?? "").toContain("more lines");
    for (const width of [120, 40]) {
      await act(async () => {
        instance.rerender(view(width));
        await tick();
      });
    }
    expect(instance.lastFrame() ?? "").toContain("more lines");
  });
});

describe("code block language header", () => {
  const codeEntry = (lang: string): TranscriptEntry =>
    assistantEntry({
      id: `code-${lang.length}`,
      text: `Before\n\n\`\`\`${lang}\nconst a = 1;\nconst b = 2;\n\`\`\`\n\nAfter`,
      toolCalls: [],
    });
  const renderRows = (entry: TranscriptEntry, width: number) => {
    const inst = render(
      <Box width={width} flexDirection="column">
        <ThemeProvider modelId="gemini-4-neon" colorMode="none">
          <ChatStream entries={[entry]} activeTurn={null} hideTrailingChoices={false} columns={width} />
        </ThemeProvider>
      </Box>,
    );
    const lines = (inst.lastFrame() ?? "").trimEnd().split("\n");
    inst.unmount();
    return lines;
  };

  it("shows the fence language on one header row and estimates the rendered height", () => {
    const longLang = "typescript-react extra info words that run past the width";
    for (const width of [24, 40, 80]) {
      const plain = renderRows(codeEntry(""), width);
      const short = renderRows(codeEntry("ts"), width);
      const long = renderRows(codeEntry(longLang), width);
      expect(short.length).toBe(plain.length + 1);
      expect(long.length).toBe(plain.length + 1);
      const header = short[short.findIndex((l) => l.includes("const a")) - 1]!;
      expect(header).toMatch(/\bts\b/);
      for (const [lang, lines] of [["", plain], ["ts", short], [longLang, long]] as const) {
        const estimated = estimateEntryRows(codeEntry(lang), width, {
          chatDetail: "balanced",
          fileIcons: "unicode",
          stripChoices: false,
        });
        expect({ width, lang, rows: estimated }).toEqual({ width, lang, rows: lines.length + 1 });
      }
    }
  });

  it("keeps escape sequences from the fence language and body out of the copy picker labels", () => {
    const text = "```ts\u001b[31m\u0007\nconst a = 1;\u001b]0;title\u0007\n```";
    const targets = extractCopyTargets([assistantEntry({ id: "esc", text, toolCalls: [] })]);
    const code = targets.find((t) => t.kind === "code")!;
    expect(code.label).toBe("Code block #1 (ts)");
    for (const target of targets) {
      expect(target.label + target.preview).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });
});

describe("tab-indented text layout", () => {
  it("estimates tab-indented code at Ink's expanded width", async () => {
    const text =
      "```go\nfunc main() {\n\tfor {\n\t\tif err := doSomething(ctx, longArgumentName, other); err != nil {\n\t\t\treturn\n\t\t}\n\t}\n}\n```";
    const entry = assistantEntry({ text });
    const est = estimateEntryRows(entry, 80, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      hyperlinksEnabled: false,
    });
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <Box width={80} flexDirection="column">
          <ChatStream
            entries={[entry]}
            activeTurn={null}
            hideTrailingChoices={false}
            columns={80}
            chatDetail="detailed"
            hyperlinksEnabled={false}
          />
        </Box>,
      );
    });
    expect(est).toBe((inst.lastFrame() ?? "").trimEnd().split("\n").length + 1);
  });

  it("reads tab-indented rows back as drawn, without blank rows", async () => {
    let node: DOMElement | null = null;
    function Probe() {
      const ref = React.useRef<DOMElement>(null);
      React.useLayoutEffect(() => {
        node = ref.current;
      });
      return (
        <Box ref={ref} width={30} flexDirection="column" overflow="hidden">
          <Text>{"\t\t\tif err != nil { return }\n\t\t\tstep(ctx)"}</Text>
        </Box>
      );
    }
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<Probe />);
    });
    const frame = (inst.lastFrame() ?? "").split("\n").map((l) => l.trimEnd());
    const lines = extractVisibleLinesFromViewport(node).map((l) => l.trimEnd());
    expect(frame.length).toBeGreaterThan(2);
    expect(lines.slice(0, frame.length)).toEqual(frame);
  });
});

describe("code block language header width", () => {
  it("keeps the header whole when it fits and truncates it to the width otherwise", async () => {
    const { formatCodeLangHeader } = await import("../../src/ui/chat-markdown.js");
    expect(formatCodeLangHeader("ts", 8)).toBe("── ts ──");
    expect(formatCodeLangHeader("ts", 7)).toHaveLength(7);
    expect(formatCodeLangHeader("ts", 7).endsWith("…")).toBe(true);
    expect(formatCodeLangHeader("日本", 10)).toBe("── 日本 ──");
    expect(formatCodeLangHeader("日本", 9).endsWith("…")).toBe(true);
  });
});
