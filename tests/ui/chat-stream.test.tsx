import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
import React, { act } from "react";
import fc from "fast-check";
import stringWidth from "string-width";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { SessionState, ToolCallRecord, TranscriptEntry } from "../../src/types/acp.js";
import { assistantEntry } from "../helpers/entries.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { flushMicrotasks, renderTty, waitForFrame } from "../helpers/ui.js";
import { cellWidth as cellWidthOf } from "../../src/ui/text-layout.js";
import { cleanup, render } from "ink-testing-library";
import chalk from "chalk";
import { Box, renderToString, Text, useStdin, type DOMElement } from "ink";
import { toolCallHeader } from "../../src/ui/ToolCallRow.js";
import {
  listViewableCalls,
  buildToolCallDocument,
  clampTop,
  pageRows,
  WrappedDocument,
} from "../../src/ui/tool-call-view.js";
import { findTranscriptMatches, SearchCache } from "../../src/ui/transcript-search.js";
import { App } from "../../src/ui/App.js";
import { createLocalConfigStore } from "../../src/store/local-config.js";
import { Header } from "../../src/ui/Header.js";
import {
  ChatStream,
  type ChatStreamHandle,
  classifyToolCallCategory,
  computeUserBubbleMaxWidth,
  formatToolActivitySummary,
  stripTrailingNumberedChoices,
} from "../../src/ui/ChatStream.js";
import { FormattedMarkdown, formatMessageTime } from "../../src/ui/ChatEntryView.js";
import {
  formatInlineLineText,
  parseInlineSegments,
  splitMarkdownBlocks,
  updateIncrementalMarkdown,
  type IncrementalMarkdownState,
  type MarkdownBlock,
} from "../../src/ui/chat-markdown.js";
import { cleanTranscriptText } from "../../src/util/terminal-text.js";
import { markdownDocArb, PROPERTY_RUNS, PROPERTY_SEED } from "../helpers/terminal-text-arb.js";
import { ToolCallPill } from "../../src/ui/ToolCallRow.js";
import { tableCellSegments } from "../../src/ui/chat-markdown-parse.js";
import { layoutMarkdownTable, tableLineText } from "../../src/ui/markdown-table.js";
import { langFromFilePath, tokenizeCodeLines } from "../../src/ui/syntax-highlight.js";
import {
  computeVirtualWindow,
  createMarkdownEstimateCache,
  estimateEntryRows,
  extractUnmountedVirtualRows,
  iterateTranscriptPlainLines,
} from "../../src/ui/chat-virtual.js";
import {
  clipContentSelectionToViewport,
  extractSelectedText,
  getSelectionOverlaySlices,
  normalizeSelection,
  type ViewportLine,
} from "../../src/ui/chat-selection-model.js";
import { extractVisibleLinesFromViewport } from "../../src/ui/chat-selection-paint.js";
import { useChatMouseSelection } from "../../src/ui/use-chat-mouse-selection.js";
import { ThinkingIndicator } from "../../src/ui/ThinkingIndicator.js";
import { TaskChecklist } from "../../src/ui/TaskChecklist.js";
import { ActivityDock } from "../../src/ui/ActivityDock.js";
import { AnimationClock } from "../../src/ui/animation-clock.js";
import { getModelPaletteEntry, ThemeProvider, type ColorMode } from "../../src/ui/theme.js";
import { createSessionState, SessionStore } from "../../src/store/session-store.js";
import { parseToolCall } from "../../src/store/tool-call-model.js";
import { COMMAND_LOSS_TEXT, OUTPUT_LOSS_TEXT } from "../../src/ui/tool-output.js";
import { buildBalancedRenderItems } from "../../src/ui/transcript-groups.js";
import { absPath, sid } from "../helpers/ids.js";
import { type ChatDetail } from "../../src/store/local-config.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";
import {
  computeScrollbarGeometry,
  SCROLLBAR_THUMB_CHAR,
  SCROLLBAR_TRACK_CHAR,
  Scrollbar,
} from "../../src/ui/Scrollbar.js";

type Instance = ReturnType<typeof render>;
type ChatStreamProps = React.ComponentProps<typeof ChatStream>;

const ESC_CSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const stripAnsi = (s: string): string => s.replace(ESC_CSI, "").replace(/\u001b\]8;;[^\u0007]*\u0007/g, "");
const frameOf = (inst: Instance): string => inst.lastFrame() ?? "";
const plainLines = (inst: Instance): string[] => stripAnsi(frameOf(inst)).split("\n");
const until = (inst: Instance, predicate: (frame: string) => boolean): Promise<string> =>
  waitForFrame(() => frameOf(inst), predicate);
async function press(inst: Instance, ...chunks: string[]): Promise<void> {
  for (const chunk of chunks) {
    await act(async () => {
      inst.stdin.write(chunk);
    });
  }
}
async function mount(node: React.ReactElement): Promise<Instance> {
  let inst!: Instance;
  await act(async () => {
    inst = render(node);
  });
  return inst;
}
function chat(
  props: Partial<ChatStreamProps> & { entries?: TranscriptEntry[] },
  box?: { width?: number; height?: number },
  colorMode?: ColorMode,
): Promise<Instance> {
  let node: React.ReactElement = React.createElement(ChatStream, {
    entries: [],
    activeTurn: null,
    hideTrailingChoices: false,
    ...props,
  } as ChatStreamProps);
  if (box) node = React.createElement(Box, { flexDirection: "column", ...box }, node);
  if (colorMode) {
    node = React.createElement(ThemeProvider, { modelId: "gemini-4-neon", colorMode, children: node });
  }
  return mount(node);
}

const WHEEL_UP = "\u001b[<64;10;3M";
const WHEEL_DOWN = "\u001b[<65;10;3M";
const PAGE_UP = "\u001b[5~";
const PAGE_DOWN = "\u001b[6~";

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("sess-1"),
    cwd: absPath("/workspace/supergravity"),
    title: "Refactor UI",
    status: "thinking",
    modelId: "gemini-2.5-pro",
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "high",
    availableThoughtLevels: [{ value: "high", name: "High" }],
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

function tool(id: string, overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    toolCallId: id,
    name: "tool",
    title: id,
    status: "completed",
    kind: "other",
    locations: [],
    ...overrides,
  };
}

const userEntry = (id: string, text: string, extra: Partial<TranscriptEntry> = {}): TranscriptEntry => ({
  id,
  role: "user",
  text,
  toolCalls: [],
  blocks: [],
  ...extra,
});

const lineEntries = (prefix: string, count: number): TranscriptEntry[] => [
  assistantEntry({
    id: `${prefix}-entry`,
    text: Array.from({ length: count }, (_, i) => `${prefix} ${String(i + 1).padStart(2, "0")}`).join("\n"),
  }),
];

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

function withChalkColor(): void {
  const previous = chalk.level;
  chalk.level = 3;
  onTestFinished(() => {
    chalk.level = previous;
  });
}

describe("text helpers", () => {
  it.each([
    ["bracketed choices", "Which color do you prefer?\n\n- [1] Red\n- [2] Blue", "Which color do you prefer?"],
    ["dotted choices", "Pick one:\n1. Alpha\n2. Beta\n", "Pick one:"],
    ["paren choices", "Pick one:\n1) Alpha\n2) Beta", "Pick one:"],
    ["plain prose", "Here is a normal response with no choices.", "Here is a normal response with no choices."],
    [
      "non-trailing list",
      "Steps:\n1. First step\n2. Second step\n\nAll done!",
      "Steps:\n1. First step\n2. Second step\n\nAll done!",
    ],
  ])("stripTrailingNumberedChoices: %s", (_name, input, expected) => {
    expect(stripTrailingNumberedChoices(input)).toBe(expected);
  });

  it("parseInlineSegments fast-paths plain lines without markdown delimiters", () => {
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
});

describe("transcript scenario over the real App", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  const oldText = Array.from({ length: 12 }, (_, i) => `const v${i} = ${i};`).join("\n");
  const newText = Array.from({ length: 12 }, (_, i) => `const v${i} = ${i + 100};`).join("\n");

  async function startApp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-transcript-"));
    const localConfigStore = createLocalConfigStore(path.join(dir, "config.json"));
    let prompts = 0;
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sessionId = (msg.params as { sessionId: string }).sessionId;
        const u = (update: Record<string, unknown>) => child.notify("session/update", { sessionId, update });
        prompts += 1;
        if (prompts === 1) {
          u({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Plan: inspect files first" } });
          u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking around." } });
          u({
            sessionUpdate: "tool_call",
            toolCallId: "r1",
            name: "read_file",
            title: "Read a.ts",
            kind: "read",
            status: "in_progress",
            locations: [{ path: "/workspace/app/a.ts" }],
          });
          u({ sessionUpdate: "tool_call_update", toolCallId: "r1", status: "completed" });
          u({
            sessionUpdate: "tool_call",
            toolCallId: "r2",
            title: "Read b.ts",
            kind: "read",
            status: "completed",
            locations: [{ path: "/workspace/app/b.ts" }],
          });
          u({
            sessionUpdate: "tool_call",
            toolCallId: "x1",
            title: "npm test",
            kind: "execute",
            status: "completed",
            rawInput: { CommandLine: "npm test" },
            rawOutput: {
              output: "Command exited with code 0.\n\nCommand output:\nl1\r\nl2\r\nl3\r\nl4\r\n",
              exit_code: 0,
            },
          });
          u({
            sessionUpdate: "tool_call",
            toolCallId: "e1",
            title: "Edit values.ts",
            kind: "edit",
            status: "completed",
            locations: [{ path: "/workspace/app/values.ts" }],
            content: [{ type: "diff", path: "/workspace/app/values.ts", oldText, newText }],
          });
          u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\nAll done." } });
        } else {
          const notes = Array.from({ length: 100 }, (_, i) => `Note ${i + 1}`).join("\n");
          u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: notes } });
        }
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    await client.start();
    const sid = await client.createSession(absPath("/workspace/app"));
    store.setActiveSession(sid);
    const tty = await renderTty(
      React.createElement(App, { store, client, workspaceRoot: "/workspace/app", localConfigStore } as never),
      { columns: 100, rows: 44 },
    );
    cleanups.push(async () => {
      await tty.unmount();
      await client.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      expect(server.invariantErrors).toEqual([]);
    });
    const type = async (s: string) => {
      await act(async () => {
        tty.stdin.write(s);
      });
    };
    const frame = (predicate: (f: string) => boolean, timeoutMs?: number) =>
      waitForFrame(tty.getLastFrame, predicate, timeoutMs);
    const submit = async (text: string) => {
      await type(text);
      await frame((f) => f.includes(text));
      await type("\r");
    };
    const scrollUpTo = async (predicate: (f: string) => boolean) => {
      for (let i = 0; i < 8 && !predicate(tty.getLastFrame()); i += 1) await type(PAGE_UP);
      return frame(predicate);
    };
    return { tty, type, frame, submit, scrollUpTo, localConfigStore };
  }

  it("streams thought, text, reads, a command and an edit; Ctrl+O expands per session with the scroll anchor kept; /focus switches levels", async () => {
    const { type, frame, submit, scrollUpTo, localConfigStore } = await startApp();
    await submit("go");

    const detailed = await frame((f) => f.includes("All done."));
    const lines = detailed.split("\n");
    const thoughtLine = lines.findIndex((l) => l.includes("Plan: inspect files first"));
    const textLine = lines.findIndex((l) => l.includes("Looking around."));
    expect(thoughtLine).toBeGreaterThan(lines.findIndex((l) => l.includes("Thinking")));
    expect(textLine).toBeGreaterThan(thoughtLine);
    expect(detailed.indexOf("Looking around.")).toBeLessThan(detailed.indexOf("Read a.ts"));
    expect(detailed.indexOf("Edit values.ts")).toBeLessThan(detailed.indexOf("All done."));
    expect(detailed).toContain("npm test");
    expect(detailed).toMatch(/l1\n[^\n]*l2\n[^\n]*l3\n/);
    expect(detailed).not.toContain("l4");
    expect(detailed).not.toContain("Command exited");
    expect(detailed).toMatch(/\+12 −12/);
    expect(detailed).toMatch(/1    - const v0/);
    expect(detailed).toMatch(/more diff lines/);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await type("\x0f");
    const expanded = await frame((f) => !/more diff lines/.test(f) && f.includes("Expanded transcript details"));
    expect(expanded).toContain("l4");
    expect(localConfigStore.get().chatDetail).toBe("detailed");
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await frame((f) => !f.includes("Expanded transcript details"));
    vi.useRealTimers();
    await type("\x0f");
    await frame((f) => /more diff lines/.test(f) && f.includes("Collapsed transcript details"));

    await submit("more");
    await frame((f) => f.includes("Note 100"));
    await type(PAGE_UP);
    const scrolled = await frame((f) => /more lines/.test(f) && !f.includes("Note 100"));
    const firstChatLine = (f: string) => {
      const rows = f.split("\n");
      return rows[rows.findIndex((l) => l.startsWith("╰")) + 1];
    };
    expect(firstChatLine(scrolled)).toMatch(/Note \d+/);
    await type("\x0f");
    const anchored = await frame((f) => f.includes("Expanded transcript details"));
    expect(firstChatLine(anchored)).toBe(firstChatLine(scrolled));
    await type("\x0f");
    await frame((f) => f.includes("Collapsed transcript details"));
    await type(PAGE_DOWN.repeat(4));
    await frame((f) => f.includes("Note 100") && !/more lines/.test(f));

    await submit("/focus minimal");
    await frame((f) => f.includes("Chat detail: minimal"));
    const minimal = await scrollUpTo(
      (f) => /Read 2 files, edited 1 file, ran 1 shell command/.test(f) && f.includes("All done."),
    );
    expect(minimal).not.toContain("Plan: inspect files first");
    expect(minimal).not.toContain("Thinking");
    expect(minimal).not.toContain("Read a.ts");
    expect(minimal).not.toContain("npm test");

    await submit("/focus balanced");
    await frame((f) => f.includes("Chat detail: balanced"));
    const balanced = await scrollUpTo((f) => /Explored 2 files/.test(f) && f.includes("Edit values.ts"));
    expect(balanced).toMatch(/Thought/);
    expect(balanced).toMatch(/Ran 1 command \(npm test\)/);
    expect(balanced).toMatch(/more diff lines/);
    expect(balanced).not.toContain("Plan: inspect files first");
    await type("\x0f");
    const balancedExpanded = await frame((f) => f.includes("Read a.ts"));
    expect(balancedExpanded).toContain("Plan: inspect files first");
  }, 20000);

  // Ink decodes both encodings as Ctrl+O; a second raw-byte match would toggle twice.
  it.each([
    ["legacy", "\x0f"],
    ["kitty CSI-u", "\u001b[111;5u"],
  ])(
    "%s Ctrl+O toggles expanded details exactly once",
    async (_name, keys) => {
      const { type, frame, submit } = await startApp();
      await submit("go");
      await frame((f) => f.includes("All done."));
      await type(keys);
      await frame((f) => f.includes("transcript details"));
      await frame((f) => f.includes("Expanded transcript details") && !/more diff lines/.test(f), 500);
    },
    10000,
  );
});

describe("ChatStream", () => {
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
    const el = (text: string) =>
      React.createElement(ChatStream, {
        entries: [historical],
        activeTurn: assistantEntry({ id: "e2", text }),
        hideTrailingChoices: false,
        workspaceRoot: "/ws",
      });
    const inst = await mount(el("a"));
    const readsAfterMount = textReads;
    expect(readsAfterMount).toBeGreaterThan(0);
    for (const t of ["ab", "abc", "abcd"]) {
      await act(async () => {
        inst.rerender(el(t));
      });
    }
    expect(frameOf(inst)).toContain("abcd");
    expect(textReads).toBe(readsAfterMount);
  });

  it("renders a replayed assistant entry identically to a live one", async () => {
    const chunks = ["Hello ", "there"];
    const store = new SessionStore();
    const r1 = sid("r1");
    store.upsertSession(makeSession({ sessionId: r1 }));
    for (const text of chunks) {
      store.applySessionUpdate(r1, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    const replayed = store.getSession(r1)!.activeTurn!;
    const live = assistantEntry({ id: replayed.id, text: chunks.join("") });
    expect(replayed.blocks).toEqual([{ kind: "text", text: "Hello there" }]);
    const replayedFrame = frameOf(await chat({ entries: [replayed] }));
    expect(replayedFrame).toBe(frameOf(await chat({ entries: [live] })));
    expect(replayedFrame).toContain("Hello there");
  });

  it("scrolls with PageUp/PageDown and follows the tail while streaming", async () => {
    const entries = Array.from({ length: 20 }, (_, i) => userEntry(`m${i}`, `message ${i}`));
    const view = (activeTurn: TranscriptEntry | null) =>
      React.createElement(
        Box,
        { height: 8, flexDirection: "column" },
        React.createElement(ChatStream, { entries, activeTurn, hideTrailingChoices: false }),
      );
    const inst = await mount(view(null));
    expect(frameOf(inst)).toContain("message 19");
    expect(frameOf(inst)).not.toContain("message 0\n");

    await press(inst, PAGE_UP);
    expect(await until(inst, (f) => /↓ \d+ more lines/.test(f))).not.toContain("message 19");

    await act(async () => {
      inst.rerender(view(assistantEntry({ id: "a1", text: "streamed reply" })));
    });
    expect(frameOf(inst)).toMatch(/more lines/);
    expect(frameOf(inst)).not.toContain("streamed reply");

    await press(inst, ...Array<string>(6).fill(PAGE_DOWN));
    await until(inst, (f) => f.includes("streamed reply") && !/more lines/.test(f));
    await act(async () => {
      inst.rerender(view(assistantEntry({ id: "a1", text: "streamed reply\nline two\nline three" })));
    });
    expect(frameOf(inst)).toContain("line three");

    const fourRowLines = Array.from({ length: 9 }, (_, i) => `L${String(i + 1).padStart(2, "0")}`).join("\n");
    const fourRow = await mount(
      React.createElement(
        Box,
        { height: 4, width: 40, flexDirection: "column" },
        React.createElement(ChatStream, {
          entries: [assistantEntry({ id: "four-row", text: fourRowLines })],
          activeTurn: null,
          hideTrailingChoices: false,
          columns: 40,
        }),
      ),
    );
    expect(frameOf(fourRow)).toContain("L07");
    expect(frameOf(fourRow)).not.toContain("L06");
    await press(fourRow, PAGE_UP);
    expect(await until(fourRow, (f) => /↓ \d+ more lines/.test(f))).toContain("L06");
  });

  it.each([
    ["one PageDown landing exactly on the bottom", [PAGE_UP], [PAGE_DOWN]],
    ["one wheel notch down back to the bottom", ["\u001b[<64;10;5M"], ["\u001b[<65;10;5M"]],
  ])("resumes following the tail after %s", async (_name, up, down) => {
    const entries = Array.from({ length: 20 }, (_, i) => userEntry(`m${i}`, `message ${i}`));
    const view = (activeTurn: TranscriptEntry | null) =>
      React.createElement(
        Box,
        { height: 8, flexDirection: "column" },
        React.createElement(ChatStream, { entries, activeTurn, hideTrailingChoices: false }),
      );
    const inst = await mount(view(null));
    await press(inst, ...up);
    await until(inst, (f) => /↓ \d+ more lines/.test(f));
    await press(inst, ...down);
    await until(inst, (f) => f.includes("message 19") && !/more lines/.test(f));
    await act(async () => {
      inst.rerender(view(assistantEntry({ id: "a1", text: "tail one\ntail two\ntail three" })));
    });
    expect(frameOf(inst)).toContain("tail three");
    expect(frameOf(inst)).not.toMatch(/more lines/);
  });

  const choicesEntry = (status: ToolCallRecord["status"], hideNumberedChoices: boolean) =>
    assistantEntry({
      id: "e1",
      text: "Choose a theme:\n\n- [1] Red\n- [2] Blue",
      toolCalls: [tool("tc-ask", { name: "ask_question", title: "Ask question", status, kind: undefined })],
      hideNumberedChoices,
    });

  it("hides trailing numbered choices while an ask is pending and restores them on Esc", async () => {
    const inst = await chat({ entries: [choicesEntry("pending", true)], hideTrailingChoices: true });
    expect(frameOf(inst)).toContain("Choose a theme:");
    expect(frameOf(inst)).not.toContain("[1] Red");
    await act(async () => {
      inst.rerender(
        React.createElement(ChatStream, {
          entries: [choicesEntry("pending", false)],
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    expect(frameOf(inst)).toContain("• [1] Red");
    expect(frameOf(inst)).toContain("• [2] Blue");
  });

  it("keeps choices hidden and renders the answered pill after ask_question submission", async () => {
    const inst = await chat({ entries: [choicesEntry("pending", true)], hideTrailingChoices: true });
    await act(async () => {
      inst.rerender(
        React.createElement(ChatStream, {
          entries: [choicesEntry("answered", true)],
          activeTurn: null,
          hideTrailingChoices: false,
        }),
      );
    });
    const frame = frameOf(inst);
    expect(frame).toContain("Choose a theme:");
    expect(frame).toMatch(/✓ .*Ask/);
    expect(frame).not.toContain("[1] Red");
    expect(frame).not.toContain("[2] Blue");
  });

  it("scrolls 3 lines per SGR mouse wheel notch and ignores other mouse events", async () => {
    const entries = Array.from({ length: 15 }, (_, i) => userEntry(`m-${i}`, `WheelRow ${i + 1}`));
    const inst = await chat({ entries }, { height: 8, width: 60 });
    expect(frameOf(inst)).not.toMatch(/more lines/);
    await press(inst, "\u001b[<0;10;5M");
    await press(inst, "\u001b[<64;10;5M");
    await until(inst, (f) => f.includes("↓ 3 more lines"));
    await press(inst, "\u001b[<65;10;5M");
    await until(inst, (f) => !/more lines/.test(f));
  });

  it("renders markdown links as OSC 8 hyperlinks (sanitized) and file:// links relative to workspaceRoot", async () => {
    const workspaceRoot = path.resolve("workspace-root");
    const appFileUrl = pathToFileURL(path.join(workspaceRoot, "src", "ui", "App.tsx")).href;
    const entry = assistantEntry({
      id: "link-1",
      text: `See [Docs](https://example.com/docs) and [App.tsx](${appFileUrl}#L10-L20). [Evil](https://x.test/\u0007\u001b[2Jpwn)`,
    });
    const inst = await chat({ entries: [entry], workspaceRoot, hyperlinksEnabled: true });
    const osc = frameOf(inst);
    expect(osc).not.toContain("[Docs](");
    expect(osc).toContain("\u001b]8;;https://x.test/pwn\u0007Evil\u001b]8;;\u0007");
    expect(osc).not.toContain("\u001b[2J");
    expect(osc).toContain("\u001b]8;;https://example.com/docs\u0007Docs\u001b]8;;\u0007");
    expect(osc).toContain(`\u001b]8;;${appFileUrl}#L10-L20\u0007src/ui/App.tsx#L10-L20\u001b]8;;\u0007`);

    await act(async () => {
      inst.rerender(
        React.createElement(ChatStream, {
          entries: [entry],
          activeTurn: null,
          hideTrailingChoices: false,
          workspaceRoot,
          hyperlinksEnabled: false,
        }),
      );
    });
    const plain = frameOf(inst);
    expect(plain).not.toContain("\u001b]8;;");
    expect(plain).toContain("Docs (https://example.com/docs)");
    expect(plain).toContain("src/ui/App.tsx#L10-L20");
  });

  it.each<[string, string, string[], string[], boolean?]>([
    [
      "a URL label with another host",
      "[https://github.com/acme](https://evil.example/x)",
      ["https://github.com/acme (evil.example)"],
      [],
    ],
    ["a bare host label with another host", "[github.com](https://evil.example/)", ["github.com (evil.example)"], []],
    ["the same host", "[https://github.com/a](https://github.com/b)", ["https://github.com/a"], ["(github.com)"]],
    ["a www. difference", "[github.com](https://www.github.com/)", ["github.com (www.github.com)"], []],
    ["another port", "[localhost:3000](http://localhost:4000/)", ["localhost:3000 (localhost:4000)"], []],
    ["an IP label", "[127.0.0.1](https://evil.example/)", ["127.0.0.1 (evil.example)"], []],
    ["a plain-word label", "[the docs](https://evil.example/)", ["the docs"], ["(evil.example)"]],
    ["an IDN target", "[apple.com](https://аpple.com/)", ["apple.com (xn--pple-43d.com)"], []],
    [
      "a hostless target",
      "[https://github.com](mailto:x@evil.example)",
      ["https://github.com (mailto:x@evil.example)"],
      [],
      true,
    ],
  ])("shows the real host of a disguised OSC 8 link: %s", async (_row, markdown, shows, hides, plainText = false) => {
    const entry = assistantEntry({ id: "disguised", text: `See ${markdown} now` });
    const frame = frameOf(await chat({ entries: [entry], workspaceRoot: "/ws", hyperlinksEnabled: true }));
    const visible = stripAnsi(frame);
    for (const text of shows) expect(visible).toContain(text);
    for (const text of hides) expect(visible).not.toContain(text);
    expect(frame.includes("\u001b]8;;")).toBe(!plainText);
    if (!plainText) expect(frame).toMatch(/\u001b\]8;;\u0007[^\n]*/);
    const line = `See ${markdown} now`;
    expect(formatInlineLineText(line, { workspaceRoot: "/ws", hyperlinksEnabled: true })).toContain(shows[0]!);
  });

  it("measures a disguised link's host suffix like the rendered rows", async () => {
    const entry = assistantEntry({
      id: "narrow",
      text: "Open [https://github.com/acme/project](https://evil.example/path) today please",
    });
    const width = 30;
    const frame = stripAnsi(
      frameOf(await chat({ entries: [entry], workspaceRoot: "/ws", hyperlinksEnabled: true }, { width })),
    );
    expect(frame).toContain("(evil.example)");
    const options = {
      chatDetail: "balanced" as const,
      stripChoices: false,
      fileIcons: "unicode" as const,
      workspaceRoot: "/ws",
      hyperlinksEnabled: true,
    };
    expect(estimateEntryRows(entry, width, options)).toBe(frame.trimEnd().split("\n").length + 1);
  });

  it("renders headerNode at the top of the scrollable content when provided", async () => {
    const entries = Array.from({ length: 12 }, (_, i) => userEntry(`h-${i}`, `Transcript item ${i + 1}`));
    const headerNode = React.createElement(Header, {
      session: makeSession({ title: "Scrollable Header Session" }),
      showMascot: false,
      mode: "compact",
    });
    const inst = await chat({ entries, headerNode }, { height: 10, width: 80 });
    expect(frameOf(inst)).toContain("Transcript item 12");
    expect(frameOf(inst)).not.toContain("Scrollable Header Session");
    await press(inst, ...Array<string>(6).fill(PAGE_UP));
    const top = await until(inst, (f) => f.includes("Scrollable Header Session"));
    expect(top.indexOf("Scrollable Header Session")).toBeLessThan(top.indexOf("Transcript item 1"));
  });

  it("omits hidden transcript entries and hidden active turns", async () => {
    const inst = await chat(
      {
        entries: [
          userEntry("u1", "Visible user prompt"),
          userEntry("u-ka", "KEEPALIVE_DOT_SECRET", { hidden: true }),
          assistantEntry({ id: "a-ka", text: "KEEPALIVE_REPLY_SECRET", hidden: true }),
          assistantEntry({ id: "a1", text: "Visible assistant answer" }),
        ],
        activeTurn: assistantEntry({ id: "a-live-ka", text: "KEEPALIVE_STREAMING_SECRET", hidden: true }),
        workspaceRoot: "/repo",
      },
      undefined,
      "none",
    );
    const frame = frameOf(inst);
    expect(frame).toContain("Visible user prompt");
    expect(frame).toContain("Visible assistant answer");
    expect(frame).not.toMatch(/KEEPALIVE_\w+_SECRET/);
  });
});

describe("tool call pills", () => {
  const read = tool("tc-read", { name: "read_file", title: "Read package.json", kind: "read" });
  const edit = tool("tc-edit", { name: "edit_file", title: "Edit App.tsx", kind: "edit" });
  const exec = tool("tc-exec", { name: "run_command", title: "npm test", kind: "execute" });
  const sub = tool("tc-sub", {
    name: "invoke_subagent",
    title: "Run invoke_subagent",
    subagent: { role: "Code Reviewer" },
  });

  it.each([
    { name: "edit", call: edit, category: "edit", shows: ["✓ ✎ Edit App.tsx"] },
    { name: "execute", call: exec, category: "execute", shows: ["✓ $ npm test"] },
    { name: "read", call: read, category: "read", shows: ["✓ ⌕ Read package.json"] },
    {
      name: "subagent role",
      call: sub,
      category: "subagent",
      shows: ["✓ ◇ Code Reviewer"],
      hides: ["Run invoke_subagent"],
    },
    {
      name: "running command",
      call: { ...exec, status: "in_progress" as const },
      category: "execute",
      shows: ["● $ npm test"],
    },
    {
      name: "pending read",
      call: { ...read, status: "pending" as const },
      category: "read",
      shows: ["◐ ⌕ Read package.json awaiting approval"],
    },
    {
      name: "failed edit",
      call: { ...edit, status: "failed" as const },
      category: "edit",
      shows: ["✗ ✎ Edit App.tsx failed"],
    },
    {
      name: "non-zero exit",
      call: { ...exec, title: "false", exitCode: 2 },
      category: "execute",
      shows: ["✗ $ false exit 2"],
      hides: ["✓"],
    },
    {
      name: "edit path relative to the workspace",
      call: tool("r3", {
        name: "write_file",
        title: "File summary.txt",
        kind: "edit",
        locations: ["/ws/summary.txt"],
        diffPaths: ["/ws/summary.txt"],
      }),
      category: "edit",
      workspaceRoot: "/ws",
      shows: ["✎ File summary.txt", "summary.txt"],
      hides: ["/ws/summary.txt"],
    },
  ])("$name", async ({ call, category, workspaceRoot, shows, hides = [] }) => {
    expect(classifyToolCallCategory(call)).toBe(category);
    for (const colorMode of ["truecolor", "none"] as const) {
      const entry = assistantEntry({ id: "t-rich", toolCalls: [call], blocks: [] });
      const frame = stripAnsi(frameOf(await chat({ entries: [entry], workspaceRoot }, undefined, colorMode)));
      for (const text of shows) expect(frame).toContain(text);
      for (const text of hides) expect(frame).not.toContain(text);
    }
  });

  it("hides update_steps pills and folds a finished checklist to one line", async () => {
    const entry: TranscriptEntry = {
      id: "t-steps",
      role: "assistant",
      text: "",
      toolCalls: [
        tool("u1", {
          name: "update_steps",
          title: "Run update_steps",
          kind: undefined,
          rawInput: { steps: [{ title: "one", status: "done" }] },
        }),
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
    const frame = frameOf(await chat({ entries: [entry] }));
    expect(frame).not.toContain("update_steps");
    expect(frame).toContain("Tasks 2/2");
    expect(frame).not.toContain("✓ one");
  });

  it("renders markdown bodies with semantic colors, independent of the model accent", async () => {
    withChalkColor();
    expect(getModelPaletteEntry("gemini-4-neon").hex).not.toBe(getModelPaletteEntry("claude-opus-5-5").hex);
    const linkOptions = { hyperlinksEnabled: false, fileIcons: "unicode" as const, chatDetail: "detailed" as const };
    const body = "# Title\n## Section\nUse `foo()` and [docs](https://example.com)\n```ts\nconst x = 1;\n```";
    const frames: string[] = [];
    for (const modelId of ["gemini-4-neon", "claude-opus-5-5"]) {
      const inst = await mount(
        <ThemeProvider modelId={modelId} effort="medium" colorMode="truecolor">
          <FormattedMarkdown text={`#### Heading\n${body}`} linkOptions={linkOptions} />
        </ThemeProvider>,
      );
      frames.push(frameOf(inst));
    }
    expect(frames[0]).toMatch(/\u001b\[38;2;/);
    expect(frames[0]).toBe(frames[1]);
    const plain = stripAnsi(frames[0]!);
    for (const shown of ["Heading", "Title", "Section", "foo()", "docs (https://example.com)", "const x = 1;"]) {
      expect(plain).toContain(shown);
    }
    for (const marker of ["#### Heading", "# Title", "## Section"]) {
      expect(plain).not.toContain(marker);
    }
  });
});

describe("minimal (focused) and detailed tool activity", () => {
  it.each([
    {
      name: "reads and one command",
      calls: [...Array.from({ length: 8 }, (_, i) => tool(`r${i}`, { kind: "read" })), tool("x", { kind: "execute" })],
      summary: "Read 8 files, ran 1 shell command",
    },
    {
      name: "every category, subagents counted once",
      calls: [
        tool("a", { kind: "read" }),
        tool("b", { kind: "edit" }),
        tool("c", { kind: "edit" }),
        tool("d", { kind: "delete" }),
        tool("e", { kind: "search" }),
        tool("f", { kind: "search" }),
        tool("g", { kind: "search" }),
        tool("h", { kind: "fetch" }),
        tool("i", { kind: "other", subagent: { role: "r" } }),
        tool("j", { kind: "execute", subagent: { role: "r2" } }),
        tool("k", { kind: "other" }),
      ],
      summary: "Read 1 file, searched 3 times, edited 3 files, fetched 1 resource, ran 2 subagents, ran 1 tool",
    },
    { name: "hidden update_steps", calls: [tool("u", { name: "update_steps", hasValidSteps: true })], summary: "" },
    {
      name: "failures",
      calls: [
        tool("a", { kind: "read" }),
        tool("b", { kind: "read" }),
        tool("c", { kind: "execute", status: "failed", exitCode: 1 }),
      ],
      summary: "Read 2 files, ran 1 shell command (1 failed)",
    },
  ])("formatToolActivitySummary: $name", ({ calls, summary }) => {
    expect(formatToolActivitySummary(calls)).toBe(summary);
  });

  it("minimal shows only the active tool and one status line while streaming, then one tally above the text", async () => {
    const mk = (id: string, title: string, kind: ToolCallRecord["kind"], status: ToolCallRecord["status"]) =>
      tool(id, { name: kind ?? "tool", title, summary: title, kind, status });
    const streamingTurn: TranscriptEntry = {
      id: "turn-stream",
      role: "assistant",
      text: "",
      blocks: [
        { kind: "thought", text: "secret planning" },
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
    const streaming = frameOf(await chat({ activeTurn: streamingTurn, chatDetail: "minimal" }));
    expect(streaming).toContain("Working…");
    expect(streaming).toContain("Run tests");
    expect(streaming).not.toContain("secret planning");
    expect(streaming).not.toContain("Read a.ts");

    const thoughtOnly = frameOf(
      await chat({ activeTurn: assistantEntry({ id: "th", thought: "secret planning" }), chatDetail: "minimal" }),
    );
    expect(thoughtOnly.match(/Thinking…/g)).toHaveLength(1);
    expect(thoughtOnly).toContain("· Thinking…");
    expect(thoughtOnly).not.toContain("secret planning");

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
    const finished = frameOf(await chat({ entries: [finishedTurn], chatDetail: "minimal" }));
    expect(finished).not.toMatch(/Read a\.ts|Read b\.ts|List files/);
    expect(finished.indexOf("Read 2 files, ran 1 shell command")).toBeGreaterThanOrEqual(0);
    expect(finished.indexOf("Read 2 files, ran 1 shell command")).toBeLessThan(finished.indexOf("All checks passed."));

    const toolOnly = assistantEntry({
      id: "tool-only",
      toolCalls: ["a", "b", "c", "d"].map((f, i) => mk(`t${i}`, `Read ${f}.ts`, "read", "completed")),
    });
    expect(frameOf(await chat({ entries: [toolOnly], chatDetail: "minimal" }))).toContain("Read 4 files");

    const sixTools = assistantEntry({
      id: "turn-6",
      text: "Done.",
      toolCalls: Array.from({ length: 6 }, (_, i) => mk(`s${i}`, `Read file${i}.ts`, "read", "completed")),
      blocks: [{ kind: "text", text: "Done." }],
    });
    const opts = { stripChoices: false, fileIcons: "unicode" as const };
    expect(estimateEntryRows(sixTools, 80, { ...opts, chatDetail: "minimal" })).toBe(4);
    expect(estimateEntryRows(sixTools, 80, { ...opts, chatDetail: "detailed" })).toBeGreaterThan(4);
  });
});

describe("user message bubble", () => {
  it.each([
    { width: 24, maxBubble: 19, minLines: 7 },
    { width: 60, maxBubble: 48, minLines: 9 },
    { width: 100, maxBubble: 80, minLines: 9 },
  ])(
    "is right-aligned within 80% of a $width-column viewport without overflow",
    async ({ width, maxBubble, minLines }) => {
      expect(computeUserBubbleMaxWidth(width)).toBe(maxBubble);
      const entries = [
        userEntry("u-paste", "line 1\nline 2\n[Image #1]"),
        userEntry(
          "u-long",
          "This is a much longer user prompt that must wrap cleanly inside narrow columns, ending here!!",
        ),
        assistantEntry({ id: "a1", text: "world" }),
      ];
      const lines = stripAnsi(
        frameOf(await chat({ entries, workspaceRoot: "/ws", hyperlinksEnabled: false }, { width })),
      )
        .split("\n")
        .filter((l) => l.trim().length > 0);
      const bubbleLines = lines.filter((l) => !l.includes("world"));
      expect(bubbleLines.length).toBeGreaterThanOrEqual(minLines);
      for (const line of bubbleLines) {
        expect(Array.from(line).length).toBeLessThanOrEqual(width);
        expect(line.search(/\S/)).toBeGreaterThan(0);
        expect(Array.from(line.trimStart()).length).toBeLessThanOrEqual(maxBubble);
      }
      expect(bubbleLines.some((l) => /^\s+╭─+╮$/.test(l))).toBe(true);
      expect(bubbleLines.some((l) => /^\s+╰─+╯$/.test(l))).toBe(true);
      expect(bubbleLines.find((l) => l.includes("line 1"))!.trim()).toMatch(/^│.*│$/);
      const joined = bubbleLines.join("\n");
      for (const word of ["line 2", "[Image #1]", "This", "narrow", "here!!"]) expect(joined).toContain(word);
      expect(lines.find((l) => l.includes("world"))!.startsWith("◆ world")).toBe(true);
    },
  );

  it("draws a hidden mark in the user's prompt spelled out, and measures what it draws", async () => {
    const entry = userEntry("u-bidi", "rename \u202efdp.exe please");
    const frame = stripAnsi(
      frameOf(await chat({ entries: [entry], workspaceRoot: "/ws", hyperlinksEnabled: false }, { width: 30 })),
    );
    expect(frame).toContain("\\u202e");
    expect(frame).not.toContain("\u202e");
    const options = {
      chatDetail: "balanced" as const,
      stripChoices: false,
      fileIcons: "unicode" as const,
      workspaceRoot: "/ws",
      hyperlinksEnabled: false,
    };
    expect(estimateEntryRows(entry, 30, options)).toBe(
      estimateEntryRows(userEntry("u-plain", "rename \\u202efdp.exe please"), 30, options),
    );
  });

  it.each([12, 10])("uses the whole width when the viewport is only %i columns", (width) => {
    expect(computeUserBubbleMaxWidth(width)).toBe(width);
  });
});

describe("thinking and checklist animation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["truecolor", "ansi16"] as const)("ThinkingIndicator animates only while active (%s)", async (colorMode) => {
    vi.useFakeTimers();
    const clock = new AnimationClock({ intervalMs: 100, enabled: true });
    const view = (active: boolean) => (
      <ThemeProvider modelId="gemini-2.5-pro" colorMode={colorMode}>
        <ThinkingIndicator active={active} clock={clock} />
      </ThemeProvider>
    );
    const inst = await mount(view(true));
    expect(clock.getSubscriberCount()).toBe(1);
    const first = stripAnsi(frameOf(inst));
    expect(first).toMatch(/^\S Thinking…$/);
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    const second = stripAnsi(frameOf(inst));
    expect(second).toMatch(/^\S Thinking…$/);
    expect(second).not.toBe(first);

    await act(async () => {
      inst.rerender(view(false));
    });
    expect(clock.getSubscriberCount()).toBe(0);
    const idle = stripAnsi(frameOf(inst));
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(stripAnsi(frameOf(inst))).toBe(idle);
    expect(idle).toMatch(/^\S Thinking…$/);
    expect(idle).not.toBe(first);
    expect(idle).not.toBe(second);
  });

  it("animates only the trailing ThoughtBlock of a streaming activeTurn", async () => {
    const clock = new AnimationClock({ intervalMs: 200, enabled: true });
    const activeTurn: TranscriptEntry = {
      id: "turn-multi-thought",
      role: "assistant",
      text: "",
      toolCalls: [tool("tc-mid", { name: "read_file", title: "Read file.ts", kind: "read" })],
      blocks: [
        { kind: "thought", text: "First thought" },
        { kind: "tool_call", toolCallId: "tc-mid" },
        { kind: "thought", text: "Second thought" },
      ],
    };
    const inst = await chat({ activeTurn, clock }, undefined, "truecolor");
    const lines = plainLines(inst);
    const first = lines.findIndex((l) => l.includes("First thought"));
    const second = lines.findIndex((l) => l.includes("Second thought"));
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(lines[first - 1]).toContain("◦ Thought");
    expect(lines[second - 1]).toMatch(/\S Thinking…/);
    expect(lines[second - 1]).not.toContain("·");
    expect(clock.getSubscriberCount()).toBe(1);
  });

  it("TaskChecklist shows progress and a marker per step status, animating only while running", async () => {
    vi.useFakeTimers();
    const clock = new AnimationClock({ intervalMs: 60, enabled: true });
    const steps = [
      { title: "Done step", status: "done" as const },
      { title: "Active step", status: "in_progress" as const },
      { title: "Pending step", status: "pending" as const },
      { title: "Failed step", status: "failed" as const },
      { title: "Skipped step", status: "skipped" as const },
    ];
    for (const colorMode of ["truecolor", "none"] as const) {
      for (const accentColor of [undefined, "#FB7185"]) {
        const inst = await mount(
          <ThemeProvider modelId="gemini-2.5-pro" colorMode={colorMode}>
            <TaskChecklist steps={steps} maxRows={6} running clock={clock} accentColor={accentColor} />
          </ThemeProvider>,
        );
        expect(clock.getSubscriberCount()).toBe(1);
        const lines = plainLines(inst);
        expect(lines).toHaveLength(6);
        for (const line of lines) expect(line).toMatch(/^[│┃▎] /);
        const frame = lines.join("\n");
        expect(frame).toContain("1/5 steps");
        expect(frame).toContain("✓ Done step");
        expect(frame).toContain("○ Pending step");
        expect(frame).toContain("✗ Failed step");
        expect(frame).toContain("– Skipped step");
        const activeLine = () => plainLines(inst).find((l) => l.includes("Active step"))!;
        const before = activeLine();
        expect(before).not.toMatch(/[✓○✗–] Active step/);
        await act(async () => {
          vi.advanceTimersByTime(60);
        });
        expect(activeLine()).not.toBe(before);
        inst.unmount();
        expect(clock.getSubscriberCount()).toBe(0);
      }
    }
  });

  it("forwards the clock and running state through ChatStream and ActivityDock", async () => {
    const clock = new AnimationClock({ intervalMs: 80, enabled: true });
    const stepsEntry = (id: string, title: string): TranscriptEntry => ({
      id,
      role: "assistant",
      text: "x",
      toolCalls: [],
      blocks: [{ kind: "steps", steps: [{ title, status: "in_progress" }] }],
    });
    const themed = (node: React.ReactNode) => (
      <ThemeProvider modelId="gemini-2.5-pro" colorMode="truecolor">
        {node}
      </ThemeProvider>
    );

    const frozen = await mount(
      themed(
        <ChatStream
          entries={[stepsEntry("f", "Frozen step")]}
          activeTurn={null}
          hideTrailingChoices={false}
          transcriptExpanded
          clock={clock}
        />,
      ),
    );
    expect(clock.getSubscriberCount()).toBe(0);
    expect(stripAnsi(frameOf(frozen))).toMatch(/▎ \S Frozen step/);
    await act(async () => {
      frozen.unmount();
    });

    for (const node of [
      <ChatStream
        entries={[]}
        activeTurn={stepsEntry("l", "Streaming step")}
        hideTrailingChoices={false}
        clock={clock}
      />,
      <ActivityDock
        session={makeSession({ status: "working", taskSteps: [{ title: "Dock step", status: "in_progress" }] })}
        maxRows={4}
        clock={clock}
      />,
    ]) {
      const inst = await mount(themed(node));
      expect(clock.getSubscriberCount()).toBe(1);
      expect(stripAnsi(frameOf(inst))).toMatch(/▎ \S (Streaming|Dock) step/);
      await act(async () => {
        inst.unmount();
      });
      expect(clock.getSubscriberCount()).toBe(0);
    }
  });
});

describe("mouse drag selection", () => {
  it("normalizes and extracts single-line and multi-line selections while stripping ANSI and trailing spaces", () => {
    const lines = [
      "\u001b[1mFirst line   \u001b[0m",
      "  \u001b[32mSecond line here\u001b[0m   ",
      "  Third line end  ",
      "   ",
    ];
    const single = normalizeSelection({ row: 1, col: 2 }, { row: 1, col: 12 });
    expect(extractSelectedText(lines, single)).toBe("Second line");
    expect(getSelectionOverlaySlices(lines, single)).toEqual([{ row: 1, col: 2, text: "Second line" }]);
    const reversed = normalizeSelection({ row: 3, col: 5 }, { row: 0, col: 6 });
    expect(reversed).toEqual({ startRow: 0, startCol: 6, endRow: 3, endCol: 5 });
    expect(extractSelectedText(lines, reversed)).toBe("line\n  Second line here\n  Third line end");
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
    expect(getSelectionOverlaySlices(rows, fromMargin)).toEqual([{ row: 0, col: 22, text: "First" }]);
    const marginOnly = { startRow: 0, startCol: 2, endRow: 0, endCol: 15 };
    expect(extractSelectedText(rows, marginOnly)).toBe("");
    expect(getSelectionOverlaySlices(rows, marginOnly)).toEqual([]);
  });

  it.each([
    [
      "straddles the top",
      { startRow: 2, startCol: 4, endRow: 12, endCol: 8 },
      { startRow: 0, startCol: 0, endRow: 3, endCol: Number.POSITIVE_INFINITY },
    ],
    [
      "inside the viewport",
      { startRow: 6, startCol: 3, endRow: 8, endCol: 7 },
      { startRow: 1, startCol: 3, endRow: 3, endCol: 7 },
    ],
    ["entirely above", { startRow: 0, startCol: 0, endRow: 4, endCol: 5 }, null],
    ["entirely below", { startRow: 9, startCol: 0, endRow: 12, endCol: 5 }, null],
  ])("clipContentSelectionToViewport: %s", (_name, range, expected) => {
    expect(clipContentSelectionToViewport(range, 5, 4)).toEqual(expected);
  });

  it("extractVisibleLinesFromViewport culls off-screen boxes before reading child text", () => {
    let offScreenReads = 0;
    const yoga = (left: number, top: number, width: number, height: number) => ({
      getDisplay: () => 0,
      getComputedLeft: () => left,
      getComputedTop: () => top,
      getComputedWidth: () => width,
      getComputedHeight: () => height,
      getComputedPadding: () => 0,
    });
    const offScreenText = {
      nodeName: "ink-text",
      isHidden: false,
      style: {},
      yogaNode: yoga(0, 0, 20, 1),
      get childNodes() {
        offScreenReads += 1;
        return [{ nodeName: "#text", nodeValue: "Offscreen text" }];
      },
    };
    const viewport = {
      nodeName: "ink-box",
      isHidden: false,
      style: { overflow: "hidden", contentOffsetY: 0 },
      yogaNode: yoga(0, 0, 20, 4),
      childNodes: [
        {
          nodeName: "ink-text",
          isHidden: false,
          style: {},
          yogaNode: yoga(0, 1, 20, 1),
          childNodes: [{ nodeName: "#text", nodeValue: "Visible text" }],
        },
        { nodeName: "ink-box", isHidden: false, style: {}, yogaNode: yoga(0, 10, 20, 2), childNodes: [offScreenText] },
      ],
    } as unknown as DOMElement;
    expect(extractVisibleLinesFromViewport(viewport)[1]).toBe("Visible text");
    expect(offScreenReads).toBe(0);
  });

  it("supports wheel scrolling and drag-to-copy while ignoring plain clicks, out-of-bounds drags and Escape (legacy and kitty)", async () => {
    const onCopy = vi.fn();
    const entries = [
      assistantEntry({
        id: "sel-1",
        text: "First row\nHelloWorld123\nThird row\nRow 4\nRow 5\nRow 6\nRow 7\nRow 8\nRow 9\nRow 10",
      }),
    ];
    const inst = await chat({ entries, mouseScrollActive: true, onCopySelection: onCopy }, { height: 8, width: 60 });
    await press(inst, WHEEL_UP);
    await until(inst, (f) => f.includes("more lines"));
    await press(inst, WHEEL_DOWN, WHEEL_DOWN);
    await until(inst, (f) => !/more lines/.test(f));

    await press(inst, "\u001b[<0;3;2M", "\u001b[<0;3;2m");
    await press(inst, "\u001b[<0;3;20M", "\u001b[<32;12;20M", "\u001b[<0;12;20m");
    await press(inst, WHEEL_UP, WHEEL_UP);
    await until(inst, (f) => f.includes("HelloWorld123") && f.includes("First row"));
    await press(inst, "\u001b[<0;3;2M", "\u001b[<32;12;2M", "\u001b[<0;12;2m");
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith("HelloWorld");

    for (const esc of ["\u001b", "\u001b[27u", "\u001b[27;1u", "\u001b[27;1:1u"]) {
      await press(inst, "\u001b[<0;3;2M", "\u001b[<32;12;2M", esc, "\u001b[<0;12;2m");
    }
    await press(inst, "\u001b[<0;3;2M", "\u001b[<32;7;2M", "\u001b[<0;7;2m");
    expect(onCopy).toHaveBeenCalledTimes(2);
    expect(onCopy).toHaveBeenLastCalledWith("Hello");
  });

  it("mouse drag motion over unchanged cells does not re-extract viewport lines or re-render", async () => {
    const getVisibleLines = vi.fn(() => ["  First row", "  HelloWorld123"]);
    const onSelectCopy = vi.fn();
    let renders = 0;
    function DragHarness(): React.JSX.Element {
      renders += 1;
      const viewportRef = React.useRef<DOMElement>(null);
      const { stdin } = useStdin();
      const { selection } = useChatMouseSelection({ enabled: true, stdin, viewportRef, getVisibleLines, onSelectCopy });
      return (
        <Box ref={viewportRef} width={40} height={6}>
          <Text>{selection ? `${selection.startCol}-${selection.endCol}` : "idle"}</Text>
        </Box>
      );
    }
    const inst = await mount(<DragHarness />);
    expect(getVisibleLines).toHaveBeenCalledTimes(0);
    await press(inst, "\u001b[<0;3;2M");
    expect(getVisibleLines).toHaveBeenCalledTimes(1);
    await press(inst, "\u001b[<32;12;2M");
    const rendersAfterMove = renders;
    await press(inst, "\u001b[<32;12;2M".repeat(20));
    expect(renders).toBe(rendersAfterMove);
    await press(inst, "\u001b[<0;12;2m");
    expect(getVisibleLines).toHaveBeenCalledTimes(1);
    expect(onSelectCopy).toHaveBeenCalledTimes(1);
    expect(onSelectCopy).toHaveBeenCalledWith("HelloWorld");
  });

  it.each([
    {
      name: "wheel down during a drag",
      steps: ["\u001b[<0;3;2M", "\u001b[<32;6;3M", "\u001b[<65;10;3M", "\u001b[<0;9;5m"],
      expected: "Line 02\n  Line 03\n  Line 04\n  Line 05\n  Line 06\n  Line 07\n  Line 08",
    },
    {
      name: "wheel down with the button held still",
      steps: ["\u001b[<0;3;2M", "\u001b[<65;10;3M", "\u001b[<0;3;2m"],
      expected: "Line 02\n  Line 03\n  Line 04\n  L",
    },
  ])("anchors the selection to its content row: $name", async ({ steps, expected }) => {
    const onCopy = vi.fn();
    const inst = await chat(
      { entries: lineEntries("Line", 14), mouseScrollActive: true, onCopySelection: onCopy },
      { height: 6, width: 60 },
    );
    await press(inst, ...Array<string>(5).fill(WHEEL_UP));
    await until(inst, (f) => f.includes("Line 01"));
    await press(inst, ...steps);
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith(expected);
  });

  it("anchors the selection when wheeling up in reverse during a drag", async () => {
    const onCopy = vi.fn();
    const inst = await chat(
      { entries: lineEntries("Line", 14), mouseScrollActive: true, onCopySelection: onCopy },
      { height: 6, width: 60 },
    );
    await press(inst, "\u001b[<0;9;5M", WHEEL_UP, "\u001b[<0;3;1m");
    expect(onCopy).toHaveBeenCalledTimes(1);
    const lines = (onCopy.mock.calls[0]?.[0] as string).split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines[0]).toMatch(/^Line /);
  });

  it("anchors the selection to original content rows on a same-chunk wheel-up + release", async () => {
    const onCopy = vi.fn();
    const entries = [
      assistantEntry({
        id: "anchor-1",
        text: Array.from({ length: 14 }, (_, i) => `Row_${String(i + 1).padStart(2, "0")}_TEXT`).join("\n"),
      }),
    ];
    const inst = await chat({ entries, mouseScrollActive: true, onCopySelection: onCopy }, { width: 50, height: 6 });
    const row14 = plainLines(inst).findIndex((l) => l.includes("Row_14_TEXT"));
    expect(row14).toBeGreaterThanOrEqual(0);
    await press(inst, `\u001b[<0;13;${row14 + 1}M`, "\u001b[<64;3;1M\u001b[<0;3;1m");
    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    expect(copied).toContain("Row_14_TEXT");
    expect(copied.split("\n").length).toBeGreaterThan(2);
  });

  it("pairs same-chunk wheel + drag clipping with the committed visibleLines offset", async () => {
    let liveOffset = 0;
    const snapshots: Array<Pick<ReturnType<typeof useChatMouseSelection>, "selection" | "visibleLines">> = [];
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
    const inst = await mount(<Harness scrollOffset={0} />);
    await press(inst, "\u001b[<0;1;1M");
    snapshots.length = 0;
    await act(async () => {
      liveOffset = 3;
      inst.stdin.write("\u001b[<65;5;2M\u001b[<32;6;2M");
    });
    const latest = snapshots[snapshots.length - 1];
    expect(latest?.selection).not.toBeNull();
    expect(latest?.visibleLines[0]).toBe("Row 00");
    expect(latest?.selection?.startRow).toBe(0);
    expect(latest?.selection?.endRow).toBe(3);
  });

  it("avoids redundant drag re-renders while activeTurn streams unchanged visible selection lines", async () => {
    let renders = 0;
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
      renders += 1;
      return (
        <Box ref={vpRef} height={4} width={20} flexDirection="column">
          <Text>{res.selection ? `${res.selection.startRow}-${res.selection.endRow}` : "none"}</Text>
        </Box>
      );
    }
    const inst = await mount(<Harness cacheKey={0} />);
    await press(inst, "\u001b[<0;1;1M\u001b[<32;6;2M");
    expect(frameOf(inst)).toContain("0-1");
    const before = renders;
    for (let i = 1; i <= 5; i += 1) {
      await act(async () => {
        inst.rerender(<Harness cacheKey={i} />);
      });
    }
    expect(renders - before).toBe(5);
  });

  it("excludes the empty left margin of right-aligned user bubbles, alone and in mixed drags", async () => {
    withChalkColor();
    const onCopy = vi.fn();
    const entries: TranscriptEntry[] = [
      assistantEntry({ id: "mix-a", text: "Assistant reply line" }),
      userEntry("mix-u", "User first wrapped line and user second line", {
        blocks: [{ kind: "text", text: "User first wrapped line and user second line" }],
      }),
    ];
    const inst = await chat({ entries, mouseScrollActive: true, onCopySelection: onCopy }, { height: 10, width: 50 });
    const lines = plainLines(inst);
    const firstUserRow = lines.findIndex((l) => l.includes("User first"));
    const secondUserRow = firstUserRow + 1;
    const assistantRow = lines.findIndex((l) => l.includes("Assistant reply line"));
    expect(firstUserRow).toBeGreaterThan(assistantRow);

    await press(inst, `\u001b[<0;1;${firstUserRow + 1}M`, `\u001b[<32;49;${secondUserRow + 1}M`);
    expect(plainLines(inst)[secondUserRow]).toBe(lines[secondUserRow]);
    const dragRow = frameOf(inst).split("\n")[secondUserRow] ?? "";
    expect(dragRow.indexOf("│")).toBeGreaterThan(0);
    expect(dragRow.indexOf("\u001b[7m")).toBeGreaterThan(dragRow.indexOf("│"));
    await press(inst, `\u001b[<0;49;${secondUserRow + 1}m`);
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith("User first wrapped line and user second line");

    await press(
      inst,
      `\u001b[<0;2;${firstUserRow + 1}M`,
      `\u001b[<32;8;${firstUserRow + 1}M`,
      `\u001b[<0;8;${firstUserRow + 1}m`,
    );
    await press(
      inst,
      `\u001b[<0;1;${assistantRow + 1}M`,
      `\u001b[<32;49;${secondUserRow + 1}M`,
      `\u001b[<0;49;${secondUserRow + 1}m`,
    );
    expect(onCopy).toHaveBeenCalledTimes(2);
    const mixed = (onCopy.mock.calls[1]?.[0] as string).split("\n");
    expect(mixed[0]).toBe("◆ Assistant reply line");
    expect(mixed[mixed.length - 1]?.startsWith(" ")).toBe(false);
  });

  it("aligns the selection overlay with Ink-wrapped indented markdown and wide Unicode cells", async () => {
    const onCopy = vi.fn();
    const entries = [assistantEntry({ id: "indent-1", text: "  - item one wrapped across two lines cleanly" })];
    const inst = await chat({ entries, mouseScrollActive: true, onCopySelection: onCopy }, { width: 30, height: 6 });
    const firstBulletLine = plainLines(inst)[0] ?? "";
    const dashCol = firstBulletLine.indexOf("◦");
    expect(dashCol).toBeGreaterThanOrEqual(4);
    await press(inst, `\u001b[<0;${dashCol + 1};1M`, `\u001b[<32;${dashCol + 10};1M`);
    expect(plainLines(inst)[0]).toBe(firstBulletLine);
    await press(inst, `\u001b[<0;${dashCol + 10};1m`);
    expect(onCopy).toHaveBeenCalledWith("◦ item one");

    const wideRange = normalizeSelection({ row: 0, col: 3 }, { row: 0, col: 6 });
    expect(extractSelectedText(["a界b界c"], wideRange)).toBe("b界c");
    expect(getSelectionOverlaySlices(["a界b界c"], wideRange)).toEqual([{ row: 0, col: 3, text: "b界c" }]);
  });

  it("keeps the selection highlight above the scroll indicator, which owns a full row", async () => {
    withChalkColor();
    const entries = [
      assistantEntry({
        id: "clip-1",
        text: Array.from(
          { length: 18 },
          (_, i) => `Line_${String(i + 1).padStart(2, "0")}_content ${"BLEED_MARKER_".repeat(5)}`,
        ).join("\n"),
      }),
    ];
    const inst = await chat({ entries, mouseScrollActive: true, onCopySelection: vi.fn() }, { width: 90, height: 8 });
    await press(inst, "\u001b[<64;10;4M");
    await until(inst, (f) => f.includes("more lines"));
    const indicator = plainLines(inst).find((l) => l.includes("more lines"));
    expect(indicator).not.toContain("BLEED_MARKER");
    const rawIndicator = frameOf(inst).split("\n")[7];
    await press(inst, "\u001b[<0;3;1M", "\u001b[<32;20;8M");
    const during = frameOf(inst).split("\n");
    expect(during).toHaveLength(8);
    expect(stripAnsi(during[7]!)).toBe(indicator);
    expect(during.slice(0, 7).join("\n")).toContain("\u001b[7m");
    expect(during[7]).toBe(rawIndicator);
  });

  it("avoids leaking unmounted entries when a drag scrolls far past them", async () => {
    const onCopy = vi.fn();
    const entries = Array.from({ length: 24 }, (_, i) =>
      assistantEntry({ id: `virt-sel-${i}`, text: `Entry ${String(i).padStart(2, "0")} unique payload` }),
    );
    const inst = await chat({ entries, mouseScrollActive: true, onCopySelection: onCopy }, { height: 8, width: 60 });
    await press(inst, ...Array<string>(20).fill(WHEEL_UP));
    await until(inst, (f) => f.includes("Entry 00 unique payload"));
    await press(inst, "\u001b[<0;1;1M", WHEEL_DOWN.repeat(12), "\u001b[<0;30;7m");
    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]?.[0] as string;
    for (const n of ["00", "05", "10", "18"]) expect(copied).toContain(`Entry ${n} unique payload`);
  });
});

describe("virtual rows and height estimates", () => {
  it.each(["minimal", "balanced", "detailed"] as const)(
    "local command preview, copy, search and pager in %s",
    async (chatDetail) => {
      const store = new SessionStore();
      const s = sid("s");
      store.upsertSession(createSessionState(s, absPath("/repo")));
      const id = store.appendLocalCommand(s, "pwd")!;
      store.updateLocalCommand(s, id, { status: "completed", exitCode: 0, resultText: "local-output" });
      const session = store.getSession(s)!;
      const entry = session.entries[0]!;
      const rows = extractUnmountedVirtualRows(
        [entry],
        virtualOpts(80, { chatDetail }),
        { startIndex: 1, endIndex: 1, virtualized: true },
        0,
        100,
      );
      const text = extractSelectedText([...rows.values()], {
        startRow: 0,
        startCol: 0,
        endRow: rows.size - 1,
        endCol: 79,
      });
      const shown = await renderedRows(entry, 80, { chatDetail });
      expect(rows.size).toBe(shown.length + 1);
      for (const content of [text, shown.join("\n")]) expect(content).toMatch(/local.*pwd.*exit 0[\s\S]*local-output/i);
      expect(findTranscriptMatches([entry], "local-output", "text")).toMatchObject([{ entryId: id, part: "output" }]);
      expect(buildToolCallDocument(listViewableCalls(session)[0]!.toolCall)).toContainEqual(
        expect.objectContaining({ text: "local-output" }),
      );
    },
  );

  const virtualOpts = (width: number, extra: Record<string, unknown> = {}) => ({
    viewportHeight: 8,
    headerRows: 0,
    width,
    chatDetail: "detailed" as const,
    fileIcons: "unicode" as const,
    holdLastEntry: false,
    cache: new WeakMap(),
    ...extra,
  });
  const renderedRows = async (entry: TranscriptEntry, width: number, props: Partial<ChatStreamProps> = {}) =>
    stripAnsi(frameOf(await chat({ entries: [entry], columns: width, ...props }, { width })))
      .trimEnd()
      .split("\n");

  const execCall = tool("x1", {
    name: "run_command",
    title: "npm test",
    kind: "execute",
    rawInput: { CommandLine: "npm test" },
    rawOutput: { output: "one\ntwo" },
  });
  const readCall = tool("r1", { name: "read_file", title: "Read a.ts", kind: "read", locations: ["/ws/a.ts"] });

  it.each([
    {
      name: "fenced code keeps its blank lines",
      entry: assistantEntry({ text: "```ts\nconst first = 1;\n\nconst second = 2;\n```" }),
      width: 60,
      copied: /const first = 1;\n\n +const second = 2;/,
    },
    {
      name: "table and link label (not the URL)",
      entry: assistantEntry({
        text: "| Label | Value |\n| --- | --- |\n| Item | 42 |\n\n[Details](https://example.com)",
      }),
      width: 60,
      extra: { hyperlinksEnabled: true },
      props: { hyperlinksEnabled: true },
      copied: /│ Item\s+│ 42\s+│[\s\S]*Details/,
      notCopied: "https://example.com",
    },
    {
      name: "narrow table card spacer rows",
      entry: assistantEntry({
        text: "| A | B | C | D | E | F |\n|---|---|---|---|---|---|\n|a|b|c|d|e|f|\n|g|h|i|j|k|l|",
      }),
      width: 34,
      copied: /▎ F: f\n\s*\n\s*▎ A: g/,
      alsoShown: true,
    },
    {
      name: "user bubble",
      entry: userEntry("u", "Please summarise the repository layout for me"),
      width: 40,
      copied: /Please summarise/,
    },
    {
      name: "system notice",
      entry: { ...userEntry("s", "Model switched"), role: "system" as const },
      width: 40,
      copied: /· Model switched/,
    },
    {
      name: "minimal tool tally",
      entry: assistantEntry({ text: "Done.", toolCalls: [readCall, execCall] }),
      width: 60,
      extra: { chatDetail: "minimal" },
      props: { chatDetail: "minimal" as const },
      copied: /Read 1 file, ran 1 shell command[\s\S]*Done\./,
    },
    {
      name: "balanced groups",
      entry: assistantEntry({ thought: "hmm", text: "Done.", toolCalls: [readCall, execCall] }),
      width: 60,
      extra: { chatDetail: "balanced" },
      props: { chatDetail: "balanced" as const },
      copied: /Thought[\s\S]*Done\.[\s\S]*Explored 1 file \(a\.ts\)[\s\S]*Ran 1 command \(npm test\)/,
    },
    {
      name: "expanded checklist with empty steps block omitted",
      entry: assistantEntry({
        id: "exp-steps",
        text: "Finished.",
        blocks: [
          { kind: "thought", text: "Checking plan" },
          { kind: "steps", steps: [] },
          {
            kind: "steps",
            steps: Array.from({ length: 14 }, (_, idx) => ({
              title: `Task ${idx + 1}`,
              status: idx < 3 ? ("done" as const) : idx === 3 ? ("in_progress" as const) : ("pending" as const),
            })),
          },
          { kind: "text", text: "Finished." },
        ],
        toolCalls: [readCall, execCall],
      }),
      width: 60,
      extra: { chatDetail: "detailed", transcriptExpanded: true },
      props: { chatDetail: "detailed" as const, transcriptExpanded: true },
      copied: /Tasks 3\/14[\s\S]*Task 4[\s\S]*Finished\./,
    },
  ])(
    "unmounted rows match the mounted render: $name",
    async ({ entry, width, extra, props, copied, notCopied, alsoShown }) => {
      const rows = extractUnmountedVirtualRows(
        [entry],
        virtualOpts(width, extra),
        { startIndex: 1, endIndex: 1, virtualized: true },
        0,
        100,
      );
      const text = extractSelectedText([...rows.values()], {
        startRow: 0,
        startCol: 0,
        endRow: rows.size - 1,
        endCol: width - 1,
      });
      expect(text).toMatch(copied);
      if (notCopied) expect(text).not.toContain(notCopied);
      const shown = await renderedRows(entry, width, props);
      expect(rows.size).toBe(shown.length + 1);
      if (alsoShown) expect(shown.join("\n")).toMatch(copied);
    },
  );

  it.each([
    { name: "word-wrapped user bubble", entry: userEntry("u-wordwrap", "abc defghijklmnopq rs"), width: 20 },
    {
      name: "thought and answer",
      entry: assistantEntry({ thought: "a thought that wraps past twenty columns", text: "answer" }),
      width: 20,
    },
    {
      name: "heading, blockquote, table and code",
      entry: assistantEntry({
        text: "#### Summary\n> Important note\n\n| File | Status |\n| --- | --- |\n| App.tsx | Ready |\n\n```ts\nconst ok = true;\n```",
      }),
      width: 72,
    },
    {
      name: "narrow table cards",
      entry: assistantEntry({ text: "| A | B | C | D |\n| - | - | - | - |\n| 1 | 2 | 3 | 4 |" }),
      width: 22,
    },
  ])("estimateEntryRows matches the mounted render: $name", async ({ entry, width }) => {
    const estimated = estimateEntryRows(entry, width, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
    });
    expect(estimated).toBe((await renderedRows(entry, width)).length + 1);
  });

  it("estimateEntryRows accounts for wrapping, detail level and expansion, with a per-option cache", () => {
    const opts = { fileIcons: "unicode" as const, stripChoices: false };
    const richEntry: TranscriptEntry = {
      id: "rich-1",
      role: "assistant",
      text: "Here is code:\n```ts\nconst x = 1;\nconst y = 2;\n```",
      toolCalls: [
        {
          ...execCall,
          toolCallId: "tc-1",
          locations: ["/ws/src/app.ts"],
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
    expect(estimateEntryRows(richEntry, 80, { ...opts, chatDetail: "detailed" })).toBeGreaterThan(
      estimateEntryRows(richEntry, 80, { ...opts, chatDetail: "minimal" }),
    );
    expect(
      estimateEntryRows(richEntry, 80, { ...opts, chatDetail: "balanced", transcriptExpanded: true }),
    ).toBeGreaterThan(estimateEntryRows(richEntry, 80, { ...opts, chatDetail: "balanced", transcriptExpanded: false }));
    const longUser = userEntry(
      "u-wrap",
      "This is a deliberately long prompt that wraps across multiple lines inside narrow terminals",
    );
    expect(estimateEntryRows(longUser, 30, { ...opts, chatDetail: "detailed" })).toBeGreaterThan(
      estimateEntryRows(longUser, 100, { ...opts, chatDetail: "detailed" }),
    );

    const cache = new WeakMap<TranscriptEntry, Map<string, number>>();
    const entries = Array.from({ length: 20 }, (_, i) =>
      i === 10 ? richEntry : assistantEntry({ id: `e-${i}`, text: `Row ${i}` }),
    );
    const win = (chatDetail: "detailed" | "minimal") =>
      computeVirtualWindow(entries, { ...virtualOpts(80), viewportHeight: 10, scrollTop: 0, chatDetail, cache });
    expect(win("detailed").totalEntryRows).toBeGreaterThan(win("minimal").totalEntryRows);
    expect(cache.get(richEntry)?.size).toBeGreaterThanOrEqual(2);
  });

  it.each([
    { count: 12, virtualized: false },
    { count: 13, virtualized: true },
    { count: 200, virtualized: true },
  ])("computeVirtualWindow over $count entries: virtualized=$virtualized", ({ count, virtualized }) => {
    const entries = Array.from({ length: count }, (_, i) =>
      assistantEntry({ id: `e${i}`, text: `Line ${i}\nDetail ${i}` }),
    );
    const win = computeVirtualWindow(entries, { ...virtualOpts(80), viewportHeight: 6, scrollTop: null });
    expect(win.virtualized).toBe(virtualized);
    expect(win.endIndex).toBe(count);
    expect(win.bottomSpacerRows).toBe(0);
    if (virtualized) {
      expect(win.endIndex - win.startIndex).toBeLessThan(Math.min(count, 8));
      expect(win.topSpacerRows).toBeGreaterThan(0);
    } else {
      expect(win.startIndex).toBe(0);
      expect(win.topSpacerRows).toBe(0);
    }
  });

  it("resizing width or toggling chatDetail invalidates cached heights and keeps the tail pinned", async () => {
    const entries: TranscriptEntry[] = Array.from({ length: 60 }, (_, i) => {
      const text = `Entry ${i}: This response contains enough words to wrap across narrow terminal columns cleanly`;
      return {
        id: `rf-${i}`,
        role: "assistant",
        text,
        toolCalls: [
          tool(`tc-${i}`, {
            name: "run_command",
            title: `echo ${i}`,
            summary: `Command ${i}`,
            kind: "execute",
            locations: [`/ws/file-${i}.ts`],
            rawInput: { CommandLine: `echo ${i}` },
            rawOutput: { output: `out-a-${i}\nout-b-${i}` },
          }),
        ],
        blocks: [
          { kind: "thought", text: `Thought ${i} reasoning` },
          { kind: "tool_call", toolCallId: `tc-${i}` },
          { kind: "text", text },
        ],
      };
    });
    const view = (opts: {
      width: number;
      chatDetail: "detailed" | "minimal";
      fileIcons?: "unicode" | "off";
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
    const inst = await mount(view({ width: 100, chatDetail: "detailed" }));
    const rerender = async (node: React.ReactElement, marker = "Entry 59:") => {
      await act(async () => {
        inst.rerender(node);
      });
      return tailPinned(marker);
    };
    const tailPinned = async (marker: string) => {
      const frame = await until(inst, (f) => f.includes(marker));
      expect(frame).not.toMatch(/more lines/);
      const lines = frame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(20);
      expect(lines.findLastIndex((l) => l.trim().length > 0)).toBeGreaterThanOrEqual(17);
      return frame;
    };
    await tailPinned("Entry 59:");
    const narrow = await rerender(view({ width: 40, chatDetail: "detailed" }));
    expect(narrow).toContain("columns cleanly");
    expect(narrow).toContain("Thought 59 reasoning");
    expect(await rerender(view({ width: 40, chatDetail: "minimal" }))).not.toContain("Thought 59 reasoning");
    const headerNode = React.createElement(Header, {
      session: makeSession({ title: "Non-sticky Header" }),
      showMascot: false,
      mode: "compact",
    });
    await rerender(view({ width: 40, chatDetail: "minimal", fileIcons: "off", headerNode }));
    const activeTurn = assistantEntry({
      id: "live-turn",
      text: "Streaming reply that grows across several wrapped lines in a narrow 40-column viewport ending with TAIL_END_MARKER",
    });
    await rerender(view({ width: 40, chatDetail: "minimal", activeTurn }), "TAIL_END_MARKER");
    await rerender(view({ width: 80, chatDetail: "minimal" }));

    await press(inst, ...Array<string>(4).fill(PAGE_UP));
    expect(await until(inst, (f) => /↓ \d+ more lines/.test(f))).not.toContain("Entry 59:");
    await press(inst, ...Array<string>(6).fill(PAGE_DOWN));
    await tailPinned("Entry 59:");
  });

  it("wraps long assistant and system messages inside the viewport without clipping trailing characters", async () => {
    const entries: TranscriptEntry[] = [
      assistantEntry({
        id: "wrap-1",
        text: "8. Footer at ~30 / 60 / 80 / 120 columns, with sticky header on and off (effort moves to prompt border when off)",
      }),
      {
        ...userEntry("wrap-sys", "This is a long system message that wraps cleanly inside a narrow viewport"),
        role: "system",
      },
    ];
    const collapsed = frameOf(await chat({ entries }, { width: 89, height: 10 })).replace(/\s+/g, " ");
    expect(collapsed).toContain("(effort moves to prompt border when off)");
    expect(collapsed).toContain("· This is a long system message that wraps cleanly inside a narrow viewport");
  });
});

describe("message HH:MM timestamps", () => {
  it.each([
    [new Date(2026, 0, 1, 9, 5).getTime(), "09:05"],
    [new Date(2026, 0, 1, 17, 42).getTime(), "17:42"],
    [Number.NaN, ""],
    [Number.POSITIVE_INFINITY, ""],
  ])("formatMessageTime(%s) = %j", (ms, expected) => {
    expect(formatMessageTime(ms)).toBe(expected);
  });

  it("renders HH:MM on user and completed assistant entries only, and counts its row in estimateEntryRows", async () => {
    const tUser = new Date(2026, 0, 1, 9, 5).getTime();
    const tAsst = new Date(2026, 0, 1, 17, 42).getTime();
    const onCopy = vi.fn();
    const withText = (
      id: string,
      role: TranscriptEntry["role"],
      text: string,
      timestamp?: number,
    ): TranscriptEntry => ({
      id,
      role,
      text,
      blocks: role === "system" ? [] : [{ kind: "text", text }],
      toolCalls: [],
      ...(timestamp !== undefined ? { timestamp } : {}),
    });
    const user = withText("ts-u", "user", "Hello timestamp", tUser);
    const asst = withText("ts-a", "assistant", "Done here", tAsst);
    const sys = withText("ts-s", "system", "System notice", tUser);
    const inst = await chat(
      {
        entries: [user, asst, withText("ts-r", "assistant", "Replayed reply"), sys],
        activeTurn: withText("ts-live", "assistant", "Streaming now", tAsst),
        mouseScrollActive: true,
        onCopySelection: onCopy,
      },
      { height: 24, width: 60 },
    );
    const lines = plainLines(inst);
    const plain = lines.join("\n");
    const userTs = lines.find((l) => l.includes("09:05")) ?? "";
    expect(userTs.trim()).toBe("09:05");
    expect(userTs.indexOf("09:05")).toBeGreaterThan(30);
    expect(plain.match(/17:42/g)).toHaveLength(1);
    expect(plain.match(/09:05/g)).toHaveLength(1);

    const row = lines.findIndex((l) => l.includes("Hello timestamp")) + 1;
    await press(inst, `\u001b[<0;1;${row}M`, `\u001b[<32;60;${row}M`, `\u001b[<0;60;${row}m`);
    expect(onCopy).toHaveBeenCalledWith("Hello timestamp");

    const opts = { stripChoices: false, chatDetail: "detailed" as const, fileIcons: "unicode" as const };
    for (const [entry, extra] of [
      [user, 1],
      [asst, 1],
      [sys, 0],
    ] as const) {
      expect(estimateEntryRows(entry, 80, opts)).toBe(
        estimateEntryRows({ ...entry, timestamp: undefined }, 80, opts) + extra,
      );
    }
  });
});

describe("syntax highlighting, inline markdown and GFM tables", () => {
  type Expect = [line: number, kind: string, text: string];
  it.each<[string, string, string[], Expect[]]>([
    [
      "ts keywords, numbers, calls, types and strings",
      "ts",
      ['function greet(name: string) { return "hi"; } const count = 42;'],
      [
        [0, "keyword", "function"],
        [0, "function", "greet"],
        [0, "type", "string"],
        [0, "string", '"hi"'],
        [0, "keyword", "const"],
        [0, "number", "42"],
      ],
    ],
    [
      "string escapes stay inside the string",
      "js",
      ['const s = "a\\"b" + `t`;'],
      [
        [0, "string", '"a\\"b"'],
        [0, "string", "`t`"],
      ],
    ],
    [
      "python",
      "py",
      ["def greet(): return None  # done"],
      [
        [0, "keyword", "def"],
        [0, "function", "greet"],
        [0, "keyword", "None"],
        [0, "comment", "# done"],
      ],
    ],
    [
      "shell",
      "bash",
      ['echo "hi" # note'],
      [
        [0, "keyword", "echo"],
        [0, "string", '"hi"'],
        [0, "comment", "# note"],
      ],
    ],
    [
      "sql keywords in any case and -- comments",
      "sql",
      ["select id FROM users -- all rows"],
      [
        [0, "keyword", "select"],
        [0, "keyword", "FROM"],
        [0, "comment", "-- all rows"],
      ],
    ],
    [
      "yaml keys and literals",
      "yaml",
      ["port: 8080", "debug: on # dev"],
      [
        [0, "type", "port"],
        [0, "number", "8080"],
        [1, "type", "debug"],
        [1, "keyword", "on"],
        [1, "comment", "# dev"],
      ],
    ],
    [
      "toml keys",
      "toml",
      ["name = 'app'"],
      [
        [0, "type", "name"],
        [0, "string", "'app'"],
      ],
    ],
    [
      "json keys and literals",
      "json",
      ['{"name": "x", "ok": true, "n": null}'],
      [
        [0, "type", '"name"'],
        [0, "string", '"x"'],
        [0, "keyword", "true"],
        [0, "keyword", "null"],
      ],
    ],
    [
      "html tags",
      "html",
      ['<div class="a"></div>'],
      [
        [0, "keyword", "<div"],
        [0, "string", '"a"'],
        [0, "keyword", "</div"],
      ],
    ],
    [
      "css block comments",
      "css",
      ["/* c */ display: flex;"],
      [
        [0, "comment", "/* c */"],
        [0, "keyword", "flex"],
      ],
    ],
    [
      "rust",
      "rs",
      ["fn main() -> Vec<u8> {"],
      [
        [0, "keyword", "fn"],
        [0, "function", "main"],
        [0, "type", "Vec"],
        [0, "type", "u8"],
      ],
    ],
    [
      "diff",
      "diff",
      ["--- a/x.ts", "+++ b/x.ts", "@@ -1,2 +1,2 @@", "-old", "+new"],
      [
        [0, "comment", "--- a/x.ts"],
        [2, "diffHunk", "@@ -1,2 +1,2 @@"],
        [3, "diffRemove", "-old"],
        [4, "diffAdd", "+new"],
      ],
    ],
    ...(
      [
        "go func",
        "rust fn",
        "c int",
        "cpp namespace",
        "java class",
        "jsx const",
        "tsx const",
        "ruby def",
        "php function",
        "swift guard",
        "kotlin fun",
        "dockerfile FROM",
        "makefile include",
      ] as const
    ).map((entry) => {
      const [lang, keyword] = entry.split(" ");
      return [lang!, lang!, [keyword!], [[0, "keyword", keyword!]]] as [
        string,
        string,
        string[],
        [number, string, string][],
      ];
    }),
    ["markdown", "md", ["## Title"], [[0, "keyword", "## Title"]]],
    ["unknown fence tags stay plain", "brainfuck", ["const x = 1;"], [[0, "plain", "const x = 1;"]]],
  ])("tokenizes %s", (_name, lang, lines, expected) => {
    const tokens = tokenizeCodeLines(lines, lang, "truecolor");
    for (const [line, kind, text] of expected) {
      expect(tokens[line]).toContainEqual({ kind, text });
    }
  });

  it.each(["truecolor", "none"] as const)(
    "shows elapsed time on live tools and thoughts, stops on completion and unmount (%s)",
    async (colorMode) => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(12000);
      let reducedMotion = colorMode === "none";
      const clock = new AnimationClock({ intervalMs: 100, enabled: () => !reducedMotion });
      const readTool = vi.fn();
      const view = (active: boolean) => (
        <ThemeProvider modelId="gemini-4-neon" colorMode={colorMode}>
          <ThinkingIndicator active={active} startedAt={9000} clock={clock} />
          <ToolCallPill
            toolCall={{
              ...tool("reading", { status: active ? "pending" : "completed" }),
              get startedAt() {
                readTool();
                return 10000;
              },
            }}
            width={80}
            fileIcons="unicode"
            chatDetail="detailed"
            clock={clock}
          />
        </ThemeProvider>
      );
      const inst = await mount(view(true));
      expect(stripAnsi(frameOf(inst))).toContain("3s");
      expect(stripAnsi(frameOf(inst))).toContain("2s");
      await act(async () => {
        readTool.mockClear();
        vi.advanceTimersByTime(500);
      });
      expect(readTool).not.toHaveBeenCalled();
      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      expect(stripAnsi(frameOf(inst))).toContain("5s");
      reducedMotion = true;
      await act(async () => {
        clock.sync();
        vi.advanceTimersByTime(1000);
      });
      expect(stripAnsi(frameOf(inst))).toContain("6s");
      await act(async () => inst.rerender(view(false)));
      expect(stripAnsi(frameOf(inst))).not.toMatch(/\d+s/);
      expect(clock.getSubscriberCount()).toBe(0);
      await act(async () => inst.rerender(view(true)));
      await act(async () => inst.unmount());
      expect(clock.isRunning()).toBe(false);
    },
  );

  it("keeps multiline syntax state within each block, including long unterminated strings", () => {
    for (const [lang, quote, keyword] of [
      ["tsx", "`", "const"],
      ["py", "'''", "def"],
      ["python", '"""', "def"],
    ] as const) {
      const lines = [quote + "start", "", "continued" + quote + " " + keyword, "x"];
      const result = tokenizeCodeLines(lines, lang, "truecolor");
      expect(result[2]?.[0]).toEqual({ kind: "string", text: "continued" + quote });
      expect(result[2]).toContainEqual({ kind: "keyword", text: keyword });
      const long = quote + "x\\".repeat(100000);
      expect(tokenizeCodeLines([long, "more"], lang, "truecolor")[1]).toEqual([{ kind: "string", text: "more" }]);
      expect(tokenizeCodeLines([keyword], lang, "truecolor")[0]?.[0]?.kind).toBe("keyword");
    }
  });

  it("searches visible table cards and invalidates cached rows on resize", () => {
    const entry = assistantEntry({
      id: "cards",
      text: "| Name | Description |\n| --- | --- |\n| Cat | animal |\n| Dog | animal |",
    });
    const cache = new SearchCache();
    const hits = (width: number, query: string) => findTranscriptMatches([entry], query, "text", { cache, width });
    expect(hits(80, "Name")).toHaveLength(1);
    expect(hits(18, "Name")).toHaveLength(2);
    expect(hits(18, "Name: Cat")).toHaveLength(1);
    expect(hits(80, "Name: Cat")).toHaveLength(0);
  });

  it("keeps rendered, selected and virtual table rows aligned after resize", async () => {
    const text = "| Key | Info |\n| --- | --- |\n| **界** | ~~old~~ [read](https://example.org) |";
    const entry = assistantEntry({ id: "table-alignment", text });
    const ref = React.createRef<DOMElement>();
    const view = (width: number) => (
      <Box ref={ref} width={width} flexDirection="column">
        <FormattedMarkdown
          text={text}
          contentWidth={width}
          linkOptions={{ hyperlinksEnabled: false, fileIcons: "unicode", chatDetail: "detailed" }}
        />
      </Box>
    );
    const inst = await mount(view(64));
    for (const width of [64, 14, 64]) {
      await act(async () => inst.rerender(view(width)));
      const rendered = plainLines(inst).map((l) => l.trimEnd());
      expect(extractVisibleLinesFromViewport(ref.current)).toEqual(rendered);
      expect(
        estimateEntryRows(entry, width + 2, { chatDetail: "detailed", fileIcons: "unicode", stripChoices: false }),
      ).toBe(rendered.length + 1);
      expect(rendered.join("")).toContain("界");
    }
    expect(findTranscriptMatches([entry], "example.org", "text")).toHaveLength(1);
    expect(findTranscriptMatches([entry], "~~old~~", "text")).toHaveLength(0);
  });

  it("keeps styled segments and link fallback across table widths", () => {
    for (const hyperlinksEnabled of [true, false]) {
      const format = (cell: string) => tableCellSegments(cell, { hyperlinksEnabled });
      const body = "**bold** ~~old~~ `界` [site](https://example.org)";
      for (const width of [100, 14]) {
        const layout = layoutMarkdownTable(["Name", "Text"], ["left", "right"], [["one", body]], width, format);
        const spans =
          layout.mode === "grid"
            ? layout.lines.flatMap((l) => (l.kind === "row" ? l.segments.flat() : []))
            : layout.lines.flatMap((l) => l.segments);
        expect(spans).toContainEqual(expect.objectContaining({ text: "bold", bold: true }));
        expect(spans).toContainEqual(expect.objectContaining({ text: "old", strike: true }));
        expect(spans).toContainEqual(expect.objectContaining({ text: "界", code: true }));
        expect(spans.some((s) => s.url === "https://example.org")).toBe(hyperlinksEnabled);
        const visible = spans.map((s) => s.text).join("");
        expect(visible.includes("https://example.org")).toBe(!hyperlinksEnabled);
        expect(layout.totalRows).toEqual(layout.lines.length);
      }
    }
  });

  it("threads block comments across lines and short-circuits when color is off", () => {
    const lines = ["/* multi-line", "   comment */ const count = 42;"];
    const colored = tokenizeCodeLines(lines, "ts", "ansi16");
    expect(colored[0]).toEqual([{ kind: "comment", text: "/* multi-line" }]);
    expect(colored[1]?.[0]).toEqual({ kind: "comment", text: "   comment */" });
    expect(colored[1]).toContainEqual({ kind: "keyword", text: "const" });
    expect(tokenizeCodeLines(lines, "ts", "none")[1]).toEqual([{ kind: "plain", text: lines[1] }]);
  });

  it("renders fenced code blocks with full-width truecolor surface geometry, clean ANSI-16/NO_COLOR parity, and exact row/copy/plain parity", () => {
    withChalkColor();
    const codeText = [
      "```ts",
      "const msg = 'hi'; // note",
      "",
      "const wide = '你好世界';",
      "const veryLongIdentifierName = computeSomething(alpha, beta);",
      "```",
    ].join("\n");
    const entry = assistantEntry({ id: "code-surface-1", text: codeText });
    const contentWidth = 34;

    const renderMode = (colorMode: ColorMode, background: "dark" | "light" = "dark") =>
      renderToString(
        <ThemeProvider modelId="gemini-4-neon" colorMode={colorMode} background={background}>
          <Box width={contentWidth} flexDirection="column">
            <FormattedMarkdown
              text={codeText}
              contentWidth={contentWidth}
              linkOptions={{ hyperlinksEnabled: false, fileIcons: "unicode", chatDetail: "detailed" }}
            />
          </Box>
        </ThemeProvider>,
        { columns: contentWidth },
      );

    const truecolorDark = renderMode("truecolor", "dark");
    const truecolorLight = renderMode("truecolor", "light");
    const ansi16 = renderMode("ansi16", "dark");
    const noColor = renderMode("none", "dark");

    const renderedLines = stripAnsi(truecolorDark).split("\n");
    const lightLines = stripAnsi(truecolorLight).split("\n");
    const ansiLines = stripAnsi(ansi16).split("\n");
    const noColorLines = stripAnsi(noColor).split("\n");
    expect(renderedLines.length).toBe(lightLines.length);
    expect(renderedLines.length).toBe(ansiLines.length);
    expect(renderedLines.length).toBe(noColorLines.length);
    const trimmedNoColor = noColorLines.map((line) => line.trimEnd());
    expect(renderedLines.map((line) => line.trimEnd())).toEqual(trimmedNoColor);
    expect(lightLines.map((line) => line.trimEnd())).toEqual(trimmedNoColor);
    expect(ansiLines.map((line) => line.trimEnd())).toEqual(trimmedNoColor);
    expect(noColor).toBe(stripAnsi(noColor));
    expect(renderedLines.some((line) => line.includes("const msg = 'hi'; // note"))).toBe(true);
    expect(renderedLines.some((line) => line.includes("const wide = '你好世界';"))).toBe(true);
    for (const line of renderedLines) {
      expect(cellWidthOf(line)).toBe(contentWidth);
    }
    for (const line of lightLines) {
      expect(cellWidthOf(line)).toBe(contentWidth);
    }
    expect(ansiLines.some((line) => cellWidthOf(line) < contentWidth)).toBe(true);
    expect(noColorLines.some((line) => cellWidthOf(line) < contentWidth)).toBe(true);
    expect(
      estimateEntryRows(entry, contentWidth + 2, {
        chatDetail: "detailed",
        fileIcons: "unicode",
        stripChoices: false,
      }),
    ).toBe(renderedLines.length + 1);

    const copyRef = React.createRef<DOMElement>();
    const copyInst = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor" background="dark">
        <Box ref={copyRef} width={contentWidth} flexDirection="column">
          <FormattedMarkdown
            text={codeText}
            contentWidth={contentWidth}
            linkOptions={{ hyperlinksEnabled: false, fileIcons: "unicode", chatDetail: "detailed" }}
          />
        </Box>
      </ThemeProvider>,
    );
    try {
      const copiedRows = extractVisibleLinesFromViewport(copyRef.current);
      expect(copiedRows.length).toBe(renderedLines.length);
      expect(copiedRows.every((line) => line === line.trimEnd())).toBe(true);
      expect(copiedRows.some((line) => line.includes("const msg = 'hi'; // note"))).toBe(true);
      expect(copiedRows.some((line) => line.includes("const wide = '你好世界';"))).toBe(true);
    } finally {
      copyInst.unmount();
    }

    const plainOutput = Array.from(
      iterateTranscriptPlainLines([entry], {
        width: contentWidth + 2,
        chatDetail: "detailed",
        fileIcons: "unicode",
      }),
    );
    const msgPlainLine = plainOutput.find((line) => line.includes("const msg = 'hi'; // note"));
    expect(msgPlainLine).toBeDefined();
    expect(msgPlainLine).toBe(msgPlainLine!.trimEnd());
    expect(cellWidthOf(msgPlainLine!)).toBeLessThan(contentWidth);
    expect(plainOutput.every((line) => !line.endsWith("  "))).toBe(true);

    const searchMatches = findTranscriptMatches([entry], "// note", "text");
    expect(searchMatches).toHaveLength(1);
    expect(searchMatches[0]?.offset).toBe(18);
    expect(findTranscriptMatches([entry], "const wide", "text")).toMatchObject([{ line: 2, offset: 0 }]);
  });

  it.each([
    ["src/ui/App.tsx", "tsx"],
    ["scripts/run.py", "py"],
    ["deploy/Dockerfile", "shell"],
    ["Makefile", "shell"],
    ["README.unknown", ""],
  ])("langFromFilePath(%s) = %j", (file, lang) => {
    expect(langFromFilePath(file)).toBe(lang);
  });

  it("parses headings h1-h6, italic, strike, blockquotes and lists without italicizing snake_case", () => {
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

  it("lays out GFM tables as grids when wide, shrinks the widest column with wrapping, and stacks cards when narrow", () => {
    const md = [
      "| Name | Score | Notes |",
      "| :--- | ---: | :---: |",
      "| `a | b` | 99 | A\\|B |",
      "| Beta | 85 | OK |",
    ].join("\n");
    const blocks = splitMarkdownBlocks(md);
    expect(blocks).toHaveLength(1);
    const table = blocks[0]!;
    if (table.kind !== "table") throw new Error(`expected a table block, got ${table.kind}`);
    expect(table.headers).toEqual(["Name", "Score", "Notes"]);
    expect(table.alignments).toEqual(["left", "right", "center"]);
    expect(table.rows[0]).toEqual(["`a | b`", "99", "A|B"]);
    const wide = layoutMarkdownTable(table.headers, table.alignments, table.rows, 60);
    expect(wide.mode).toBe("grid");
    expect(wide.totalRows).toBe(6);
    const narrow = layoutMarkdownTable(table.headers, table.alignments, table.rows, 18);
    expect(narrow.mode).toBe("cards");
    expect(narrow.totalRows).toBeGreaterThan(0);

    const long = "a long description that needs wrapping inside a narrower column";
    const shrunk = layoutMarkdownTable(["Status", "Description"], ["left", "left"], [["ok", long]], 40);
    if (shrunk.mode !== "grid") throw new Error("expected a grid");
    expect(shrunk.colWidths[0]).toBe("Status".length);
    expect(shrunk.colWidths[0]! + shrunk.colWidths[1]!).toBeLessThanOrEqual(40 - 7);
    const bodyLines = shrunk.lines.filter((l) => l.kind === "row");
    expect(bodyLines.length).toBeGreaterThan(1);
    expect(bodyLines.map((l) => (l.kind === "row" ? l.cells[1]!.trim() : "")).join(" ")).toBe(long);

    const wrapped = layoutMarkdownTable(
      ["Name", "Text"],
      ["left", "left"],
      [["ok", "one two three four five six seven"]],
      20,
    );
    if (wrapped.mode !== "grid") throw new Error("expected a grid");
    expect(wrapped.lines.filter((line) => line.kind === "row").length).toBeGreaterThan(1);
    for (const line of wrapped.lines) {
      expect(cellWidthOf(tableLineText(line))).toBe(20);
      if (line.kind !== "border")
        expect(line.segments.map((cell) => cellWidthOf(cell.map((s) => s.text).join("")))).toEqual(wrapped.colWidths);
    }

    const partial = splitMarkdownBlocks("| ColA | ColB |\n| val1 | val2 |");
    expect(partial).toHaveLength(1);
    expect(partial[0]?.kind).toBe("text");
  });
});

describe("inline diffs", () => {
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
      tool("tc-edit", {
        name: "edit_file",
        title: "Edit values.ts",
        kind: "edit",
        locations: ["/repo/src/values.ts"],
        diffPaths: ["/repo/src/values.ts"],
        diffs: [{ path: "/repo/src/values.ts", oldText: oldLines, newText: newLines }],
      }),
    ],
  };

  it("keeps the filename and counts when the edit title contains a wide path", async () => {
    const path = `src/${"界".repeat(50)}/target.ts`;
    const call = tool("tc-edit", {
      title: `Edit ${path}`,
      kind: "edit",
      diffs: [{ path, oldText: "before", newText: "after" }],
    });
    const inst = await chat({ entries: [{ ...entry, toolCalls: [call] }], columns: 54 }, { width: 54 });
    expect(stripAnsi(frameOf(inst))).toMatch(/src.*….*target.ts.*\+1 −1/);
  });

  it.each(["none", "truecolor"] as const)("aligns both sides across hidden context in %s", async (mode) => {
    const shared = Array.from({ length: 11 }, (_, i) => `shared${i}`).join("\n");
    const call = tool("tc-edit", {
      kind: "edit",
      title: "Patch",
      diffs: [
        {
          path: `/repo/${"界".repeat(50)}/end.ts`,
          oldText: `gone\n${shared}\nold`,
          newText: `one\ntwo\n${shared}\nnew`,
        },
        { path: "/repo/ok\x1b]52;c;payload\x07\u202e.ts", oldText: null, newText: "fresh" },
      ],
    });
    const inst = await chat(
      { entries: [{ ...entry, toolCalls: [call] }], columns: 54, workspaceRoot: "/repo", transcriptExpanded: true },
      { width: 54 },
      mode,
    );
    const frame = stripAnsi(frameOf(inst));
    expect(frame).toMatch(/界.*….*end.ts.*\+3 −2/);
    expect(frame).toContain("ok\\u202e.ts +1");
    expect(frame).not.toMatch(/payload|\u202e|\/repo\//);
    expect(frame).toContain(" 1    - gone");
    expect(frame).toContain("    2 + two");
    expect(frame).toContain(" 2  3   shared0");
    expect(frame).toMatch(/7 unchanged/);
    expect(frame).toContain("11 12   shared9");
    expect(frame).toContain("13    - old");
    expect(frame).toContain("   14 + new");
    expect(frame).toContain("1 + fresh");
  });

  it.each([
    { chatDetail: "detailed" as const, transcriptExpanded: false, shown: 8, hidden: 16 },
    { chatDetail: "balanced" as const, transcriptExpanded: false, shown: 4, hidden: 20 },
    { chatDetail: "detailed" as const, transcriptExpanded: true, shown: 24, hidden: 0 },
  ])(
    "$chatDetail (expanded=$transcriptExpanded) shows +N −M and $shown of 24 diff lines",
    async ({ chatDetail, transcriptExpanded, shown, hidden }) => {
      const inst = await chat(
        { entries: [entry], workspaceRoot: "/repo", chatDetail, transcriptExpanded, columns: 80 },
        { width: 80 },
        "truecolor",
      );
      const frame = stripAnsi(frameOf(inst));
      expect(frame).toContain("+12 −12");
      expect(frame).toContain("- const value_0 = 0;");
      expect(frame.match(/[-+] const value_\d+/g)).toHaveLength(shown);
      if (hidden > 0) expect(frame).toContain(`+${hidden} more diff lines (ctrl+o to expand)`);
      else expect(frame).not.toContain("more diff lines");
      const estimated = estimateEntryRows(entry, 80, {
        chatDetail,
        fileIcons: "unicode",
        stripChoices: false,
        workspaceRoot: "/repo",
        transcriptExpanded,
      });
      expect(estimated).toBe(frame.trimEnd().split("\n").length + 1);
    },
  );
});

describe("balanced view grouping", () => {
  const read = (id: string, file: string) =>
    tool(id, { name: "read_file", title: `Read ${file}`, kind: "read", locations: [`/repo/src/${file}`] });
  const cmd = (id: string, command: string, extra: Partial<ToolCallRecord> = {}) =>
    tool(id, {
      name: "run_command",
      title: `Run ${id}`,
      kind: "execute",
      rawInput: { CommandLine: command },
      ...extra,
    });
  const other = (id: string, title: string, extra: Partial<ToolCallRecord> = {}) =>
    tool(id, { name: "lookup", title, kind: "other", ...extra });
  const edit = tool("ed", {
    name: "edit_file",
    title: "Edit Header.tsx",
    kind: "edit",
    locations: ["/repo/src/Header.tsx"],
    diffPaths: ["/repo/src/Header.tsx"],
    diffs: [{ path: "/repo/src/Header.tsx", oldText: "const a = 1;", newText: "const a = 2;" }],
  });
  const turn = (...items: Array<ToolCallRecord | string | number | null>): TranscriptEntry => {
    const calls = items.filter((i): i is ToolCallRecord => typeof i === "object" && i !== null);
    return {
      id: "bal",
      role: "assistant",
      text: items.filter((i): i is string => typeof i === "string").join("\n"),
      toolCalls: calls,
      blocks: items.map((i) =>
        typeof i === "string"
          ? { kind: "text" as const, text: i }
          : typeof i === "number"
            ? { kind: "thought" as const, text: "Analyzing code", startedAt: 1000, endedAt: 1000 + i }
            : i === null
              ? { kind: "thought" as const, text: "Analyzing code" }
              : { kind: "tool_call" as const, toolCallId: i.toolCallId },
      ),
    };
  };
  const longCommand = "npm run build -- --filter=@scope/package-name";

  it.each([
    {
      name: "thoughts, explores and commands group; edits and failures stay visible",
      entry: turn(
        18_000,
        read("r1", "Header.tsx"),
        read("r2", "Footer.tsx"),
        tool("s1", { name: "grep", title: "Search", kind: "search" }),
        edit,
        cmd("c1", "npm run build"),
        cmd("c2", "npm test"),
        tool("f1", { name: "run_command", title: "Lint failed", kind: "execute", status: "failed", exitCode: 1 }),
        "Fixed the bug.",
      ),
      shows: [
        "◦ Thought for 18s",
        "Explored 2 files, 1 search (Header.tsx, +1)",
        "Edit Header.tsx",
        "+1 −1",
        "Ran 2 commands (+1 · npm test)",
        "Lint failed",
        "Fixed the bug.",
      ],
      hides: ["Analyzing code", "Read Header.tsx"],
    },
    {
      name: "Ctrl+O expanded shows thought text and every call",
      entry: turn(18_000, read("r1", "Header.tsx"), read("r2", "Footer.tsx"), "Done."),
      expanded: true,
      shows: ["Analyzing code", "Read Header.tsx", "Read Footer.tsx"],
      hides: ["Explored"],
    },
    {
      name: "a middle run of 4 groups collapses",
      entry: turn(edit, read("r1", "a.ts"), cmd("c1", "make"), other("o1", "Lookup docs"), read("r2", "b.ts"), "Done."),
      shows: ["Edit Header.tsx", "… 4 more actions (2 reads, 1 command, 1 tool) · ctrl+o to expand", "Done."],
      hides: ["Explored", "Ran 1 command", "Lookup docs"],
    },
    {
      name: "a middle run of 3 groups stays expanded",
      entry: turn(edit, read("r1", "a.ts"), cmd("c1", "make"), other("o1", "Lookup docs"), "Done."),
      shows: ["Explored 1 file (a.ts)", "Ran 1 command (make)", "• Lookup docs"],
      hides: ["more actions"],
    },
    {
      name: "other tools group under the last label, subagents by role",
      entry: turn(
        other("o1", "Lookup docs"),
        other("o2", "Fetch issue", { summary: "Fetch issue #12" }),
        edit,
        cmd("sa", "x", { subagent: { role: "Code Reviewer" } }),
        "Done.",
      ),
      shows: ["• Ran 2 actions (+1 · Fetch issue #12)", "• Code Reviewer"],
      hides: ["Lookup docs"],
    },
    {
      name: "command labels cut at 32 characters",
      entry: turn(cmd("c1", longCommand), "Done."),
      shows: [`Ran 1 command (${longCommand.slice(0, 31)}…)`],
      hides: [longCommand],
    },
    { name: "sub-second thought", entry: turn(400, "Done."), shows: ["◦ Thought for <1s"] },
    { name: "thought over a minute", entry: turn(65_000, "Done."), shows: ["◦ Thought for 1m 5s"] },
    { name: "whole-minute thought", entry: turn(120_000, "Done."), shows: ["◦ Thought for 2m"], hides: ["2m 0s"] },
    { name: "untimed thought", entry: turn(null, "Done."), shows: ["◦ Thought\n"] },
    {
      name: "a live trailing thought",
      entry: turn(read("r1", "a.ts"), null),
      live: true,
      shows: ["Explored 1 file (a.ts)", "Thinking…"],
      hides: ["◦ Thought"],
    },
  ])("$name", async ({ entry, expanded = false, live = false, shows, hides = [] }) => {
    const props = live ? { activeTurn: entry } : { entries: [entry] };
    const inst = await chat(
      { ...props, workspaceRoot: "/repo", chatDetail: "balanced", transcriptExpanded: expanded },
      undefined,
      "none",
    );
    const frame = stripAnsi(frameOf(inst));
    for (const text of shows) expect(frame).toContain(text);
    for (const text of hides) expect(frame).not.toContain(text);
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
      expect(estimateEntryRows(entry, 40, { chatDetail: "balanced", fileIcons: "unicode", stripChoices: false })).toBe(
        rows + 1,
      );
      inst.unmount();
    }
  });
});

describe("tool calls settled after an interrupt", () => {
  it("shows a call that completed after its turn was interrupted as succeeded", () => {
    const entry = assistantEntry({
      toolCalls: [
        {
          toolCallId: "late",
          name: "bash",
          title: "npm run build",
          kind: "execute",
          status: "completed",
          interrupted: true,
          locations: [],
        },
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
          {
            toolCallId: "e",
            name: "edit",
            title: "Edit a.ts",
            kind: "edit",
            status: "pending",
            interrupted: true,
            locations: [],
          },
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
        {
          toolCallId: "a",
          name: "bash",
          title: "npm run build",
          kind: "execute",
          status: "in_progress",
          interrupted: true,
          locations: [],
        },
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
        {
          toolCallId: "x",
          name: "bash",
          title: "Run",
          kind: "execute",
          status: "completed",
          rawInput: { CommandLine: command },
          locations: [],
        },
      ],
    });
    const frame = renderChat({ entries: [entry], chatDetail: "balanced" });
    expect(frame).toContain("Ran 1 command");
    expect(frame).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|\uFFFD/);
  });

  it("keeps a collapsed command on one row when its title spans lines", () => {
    const entry = assistantEntry({
      toolCalls: [
        {
          toolCallId: "x",
          name: "bash",
          title: "cat <<EOF\nhello\nEOF",
          kind: "execute",
          status: "completed",
          locations: [],
        },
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
    const running = {
      toolCallId: "t",
      name: "bash",
      title: "npm test",
      kind: "execute" as const,
      status: "in_progress" as const,
      locations: [],
    };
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
    "shows the first line and the end of a failed call's result in %s mode",
    (chatDetail) => {
      const frame = renderChat({
        entries: [assistantEntry({ text: "Could not read it.", toolCalls: [failedRead] })],
        chatDetail,
      });
      expect(frame).toContain("Error: file not found");
      expect(frame).toContain("third line");
      expect(frame).toContain("fourth line");
      expect(frame).not.toContain("second line");
      expect(frame).toContain("… +1 line (ctrl+o to expand)");
    },
  );

  const failedRun260 = {
    toolCallId: "r260",
    name: "run_command",
    title: "npm test",
    kind: "execute" as const,
    status: "completed" as const,
    exitCode: 1,
    rawInput: { CommandLine: "npm test" },
    rawOutput: { output: Array.from({ length: 260 }, (_, i) => `row ${i + 1}`).join("\n"), exit_code: 1 },
    locations: [],
  };
  const successRun = {
    ...failedRun260,
    toolCallId: "ok",
    exitCode: 0,
    rawOutput: { output: "first\nsecond\nthird\nfourth\nfifth", exit_code: 0 },
  };

  it.each([
    {
      chatDetail: "minimal" as const,
      expanded: false,
      shows: ["row 1", "row 259", "row 260"],
      hides: ["row 2", "row 258"],
      gap: "… +257 lines (ctrl+o to expand · /view for all)",
    },
    {
      chatDetail: "balanced" as const,
      expanded: false,
      shows: ["row 1", "row 260"],
      hides: ["row 2", "row 258"],
      gap: "… +257 lines",
    },
    {
      chatDetail: "detailed" as const,
      expanded: false,
      shows: ["row 1", "row 259", "row 260"],
      hides: ["row 2", "row 258"],
      gap: "… +257 lines",
    },
    {
      chatDetail: "detailed" as const,
      expanded: true,
      shows: ["row 1", "row 62", "row 251", "row 260"],
      hides: ["row 2", "row 61"],
      gap: "… +60 lines (/view to see them)",
    },
  ])(
    "a failed run of 260 lines in $chatDetail (expanded=$expanded) keeps the first line and the tail",
    async ({ chatDetail, expanded, shows, hides, gap }) => {
      const entry = assistantEntry({ text: "Tests failed.", toolCalls: [failedRun260] });
      const inst = await chat(
        { entries: [entry], chatDetail, transcriptExpanded: expanded, columns: 80 },
        { width: 80, height: 260 },
        "none",
      );
      const frame = stripAnsi(frameOf(inst));
      for (const text of shows) expect(frame).toMatch(new RegExp(`${text}$`, "m"));
      for (const text of hides) expect(frame).not.toMatch(new RegExp(`${text}$`, "m"));
      expect(frame).toContain(gap);
      const estimated = estimateEntryRows(entry, 80, {
        chatDetail,
        fileIcons: "unicode",
        stripChoices: false,
        transcriptExpanded: expanded,
      });
      expect(estimated).toBe(frame.trimEnd().split("\n").length + 1);
    },
  );

  it("keeps the head of a successful run's output and counts the rest", async () => {
    const entry = assistantEntry({ text: "Ran.", toolCalls: [successRun] });
    const inst = await chat(
      { entries: [entry], chatDetail: "detailed", columns: 80 },
      { width: 80, height: 40 },
      "none",
    );
    const frame = stripAnsi(frameOf(inst));
    expect(frame).toMatch(/first\n[^\n]*second\n[^\n]*third\n[^\n]*… \+2 lines \(ctrl\+o to expand\)/);
    expect(frame).not.toContain("fifth");
  });

  it("wraps a long expanded command instead of cutting its last argument", async () => {
    const command = `npx vitest run ${"tests/some/long/path/".repeat(4)}unique-final-arg.test.ts`;
    const run = {
      ...successRun,
      toolCallId: "long",
      summary: "Run the tests",
      rawInput: { CommandLine: `${command}\n  --reporter dot` },
    };
    const entry = assistantEntry({ text: "Ran.", toolCalls: [run] });
    const inst = await chat(
      { entries: [entry], chatDetail: "detailed", transcriptExpanded: true, columns: 60 },
      { width: 60, height: 40 },
      "none",
    );
    const frame = stripAnsi(frameOf(inst));
    expect(frame.replace(/\n\s*/g, "")).toContain("unique-final-arg.test.ts");
    expect(frame).toContain("--reporter dot");
    const estimated = estimateEntryRows(entry, 60, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      transcriptExpanded: true,
    });
    expect(estimated).toBe(frame.trimEnd().split("\n").length + 1);
  });

  it.each(["", "\u001b[31m\u001b[0m", "Command exited with code 1.\nCommand output:\n\u001b[0m"])(
    "uses the failure reason when raw output %j has no visible text",
    (output) => {
      const call = { ...failedRead, rawOutput: { output } };
      const frame = renderChat({ entries: [assistantEntry({ text: "Failed.", toolCalls: [call] })] });
      expect(frame).toContain("fourth line");
      expect(buildToolCallDocument(call).map((line) => line.text)).toContain("fourth line");
    },
  );

  it("spells out hidden format characters in a tool row, its raw output and /view", () => {
    const call = { ...failedRead, title: "cat \u202etxt.exe", rawOutput: { output: "out \u2066x\u2069\nend" } };
    const frame = renderChat({ entries: [assistantEntry({ text: "Failed.", toolCalls: [call] })] });
    expect(frame).toContain("\\u202e");
    expect(frame).not.toMatch(/[\u202e\u2066\u2069]/);
    const doc = buildToolCallDocument(call)
      .map((line) => line.text)
      .join("\n");
    expect(doc).toContain("out \\u2066x\\u2069");
    expect(doc).not.toMatch(/[\u2066\u2069]/);
  });

  it("does not restore terminal controls from a raw path when the sanitized label is empty", () => {
    const path = "\u001b]52;c;payload\u0007";
    const call = { ...failedRead, diffPaths: [path], diffs: [{ path, oldText: null, newText: "safe" }] };
    expect(
      buildToolCallDocument(call)
        .map((line) => line.text)
        .join(" "),
    ).not.toContain("payload");
    expect(toolCallHeader(call).pathLabel ?? "").not.toContain("payload");
  });

  it("preserves output indentation and blank lines after the command preamble", () => {
    const output = "Command exited with code 0.\n\nCommand output:\n    start\n\nend\n\n";
    const lines = buildToolCallDocument({ ...failedRead, rawOutput: { output } });
    expect(lines.map((line) => line.text)).toEqual(["    start", "", "end", ""]);
  });

  it("reports retained and discarded diff lines separately in the row and once in the viewer", () => {
    const call: ToolCallRecord = {
      ...failedRead,
      kind: "edit",
      status: "completed",
      resultText: "",
      diffs: [
        {
          path: "large.ts",
          oldText: null,
          newText: "",
          precomputed: {
            ops: Array.from({ length: 250 }, (_, i) => ({ op: "+", line: `line ${i}` })),
            added: 323,
            removed: 0,
            omittedOps: 73,
          },
        },
      ],
    };
    const frame = renderChat({
      entries: [assistantEntry({ text: "Edited.", toolCalls: [call] })],
      transcriptExpanded: true,
    });
    expect(frame).toContain("large.ts");
    expect(frame).toContain("200 + line 199");
    expect(frame).not.toContain("201 + line 200");
    expect(frame).toMatch(/\+50 more diff lines/);
    expect(frame).toMatch(/73 .*not kept/);
    expect(buildToolCallDocument(call).filter((line) => /73 .*not kept/.test(line.text))).toHaveLength(1);
  });

  it("marks the dropped middle of a long result text without inventing a line count", async () => {
    const cutRead = {
      ...failedRead,
      toolCallId: "cut",
      resultText: "Error head\nmore head\ntail one\ntail end",
      resultTextCut: 10,
    };
    const entry = assistantEntry({ text: "Failed.", toolCalls: [cutRead] });
    const inst = await chat(
      { entries: [entry], chatDetail: "detailed", transcriptExpanded: true, columns: 80 },
      { width: 80, height: 40 },
      "none",
    );
    const frame = stripAnsi(frameOf(inst));
    expect(frame).toContain("Error head");
    expect(frame).toContain("tail end");
    expect(frame).toContain("… (output too long: middle not kept)");
  });

  it("falls back to resultText when oversized raw output is blank", async () => {
    const parsedBlank = parseToolCall({
      toolCallId: "blank-65537",
      name: "run_command",
      title: "Run",
      kind: "execute",
      status: "completed",
      rawOutput: { output: " ".repeat(65_537), exit_code: 1 },
      content: [{ type: "content", content: { type: "text", text: "useful error" } }],
    });
    expect(parsedBlank.outputText).toBeUndefined();
    expect(parsedBlank.outputTextCut).toBeUndefined();

    const blankRecord = {
      ...failedRead,
      toolCallId: "blank-cut",
      outputText: " ".repeat(65_536),
      outputTextCut: 32_768,
      resultText: "useful error",
    };
    const entry = assistantEntry({ text: "Failed.", toolCalls: [parsedBlank, blankRecord] });
    const inst = await chat(
      { entries: [entry], chatDetail: "detailed", transcriptExpanded: true, columns: 80 },
      { width: 80, height: 40 },
      "none",
    );
    const frame = stripAnsi(frameOf(inst));
    expect(frame.match(/useful error/g)).toHaveLength(2);
    expect(frame).not.toContain("… (output too long: middle not kept)");
  });

  it("strips terminal controls from failed command output", () => {
    const failedRun = {
      toolCallId: "r",
      name: "bash",
      title: "npm test",
      kind: "execute" as const,
      status: "completed" as const,
      exitCode: 1,
      rawOutput: {
        output: "\u001b[31mFAIL\u001b[0m\u009b2J src/a.test.ts\n\u001b]8;;http://x\u0007link\u001b]8;;\u0007",
      },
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

  it("shares ingested bounds and loss markers across preview, balanced summary, /view, search and unmounted copy", () => {
    const parsed = parseToolCall({
      toolCallId: "tc-huge-io",
      name: "run_command",
      title: "Build",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: `echo cmd-head\n${"c".repeat(70_000)}\necho cmd-tail`, extra: "z".repeat(70_000) },
      rawOutput: {
        output: `Command exited with code 1.\nCommand output:\nhead-line\n${"😀".repeat(40_000)}\ntail-needle`,
        exit_code: 1,
      },
    });
    expect(parsed.rawInput).toBeUndefined();
    expect(parsed.rawInputOmitted).toBe(true);
    expect(parsed.rawOutput).toBeUndefined();

    const entry = assistantEntry({ text: "Failed.", toolCalls: [parsed] });
    const previewFrame = renderChat({ entries: [entry], chatDetail: "detailed", transcriptExpanded: true });
    expect(previewFrame).toContain("echo cmd-head");
    expect(previewFrame).toContain(COMMAND_LOSS_TEXT);
    expect(previewFrame).toContain("head-line");
    expect(previewFrame).toContain("tail-needle");
    expect(previewFrame).toContain(OUTPUT_LOSS_TEXT);

    const docTexts = buildToolCallDocument(parsed).map((line) => line.text);
    expect(docTexts).toContain("$ echo cmd-head");
    expect(docTexts).toContain(COMMAND_LOSS_TEXT);
    expect(docTexts).toContain("  echo cmd-tail");
    expect(docTexts).toContain("head-line");
    expect(docTexts).toContain(OUTPUT_LOSS_TEXT);
    expect(docTexts).toContain("tail-needle");

    const matches = findTranscriptMatches([entry], "tail-needle", "text");
    expect(matches).toHaveLength(1);
    expect(matches[0]!.part).toBe("output");
    expect(docTexts[matches[0]!.line]).toBe("tail-needle");

    const balancedOk = parseToolCall({
      toolCallId: "tc-bal-cmd",
      name: "run_command",
      title: "Run",
      kind: "execute",
      status: "completed",
      rawInput: { CommandLine: "npm run lint", pad: "x".repeat(70_000) },
      rawOutput: { output: "ok", exit_code: 0 },
    });
    const balancedItems = buildBalancedRenderItems(assistantEntry({ text: "Done.", toolCalls: [balancedOk] }), {
      isStreaming: false,
      stripChoices: false,
    });
    expect(balancedItems.some((item) => item.kind === "action_group" && item.summary.includes("npm run lint"))).toBe(
      true,
    );

    const unmounted = extractUnmountedVirtualRows(
      [entry],
      {
        viewportHeight: 20,
        headerRows: 0,
        width: 80,
        chatDetail: "detailed",
        fileIcons: "unicode",
        holdLastEntry: false,
        cache: new WeakMap(),
        transcriptExpanded: true,
      },
      { startIndex: 1, endIndex: 1, virtualized: true },
      0,
      2000,
    );
    const copied = [...unmounted.values()].map((line) => line.text).join("\n");
    expect(copied).toContain("head-line");
    expect(copied).toContain(OUTPUT_LOSS_TEXT);
    expect(copied).toContain("tail-needle");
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

  const tick = () => flushMicrotasks();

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
    });
    await waitForFrame(
      () => instance.lastFrame() ?? "",
      (f) => f.includes("message 19"),
    );
    await act(async () => {
      instance.stdin.write("\u001b[5~");
    });
    await waitForFrame(
      () => instance.lastFrame() ?? "",
      (f) => /↓ \d+ more lines/.test(f),
    );

    const reply = assistantEntry({ id: "a1", text: "streamed reply", toolCalls: [] });
    await act(async () => {
      instance.rerender(view([...history, userEntry("new", "NEW PROMPT")], reply));
    });
    const frame = await waitForFrame(
      () => instance.lastFrame() ?? "",
      (f) => f.includes("NEW PROMPT") && f.includes("streamed reply") && !/more lines/.test(f),
    );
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
    });
    await waitForFrame(
      () => instance.lastFrame() ?? "",
      (f) =>
        f.includes("FOOTER") &&
        (chatRows < 3
          ? f
              .split("\n")
              .slice(0, chatRows)
              .every((line) => line.trim() === "")
          : f.includes("Thinking")),
    );
    if (mouseInput) {
      await act(async () => {
        instance.stdin.write(mouseInput);
      });
      await flushMicrotasks();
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
    expect(instance.lastFrame() ?? "").toContain("↓ 7 more lines");
    await act(async () => {
      instance.stdin.write("\u001b[5~");
      await tick();
    });
    expect(instance.lastFrame() ?? "").toContain("↓ 14 more lines");
  });

  it("renders a proportional scrollbar, keeps drag-selection offsets clean, and does not occlude the last visible row above the scroll pill", async () => {
    expect(computeScrollbarGeometry({ total: 10, viewport: 10, offset: 0 }).visible).toBe(false);
    expect(computeScrollbarGeometry({ total: 20, viewport: 10, offset: 0, trackHeight: 0 }).visible).toBe(false);
    const atTop = computeScrollbarGeometry({ total: 100, viewport: 10, offset: 0 });
    expect(atTop).toEqual({ visible: true, height: 10, thumbStart: 0, thumbSize: 1 });
    const atBottom = computeScrollbarGeometry({ total: 100, viewport: 10, offset: 90 });
    expect(atBottom).toEqual({ visible: true, height: 10, thumbStart: 9, thumbSize: 1 });
    expect(computeScrollbarGeometry({ total: 100, viewport: 10, offset: 999 }).thumbStart).toBe(9);
    expect(computeScrollbarGeometry({ total: 100, viewport: 10, offset: -50 }).thumbStart).toBe(0);

    const shortEntry = [assistantEntry({ id: "short-sb", text: "fits in viewport" })];
    const shortInst = await chat({ entries: shortEntry }, { height: 8, width: 40 });
    expect(plainLines(shortInst).every((l) => !l.endsWith(SCROLLBAR_THUMB_CHAR))).toBe(true);

    const longLines = Array.from({ length: 24 }, (_, i) => `Row_${String(i + 1).padStart(2, "0")}_payload`);
    const onCopy = vi.fn();
    const longInst = await chat(
      {
        entries: [assistantEntry({ id: "long-sb", text: longLines.join("\n") })],
        mouseScrollActive: true,
        onCopySelection: onCopy,
      },
      { height: 8, width: 40 },
    );

    const bottomRows = plainLines(longInst);
    expect(bottomRows).toHaveLength(8);
    expect(bottomRows.at(-1)?.endsWith(SCROLLBAR_THUMB_CHAR)).toBe(true);
    expect(bottomRows[0]?.endsWith(SCROLLBAR_TRACK_CHAR)).toBe(true);

    await press(longInst, "\u001b[<64;10;4M");
    await until(longInst, (f) => f.includes("↓ 3 more lines"));
    const scrolledRows = plainLines(longInst);
    expect(scrolledRows).toHaveLength(8);
    expect(scrolledRows[7]).toContain("↓ 3 more lines");
    const visibleRowNums = scrolledRows
      .slice(0, 7)
      .map((r) => /Row_(\d+)_payload/.exec(r)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number);
    expect(visibleRowNums).toHaveLength(7);
    expect(visibleRowNums[6]).toBe(visibleRowNums[0]! + 6);
    expect(scrolledRows[6]).not.toContain("more lines");

    await press(longInst, "\u001b[1;5H");
    await until(longInst, (f) => f.includes("Row_01_payload"));
    const topRows = plainLines(longInst);
    expect(topRows[0]?.endsWith(SCROLLBAR_THUMB_CHAR)).toBe(true);
    expect(topRows[6]?.endsWith(SCROLLBAR_TRACK_CHAR)).toBe(true);

    await press(longInst, "\u001b[<0;3;1M", "\u001b[<32;25;1M", "\u001b[<0;25;1m");
    expect(onCopy).toHaveBeenCalledTimes(1);
    const copied = onCopy.mock.calls[0]![0] as string;
    expect(copied).toContain("Row_01_payload");
    expect(copied).not.toContain(SCROLLBAR_THUMB_CHAR);
    expect(copied).not.toContain(SCROLLBAR_TRACK_CHAR);

    const narrowInst = await chat(
      { entries: [assistantEntry({ id: "narrow-sb", text: longLines.join("\n") })] },
      { height: 8, width: 3 },
    );
    expect(plainLines(narrowInst).every((l) => !l.includes(SCROLLBAR_THUMB_CHAR))).toBe(true);
    expect(renderToString(<Scrollbar total={10} viewport={10} offset={0} />)).toBe("");
  });

  it("stabilizes scrollbar visibility when reserving the scrollbar switches a table layout", async () => {
    const tableText = `a|b\n---|---\n${"x".repeat(27)}|y`;
    const entries = [assistantEntry({ id: "table-osc", text: tableText })];
    const streamRef = React.createRef<ChatStreamHandle>();
    const inst = await chat(
      {
        ref: streamRef,
        entries,
        columns: 40,
      },
      { height: 5, width: 40 },
    );
    const frame = inst.lastFrame() ?? "";
    expect(frame).toContain("x".repeat(27));
    expect(frame).toContain("y");
    expect(streamRef.current?.contentWidth()).toBe(39);

    await act(async () => {
      inst.rerender(
        <Box height={10} width={40} flexDirection="column">
          <ChatStream ref={streamRef} entries={entries} activeTurn={null} hideTrailingChoices={false} columns={40} />
        </Box>,
      );
      await tick();
    });
    expect(streamRef.current?.contentWidth()).toBe(40);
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
    expect(splitMarkdownBlocks("~~~python\nx = 1\n~~~")).toEqual([{ kind: "code", lang: "python", lines: ["x = 1"] }]);
    const nested = "````md\n```js\ninner\n```\n````\nafter";
    expect(splitMarkdownBlocks(nested)).toEqual([
      { kind: "code", lang: "md", lines: ["```js", "inner", "```"] },
      { kind: "text", lines: ["", "after"] },
    ]);
    expect(splitMarkdownBlocks("```ts\nconst a = 1;\n~~~\n``")).toEqual([
      { kind: "code", lang: "ts", lines: ["const a = 1;", "~~~", "``"] },
    ]);

    const targets = extractCopyTargets([
      assistantEntry({ id: "n", text: `${nested}\n~~~\ntilde\n~~~`, toolCalls: [] }),
    ]);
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
    expect(parseInlineSegments("    indented  `a  b`")).toEqual([
      { text: "    indented " },
      { text: "a  b", code: true },
    ]);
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
    expect(
      layoutMarkdownTable(["Status", "Description"], ["left", "left"], [["✅ done", "emoji rendering works"]], 24).mode,
    ).toBe("cards");
    expect(
      layoutMarkdownTable(["Status", "Description"], ["left", "left"], [["✅ done", "emoji rendering works"]], 40).mode,
    ).toBe("grid");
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

    const onTruecolorCopy = vi.fn();
    const truecolorCodeEntry = assistantEntry({
      id: "soft-truecolor",
      text: "```ts\nabcdefghijklmnopqrstuvwxyz\nsecondLine\n```",
      toolCalls: [],
    });
    let tcInst!: ReturnType<typeof render>;
    await act(async () => {
      tcInst = render(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor" background="dark">
          <Box width={20} height={8} flexDirection="column">
            <ChatStream
              entries={[truecolorCodeEntry]}
              activeTurn={null}
              hideTrailingChoices={false}
              columns={20}
              onCopySelection={onTruecolorCopy}
            />
          </Box>
        </ThemeProvider>,
      );
      await tick();
    });
    await act(async () => {
      tcInst.stdin.write("\u001b[<0;5;2M");
      tcInst.stdin.write("\u001b[<32;20;4M");
      tcInst.stdin.write("\u001b[<0;20;4m");
      await tick();
    });
    expect(onTruecolorCopy).toHaveBeenCalledWith("abcdefghijklmnopqrstuvwxyz\n    secondLine");
  });

  it("leaves delimiters literal when they cannot open or close a span", () => {
    expect(parseInlineSegments("price is 5*3 and *em*")).toEqual([
      { text: "price is 5*3 and " },
      { text: "em", italic: true },
    ]);
    expect(parseInlineSegments("[](x) and [a](b)")).toEqual([{ text: "[](x) and " }, { text: "a", url: "b" }]);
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
      const text = parseInlineSegments(line)
        .map((seg) => seg.text)
        .join("");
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
    }: {
      width?: number;
      chatDetail?: ChatDetail;
      transcriptExpanded?: boolean;
    }) => (
      <Box width={width} height={11} flexDirection="column">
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
      for (const [lang, lines] of [
        ["", plain],
        ["ts", short],
        [longLang, long],
      ] as const) {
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

describe("tool call viewer (/view) over the real App", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });
  const added = Array.from({ length: 250 }, (_, i) => `added line ${i + 1}`).join("\n");

  async function startViewerApp(
    opts: {
      columns?: number;
      rows?: number;
      stream?: boolean;
      writeClipboardText?: (text: string) => Promise<boolean>;
    } = {},
  ) {
    let finish = () => {};
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-viewer-"));
    const localConfigStore = createLocalConfigStore(path.join(dir, "config.json"));
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sessionId = (msg.params as { sessionId: string }).sessionId;
        const u = (update: Record<string, unknown>) => child.notify("session/update", { sessionId, update });
        if (opts.stream) {
          u({
            sessionUpdate: "tool_call",
            toolCallId: "run",
            kind: "execute",
            title: "Stream",
            status: "in_progress",
            args: { CommandLine: "watch tests" },
            rawOutput: { output: added },
          });
          finish = () => child.respond(msg.id!, { stopReason: "end_turn" });
          return;
        }
        u({
          sessionUpdate: "tool_call",
          toolCallId: "e-big",
          title: "Edit big.ts",
          kind: "edit",
          status: "completed",
          locations: [{ path: "/workspace/app/big.ts" }],
          content: [{ type: "diff", path: "/workspace/app/big.ts", newText: added }],
        });
        u({
          sessionUpdate: "tool_call",
          toolCallId: "x-run",
          title: "npm run lint",
          kind: "execute",
          status: "completed",
          rawInput: { CommandLine: "npm run lint" },
          rawOutput: { output: "out 1\nout 2\n\tout 3 \u001b[31mred\u001b[0m\nout 4\nout 5\n", exit_code: 0 },
        });
        u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    await client.start();
    const sid = await client.createSession(absPath("/workspace/app"));
    store.setActiveSession(sid);
    const tty = await renderTty(
      React.createElement(App, {
        store,
        client,
        workspaceRoot: "/workspace/app",
        localConfigStore,
        ...(opts.writeClipboardText ? { writeClipboardText: opts.writeClipboardText } : {}),
      } as never),
      { columns: opts.columns ?? 100, rows: opts.rows ?? 40 },
    );
    cleanups.push(async () => {
      await tty.unmount();
      await client.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      expect(server.invariantErrors).toEqual([]);
    });
    const type = async (s: string) => {
      await act(async () => {
        tty.stdin.write(s);
      });
    };
    const frame = (predicate: (f: string) => boolean, timeoutMs?: number) =>
      waitForFrame(tty.getLastFrame, predicate, timeoutMs);
    const submit = async (text: string) => {
      await type(text);
      await frame((f) => f.includes(text));
      await type("\r");
    };
    const update = (update: Record<string, unknown>) =>
      act(async () => {
        server.children[0]!.notify("session/update", { sessionId: sid, update });
      });
    return { tty, type, frame, submit, server, store, client, sid, update, finish: () => act(async () => finish()) };
  }

  const viewerOpen = (f: string) => /call \d+\/\d+ · /.test(f);
  const firstAdded = (f: string) =>
    f
      .split("\n")
      .find((l) => /added line \d+/.test(l))
      ?.match(/added line \d+/)?.[0];

  it("starts at the latest hit in view and keeps it when new matches arrive", async () => {
    const { type, frame, store, sid } = await startViewerApp({ rows: 18 });
    const text = "token early\n" + "middle\n".repeat(50) + "token late";
    const entry = assistantEntry({ text });
    await act(async () => store.upsertSession({ ...store.getSession(sid)!, entries: [entry] }));
    await frame((f) => f.includes("token late"));
    await type("\x1b[1;5H");
    await frame((f) => f.includes("token early"));
    await type("\x14");
    await type("token");
    await frame((f) => f.includes("1/2") && f.includes("token early"));
    await act(async () =>
      store.upsertSession({
        ...store.getSession(sid)!,
        activeTurn: assistantEntry({ id: "live", text: "token streaming" }),
      }),
    );
    await frame((f) => f.includes("1/3") && f.includes("token early"));
    await type("\r");
    await frame((f) => f.includes("3/3") && f.includes("token streaming"));
    await type("\x1b[B");
    await frame((f) => f.includes("1/3") && f.includes("token early"));
  });

  it("restores a pinned entry after expanding an earlier thought", async () => {
    const { type, submit, frame, store, sid, tty } = await startViewerApp({ rows: 18 });
    const entries = Array.from({ length: 45 }, (_, i) =>
      assistantEntry({
        id: "id-" + i,
        text: "position " + i + ".",
        thought: i === 2 ? "find this\n" + "detail\n".repeat(40) : undefined,
      }),
    );
    await act(async () => store.upsertSession({ ...store.getSession(sid)!, entries }));
    await frame((f) => f.includes("position 44."));
    await submit("/focus minimal");
    await frame((f) => !f.includes("position 2.") && f.includes("minimal"));
    await type(PAGE_UP);
    const previous = await frame((f) => f.includes("more lines"));
    const first = previous.match(/position \d+\./)?.[0];
    expect(first).toBeDefined();
    await type("\x14");
    await type("find this");
    await frame((f) => f.includes("▶") && f.includes("find this"));
    await type("\x1b[27u");
    await frame((f) => !f.includes("Find:") && f.includes(first!));
    expect(tty.getLastFrame().match(/position \d+\./)?.[0]).toBe(first);
  });

  it("opens a search hit beyond the preview in a live call", async () => {
    const { submit, frame, type, finish } = await startViewerApp({ stream: true });
    await submit("go");
    await frame((f) => f.includes("Stream"));
    await submit("/find added line 250");
    await frame((f) => f.includes("Find:") && f.includes("1/1"));
    await type("\x1b[C");
    await frame((f) => viewerOpen(f) && f.includes("added line 250"));
    await finish();
  });

  it("Ctrl+O shows 200 lines and offers /view, which pages to line 250 and Esc gives back the scrolled transcript", async () => {
    const { type, frame, submit, server } = await startViewerApp();
    await submit("go");
    const collapsed = await frame((f) => f.includes("All done."));
    expect(collapsed).toContain("(ctrl+o to expand · /view for all)");

    await type("\x0f");
    const expanded = await frame((f) => f.includes("added line 200") && f.includes("more diff lines"));
    const hint = expanded.split("\n").find((l) => l.includes("more diff lines"))!;
    expect(hint).toContain("+50 more diff lines (/view to see them)");
    expect(hint).not.toMatch(/ctrl\+o/i);
    expect(expanded).not.toContain("added line 201");

    await type(PAGE_UP);
    const scrolled = await frame((f) => !f.includes("added line 200"));
    const pinned = firstAdded(scrolled);
    expect(pinned).toBeDefined();

    await submit("/view");
    const opened = await frame((f) => viewerOpen(f) && f.includes("Edit big.ts"));
    expect(opened).toContain("call 1/2");
    const measured = vi.spyOn(WrappedDocument.prototype, "rows");
    try {
      await type("\u001b[F");
      await frame((f) => viewerOpen(f) && f.includes("added line 250"));
      expect(measured.mock.calls.map(([index]) => index)).not.toContain(125);
    } finally {
      measured.mockRestore();
    }
    await type("\u001b");
    const back = await frame((f) => !viewerOpen(f));
    expect(firstAdded(back)).toBe(pinned);
    expect(server.prompts.map((p) => JSON.stringify(p.prompt))).not.toContain(expect.stringContaining("/view"));
    expect(server.prompts).toHaveLength(1);
  });

  it("picks the newest call that hides content, moves with [ and ], keeps blank-free output clean, and reports usage and an empty session", async () => {
    const { type, frame, submit, store, sid, server } = await startViewerApp();
    await submit("/view");
    await frame((f) => f.includes("No tool calls to view yet"));
    await submit("/view now");
    await frame((f) => f.includes("Usage: /view"));

    await submit("go");
    await frame((f) => f.includes("All done."));
    await submit("/view");
    const run = await frame((f) => viewerOpen(f) && f.includes("out 5"));
    expect(run).toContain("call 2/2");
    expect(run).toContain("$ npm run lint");
    expect(run).toMatch(/ {2,}out 3 red/);
    await type("[");
    await frame((f) => viewerOpen(f) && f.includes("call 1/2") && f.includes("added line 1"));
    await type("]");
    await frame((f) => viewerOpen(f) && f.includes("call 2/2"));
    await type("[]]");
    await frame((f) => viewerOpen(f) && f.includes("call 2/2"));

    server.children[0]!.requestClient("perm-view", "session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "p1", title: "Run rm", name: "run_command", rawInput: { CommandLine: "rm x" } },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    const taken = await frame((f) => !viewerOpen(f) && f.includes("Run rm"));
    expect(taken).not.toContain("out 5\n");
    expect(store.getSession(sid)?.pendingPermission).not.toBeNull();
  });

  it("accounts for the scrollbar's reserved column when /view picks the newest truncated call", async () => {
    const { frame, submit, store, sid } = await startViewerApp({ columns: 50, rows: 16 });
    const edgeOutput = `EDGE_${"x".repeat(41)}`;
    const entries: TranscriptEntry[] = [
      assistantEntry({ id: "pad", text: "pad line\n".repeat(25) }),
      assistantEntry({
        id: "calls",
        text: "Finished.",
        toolCalls: [
          {
            toolCallId: "tc-old",
            name: "run_command",
            title: "Run old",
            kind: "execute",
            status: "completed",
            locations: [],
            command: "echo old",
            outputText: "old 1\nold 2\nold 3\nold 4\nold 5\nold 6",
            exitCode: 0,
          },
          {
            toolCallId: "tc-edge",
            name: "run_command",
            title: "echo edge",
            kind: "execute",
            status: "completed",
            locations: [],
            command: "echo edge",
            outputText: edgeOutput,
            exitCode: 0,
          },
        ],
      }),
    ];
    await act(async () => store.upsertSession({ ...store.getSession(sid)!, entries }));
    await frame((f) => f.includes("EDGE_") && f.includes(SCROLLBAR_THUMB_CHAR));
    await submit("/view");
    const opened = await frame((f) => viewerOpen(f));
    expect(opened).toContain("call 2/2");
    expect(opened).toContain("echo edge");
  });

  it("keeps a wrapped line visible when resizing removes its previous top row", () => {
    const lines = Array.from({ length: 20 }, (_, i) => ({ text: `line ${i}`, tone: "plain" as const }));
    lines[2]!.text = "wrap ".repeat(18);
    const position = { line: 2, offset: 2 };
    for (const width of [30, 100]) {
      const doc = new WrappedDocument(lines, width);
      const page = pageRows(doc, clampTop(doc, position, 5), 5);
      expect(page[0]?.line).toBe(2);
    }
  });

  it("composes navigation and End in one input chunk, resetting to the top on the next call", async () => {
    const { type, frame, submit } = await startViewerApp();
    await submit("go");
    await frame((f) => f.includes("All done."));
    await submit("/view");
    await frame((f) => f.includes("call 2/2"));
    await type("[\u001b[F");
    const edit = await frame((f) => f.includes("call 1/2"));
    expect(edit).toContain("added line 250");
    await type("]");
    await frame((f) => f.includes("call 2/2"));
    await type("[");
    const first = await frame((f) => f.includes("call 1/2"));
    expect(first).toContain("added line 1");
    expect(first).not.toContain("added line 250");
  });

  it("pins streaming output, follows End through failure and completion, then closes on reset", async () => {
    const { tty, type, frame, submit, store, sid, update, finish } = await startViewerApp({ stream: true });
    await submit("go");
    await frame((f) => f.includes("Stream"));
    await submit("/view");
    await frame((f) => viewerOpen(f) && f.includes("$ watch tests"));
    await type("\u001b[F");
    await frame((f) => viewerOpen(f) && f.includes("added line 250"));
    await type(PAGE_UP);
    const pinned = firstAdded(await frame((f) => viewerOpen(f) && !f.includes("added line 250")));
    expect(pinned).toBeDefined();
    const output = `${added}\nfinal failure`;
    await update({ sessionUpdate: "tool_call_update", toolCallId: "run", rawOutput: { output } });
    await update({
      sessionUpdate: "tool_call",
      toolCallId: "later",
      title: "Other",
      kind: "read",
      status: "completed",
    });
    expect(firstAdded(await frame((f) => f.includes("call 1/2")))).toBe(pinned);
    await tty.resize(70, 32);
    await type("\u001b[F");
    await frame((f) => f.includes("call 1/2") && f.includes("final failure"));
    await update({
      sessionUpdate: "tool_call_update",
      toolCallId: "run",
      status: "completed",
      rawOutput: { output: `${output}\nsummary`, exit_code: 1 },
    });
    await finish();
    await vi.waitFor(() => expect(store.getSession(sid)?.status).toBe("done"));
    await frame((f) => f.includes("call 1/2") && f.includes("summary") && f.includes("exit 1"));
    await act(async () => {
      store.resetTranscript(sid);
    });
    await frame((f) => !viewerOpen(f));
    await type("back in prompt");
    await frame((f) => f.includes("> back in prompt"));
  });

  it("yields to a question without answering it", async () => {
    const { submit, frame, update, finish, server } = await startViewerApp({ stream: true });
    await submit("go");
    await frame((f) => f.includes("Stream"));
    await submit("/view");
    await frame(viewerOpen);
    await update({
      sessionUpdate: "tool_call",
      toolCallId: "ask",
      title: "Ask",
      name: "ask_question",
      status: "pending",
      args: { questions: [{ question: "Which color?", options: ["Red", "Blue"] }] },
    });
    await finish();
    await frame((f) => !viewerOpen(f) && f.includes("Which color?") && f.includes("Blue"));
    expect(server.prompts).toHaveLength(1);
  });

  it("releases input on a session switch even when the new turn reuses call IDs", async () => {
    const { client, store, sid, submit, frame, type } = await startViewerApp();
    await submit("go");
    await frame((f) => f.includes("All done."));
    const other = await client.createSession(absPath("/workspace/app"));
    await client.sendPrompt(other, "another turn");
    await act(async () => {
      store.setActiveSession(sid);
    });
    await submit("/view");
    await frame(viewerOpen);
    await act(async () => {
      store.setActiveSession(other);
    });
    await frame((f) => !viewerOpen(f) && f.includes("another turn"));
    await type("typing again");
    await frame((f) => f.includes("> typing again"));
  });

  it("wraps long rows at a narrow width and follows the tail after End", async () => {
    const { type, frame, submit } = await startViewerApp({ columns: 40, rows: 30 });
    await submit("go");
    await frame((f) => f.includes("All done."));
    await submit("/view");
    await frame((f) => viewerOpen(f) && f.includes("out 1"));
    await type("[");
    await frame((f) => viewerOpen(f) && f.includes("added line 1"));
    await type("\u001b[F");
    const end = await frame((f) => f.includes("added line 250"));
    for (const line of end.split("\n")) expect(cellWidthOf(line)).toBeLessThanOrEqual(40);
    await type("\u001b[A");
    await frame((f) => !f.includes("added line 250"));
    await type("\u001b[H");
    await frame((f) => f.includes("added line 1\n") || /added line 1\s/.test(f));
  });

  it("copies full unwrapped output with loss markers on c, reports copy failure, quotes nonlocal calls as folded paste on a, and blocks quoting local ! calls", async () => {
    const copied: string[] = [];
    let shouldFailCopy = false;
    const writeClipboardText = vi.fn(async (text: string) => {
      if (shouldFailCopy) {
        throw new Error("clipboard unavailable");
      }
      copied.push(text);
      return false;
    });
    const { type, frame, submit, store, sid, server } = await startViewerApp({
      columns: 44,
      rows: 26,
      writeClipboardText,
    });
    await submit("go");
    await frame((f) => f.includes("All done."));

    const longLine = `long-${"x".repeat(60)}-tail`;
    await act(async () => {
      const current = store.getSession(sid)!;
      const truncatedCall: ToolCallRecord = {
        toolCallId: "short-loss",
        name: "run_command",
        title: "short command",
        kind: "execute",
        status: "completed",
        locations: [],
        rawInput: { CommandLine: "echo hi" },
        resultText: `${longLine}\ntail-line`,
        resultTextCut: longLine.length,
        exitCode: 0,
      };
      const localCall: ToolCallRecord = {
        toolCallId: "local-1",
        name: "local_shell",
        title: "ls",
        kind: "execute",
        status: "completed",
        locations: [],
        local: true,
        rawInput: { CommandLine: "ls" },
        rawOutput: { output: "secret-local-file\n", exit_code: 0 },
      };
      store.upsertSession({
        ...current,
        entries: [
          ...current.entries,
          {
            id: "entry-loss",
            role: "assistant",
            text: "",
            toolCalls: [truncatedCall],
            blocks: [{ kind: "tool_call", toolCallId: "short-loss" }],
            timestamp: Date.now(),
          },
          {
            id: "entry-local",
            role: "user",
            local: true,
            text: "!ls",
            toolCalls: [localCall],
            blocks: [{ kind: "tool_call", toolCallId: "local-1" }],
            timestamp: Date.now(),
          },
        ],
      });
    });

    await submit("/view");
    await frame((f) => viewerOpen(f) && f.includes("short command"));

    await type("]");
    await frame((f) => viewerOpen(f) && f.includes("secret-local-file"));

    await type("a");
    await flushMicrotasks();
    expect(viewerOpen(await frame((f) => viewerOpen(f)))).toBe(true);

    await type("c");
    await frame((f) => f.includes("Copied tool output"));
    expect(copied.at(-1)).toContain("secret-local-file");

    await type("[");
    await frame((f) => viewerOpen(f) && f.includes("short command"));

    shouldFailCopy = true;
    await type("c");
    await frame((f) => f.includes("clipboard unavailable"));
    expect(viewerOpen(await frame((f) => viewerOpen(f)))).toBe(true);

    shouldFailCopy = false;
    await type("c");
    await vi.waitFor(() => expect(copied).toHaveLength(2));
    expect(copied[1]).toContain(longLine);
    expect(copied[1]).toContain("middle not kept");

    await type("a");
    await frame((f) => !viewerOpen(f) && f.includes("[Pasted "));
    expect(server.prompts).toHaveLength(1);

    await type("\u001bz");
    await frame((f) => !f.includes("[Pasted "));
  });
});

describe("transcript search", () => {
  const run: ToolCallRecord = {
    toolCallId: "a",
    name: "run_command",
    title: "Verify",
    status: "completed",
    exitCode: 1,
    locations: [],
    rawOutput: { output: "ok\n".repeat(249) + "deep result" },
  };
  const edit: ToolCallRecord = {
    toolCallId: "b",
    name: "edit",
    title: "Edit",
    status: "completed",
    locations: [],
    diffs: [{ path: "one.ts", oldText: "", newText: "inserted" }],
  };
  const entries = [
    assistantEntry({ id: "hidden", text: "secret", hidden: true }),
    assistantEntry({ text: "**Foo** bar\n~~~\n**literal**\n~~~", thought: "idea", toolCalls: [run, edit] }),
    assistantEntry({ id: "user", role: "user", text: "**query**" }),
  ];
  it.each([
    ["foo BAR", "text", "text"],
    ["idea", "text", "thought"],
    ["**literal**", "text", "text"],
    ["**query**", "text", "text"],
    ["result deep", "text", "output"],
    ["inserted", "text", "diff"],
    ["", "failures", "tool"],
    ["", "edits", "tool"],
    ["secret", "text", undefined],
    ["inserted", "failures", undefined],
    ["deep", "edits", undefined],
  ] as const)("finds %s in %s", (query, scope, part) => {
    const hits = findTranscriptMatches(entries, query, scope);
    expect(hits.map((hit) => hit.part)).toEqual(part ? [part] : []);
    if (part === "output") expect(hits[0]).toMatchObject({ entryIndex: 0, line: 249 });
  });

  it("includes the active turn and distinguishes repeats, blocks and calls", () => {
    const a = { ...run, rawOutput: { output: "again again" } };
    const activeTurn = assistantEntry({
      id: "live",
      thought: "again",
      text: "again",
      toolCalls: [
        a,
        { ...a, toolCallId: "other" },
        { ...a, toolCallId: "hidden", name: "update_steps", hasValidSteps: true },
      ],
    });
    const hits = findTranscriptMatches(entries, "again", "text", { activeTurn });
    expect(hits.map((hit) => hit.toolCallId)).toEqual([undefined, undefined, "a", "a", "other", "other"]);
    expect(new Set(hits.map((hit) => hit.key)).size).toBe(6);
  });

  it("marks a hit split across wraps deep in one block", async () => {
    const entries = [assistantEntry({ text: "a".repeat(18 * 24 + 16) + "NEEDLE" })];
    const match = findTranscriptMatches(entries, "needle", "text")[0]!;
    const inst = await chat({ entries, match, columns: 20 }, { width: 20, height: 7 });
    await until(inst, (f) => f.includes("▶") && f.includes("EDLE"));
  });

  it("positions the viewer inside a long wrapped line", () => {
    const doc = new WrappedDocument([{ text: "a".repeat(800) + "needle", tone: "plain" }], 20);
    expect(pageRows(doc, doc.position(0, 800), 1)[0]?.text).toBe("needle");
  });

  it("jumps offscreen, restores a middle anchor and follows the tail again", async () => {
    const ref = React.createRef<ChatStreamHandle>();
    const entries = Array.from({ length: 40 }, (_, i) => assistantEntry({ id: String(i), text: "message-" + i + "." }));
    const inst = await chat({ ref, entries }, { width: 60, height: 10 });
    await until(inst, (f) => f.includes("message-39."));
    await act(async () => ref.current!.scrollToEntry("20", 0));
    const middle = await until(inst, (f) => f.includes("message-20."));
    const saved = ref.current!.getScroll();
    await act(async () => ref.current!.scrollToEntry("2", 0));
    await until(inst, (f) => f.includes("message-2."));
    await act(async () => ref.current!.setScroll(saved));
    await until(inst, (f) => f === middle);
    await act(async () => ref.current!.setScroll(null));
    await until(inst, (f) => f.includes("message-39."));
  });

  it("includes the last visible row above the scroll pill in viewEnd", async () => {
    const ref = React.createRef<ChatStreamHandle>();
    const entries = Array.from({ length: 20 }, (_, i) => assistantEntry({ id: String(i), text: `entry-${i}` }));
    const inst = await chat({ ref, entries }, { width: 60, height: 10 });
    await until(inst, (f) => f.includes("entry-19"));
    await act(async () => ref.current!.scrollToEntry("0", 0));
    const frame = stripAnsi(await until(inst, (f) => f.includes("entry-0") && f.includes("↓")));
    const lines = frame.split("\n");
    const pillIndex = lines.findIndex((line) => line.includes("↓"));
    expect(pillIndex).toBeGreaterThan(0);
    const lastVisibleLine = lines[pillIndex - 1]!.trim();
    const lastEntryIndex = entries.findIndex((entry) => lastVisibleLine.includes(entry.text));
    expect(lastEntryIndex).toBeGreaterThanOrEqual(0);
    expect(ref.current!.viewEnd()).toMatchObject({ index: lastEntryIndex });
    expect(ref.current!.viewEnd().prefix).toContain(entries[lastEntryIndex]!.text.toLowerCase());
  });

  it("renders generated Markdown without throwing, fitting every row within width and preserving visible words", () => {
    const longWord = "tok12345678901234567890";
    const fence = ["```long-language-name", longWord, "```"].join("\n");
    fc.assert(
      fc.property(markdownDocArb, ({ markdown, words, width }) => {
        const cleaned = cleanTranscriptText(markdown, { keepLayout: true, scope: "prose" });
        const frame = renderToString(
          <FormattedMarkdown
            text={cleaned}
            contentWidth={width}
            linkOptions={{ hyperlinksEnabled: false, fileIcons: "unicode", chatDetail: "detailed" }}
          />,
          { columns: width },
        );
        const plain = stripAnsi(frame);
        for (const row of plain.split("\n")) expect(stringWidth(row)).toBeLessThanOrEqual(width);
        const visible = plain.replace(/\n▎ /g, "").match(/tok\d+/g) ?? [];
        expect(new Set(visible)).toEqual(new Set(words));
      }),
      {
        seed: PROPERTY_SEED,
        numRuns: PROPERTY_RUNS,
        examples: [[{ markdown: fence, words: [longWord], width: 20 }]],
      },
    );
  });

  function mergeAdjacentTextBlocks(blocks: readonly MarkdownBlock[]): MarkdownBlock[] {
    const out: MarkdownBlock[] = [];
    for (const block of blocks) {
      const prev = out.at(-1);
      if (block.kind === "text" && prev?.kind === "text") {
        out[out.length - 1] = { kind: "text", lines: [...prev.lines, ...block.lines] };
      } else if (block.kind === "text") {
        out.push({ kind: "text", lines: [...block.lines] });
      } else if (block.kind === "code") {
        out.push({ kind: "code", lang: block.lang, lines: [...block.lines] });
      } else {
        out.push({
          kind: "table",
          headers: [...block.headers],
          alignments: [...block.alignments],
          rows: block.rows.map((r) => [...r]),
        });
      }
    }
    return out;
  }

  it.each<[string, string]>([
    ["blank rows and multiple paragraphs", "Intro line\n\nSecond paragraph\ncontinues\n\n\nThird\n"],
    ["split fence delimiters and nested closing run", "Before\n```ts\nconst x = 1;\n```\nAfter\n~~~sh\necho hi\n~~~\n"],
    [
      "setext underlines after heading, blank line, two-line paragraph and before fence",
      "## Top\nHeading A\n===\n\nLine 1\nLine 2\n---\n\nHeading B\n---\n```js\n1\n```\n",
    ],
    [
      "table headers, separators and closing line",
      "Summary\n\n| Col A | Col B |\n| --- | ---: |\n| 1 | 2 |\n| 3 | 4 |\n\nDone\n",
    ],
    [
      "OSC 8 links and CRLF splits",
      "Check [docs](https://example.test/docs) and https://example.test/a\r\n\r\nNext [file](https://example.test/b)\r\n",
    ],
  ])("incremental markdown matches full parse and rendered frame at every character split: %s", async (_name, doc) => {
    let state: IncrementalMarkdownState | null = null;
    const linkOpts = { hyperlinksEnabled: true, fileIcons: "unicode" as const, chatDetail: "detailed" as const };
    const estimateCache = createMarkdownEstimateCache();
    let streamedInst!: ReturnType<typeof render>;
    await act(async () => {
      streamedInst = render(
        <Box width={60} flexDirection="column">
          <FormattedMarkdown text="" linkOptions={linkOpts} contentWidth={60} entryKey="inc-test" />
        </Box>,
      );
    });

    for (let i = 1; i <= doc.length; i += 1) {
      const prefix = doc.slice(0, i);
      const prevCommitted = state?.committed ?? [];
      const prevGen = state?.generation ?? 0;
      state = updateIncrementalMarkdown(state, prefix);
      expect(state.generation).toBe(prevGen);
      expect(state.committed.length).toBeGreaterThanOrEqual(prevCommitted.length);
      for (let k = 0; k < prevCommitted.length; k += 1) {
        expect(state.committed[k]).toBe(prevCommitted[k]);
        expect(state.committed[k]!.id).toBe(prevCommitted[k]!.id);
      }
      expect(mergeAdjacentTextBlocks(state.blocks)).toEqual(splitMarkdownBlocks(prefix));

      const entry = assistantEntry({ id: "inc-entry", text: prefix, toolCalls: [] });
      const cachedRows = estimateEntryRows(entry, 62, {
        chatDetail: "detailed",
        fileIcons: "unicode",
        stripChoices: false,
        hyperlinksEnabled: true,
        markdownCache: estimateCache,
      });
      const fullRows = estimateEntryRows(entry, 62, {
        chatDetail: "detailed",
        fileIcons: "unicode",
        stripChoices: false,
        hyperlinksEnabled: true,
      });
      expect(cachedRows).toBe(fullRows);

      if (i % 4 === 0 || i === doc.length) {
        await act(async () => {
          streamedInst.rerender(
            <Box width={60} flexDirection="column">
              <FormattedMarkdown text={prefix} linkOptions={linkOpts} contentWidth={60} entryKey="inc-test" />
            </Box>,
          );
        });
        const fullFrame = renderToString(
          <Box width={60} flexDirection="column">
            <FormattedMarkdown text={prefix} linkOptions={linkOpts} contentWidth={60} />
          </Box>,
          { columns: 60 },
        );
        expect(streamedInst.lastFrame()).toBe(fullFrame);
      }
    }

    const finalEntry = assistantEntry({ id: "inc-entry", text: doc, toolCalls: [] });
    const finalFrame = stripAnsi(streamedInst.lastFrame() ?? "");
    const expectedRows = estimateEntryRows(finalEntry, 62, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      hyperlinksEnabled: true,
      markdownCache: estimateCache,
    });
    const unmounted = extractUnmountedVirtualRows(
      [finalEntry],
      {
        viewportHeight: 30,
        headerRows: 0,
        width: 62,
        chatDetail: "detailed",
        fileIcons: "unicode",
        holdLastEntry: false,
        cache: new WeakMap(),
        markdownCache: estimateCache,
        hyperlinksEnabled: true,
      },
      { startIndex: 1, endIndex: 1, virtualized: true },
      0,
      500,
    );
    expect(unmounted.size).toBe(expectedRows);
    expect(finalFrame.trimEnd().split("\n").length).toBeLessThanOrEqual(expectedRows);
  });

  it("reuses completed blocks on append and invalidates on replacement, truncation, width or link-option change", async () => {
    const first = "## Section 1\n\nFirst paragraph.\n\n```ts\nconst a = 1;\n```\n\n";
    const s1 = updateIncrementalMarkdown(null, first);
    expect(s1.committed.length).toBeGreaterThanOrEqual(3);
    const s2 = updateIncrementalMarkdown(s1, `${first}Tail text`);
    expect(s2.generation).toBe(s1.generation);
    for (let i = 0; i < s1.committed.length; i += 1) {
      expect(s2.committed[i]).toBe(s1.committed[i]);
    }

    const truncated = updateIncrementalMarkdown(s2, "## Section 1\n");
    expect(truncated.generation).toBe(s2.generation + 1);
    expect(mergeAdjacentTextBlocks(truncated.blocks)).toEqual(splitMarkdownBlocks("## Section 1\n"));

    const replaced = updateIncrementalMarkdown(s2, "## Different\n\nReplaced body.\n");
    expect(replaced.generation).toBe(s2.generation + 1);
    expect(mergeAdjacentTextBlocks(replaced.blocks)).toEqual(splitMarkdownBlocks("## Different\n\nReplaced body.\n"));

    const linkDoc = "See [example](https://example.test/path/to/page) for details.\n\nSecond paragraph.\n";
    const linkTrue = { hyperlinksEnabled: true, fileIcons: "unicode" as const, chatDetail: "detailed" as const };
    const linkFalse = { hyperlinksEnabled: false, fileIcons: "unicode" as const, chatDetail: "detailed" as const };
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <Box width={70} flexDirection="column">
          <FormattedMarkdown text={linkDoc} linkOptions={linkTrue} contentWidth={70} entryKey="inv" />
        </Box>,
      );
    });
    expect(inst.lastFrame()).toContain("\u001b]8;;https://example.test/path/to/page\u0007");
    await act(async () => {
      inst.rerender(
        <Box width={70} flexDirection="column">
          <FormattedMarkdown text={linkDoc} linkOptions={linkFalse} contentWidth={70} entryKey="inv" />
        </Box>,
      );
    });
    expect(inst.lastFrame()).not.toContain("\u001b]8;;");
    expect(stripAnsi(inst.lastFrame() ?? "")).toContain("example (https://example.test/path/to/page)");

    const cache = createMarkdownEstimateCache();
    const linkEntry = assistantEntry({ id: "inv-e", text: linkDoc, toolCalls: [] });
    const rowsWideTrue = estimateEntryRows(linkEntry, 70, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      hyperlinksEnabled: true,
      markdownCache: cache,
    });
    const rowsNarrowFalse = estimateEntryRows(linkEntry, 24, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      hyperlinksEnabled: false,
      markdownCache: cache,
    });
    const fullNarrowFalse = estimateEntryRows(linkEntry, 24, {
      chatDetail: "detailed",
      fileIcons: "unicode",
      stripChoices: false,
      hyperlinksEnabled: false,
    });
    expect(rowsNarrowFalse).toBe(fullNarrowFalse);
    expect(rowsNarrowFalse).toBeGreaterThan(rowsWideTrue);
  });

  it("detaches committed paragraph, fence, and table strings from historical stream buffers", () => {
    v8.setFlagsFromString("--expose_gc");
    const gc = vm.runInNewContext("gc") as () => void;

    const buildChunks = (kind: "paragraph" | "fence" | "table", count: number): string[] =>
      Array.from({ length: count }, (_, i) => {
        if (kind === "paragraph") {
          return `Paragraph ${i}: ${"word ".repeat(32)}end.\n\n`;
        }
        if (kind === "fence") {
          return `\`\`\`typescript-fence-${i}\nconst item_${i} = "${"x".repeat(120)}";\n\`\`\`\n\n`;
        }
        return `| HeaderAlpha_${i}_${"a".repeat(24)} | HeaderBeta_${i}_${"b".repeat(24)} |\n| --- | --- |\n| CellAlpha_${i}_${"c".repeat(32)} | CellBeta_${i}_${"d".repeat(32)} |\n\n`;
      });

    const measureRetained = (chunks: string[]) => {
      let state: IncrementalMarkdownState | null = null;
      let text = "";
      for (const chunk of chunks) {
        text = `${text}${chunk}`;
        text.indexOf("\u0000");
        state = updateIncrementalMarkdown(state, text);
      }
      const committed = state!.committed;
      state = null;
      text = "";
      gc();
      gc();
      const retainedAfter = process.memoryUsage().heapUsed;
      return { committed, retainedAfter };
    };

    for (const kind of ["paragraph", "fence", "table"] as const) {
      const chunks = buildChunks(kind, 500);
      gc();
      gc();
      const baseline = process.memoryUsage().heapUsed;
      const { committed, retainedAfter } = measureRetained(chunks);
      expect(committed.length).toBeGreaterThanOrEqual(400);
      const retainedBytes = Math.max(0, retainedAfter - baseline);
      expect(retainedBytes).toBeLessThan(4 * 1024 * 1024);
    }
  });

  it("property: incremental markdown matches splitMarkdownBlocks across arbitrary random chunk splits", () => {
    fc.assert(
      fc.property(
        markdownDocArb,
        fc.array(fc.integer({ min: 1, max: 19 }), { minLength: 1, maxLength: 30 }),
        ({ markdown }, stepSizes) => {
          let state: IncrementalMarkdownState | null = null;
          let pos = 0;
          let stepIdx = 0;
          while (pos < markdown.length) {
            const step = stepSizes[stepIdx % stepSizes.length]!;
            stepIdx += 1;
            pos = Math.min(markdown.length, pos + step);
            const prefix = markdown.slice(0, pos);
            const prevCommitted = state?.committed ?? [];
            state = updateIncrementalMarkdown(state, prefix);
            for (let i = 0; i < prevCommitted.length; i += 1) {
              expect(state.committed[i]).toBe(prevCommitted[i]);
            }
            expect(mergeAdjacentTextBlocks(state.blocks)).toEqual(splitMarkdownBlocks(prefix));
          }
        },
      ),
      { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
    );
  });
});
