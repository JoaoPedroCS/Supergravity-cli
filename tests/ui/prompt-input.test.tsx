import { cleanup, render } from "ink-testing-library";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React, { act } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, pressEsc } from "../helpers/ui.js";
import type { ClipboardContent } from "../../src/input/clipboard.js";
import type { EditorResult } from "../../src/input/external-editor.js";
import { ClipboardImageError, IMAGES_UNSUPPORTED_MESSAGE } from "../../src/input/clipboard.js";
import type { WorkspaceEntry, WorkspaceListing } from "../../src/input/workspace-files.js";

const listingOf = (entries: WorkspaceEntry[], extra: Partial<WorkspaceListing> = {}): WorkspaceListing => ({
  entries,
  complete: true,
  source: "git",
  ...extra,
});
import type { AvailableCommand, PromptImage } from "../../src/types/acp.js";
import type { AskQuestionPickerHandle } from "../../src/ui/AskQuestionPicker.js";
import {
  buildHighlightedRuns,
  computeHighlightIndices,
  PromptDropdown,
  type DropdownItem,
} from "../../src/ui/PromptDropdown.js";
import { PromptInput, type PromptInputHandle, type PromptInputProps } from "../../src/ui/PromptInput.js";
import { isCtrlEnterSequence, isShiftEnterSequence } from "../../src/ui/prompt-keys.js";
import { routePromptKey } from "../../src/ui/prompt-key-router.js";
import { EMPTY_STATE } from "../../src/ui/prompt-editing.js";
import { SHORTCUT_GROUPS, SHORTCUTS } from "../../src/ui/shortcuts.js";
import { CHORD_TIMEOUT_MS } from "../../src/ui/use-key-chord.js";
import {
  computeMouseSelection,
  computeVisualRows,
  moveCursorVerticallyVisual,
  visualPointToHit,
} from "../../src/ui/prompt-wrap.js";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";
import { cellWidth } from "../../src/ui/text-layout.js";
import { filterHistoryMatches, formatHistorySearchLine } from "../../src/ui/use-history-search.js";

const ESC = "\u001b";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const R = "\u001b[C";
const L = "\u001b[D";
const BS = "\u007f";
const FWD_DEL = "\u001b[3~";
const ALT_ENTER = "\u001b\r";
const KITTY_SHIFT_ENTER = "\u001b[13;2u";
const CTRL_A = "\u0001";
const CTRL_E = "\u0005";
const CTRL_U = "\u0015";
const CTRL_K = "\u000b";
const CTRL_W = "\u0017";
const CTRL_R = "\u0012";
const CTRL_G = "\u0007";
const CTRL_X = "\u0018";
const CTRL_S = "\u0013";
const CTRL_V = "\u0016";
const ALT_BS = "\u001b\u007f";
const CTRL_LEFT = "\u001b[1;5D";
const CTRL_RIGHT = "\u001b[1;5C";
const SHIFT_LEFT = "\u001b[1;2D";
const SHIFT_RIGHT = "\u001b[1;2C";
const SHIFT_UP = "\u001b[1;2A";
const SHIFT_DOWN = "\u001b[1;2B";
const COPY_KITTY = "\u001b[99;6u";
const COPY_XTERM = "\u001b[27;6;67~";
const CTRL_ENTER = "\u001b[13;5u";
const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;
const mouse = (kind: "press" | "drag" | "release", x: number, y: number) =>
  `\u001b[<${kind === "drag" ? 32 : 0};${x};${y}${kind === "release" ? "m" : "M"}`;
const drag = (from: [number, number], to: [number, number]) => [
  mouse("press", ...from),
  mouse("drag", ...to),
  mouse("release", ...to),
];

const PASTE_12 = Array.from({ length: 12 }, (_, i) => `p${i + 1}`).join("\n");

const PNG_A: PromptImage = { data: "QUFB", mimeType: "image/png" };
const PNG_B: PromptImage = { data: "QkJC", mimeType: "image/png" };
const chipOf = (displayText: string, images: PromptImage[] = [PNG_A], imagesFirst = false) => ({
  images,
  displayText,
  ...(imagesFirst ? { imagesFirst: true } : {}),
});

type Step = string | string[] | { wait: RegExp } | { run: (h: Rendered) => void };

const SAMPLE_COMMANDS: AvailableCommand[] = [
  { name: "goal", description: "Run an autonomous goal", input: { hint: "goal description" } },
  { name: "compact", description: "Compact conversation history" },
];

const SHOT_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const SHOT_IMAGE: PromptImage = { data: SHOT_BYTES.toString("base64"), mimeType: "image/png" };
let SHOT_DIR = "";
let SHOT = "";
const FOLDER_BYTES = {
  launch: Buffer.concat([SHOT_BYTES, Buffer.from([0x0a])]),
  session: Buffer.concat([SHOT_BYTES, Buffer.from([0x0b])]),
};
const folderImage = (which: keyof typeof FOLDER_BYTES): PromptImage => ({
  data: FOLDER_BYTES[which].toString("base64"),
  mimeType: "image/png",
});
let LAUNCH_DIR = "";
let SESSION_DIR = "";
beforeAll(() => {
  SHOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sg-prompt-"));
  SHOT = path.join(SHOT_DIR, "my shot.png");
  fs.writeFileSync(SHOT, SHOT_BYTES);
  LAUNCH_DIR = path.join(SHOT_DIR, "launch");
  SESSION_DIR = path.join(SHOT_DIR, "session");
  fs.mkdirSync(path.join(SESSION_DIR, "sub"), { recursive: true });
  fs.mkdirSync(LAUNCH_DIR);
  fs.writeFileSync(path.join(LAUNCH_DIR, "shot.png"), FOLDER_BYTES.launch);
  fs.writeFileSync(path.join(SESSION_DIR, "shot.png"), FOLDER_BYTES.session);
});
afterAll(() => fs.rmSync(SHOT_DIR, { recursive: true, force: true }));

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

function defaultProps(overrides: Partial<PromptInputProps>): PromptInputProps {
  return {
    isTurnRunning: false,
    availableCommands: [],
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onOpenSwitcher: vi.fn(),
    onForceSend: vi.fn(),
    onOpenHelp: vi.fn(),
    onCycleMode: vi.fn(),
    onAttachError: vi.fn(),
    imagesSupported: true,
    readClipboardImage: vi.fn(async () => PNG_A),
    ...overrides,
  };
}

async function renderInput(overrides: Partial<PromptInputProps> = {}, element?: React.ReactElement) {
  const props = defaultProps(overrides);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(element ?? <PromptInput {...props} />);
  });
  const h = {
    instance,
    props,
    frame: () => plain(instance.lastFrame() ?? ""),
    submits: () => (props.onSubmit as ReturnType<typeof vi.fn>).mock.calls,
    press: async (...steps: Step[]) => {
      for (const step of steps) {
        if (typeof step === "object" && !Array.isArray(step)) {
          if ("wait" in step) await vi.waitFor(() => expect(h.frame()).toMatch(step.wait));
          else await act(async () => step.run(h));
          continue;
        }
        if (step === ESC) {
          await pressEsc(instance.stdin);
          continue;
        }
        await act(async () => {
          for (const part of [step].flat()) instance.stdin.write(part);
        });
      }
    },
    type: (text: string) => h.press(text),
    submit: async (): Promise<unknown> => {
      await h.press("\r");
      return h.submits().at(-1)?.[0];
    },
  };
  return h;
}
type Rendered = Awaited<ReturnType<typeof renderInput>>;
const spy = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

describe("PromptInput slash menu", () => {
  type Row = {
    keys: Step[];
    submits: string[];
    running?: boolean;
    commands?: AvailableCommand[];
    frame?: RegExp;
    notFrame?: RegExp;
  };
  const ROWS: Record<string, Row> = {
    ...Object.fromEntries(
      ["/model", "/mode", "/thought", "/effort"].map((cmd) => [
        `${cmd}⏎ runs the local picker command`,
        { keys: [cmd, "\r"], submits: [cmd] },
      ]),
    ),
    "/model⏎ in one chunk submits at once and clears": {
      keys: [["/model", "\r"]],
      submits: ["/model"],
      notFrame: /> \/model/,
    },
    "/goal fix bug⏎ is sent verbatim": { keys: ["/goal fix bug", "\r"], submits: ["/goal fix bug"] },
    "/ ↓ ↓ ⏎ runs the highlighted no-arg command, never the partial text": {
      keys: ["/", DOWN, DOWN, "\r"],
      submits: ["/model"],
      notFrame: /> \/model/,
    },
    "/comp⏎ completes and runs /compact": { keys: ["/comp", "\r"], submits: ["/compact"] },
    "/perm ⏎ runs /permissions-mode and clears; a second ⏎ sends nothing": {
      keys: ["/perm", "\r", "\r"],
      submits: ["/permissions-mode"],
      notFrame: /> \/perm/,
    },
    "/goa⏎ inserts '/goal ' to edit arguments, '/goal'⏎ too": {
      keys: ["/goa", "\r", "fix bug", "\r", "/goal", "\r"],
      submits: ["/goal fix bug"],
      frame: /> \/goal/,
    },
    "a running turn still submits the highlighted command, not the partial text": {
      running: true,
      keys: ["/comp", "\r", "/", DOWN, DOWN, "\r"],
      submits: ["/compact", "/model"],
    },
    "/perm Tab completes without submitting": {
      keys: ["/perm", "\t"],
      submits: [],
      frame: /> \/permissions-mode\s+│/,
    },
    "/perm Tab ⏎ then runs it": { keys: ["/perm", "\t", "\r"], submits: ["/permissions-mode"] },
    "/permissions ↓ Tab completes the arrow-highlighted row, not index 0": {
      keys: ["/permissions", DOWN, "\t"],
      submits: [],
      frame: /> \/permissions-mode /,
    },
    "/model ↓ ⏎ picks the lower advertised match over the exact local one": {
      commands: [...SAMPLE_COMMANDS, { name: "model-x", description: "Agent model variant" }],
      keys: ["/model", DOWN, "\r"],
      submits: ["/model-x"],
    },
    "/mo lists /model and /permissions-mode but hides /mode": {
      keys: ["/mo"],
      submits: [],
      frame: /\/permissions-mode/,
      notFrame: /^│\s*[❯ ]?\s*\/mode\b/m,
    },
    "/mode⏎ still runs although hidden": { keys: ["/mo", "de", "\r"], submits: ["/mode"] },
    "/model Esc ⏎ submits the exact text": { keys: ["/model", ESC, "\r"], submits: ["/model"] },
    "/hel Esc dismisses the menu but keeps the text": {
      keys: ["/hel", { wait: /Show available commands/ }, ESC],
      submits: [],
      frame: /> \/hel/,
      notFrame: /Show available commands/,
    },
    "/hel Esc p reopens the menu": { keys: ["/hel", ESC, "p"], submits: [], frame: /Show available commands/ },
    "↓ ↓ ↓ ↑ moves the highlight back": {
      commands: [
        { name: "alpha", description: "first" },
        { name: "beta", description: "second" },
      ],
      keys: ["/", DOWN, DOWN, DOWN, UP, "\r"],
      submits: ["/model"],
    },
  };

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    const h = await renderInput({
      isTurnRunning: row.running ?? false,
      availableCommands: row.commands ?? SAMPLE_COMMANDS,
    });
    await h.press(...row.keys);
    expect(h.submits()).toEqual(row.submits.map((s) => [s]));
    if (row.frame) expect(h.frame()).toMatch(row.frame);
    if (row.notFrame) expect(h.frame()).not.toMatch(row.notFrame);
  });
});

describe("PromptDropdown", () => {
  it("shows group headings only for visible groups and shrinks to a tight maxHeightRows", async () => {
    const grouped: DropdownItem[] = [
      { id: "clear", label: "/clear", description: "Start fresh", group: "Supergravity" },
      { id: "compact", label: "/compact", description: "Compact context", group: "agy" },
      { id: "deslop", label: "/deslop", description: "Clean code", group: "Skills" },
    ];
    const many: DropdownItem[] = Array.from({ length: 10 }, (_, i) => ({
      id: `item-${i}`,
      label: `/item-${i}`,
      description: `Item ${i}`,
      group: i < 5 ? "Supergravity" : "agy",
    }));
    const frameOf = async (props: React.ComponentProps<typeof PromptDropdown>) => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(<PromptDropdown {...props} />);
      });
      return plain(instance.lastFrame() ?? "");
    };

    const all = await frameOf({ items: grouped, selectedIndex: 0, columns: 80 });
    for (const heading of ["Supergravity", "agy", "Skills"]) expect(all).toContain(heading);

    const skillsOnly = await frameOf({ items: grouped, selectedIndex: 2, maxVisible: 1, columns: 80 });
    expect(skillsOnly).toContain("Skills");
    expect(skillsOnly).not.toMatch(/Supergravity|agy/);

    const tight = await frameOf({
      items: many,
      selectedIndex: 4,
      maxVisible: 8,
      maxHeightRows: 8,
      columns: 80,
    });
    expect(tight.split("\n").filter((l) => l.length > 0).length).toBeLessThanOrEqual(8);
    expect(tight).toContain("/item-4");
  });

  it("never draws more rows than maxHeightRows, however small", async () => {
    const items: DropdownItem[] = Array.from({ length: 6 }, (_, i) => ({
      id: `item-${i}`,
      label: `/item-${i}`,
      description: `A description long enough to need the footer line ${"x".repeat(60)}`,
      group: i < 3 ? "Supergravity" : "agy",
    }));
    for (let maxHeightRows = 0; maxHeightRows <= 8; maxHeightRows += 1) {
      const { lastFrame } = await renderDropdown({
        items,
        selectedIndex: 4,
        maxHeightRows,
        columns: 60,
      });
      const frame = stripAnsi(lastFrame() ?? "");
      const height = frame === "" ? 0 : frame.split("\n").length;
      expect(height).toBeLessThanOrEqual(maxHeightRows);
      if (maxHeightRows > 0) {
        expect(frame).toContain("/item-4");
      }
    }
  });

  it("keeps the prompt and its slash menu inside a short terminal", async () => {
    for (const rows of [7, 8, 9, 12]) {
      const { instance, type } = await renderInput({ columns: 60, rows });
      await type("/");
      const lines = (instance.lastFrame() ?? "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.some((line) => line.includes("> /"))).toBe(true);
    }
  });
});

describe("PromptInput editing keys", () => {
  const EDITING: Array<[string, Step[], string]> = [
    ["Ctrl+A to line start", ["ab", ALT_ENTER, "cd", CTRL_A], "ab\nXcd"],
    ["Ctrl+E to line end", ["ab", ALT_ENTER, "cd", UP, CTRL_A, CTRL_E], "abX\ncd"],
    [
      "Ctrl+A / Ctrl+E on a long second line",
      ["first line", ALT_ENTER, "second line", L, L, CTRL_A, ">>", CTRL_E, "<<"],
      "first line\n>>second line<<X",
    ],
    ["Ctrl+U kills to line start", ["ab", ALT_ENTER, "cd", L, CTRL_U], "ab\nXd"],
    ["Ctrl+K kills to line end and keeps the newline", ["ab", ALT_ENTER, "cd", UP, CTRL_A, R, CTRL_K], "aX\ncd"],
    ["Ctrl+W deletes the previous word", ["one two", CTRL_W], "one X"],
    ["Alt+Backspace deletes the previous word", ["one two", ALT_BS], "one X"],
    ["kitty Ctrl+Backspace deletes the previous word", ["one two", "\u001b[127;5u"], "one X"],
    [
      "Ctrl+Left / Alt+B / Ctrl+Right / Alt+F jump by word",
      ["one two three", CTRL_LEFT, "\u001bb", "x", CTRL_RIGHT, "y", "\u001bf"],
      "one xtwoy threeX",
    ],
    ["Alt+B / Alt+F", ["one two", "\u001bb", "\u001bb", "\u001bf"], "oneX two"],
    ["Forward Delete removes the char at the cursor and is a no-op at the end", ["abc", FWD_DEL, L, L, FWD_DEL], "aXc"],
    ["\\+Enter and Alt+Enter insert newlines", ["one\\", "\r", "two", ALT_ENTER, "three"], "one\ntwo\nthreeX"],
    ["kitty Shift+Enter inserts a newline", ["a", KITTY_SHIFT_ENTER], "a\nX"],
    ["xterm Shift+Enter inserts a newline", ["a", "\u001b[27;2;13~"], "a\nX"],
    ["raw LF inserts a newline", ["a", "\n"], "a\nX"],
    ["Shift+Enter replaces a selection", ["abcdef", SHIFT_LEFT, SHIFT_LEFT, KITTY_SHIFT_ENTER], "abcd\nX"],
    [
      "bracketed paste is verbatim with CRLF/CR normalized",
      [paste("Error: boom\r\n  at a()\r  at b()")],
      "Error: boom\n  at a()\n  at b()X",
    ],
    ["Ctrl+W deletes a folded paste chip as one word", ["keep ", paste(PASTE_12), CTRL_W], "keep X"],
    [
      "SGR mouse reports insert nothing",
      ["hi", mouse("drag", 10, 3), mouse("release", 10, 3), "[<32;10;3M[<0;10;3m"],
      "hiX",
    ],
    ["Shift+Left selection is replaced by typing", ["abcd", SHIFT_LEFT, SHIFT_LEFT], "abX"],
    ["Shift+Right selection is replaced by typing", ["abcd", L, L, SHIFT_RIGHT], "abXd"],
    [
      "Backspace deletes a selection",
      ["hello there", SHIFT_LEFT, SHIFT_LEFT, SHIFT_LEFT, SHIFT_LEFT, SHIFT_LEFT, BS],
      "hello X",
    ],
    ["Ctrl+Shift+Left selects a word", ["ab cd", "\u001b[1;6D", BS], "ab X"],
    ["plain Left collapses a selection to its start", ["abcd", SHIFT_LEFT, SHIFT_LEFT, L], "abXcd"],
    ["plain Right collapses a selection to its end", ["abcd", L, L, SHIFT_LEFT, R], "abXcd"],
    ["Esc clears a selection when idle", ["abcd", SHIFT_LEFT, ESC], "abcXd"],
    ["? on non-empty input is inserted", ["why", "?"], "why?X"],
    ["Backspace removes a whole emoji, not half a surrogate pair", ["ab\u{1F600}", BS], "abX"],
    ["Left/Right step over a whole emoji", ["x\u{1F600}y", L, L, "Z", R, "W"], "xZ\u{1F600}WXy"],
    ["Forward Delete removes a whole emoji", ["x\u{1F600}y", L, L, FWD_DEL], "xXy"],
    ["Right at the end of the input stays put", ["ab", R, R], "abX"],
    ["? on empty input opens help and is not inserted", ["?", "why", "?"], "why?X"],
  ];

  it.each(EDITING)("%s", async (_name, keys, expected) => {
    const h = await renderInput({ columns: 80 });
    await h.press(...keys, "X", "\r");
    expect(h.submits()).toEqual([[expected]]);
    expect(spy(h.props.onOpenHelp).mock.calls.length).toBe(keys[0] === "?" ? 1 : 0);
    expect(h.props.onOpenSwitcher).not.toHaveBeenCalled();
    expect(h.props.onCancel).not.toHaveBeenCalled();
  });
});

describe("PromptInput image chips", () => {
  const ROWS: Array<[string, Step[], unknown[], RegExp?]> = [
    [
      "two chips are numbered, stripped from the text and listed in displayText",
      ["compare ", CTRL_V, "with ", CTRL_V, { wait: /compare \[Image #1\] with \[Image #2\]/ }, "\r"],
      ["compare with", chipOf("compare [Image #1] with [Image #2] ", [PNG_A, PNG_B])],
    ],
    [
      "an image alone sends empty text, and numbering restarts for the next prompt",
      [CTRL_V, "\r", CTRL_V],
      ["", chipOf("[Image #1] ")],
      /\[Image #1\]/,
    ],
    ["Backspace removes the whole chip and its image", ["look ", CTRL_V, BS, BS, "\r"], ["look "]],
    [
      "←/→ jump over a chip so nothing is typed inside it",
      ["look ", CTRL_V, L, L, "x", R, "y", { wait: /look x\[Image #1\]y/ }, "\r"],
      ["look xy", chipOf("look x[Image #1]y ")],
    ],
    [
      "typed [Image #1] text stays text; a leading chip sets imagesFirst",
      [CTRL_V, "vs [Image #1]", BS, "]", "\r"],
      ["vs [Image #1]", chipOf("[Image #1] vs [Image #1]", [PNG_A], true)],
    ],
    [
      "Forward Delete after a chip removes only the space",
      [CTRL_V, "x", L, L, FWD_DEL, "\r"],
      ["x", chipOf("[Image #1]x", [PNG_A], true)],
    ],
    ["Forward Delete on a chip removes it and its image", [CTRL_V, "x", L, L, FWD_DEL, L, FWD_DEL, "\r"], ["x"]],
    [
      "Ctrl+U drops killed chips",
      ["keep line", ALT_ENTER, "drop ", CTRL_V, "rest", L, L, L, L, CTRL_U, "\r"],
      ["keep line\nrest"],
    ],
    [
      "Ctrl+K drops killed chips and keeps the next line",
      ["head ", CTRL_V, "tail", ALT_ENTER, "next line", UP, CTRL_A, R, R, R, R, R, CTRL_K, "\r"],
      ["head \nnext line"],
    ],
    [
      "Ctrl+W and Alt+Backspace delete a chip as one word",
      ["alpha beta ", CTRL_V, "gamma", CTRL_W, ALT_BS, CTRL_W, "\r"],
      ["alpha "],
    ],
    ["typing over a selected chip drops it", ["see ", CTRL_V, SHIFT_LEFT, SHIFT_LEFT, "it", "\r"], ["see it"]],
  ];

  it.each(ROWS)("%s", async (_name, keys, args, frame) => {
    const images = [PNG_A, PNG_B];
    const h = await renderInput({ readClipboardImage: vi.fn(async () => images.shift() ?? PNG_A) });
    await h.press(...keys);
    expect(h.submits()).toEqual([args]);
    if (frame) expect(h.frame()).toMatch(frame);
    else expect(h.frame()).not.toContain("[Image");
  });
});

describe("PromptInput paste sources", () => {
  const content = (result: ClipboardContent | Error) =>
    vi.fn(async (): Promise<ClipboardContent> => {
      if (result instanceof Error) throw result;
      return result;
    });
  type Row = {
    props: () => Partial<PromptInputProps>;
    keys: Step[];
    attachError?: string;
    submit?: unknown[];
    frame?: RegExp;
    imageReads?: number;
    processCwd?: () => string;
  };
  const ROWS: Record<string, Row> = {
    "a pasted ./ path resolves from the session folder, not the shell's cwd": {
      props: () => ({ workspaceRoot: SESSION_DIR }),
      keys: [paste("./shot.png"), { wait: /\[Image #1\]/ }, "\r"],
      submit: ["", chipOf("[Image #1] ", [folderImage("session")])],
      processCwd: () => LAUNCH_DIR,
    },
    "a pasted ../ path resolves from the session folder": {
      props: () => ({ workspaceRoot: path.join(SESSION_DIR, "sub") }),
      keys: [paste("../shot.png"), { wait: /\[Image #1\]/ }, "\r"],
      submit: ["", chipOf("[Image #1] ", [folderImage("session")])],
      processCwd: () => LAUNCH_DIR,
    },
    "a pasted ./ path with no folder falls back to the shell's cwd": {
      props: () => ({}),
      keys: [paste("./shot.png"), { wait: /\[Image #1\]/ }, "\r"],
      submit: ["", chipOf("[Image #1] ", [folderImage("launch")])],
      processCwd: () => LAUNCH_DIR,
    },
    "Ctrl+V without image support reports it and never reads the image clipboard": {
      props: () => ({ imagesSupported: false }),
      keys: [CTRL_V],
      attachError: IMAGES_UNSUPPORTED_MESSAGE,
      imageReads: 0,
    },
    "a clipboard error is reported and the text is kept": {
      props: () => ({
        readClipboardImage: vi.fn(async () => {
          throw new ClipboardImageError("No image in the clipboard");
        }),
      }),
      keys: ["hi", CTRL_V],
      attachError: "No image in the clipboard",
      frame: /hi/,
    },
    "readClipboardContent image attaches a chip": {
      props: () => ({ readClipboardContent: content({ kind: "image", image: PNG_A }) }),
      keys: ["see ", CTRL_V, { wait: /see \[Image #1\]/ }, "\r"],
      submit: ["see", chipOf("see [Image #1] ")],
    },
    "readClipboardContent text is inserted": {
      props: () => ({ imagesSupported: false, readClipboardContent: content({ kind: "text", text: "hello world" }) }),
      keys: ["say ", CTRL_V, { wait: /say hello world/ }, "\r"],
      submit: ["say hello world"],
    },
    "readClipboardContent text that is an image path attaches the file": {
      props: () => ({ readClipboardContent: content({ kind: "text", text: SHOT }) }),
      keys: [CTRL_V, { wait: /\[Image #1\]/ }, "\r"],
      submit: ["", chipOf("[Image #1] ", [SHOT_IMAGE])],
    },
    "readClipboardContent failure is reported and the text is kept": {
      props: () => ({ readClipboardContent: content(new ClipboardImageError("Clipboard is empty")) }),
      keys: ["hi", CTRL_V],
      attachError: "Clipboard is empty",
      frame: /hi/,
    },
    "readClipboardContent image without support is reported": {
      props: () => ({ imagesSupported: false, readClipboardContent: content({ kind: "image", image: PNG_A }) }),
      keys: [CTRL_V],
      attachError: IMAGES_UNSUPPORTED_MESSAGE,
    },
    "a bracketed-pasted quoted path (as dragged) attaches the file": {
      props: () => ({}),
      keys: () => ["see ", paste(`'${SHOT}'`), { wait: /see \[Image #1\]/ }, "\r"],
      submit: ["see", chipOf("see [Image #1] ", [SHOT_IMAGE])],
    } as unknown as Row,
    "a pasted path without image support stays text and is explained": {
      props: () => ({ imagesSupported: false }),
      keys: () => [paste(SHOT), { wait: /my shot\.png/ }],
      frame: /^(?![\s\S]*\[Image #1\])[\s\S]*my shot\.png/,
      attachError: IMAGES_UNSUPPORTED_MESSAGE,
    } as unknown as Row,
    "an empty bracketed paste reads the clipboard image": {
      props: () => ({}),
      keys: [paste(""), { wait: /\[Image #1\]/ }],
      imageReads: 1,
    },
  };

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    const cwdSpy = row.processCwd ? vi.spyOn(process, "cwd").mockReturnValue(row.processCwd()) : null;
    try {
      await runRow(row);
    } finally {
      cwdSpy?.mockRestore();
    }
  });

  async function runRow(row: Row) {
    const h = await renderInput(row.props());
    const keys = typeof row.keys === "function" ? (row.keys as () => Step[])() : row.keys;
    await h.press(...keys);
    if (row.attachError) {
      await vi.waitFor(() => expect(h.props.onAttachError).toHaveBeenCalledWith(row.attachError));
      expect(h.frame()).not.toContain("[Image");
    } else {
      expect(h.props.onAttachError).not.toHaveBeenCalled();
    }
    if (row.submit) expect(h.submits()).toEqual([row.submit]);
    if (row.frame) expect(h.frame()).toMatch(row.frame);
    if (row.imageReads !== undefined) expect(h.props.readClipboardImage).toHaveBeenCalledTimes(row.imageReads);
    if (!row.attachError) expect(h.frame()).not.toContain(SHOT_DIR);
  }
});

describe("PromptInput late clipboard results", () => {
  async function renderHeld(commands: AvailableCommand[]) {
    let resolve!: (image: PromptImage) => void;
    const held = new Promise<PromptImage>((r) => {
      resolve = r;
    });
    const ref = React.createRef<PromptInputHandle>();
    const askRef = React.createRef<AskQuestionPickerHandle>();
    const props = defaultProps({
      ref,
      availableCommands: commands,
      readClipboardImage: vi.fn(() => held),
      loadPastedImage: vi.fn(() => held),
    });
    function WithCtrlC(): React.JSX.Element {
      useCtrlCExit({ exitWindowMs: 1_000, overlayOpen: false, askOpen: false, promptRef: ref, askRef });
      return <PromptInput {...props} />;
    }
    const h = await renderInput(props, <WithCtrlC />);
    return { ...h, ref, resolve };
  }

  it.each([
    [
      "ref.clear()",
      ["draft ", CTRL_V],
      [{ run: (h: Rendered & { ref: React.RefObject<PromptInputHandle | null> }) => h.ref.current?.clear() }],
      0,
    ],
    ["submit", ["go", CTRL_V], ["\r"], 1],
    ["a no-arg slash command", ["/usage", CTRL_V], ["\r"], 1],
    ["Ctrl+C clearing a pasted image path", ["draft ", "/images/photo.png"], ["\u0003"], 0],
  ] as Array<[string, Step[], Step[], number]>)(
    "drops a result that lands after %s",
    async (_name, before, clear, submits) => {
      const h = await renderHeld([{ name: "usage", description: "usage" }]);
      await h.press(...before);
      if (before.includes("/images/photo.png")) {
        expect(h.props.loadPastedImage).toHaveBeenCalledWith(
          "/images/photo.png",
          expect.objectContaining({ imagesSupported: true }),
        );
      }
      await h.press(...clear.map((s) => (typeof s === "object" && "run" in s ? { run: () => s.run(h) } : s)));
      await act(async () => {
        h.resolve(PNG_A);
      });
      await flushMicrotasks();
      expect(h.submits()).toHaveLength(submits);
      for (const call of h.submits()) expect(call).toHaveLength(1);
      expect(h.frame()).not.toContain("[Image #1]");
    },
  );
});

describe("PromptInput reads in flight when the session changes", () => {
  it.each([
    { row: "a pasted relative image path", keys: [paste("./shot.png")], result: PNG_A },
    { row: "a path that falls back to text", keys: [paste("./shot.png")], result: null },
    { row: "a Ctrl+V clipboard read", keys: [CTRL_V], result: PNG_A },
  ])("drops $row that lands in the next session's draft", async ({ keys, result }) => {
    let resolve!: () => void;
    const held = new Promise<void>((r) => {
      resolve = r;
    });
    const h = await renderInput({
      workspaceRoot: "/a",
      sessionKey: "s-1\u0000/a",
      readClipboardImage: vi.fn(() => held.then(() => PNG_A)),
      loadPastedImage: vi.fn(() => held.then(() => result)),
    });
    await h.press("draft", ...keys);
    expect(keys[0] === CTRL_V ? h.props.readClipboardImage : h.props.loadPastedImage).toHaveBeenCalledOnce();
    await act(async () => {
      h.instance.rerender(<PromptInput {...h.props} workspaceRoot="/b" sessionKey="s-2\u0000/b" />);
    });
    await act(async () => {
      resolve();
      await held;
    });
    await h.submit();
    expect(h.submits()).toEqual([["draft"]]);
  });
});

describe("PromptInput turn and submit keys", () => {
  type Row = {
    running?: boolean;
    keys: Step[];
    cancels?: number;
    forceSends?: unknown[][];
    submits?: unknown[][];
    cycles?: number;
    empties?: number;
    frame?: RegExp;
    notFrame?: RegExp;
    commands?: AvailableCommand[];
    escapeIdles?: number;
    chord?: boolean;
  };
  const ROWS: Record<string, Row> = {
    "Esc when idle never cancels": { keys: [ESC], escapeIdles: 1 },
    "Esc while running cancels": { running: true, keys: [ESC], cancels: 1 },
    "kitty Esc while running cancels": { running: true, keys: ["\u001b[27u"], cancels: 1 },
    "Shift+Tab cycles the mode": { keys: ["\u001b[Z"], cycles: 1 },
    "kitty Shift+Tab cycles the mode": { keys: ["\u001b[9;2u"], cycles: 1 },
    "Ctrl+X while running cancels even with the slash menu open": {
      running: true,
      commands: [{ name: "model", description: "Select model" }],
      keys: ["/mod", CTRL_X],
      cancels: 1,
      frame: /\/mod/,
    },
    "Ctrl+X when idle does nothing": { keys: ["draft", CTRL_X], frame: /draft/ },
    "Ctrl+Enter force-sends the draft with its chips and clears it": {
      running: true,
      keys: ["urgent ", CTRL_V, CTRL_ENTER],
      forceSends: [["urgent", chipOf("urgent [Image #1] ")]],
      notFrame: /urgent/,
    },
    "Ctrl+Enter on an empty prompt while running sends ''": { running: true, keys: [CTRL_ENTER], forceSends: [[""]] },
    "xterm Ctrl+Enter force-sends": {
      running: true,
      keys: ["xterm force", "\u001b[27;5;13~"],
      forceSends: [["xterm force"]],
    },
    "kitty Ctrl+Enter press + release fires once": {
      running: true,
      keys: ["kitty press", "\u001b[13;5:1u", "\u001b[13;5:3u"],
      forceSends: [["kitty press"]],
    },
    "keypad Ctrl+Enter press + release fires once": {
      running: true,
      keys: ["keypad", "\u001b[57414;5:1u", "\u001b[57414;5:3u"],
      forceSends: [["keypad"]],
    },
    "Ctrl+Enter with NumLock on": { running: true, keys: ["numlock", "\u001b[13;133u"], forceSends: [["numlock"]] },
    "raw LF never force-sends": { running: true, keys: ["line1", "\n", "line2", "\r"], submits: [["line1\nline2"]] },
    "Ctrl+X Ctrl+S in one chunk cancels once and force-sends the draft": {
      running: true,
      chord: true,
      keys: ["send now", [CTRL_X, CTRL_S]],
      cancels: 1,
      forceSends: [["send now"]],
    },
    "Ctrl+X, then Ctrl+S after a render, force-sends the draft": {
      running: true,
      chord: true,
      keys: [
        "send now",
        CTRL_X,
        { run: (h) => expect(spy(h.props.onNotice).mock.calls.at(-1)?.[0]).toMatch(/Ctrl\+S/) },
        CTRL_S,
      ],
      cancels: 1,
      forceSends: [["send now"]],
    },
    "Ctrl+X Ctrl+S on an empty prompt sends '' (the queued head)": {
      running: true,
      chord: true,
      keys: [CTRL_X, CTRL_S],
      cancels: 1,
      forceSends: [[""]],
    },
    "Ctrl+X Ctrl+S when idle sends the draft": { chord: true, keys: ["idle", CTRL_X, CTRL_S], forceSends: [["idle"]] },
    "Ctrl+X Ctrl+S on an idle empty prompt sends ''": { chord: true, keys: [CTRL_X, CTRL_S], forceSends: [[""]] },
    "kitty Ctrl+X Ctrl+S press + release fires once": {
      running: true,
      chord: true,
      keys: ["kitty", "\u001b[120;5:1u", "\u001b[120;5:3u", "\u001b[115;5:1u", "\u001b[115;5:3u"],
      cancels: 1,
      forceSends: [["kitty"]],
    },
    "a key after Ctrl+X ends the chord and still types": {
      chord: true,
      keys: ["ab", CTRL_X, "c", CTRL_S],
      frame: /abc/,
    },
    "a paste after Ctrl+X ends the chord": { chord: true, keys: ["ab", CTRL_X, paste("c"), CTRL_S], frame: /abc/ },
    "Ctrl+S alone does nothing": { running: true, chord: true, keys: ["draft", CTRL_S], frame: /draft/ },
    "without chord keys (Agents, no session) Ctrl+X Ctrl+S never sends": {
      running: true,
      keys: ["draft", CTRL_X, CTRL_S],
      cancels: 1,
    },
    "Ctrl+G never sends": { running: true, chord: true, keys: ["draft", CTRL_G], frame: /draft/ },
    "kitty Shift+Enter release is ignored with the slash menu open": {
      commands: [{ name: "model", description: "Switch model" }],
      keys: ["/mo", KITTY_SHIFT_ENTER, "\u001b[13;2:3u", "x", "\r"],
      submits: [["/mo\nx"]],
    },
    "Enter on an empty prompt calls onSubmitEmpty": { keys: ["\r"], empties: 1 },
    "whitespace-only text is never sent": { keys: ["   ", "\r"] },
  };

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    const onSubmitEmpty = vi.fn();
    const onEscapeIdle = vi.fn();
    const h = await renderInput({
      isTurnRunning: row.running ?? false,
      availableCommands: row.commands ?? [],
      onSubmitEmpty,
      onEscapeIdle,
      chordKeys: row.chord ?? false,
      onNotice: vi.fn(),
    });
    await h.press(...row.keys);
    expect(h.props.onCancel).toHaveBeenCalledTimes(row.cancels ?? 0);
    expect(spy(h.props.onForceSend).mock.calls).toEqual(row.forceSends ?? []);
    expect(h.submits()).toEqual(row.submits ?? []);
    expect(h.props.onCycleMode).toHaveBeenCalledTimes(row.cycles ?? 0);
    expect(onSubmitEmpty).toHaveBeenCalledTimes(row.empties ?? 0);
    expect(onEscapeIdle).toHaveBeenCalledTimes(row.escapeIdles ?? 0);
    if (row.frame) expect(h.frame()).toMatch(row.frame);
    if (row.notFrame) expect(h.frame()).not.toMatch(row.notFrame);
  });
});

describe("PromptInput Ctrl+G external editor", () => {
  type Row = {
    keys: Step[];
    edit: (text: string) => EditorResult;
    during?: Step[];
    sees?: string;
    submits?: { text: string; images?: PromptImage[] };
    error?: RegExp;
    frame?: RegExp;
  };
  const ROWS: Record<string, Row> = {
    "an edit replaces the draft with the cursor at the end": {
      keys: ["hello"],
      edit: (t) => ({ kind: "edited", text: `${t} world` }),
      sees: "hello",
      submits: { text: "hello world!" },
    },
    "the editor sees a folded paste expanded, and a multi-line edit comes back": {
      keys: [paste(PASTE_12)],
      edit: (t) => ({ kind: "edited", text: t.replace("p12", "p12\nmore") }),
      sees: PASTE_12,
      submits: { text: `${PASTE_12}\nmore!` },
    },
    "image labels that survive keep their images": {
      keys: ["see ", CTRL_V],
      edit: (t) => ({ kind: "edited", text: `${t}now` }),
      sees: "see [Image #1] ",
      submits: { text: "see [Image #1] now!", images: [PNG_A] },
    },
    "an edit that drops an image label is refused": {
      keys: ["see ", CTRL_V],
      edit: () => ({ kind: "edited", text: "see now" }),
      error: /\[Image #N\] labels/,
      frame: /see \[Image #1\]/,
    },
    "a literal [Image #1] pasted before a real image is ambiguous and refused": {
      keys: [paste(`${PASTE_12}\n[Image #1]`), CTRL_V],
      edit: (t) => ({ kind: "edited", text: `${t} x` }),
      error: /\[Image #N\] labels/,
    },
    "a draft typed while the editor is open wins": {
      keys: ["draft"],
      during: ["x"],
      edit: () => ({ kind: "edited", text: "from editor" }),
      error: /changed while the editor was open/,
      frame: /draftx/,
    },
    "an unchanged file keeps the draft": {
      keys: ["keep"],
      edit: () => ({ kind: "unchanged" }),
      submits: { text: "keep!" },
    },
    "a failed launch shows why and keeps the draft": {
      keys: ["keep"],
      edit: () => ({ kind: "failed", message: "Couldn't start vi" }),
      error: /Couldn't start vi/,
      submits: { text: "keep!" },
    },
  };

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    let finish!: () => void;
    const editDraft = vi.fn(
      (text: string) => new Promise<EditorResult>((resolve) => (finish = () => resolve(row.edit(text)))),
    );
    const h = await renderInput({ isTurnRunning: true, editDraft });
    await h.press(...row.keys, CTRL_G, ...(row.during ?? []), { run: () => finish() });
    expect(editDraft).toHaveBeenCalledTimes(1);
    if (row.sees !== undefined) expect(editDraft.mock.calls[0]![0]).toBe(row.sees);
    if (row.error)
      await vi.waitFor(() => expect(spy(h.props.onAttachError).mock.calls.at(-1)?.[0]).toMatch(row.error!));
    else expect(h.props.onAttachError).not.toHaveBeenCalled();
    if (row.frame) await vi.waitFor(() => expect(h.frame()).toMatch(row.frame!));
    expect(h.props.onForceSend).not.toHaveBeenCalled();
    if (row.submits) {
      await h.press("!", "\r");
      const [text, chip] = h.submits().at(-1) ?? [];
      expect(chip ? (chip as { displayText: string }).displayText : text).toBe(row.submits.text);
      expect((chip as { images?: PromptImage[] } | undefined)?.images).toEqual(row.submits.images);
    }
  });
});

describe("PromptInput ! command mode", () => {
  const CTRL_Y = "\u0019";
  type Row = {
    keys: Step[];
    runs?: string[];
    submits?: string[];
    frame?: RegExp;
    notFrame?: RegExp;
    running?: boolean;
    accept?: boolean;
    history?: string[];
    commands?: AvailableCommand[];
    cancels?: number;
  };
  const ROWS: Record<string, Row> = {
    "a lone ! enters command mode; Enter runs it and leaves the mode": {
      keys: ["!", "ls -la", "\r"],
      runs: ["ls -la"],
      frame: /> /,
    },
    "the mode shows ! and a local-only placeholder": {
      keys: ["!"],
      frame: /! +a local shell command · never sent to agy/,
    },
    "a batched !cmd⏎ on an empty prompt stays text and its Enter is dropped": {
      keys: ["!echo private\r"],
      frame: /> !echo private/,
    },
    "a batched cmd⏎ after ! is text; only a separate Enter runs it": {
      keys: ["!", "echo hi\r", { wait: /! echo hi/ }, "\r"],
      runs: ["echo hi"],
    },
    "a space before ! is ordinary text": { keys: [" !ls", "\r"], submits: [" !ls"] },
    "a mid-line ! is ordinary text": { keys: ["a", "!", "b", "\r"], submits: ["a!b"] },
    "a pasted ! is ordinary text": { keys: [paste("!ls"), "\r"], submits: ["!ls"] },
    "Backspace on an empty command leaves the mode": { keys: ["!", BS, "hi", "\r"], submits: ["hi"] },
    "Esc on an empty command leaves the mode": { keys: ["!", ESC, "hi", "\r"], submits: ["hi"] },
    "a / command opens no slash menu and runs": {
      commands: SAMPLE_COMMANDS,
      keys: ["!", "/usr/bin/true", "\r"],
      runs: ["/usr/bin/true"],
      notFrame: /Run an autonomous goal/,
    },
    "a paste in command mode is text that waits for Enter": { keys: ["!", paste("echo a\necho b")], frame: /! echo a/ },
    "Ctrl+Enter and Ctrl+X Ctrl+S never send a command": {
      running: true,
      keys: ["!", "ls", CTRL_ENTER, CTRL_X, CTRL_S],
      cancels: 1,
      frame: /! ls/,
    },
    "Ctrl+R accepts a command without running it": {
      history: ["prompt"],
      keys: ["!", "echo saved", "\r", "!", CTRL_R, "saved", "\r"],
      runs: ["echo saved"],
      frame: /! echo saved/,
    },
    "↑ recalls commands, not prompts": {
      history: ["prompt one"],
      keys: ["!", "ls", "\r", "!", UP, "\r"],
      runs: ["ls", "ls"],
    },
    "↑ in a prompt never recalls a command": { keys: ["!", "ls", "\r", UP], runs: ["ls"], notFrame: /> ls/ },
    "a refused launch keeps the command": { accept: false, keys: ["!", "ls", "\r"], runs: ["ls"], frame: /! ls/ },
    "Ctrl+U in a command never yanks into a prompt": {
      keys: ["!", "secret", CTRL_U, BS, CTRL_Y, "\r"],
      notFrame: /secret/,
    },
  };

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    const onRunCommand = vi.fn((_command: string) => row.accept ?? true);
    const h = await renderInput({
      isTurnRunning: row.running ?? false,
      availableCommands: row.commands ?? [],
      historyEntries: row.history ?? [],
      chordKeys: true,
      sessionKey: "s1",
      onNotice: vi.fn(),
      onRunCommand,
    });
    await h.press(...row.keys);
    expect(onRunCommand.mock.calls.map((c) => c[0])).toEqual(row.runs ?? []);
    expect(h.submits().map((c) => c[0])).toEqual(row.submits ?? []);
    expect(h.props.onForceSend).not.toHaveBeenCalled();
    expect(h.props.onCancel).toHaveBeenCalledTimes(row.cancels ?? 0);
    if (row.frame) await vi.waitFor(() => expect(h.frame()).toMatch(row.frame!));
    if (row.notFrame) expect(h.frame()).not.toMatch(row.notFrame);
  });

  it("Esc goes to onEscape first, so a running command stops before the turn is cancelled", async () => {
    const onEscape = vi.fn(() => true);
    const h = await renderInput({ isTurnRunning: true, onEscape, onRunCommand: () => true });
    await h.press("draft", ESC);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(h.props.onCancel).not.toHaveBeenCalled();
  });

  it("persists a batched !cmd⏎ ordinary prompt draft across session switches", async () => {
    const slots = new Map<string, ReturnType<NonNullable<PromptInputProps["draftBinding"]>["read"]>>();
    let activeSlot = "s1";
    const draftBinding: NonNullable<PromptInputProps["draftBinding"]> = {
      slotKey: () => activeSlot,
      read: () => slots.get(activeSlot) ?? null,
      write: (next) => {
        if (next) slots.set(activeSlot, next);
        else slots.delete(activeSlot);
      },
    };
    const props = defaultProps({
      draftBinding,
      sessionKey: "s1",
      onRunCommand: vi.fn(() => true),
    });
    const h = await renderInput(props, <PromptInput {...props} />);
    await h.press("!echo sample\r");
    expect(h.frame()).toContain("> !echo sample");
    expect(slots.get("s1")?.value).toBe("!echo sample");

    activeSlot = "s2";
    await act(async () => {
      h.instance.rerender(<PromptInput {...props} sessionKey="s2" />);
    });
    expect(h.frame()).not.toContain("!echo sample");

    activeSlot = "s1";
    await act(async () => {
      h.instance.rerender(<PromptInput {...props} sessionKey="s1" />);
    });
    expect(h.frame()).toContain("> !echo sample");
  });

  it("a command typed in one session waits there and never becomes a prompt in another", async () => {
    const onRunCommand = vi.fn(() => true);
    const h = await renderInput({ sessionKey: "a", onRunCommand });
    await h.press("!", "ls");
    await act(async () => {
      h.instance.rerender(<PromptInput {...h.props} sessionKey="b" onRunCommand={onRunCommand} />);
    });
    await vi.waitFor(() => expect(h.frame()).not.toMatch(/\bls\b/));
    await h.press("\r");
    await act(async () => {
      h.instance.rerender(<PromptInput {...h.props} sessionKey="a" onRunCommand={onRunCommand} />);
    });
    await vi.waitFor(() => expect(h.frame()).toMatch(/! ls/));
    await h.press("\r");
    expect(onRunCommand.mock.calls).toEqual([["ls"]]);
    expect(h.submits()).toEqual([]);
  });
});

describe("PromptInput Ctrl+X chord expiry", () => {
  const EXPIRE: Record<string, (h: Rendered) => Promise<void>> = {
    "just under the timeout (control: still armed)": async () => {
      await act(async () => {
        vi.advanceTimersByTime(CHORD_TIMEOUT_MS - 1);
      });
    },
    "the same turn rerenders (control: still armed)": async (h) => {
      await act(async () => {
        h.instance.rerender(<PromptInput {...h.props} turnKey="turn-1" />);
      });
    },
    "the timeout passes": async () => {
      await act(async () => {
        vi.advanceTimersByTime(CHORD_TIMEOUT_MS);
      });
    },
    "a new turn starts": async (h) => {
      await act(async () => {
        h.instance.rerender(<PromptInput {...h.props} turnKey="turn-2" />);
      });
    },
    "the prompt loses focus": async (h) => {
      await act(async () => {
        h.instance.rerender(<PromptInput {...h.props} disabled />);
      });
      await act(async () => {
        h.instance.rerender(<PromptInput {...h.props} />);
      });
    },
    "the session changes": async (h) => {
      await act(async () => {
        h.instance.rerender(<PromptInput {...h.props} sessionKey="other" />);
      });
    },
  };

  it.each(Object.keys(EXPIRE))("Ctrl+X, then %s, then Ctrl+S", async (name) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = await renderInput({
        isTurnRunning: true,
        chordKeys: true,
        turnKey: "turn-1",
        sessionKey: "s1",
        onNotice: vi.fn(),
      });
      await h.press(CTRL_X);
      await EXPIRE[name]!(h);
      await h.press(CTRL_S);
      expect(h.props.onForceSend).toHaveBeenCalledTimes(name.includes("control") ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Ctrl+Enter and Shift+Enter sequence classifiers", () => {
  it.each([
    ["\u001b[13;5u", true, false],
    ["[13;5u", true, false],
    ["\u001b[13;5:1u", true, false],
    ["\u001b[13;5:2u", true, false],
    ["\u001b[57414;5u", true, false],
    ["\u001b[57414;5:1u", true, false],
    ["\u001b[27;5;13~", true, false],
    ["\u001b[13;5:3u", false, false],
    ["[13;5:3u", false, false],
    ["\u001b[57414;5:3u", false, false],
    ["\u001b[13;2u", false, true],
    ["[13;2u", false, true],
    ["\u001b[13;2:1u", false, true],
    ["\u001b[13;2:2u", false, true],
    ["\u001b[27;2;13~", false, true],
    ["[27;2;13~", false, true],
    ["\u001b[13;2:3u", false, false],
    ["\r", false, false],
    ["hello", false, false],
  ])("%j → Ctrl+Enter %s, Shift+Enter %s", (seq, ctrlEnter, shiftEnter) => {
    expect(isCtrlEnterSequence(seq)).toBe(ctrlEnter);
    expect(isShiftEnterSequence(seq)).toBe(shiftEnter);
  });
});

describe("PromptInput vertical navigation", () => {
  const WRAPPED = "abcdefghij0123456789abcdefghij0123456789abcde";
  const ROWS: Array<[string, number, Step[], unknown[]]> = [
    [
      "↑/↓ move one soft-wrapped row at a time",
      20,
      [WRAPPED, UP, "X", DOWN, "Y", "\r"],
      ["abcdefghij0123456789abcdefghij0X123456789abcdeY"],
    ],
    [
      "the visual column sticks across a shorter middle line",
      40,
      ["abcdefghij", ALT_ENTER, "x", ALT_ENTER, "1234567890", L, L, L, UP, UP, "Z", "\r"],
      ["abcdefgZhij\nx\n1234567890"],
    ],
    [
      "a soft-wrapped line that starts with a chip counts its visual width",
      25,
      [CTRL_V, BS, "123456789abcdefghij", UP, "X", "\r"],
      ["X123456789abcdefghij", chipOf("[Image #1]X123456789abcdefghij", [PNG_A], true)],
    ],
    [
      "↓ on the last line jumps to the end, ↑ on the first to the start",
      40,
      ["hello", L, L, L, DOWN, "!", UP, ">", "\r"],
      [">hello!"],
    ],
    [
      "the same boundary jumps on a multi-line prompt",
      40,
      ["ab", KITTY_SHIFT_ENTER, "cd", L, DOWN, "!", UP, L, UP, "^", "\r"],
      ["^ab\ncd!"],
    ],
    [
      "the same boundary jumps on a soft-wrapped prompt",
      12,
      ["abcdefghij", L, L, DOWN, "Z", UP, UP, "A", "\r"],
      ["AabcdefghijZ"],
    ],
    ["Shift+↓ on the last line selects to the end", 40, ["hello", L, L, L, SHIFT_DOWN, BS, "\r"], ["he"]],
    ["Shift+↑ on the first line selects to the start", 40, ["hello", L, L, SHIFT_UP, BS, "\r"], ["lo"]],
  ];

  it.each(ROWS)("%s", async (_name, columns, keys, args) => {
    const h = await renderInput({ columns });
    await h.press(...keys);
    expect(h.submits()).toEqual([args]);
  });
});

describe("prompt-wrap geometry", () => {
  const CHIP = String.fromCharCode(0xe001);
  const chipWidth = (ch: string): number => (ch === CHIP ? 10 : 1);
  const hit = (value: string, row: number, col: number, width: number, chips = false) =>
    visualPointToHit(value, row, col, width, chips ? { charWidth: chipWidth } : undefined);

  it.each([
    [
      "chip-aware visual rows",
      () => computeVisualRows(`${CHIP}abcdefghijklmnop`, 20, 2, chipWidth),
      [
        { start: 0, end: 9, visualLen: 18 },
        { start: 9, end: 17, visualLen: 8 },
      ],
    ],
    [
      "↑ from visual col 12 lands after the chip",
      () =>
        moveCursorVerticallyVisual(`${CHIP}abcdefghijklmno1234567890`, 21, -1, 20, {
          firstLinePrefixCols: 2,
          charWidth: chipWidth,
        })?.cursor,
      3,
    ],
    [
      "width 0 does not hang",
      () =>
        moveCursorVerticallyVisual(`${CHIP}abc`, 2, -1, 0, { firstLinePrefixCols: 2, charWidth: chipWidth }) !==
        undefined,
      true,
    ],
    [
      "negative width does not hang",
      () =>
        moveCursorVerticallyVisual(`${CHIP}abc`, 2, 1, -5, { firstLinePrefixCols: 2, charWidth: chipWidth }) !==
        undefined,
      true,
    ],
    ["width 1 still moves", () => moveCursorVerticallyVisual("abc", 1, -1, 1), { cursor: 0, desiredCol: 0 }],
    ["↑ on the first row returns null", () => moveCursorVerticallyVisual("abc", 0, -1, 10), null],
    ["↓ on the last row returns null", () => moveCursorVerticallyVisual("abc", 3, 1, 10), null],
    [
      "forward drag selection",
      () => computeMouseSelection("hello world", hit("hello world", 0, 0, 30), hit("hello world", 0, 4, 30), true),
      { selectionAnchor: 0, cursor: 5 },
    ],
    [
      "backward drag selection",
      () => computeMouseSelection("hello world", hit("hello world", 0, 4, 30), hit("hello world", 0, 0, 30), true),
      { selectionAnchor: 5, cursor: 0 },
    ],
    [
      "a click places the cursor",
      () => computeMouseSelection("hello world", hit("hello world", 0, 2, 30), hit("hello world", 0, 2, 30), false),
      { cursor: 2, selectionAnchor: null },
    ],
    ["a hit past the line end", () => hit("hello world", 0, 20, 30), { index: 11, isPastLineEnd: true, rowEnd: 11 }],
    [
      "a click past the line end goes to the end",
      () => {
        const past = hit("hello world", 0, 20, 30);
        return computeMouseSelection("hello world", past, past, false);
      },
      { cursor: 11, selectionAnchor: null },
    ],
    [
      "a drag from past the line end",
      () => computeMouseSelection("hello world", hit("hello world", 0, 20, 30), hit("hello world", 0, 6, 30), true),
      { selectionAnchor: 11, cursor: 6 },
    ],
    ["a hit on a soft-wrapped row", () => hit("abcdefghij", 1, 2, 6).index, 8],
    [
      "every cell of a chip hits the chip",
      () => [0, 5, 9].map((col) => hit(`${CHIP} ok`, 0, col, 30, true).index),
      [0, 0, 0],
    ],
    [
      "a drag across a chip selects all of it",
      () =>
        computeMouseSelection(`${CHIP} ok`, hit(`${CHIP} ok`, 0, 0, 30, true), hit(`${CHIP} ok`, 0, 9, 30, true), true),
      { selectionAnchor: 0, cursor: 1 },
    ],
  ] as Array<[string, () => unknown, unknown]>)("%s", (_name, compute, expected) => {
    expect(compute()).toEqual(expected);
  });
});

describe("PromptInput copy selection", () => {
  const ROWS: Array<[string, Step[], string[], string?]> = [
    [
      "Shift+Left selection, kitty Ctrl+Shift+C",
      ["hello world", ...Array(5).fill(SHIFT_LEFT), COPY_KITTY],
      ["world"],
      "hello world",
    ],
    [
      "Shift+Right selection after a collapse",
      ["hello world", ...Array(5).fill(SHIFT_LEFT), L, ...Array(5).fill(SHIFT_RIGHT), COPY_KITTY],
      ["world"],
    ],
    ["kitty uppercase C", ["hello", ...Array(5).fill(SHIFT_LEFT), "\u001b[67;6u"], ["hello"]],
    [
      "xterm Ctrl+Shift+C, both cases",
      ["hello", ...Array(5).fill(SHIFT_LEFT), COPY_XTERM, "\u001b[27;6;99~"],
      ["hello", "hello"],
    ],
    ["Ctrl+Shift+Left selects a word", ["alpha beta gamma", "\u001b[1;6D", COPY_KITTY], ["gamma"]],
    [
      "Shift+↑/↓ select across lines; copying leaves the draft as it was",
      [
        "line one",
        ALT_ENTER,
        "line two",
        COPY_KITTY,
        L,
        L,
        L,
        SHIFT_UP,
        COPY_KITTY,
        SHIFT_DOWN,
        SHIFT_RIGHT,
        SHIFT_RIGHT,
        SHIFT_RIGHT,
        COPY_XTERM,
        "\r",
      ],
      ["one\nline ", "two"],
      "line one\nline two",
    ],
    [
      "a selected chip copies as its label; Esc clears the selection",
      ["see ", CTRL_V, SHIFT_LEFT, SHIFT_LEFT, COPY_KITTY, ESC, COPY_KITTY],
      ["[Image #1] "],
    ],
    [
      "a selected paste chip copies as its verbatim text",
      ["see ", paste(PASTE_12), SHIFT_LEFT, COPY_KITTY],
      [PASTE_12],
    ],
  ];

  it.each(ROWS)("%s", async (_name, keys, copied, submitted) => {
    const writeClipboardText = vi.fn(async (_text: string) => {});
    const h = await renderInput({ columns: 40, writeClipboardText });
    await h.press(...keys);
    expect(writeClipboardText.mock.calls.map(([text]) => text)).toEqual(copied);
    if (submitted !== undefined) {
      if (!keys.includes("\r")) await h.press("\r");
      expect(h.submits()).toEqual([[submitted]]);
    }
  });

  it("reports a clipboard writer failure", async () => {
    const h = await renderInput({ writeClipboardText: vi.fn(async () => Promise.reject(new Error("no wl-copy"))) });
    await h.press("hi", SHIFT_LEFT, COPY_KITTY);
    await vi.waitFor(() => expect(h.props.onAttachError).toHaveBeenCalledWith("no wl-copy"));
  });
});

describe("PromptInput mouse selection", () => {
  const ROWS: Array<[string, Partial<PromptInputProps>, Step[], string[], string?]> = [
    [
      "a forward drag selects and auto-copies; the selection stays active",
      {},
      ["hello world", ...drag([11, 2], [15, 2]), BS, "\r"],
      ["world"],
      "hello ",
    ],
    ["compact starts one cell earlier", { chrome: "compact" }, ["hello world", ...drag([10, 2], [14, 2])], ["world"]],
    ["a backward drag", {}, ["hello world", ...drag([9, 2], [5, 2])], ["hello"]],
    [
      "a plain click moves the cursor without copying",
      {},
      ["hello world", mouse("press", 11, 2), mouse("release", 11, 2), "X", "\r"],
      [],
      "hello Xworld",
    ],
    ["a multi-line drag", {}, ["line one", KITTY_SHIFT_ENTER, "line two", ...drag([10, 2], [11, 3])], ["one\nline tw"]],
    [
      "a border label moves the text row",
      { borderLabel: { text: "high" } },
      ["hello", ...drag([5, 2], [9, 2])],
      ["hello"],
    ],
    ["a chip is selected whole", {}, [CTRL_V, "ok", ...drag([6, 2], [12, 2])], ["[Image #1]"]],
    [
      "Esc mid-drag cancels",
      {},
      ["hello", mouse("press", 5, 2), mouse("drag", 10, 2), ESC, mouse("release", 10, 2)],
      [],
    ],
    [
      "kitty Esc mid-drag cancels",
      {},
      ["hello", mouse("press", 5, 2), mouse("drag", 10, 2), "\u001b[27u", mouse("release", 10, 2)],
      [],
    ],
    ["a disabled prompt ignores the pointer", { disabled: true }, ["hello", ...drag([5, 2], [10, 2])], []],
    ["mouseEnabled=false ignores the pointer", { mouseEnabled: false }, ["hello", ...drag([5, 2], [9, 2])], []],
    ["an empty prompt ignores the pointer", {}, [...drag([5, 2], [15, 2])], []],
  ];

  it.each(ROWS)("%s", async (_name, props, keys, copied, submitted) => {
    const onCopySelection = vi.fn();
    const h = await renderInput({ columns: 40, onCopySelection, ...props });
    await h.press(...keys);
    expect(onCopySelection.mock.calls.map(([text]) => text)).toEqual(copied);
    if (submitted !== undefined) expect(h.submits()).toEqual([[submitted]]);
  });
});

describe("PromptInput history", () => {
  const draft: Step[] = ["my draft ", CTRL_V];
  const ROWS: Array<[string, Partial<PromptInputProps>, Step[], unknown[] | undefined]> = [
    [
      "the first ↑ only jumps to the start",
      {},
      [...draft, UP, "X", "\r"],
      ["Xmy draft", chipOf("Xmy draft [Image #1] ")],
    ],
    ["↑↑ recalls the newest entry", {}, [...draft, UP, UP, "\r"], ["second cmd"]],
    ["↑↑↑ recalls the older entry", {}, [...draft, UP, UP, UP, "\r"], ["first cmd"]],
    ["↓ walks back toward the newest", {}, [...draft, UP, UP, UP, DOWN, "\r"], ["second cmd"]],
    [
      "↓ past the newest restores the draft with its chip",
      {},
      [...draft, UP, UP, UP, DOWN, DOWN, "\r"],
      ["my draft", chipOf("my draft [Image #1] ")],
    ],
    ["Shift+↑ never recalls history", {}, ["line1", "\n", "line2", SHIFT_UP, SHIFT_UP, "\r"], ["line1\nline2"]],
    ["↑ walks the lines of a multi-line draft first", {}, ["aa", "\n", "bb", UP, UP, "\r"], ["aa\nbb"]],
    ["then the next ↑ recalls history", {}, ["aa", "\n", "bb", UP, UP, UP, "\r"], ["second cmd"]],
    ["a queued prompt is recalled before history", { onRecallQueued: vi.fn(() => true) }, [UP, "\r"], undefined],
    ["an empty queue falls back to history", { onRecallQueued: vi.fn(() => false) }, [UP, "\r"], ["second cmd"]],
    ["with historyArrows off ↑ never recalls", { historyArrows: false }, [UP, "\r"], undefined],
    ["an empty prompt offers ↑ to onIdleNavigate first", { onIdleNavigate: vi.fn(() => true) }, [UP, "\r"], undefined],
    ["a draft keeps ↑ for itself", { onIdleNavigate: vi.fn(() => true) }, [...draft, UP, UP, "\r"], ["second cmd"]],
  ];

  it.each(ROWS)("%s", async (_name, props, keys, args) => {
    const h = await renderInput({ columns: 60, historyEntries: ["first cmd", "second cmd"], ...props });
    await h.press(...keys);
    expect(h.submits()).toEqual(args ? [args] : []);
    if (props.onRecallQueued) expect(props.onRecallQueued).toHaveBeenCalledTimes(1);
    if (props.onIdleNavigate)
      expect(spy(props.onIdleNavigate).mock.calls.filter(([d]) => d === "up").length).toBe(keys[0] === UP ? 1 : 0);
  });
});

describe("PromptInput Ctrl+R reverse search", () => {
  const HISTORY = ["fix login bug", "add dark theme", "fix footer alignment", "fix login bug"];
  const ROWS: Array<[string, Step[], RegExp | null, string[] | null]> = [
    ["typing filters newest first, deduped", [CTRL_R, "fix"], /fix login bug.*\(1\/2\)/, null],
    ["matching ignores case", [CTRL_R, "FIX"], /fix login bug.*\(1\/2\)/, null],
    ["Ctrl+R cycles to an older match", [CTRL_R, "fix", CTRL_R], /fix footer alignment.*\(2\/2\)/, null],
    ["no match is shown as such", [CTRL_R, "zzz"], /no match/, null],
    ["Enter accepts the match into the input", ["wip", CTRL_R, "theme", "\r", "\r"], null, ["add dark theme"]],
    ["Ctrl+R wraps around", ["wip", CTRL_R, "fix", CTRL_R, CTRL_R, CTRL_R, "\r", "\r"], null, ["fix footer alignment"]],
    ["Backspace edits the query", ["wip", CTRL_R, "fixx", BS, "\r", "\r"], null, ["fix login bug"]],
    ["Esc restores the draft", ["wip", CTRL_R, "fix", ESC, "\r"], null, ["wip"]],
    ["Ctrl+G cancels the search, not opening the editor", ["wip", CTRL_R, "fix", CTRL_G, "\r"], null, ["wip"]],
    [
      "Ctrl+X Ctrl+S while searching never force-sends",
      ["wip", CTRL_R, "fix", CTRL_X, CTRL_S, ESC, "\r"],
      null,
      ["wip"],
    ],
    ["Enter with no match restores the draft", ["wip", CTRL_R, "zzz", "\r", "\r"], null, ["wip"]],
    [
      "Backspace removes whole ZWJ emoji and Ctrl+A inserts at start of query",
      ["wip", CTRL_R, "ix👩‍💻", BS, CTRL_A, "f", "\r", "\r"],
      null,
      ["fix login bug"],
    ],
    ["fuzzy query finds noncontiguous history match", ["wip", CTRL_R, "flb", "\r", "\r"], null, ["fix login bug"]],
    ["Ctrl+S wraps from first match to oldest match", [CTRL_R, "fix", CTRL_S], /fix footer alignment.*\(2\/2\)/, null],
    [
      "Down arrow wraps from first match to oldest match",
      [CTRL_R, "fix", DOWN],
      /fix footer alignment.*\(2\/2\)/,
      null,
    ],
    ["Ctrl+S with zero matches is a safe no-op", [CTRL_R, "zzz", CTRL_S, DOWN], /\(no match\)/, null],
  ];

  it.each(ROWS)("%s", async (_name, keys, frame, submitted) => {
    const editDraft = vi.fn(async () => ({ kind: "unchanged" as const }));
    const h = await renderInput({
      columns: 80,
      isTurnRunning: true,
      historyEntries: HISTORY,
      chordKeys: true,
      editDraft,
    });
    await h.press(...keys);
    if (frame) expect(h.frame()).toMatch(frame);
    else expect(h.frame()).not.toContain("reverse-i-search");
    expect(h.submits()).toEqual(submitted ? [submitted] : []);
    expect(h.props.onForceSend).not.toHaveBeenCalled();
    expect(h.props.onCancel).not.toHaveBeenCalled();
    expect(editDraft).not.toHaveBeenCalled();
  });
});

describe("PromptInput @ mentions across a root change", () => {
  function heldListers() {
    const calls: string[] = [];
    const pending = new Map<string, { resolve: (e: WorkspaceListing) => void; reject: (e: Error) => void }>();
    const listWorkspaceEntries = vi.fn(
      (root: string) =>
        new Promise<WorkspaceListing>((resolve, reject) => {
          calls.push(root);
          pending.set(root, { resolve, reject });
        }),
    );
    const release = async (root: string, paths: string[]) =>
      act(async () => pending.get(root)!.resolve(listingOf(paths.map((p) => ({ path: p, isDir: false })))));
    return {
      calls,
      listWorkspaceEntries,
      release,
      reject: (root: string) => act(async () => pending.get(root)!.reject(new Error("boom"))),
    };
  }
  const sinceSwitch = (h: Rendered, from: number) => h.instance.frames.slice(from).map(plain).join("\n");
  const withRoot = (h: Rendered, root: string) =>
    act(async () => h.instance.rerender(<PromptInput {...h.props} workspaceRoot={root} />));

  it.each([{ row: "finished" as const }, { row: "held" as const }])(
    "a switch never shows the previous folder's files ($row), and each folder is listed once",
    async ({ row }) => {
      const lister = heldListers();
      const h = await renderInput({
        workspaceRoot: "/a",
        fileIcons: "off",
        listWorkspaceEntries: lister.listWorkspaceEntries,
      });
      await h.press("@");
      if (row === "finished") {
        await lister.release("/a", ["only-in-a.txt"]);
        await h.press({ wait: /only-in-a\.txt/ });
      }
      const from = h.instance.frames.length;
      await withRoot(h, "/b");
      if (row === "held") await lister.release("/a", ["only-in-a.txt"]);
      await h.press({ wait: /Indexing files/ });
      await lister.release("/b", ["only-in-b.txt"]);
      await h.press({ wait: /only-in-b\.txt/ }, "\t");
      expect(h.frame()).toContain("> @only-in-b.txt ");
      expect(sinceSwitch(h, from)).not.toContain("only-in-a");
      expect(lister.calls.filter((r) => r === "/b")).toHaveLength(1);
      expect(lister.calls.filter((r) => r === "/a")).toHaveLength(1);
    },
  );

  it("returning to a folder whose listing is still in flight publishes it, once per folder", async () => {
    const lister = heldListers();
    const h = await renderInput({
      workspaceRoot: "/a",
      fileIcons: "off",
      listWorkspaceEntries: lister.listWorkspaceEntries,
    });
    await h.press("@");
    await withRoot(h, "/b");
    await withRoot(h, "/a");
    await lister.release("/b", ["only-in-b.txt"]);
    await lister.release("/a", ["only-in-a.txt"]);
    await h.press({ wait: /only-in-a\.txt/ });
    expect(h.frame()).not.toContain("only-in-b");
    expect(lister.calls.sort()).toEqual(["/a", "/b"]);
  });

  it("a failed listing says so, and retries only when the @ query changes", async () => {
    const lister = heldListers();
    const h = await renderInput({
      workspaceRoot: "/a",
      fileIcons: "off",
      listWorkspaceEntries: lister.listWorkspaceEntries,
    });
    await h.press("@");
    await lister.reject("/a");
    await h.press({ wait: /No indexed file matches "" \(the index is incomplete\)/ });
    await withRoot(h, "/a");
    await withRoot(h, "/a");
    expect(lister.calls).toEqual(["/a"]);
    await h.press("x");
    await vi.waitFor(() => expect(lister.calls).toEqual(["/a", "/a"]));
  });
});

describe("PromptInput @ mentions", () => {
  const ENTRIES: WorkspaceEntry[] = [
    { path: "src", isDir: true },
    { path: "src/ui", isDir: true },
    { path: "src/ui/App.tsx", isDir: false },
    { path: "src/cli.ts", isDir: false },
    { path: "README.md", isDir: false },
  ];

  it("completes files with Tab/Enter, drills into folders, dismisses on Esc and ignores emails", async () => {
    const listWorkspaceEntries = vi.fn(async () => listingOf(ENTRIES));
    const mount = () => renderInput({ workspaceRoot: "/workspace", fileIcons: "off", listWorkspaceEntries });

    const files = await mount();
    await files.press("check @", { wait: /src\/cli\.ts/ });
    expect(files.frame()).toContain("README.md");
    await files.press(DOWN, DOWN, DOWN, DOWN, "\t");
    expect(files.frame()).toContain("> check @README.md ");
    expect(files.frame()).not.toContain("src/cli.ts");
    await files.press("@cli", { wait: /src\/cli\.ts/ }, "\r");
    expect(files.frame()).toContain("> check @README.md @src/cli.ts ");
    expect(files.frame()).not.toContain("src/ui/App.tsx");
    expect(files.submits()).toEqual([]);

    const folder = await mount();
    await folder.press("@ui", { wait: /src\/ui\// }, "\r");
    expect(folder.frame()).toContain("> @src/ui/");
    expect(folder.frame()).toContain("src/ui/App.tsx");
    expect(folder.frame()).not.toContain("README.md");
    expect(folder.submits()).toEqual([]);

    const esc = await mount();
    await esc.press("inspect @src/cli.ts", { wait: /▎ src\/cli\.ts/ }, ESC);
    expect(esc.frame()).toContain("> inspect @src/cli.ts");
    expect(esc.frame().match(/src\/cli\.ts/g)).toHaveLength(1);
    await esc.press("\r");
    expect(esc.submits()).toEqual([["inspect @src/cli.ts"]]);

    listWorkspaceEntries.mockClear();
    const email = await mount();
    await email.press("email user@domain.com");
    await flushMicrotasks();
    expect(email.frame()).toContain("> email user@domain.com");
    expect(listWorkspaceEntries).not.toHaveBeenCalled();
  });

  it("says when @ files are still indexing and when nothing matches", async () => {
    let resolveEntries!: (listing: WorkspaceListing) => void;
    const { instance, type } = await renderInput({
      workspaceRoot: "/workspace",
      fileIcons: "off",
      listWorkspaceEntries: () =>
        new Promise<WorkspaceListing>((resolve) => {
          resolveEntries = resolve;
        }),
    });

    const lines = () => (instance.lastFrame() ?? "").split("\n");
    const promptOnly = lines().length;

    await type("@");
    expect(lines().length).toBeGreaterThan(promptOnly);

    await act(async () => {
      resolveEntries(listingOf([{ path: "src/cli.ts", isDir: false }]));
    });
    expect(instance.lastFrame() ?? "").toContain("src/cli.ts");

    await type("zzzz");
    expect(lines().filter((line) => line.includes("zzzz"))).toHaveLength(2);
  });

  it("supports @path#Lx-y line ranges with lazy line counts, overflow warnings, and reopening before trailing space", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-prompt-range-"));
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src/a.ts"), "1\n2\n3\n4\n5\n", "utf8");
      const h = await renderInput({
        workspaceRoot: dir,
        fileIcons: "off",
        listWorkspaceEntries: async () =>
          listingOf([
            { path: "src", isDir: true },
            { path: "src/a.ts", isDir: false },
          ]),
      });

      await h.press("@src/a.ts#L2-4", { wait: /lines 2-4 of 5/ });
      await h.press("\t");
      expect(h.frame()).toContain("> @src/a.ts#L2-4 ");

      const reopen = await renderInput({
        workspaceRoot: dir,
        fileIcons: "off",
        listWorkspaceEntries: async () => listingOf([{ path: "src/a.ts", isDir: false }]),
      });
      await reopen.press("@src/a", { wait: /src\/a\.ts/ }, "\t");
      expect(reopen.frame()).toContain("> @src/a.ts ");
      await reopen.press(L, "#L2-9", { wait: /file has 5 lines/ });
      await reopen.press("\t", "next");
      expect(reopen.frame()).toContain("> @src/a.ts#L2-9 next");

      const folder = await renderInput({
        workspaceRoot: dir,
        fileIcons: "off",
        listWorkspaceEntries: async () => listingOf([{ path: "src", isDir: true }]),
      });
      await folder.press("@src#L2-4", { wait: /src\// }, "\t");
      expect(folder.frame()).toContain("> @src/");
      expect(folder.frame()).not.toContain("#L2-4");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores stale async line-count results when the highlighted mention changes", async () => {
    const pending = new Map<string, (count: number | null) => void>();
    const readWorkspaceFileLineCount = vi.fn(
      (_root: string, relPath: string) =>
        new Promise<number | null>((resolve) => {
          pending.set(relPath, resolve);
        }),
    );
    const h = await renderInput({
      workspaceRoot: "/workspace",
      fileIcons: "off",
      listWorkspaceEntries: async () =>
        listingOf([
          { path: "a.ts", isDir: false },
          { path: "b.ts", isDir: false },
        ]),
      readWorkspaceFileLineCount,
    });

    await h.press("@.ts#L1-3", { wait: /a\.ts/ });
    await vi.waitFor(() => expect(pending.has("a.ts")).toBe(true));
    expect(pending.has("b.ts")).toBe(false);

    await h.press(DOWN);
    await vi.waitFor(() => expect(pending.has("b.ts")).toBe(true));

    await act(async () => pending.get("a.ts")!(99));
    expect(h.frame()).not.toContain("of 99");

    await act(async () => pending.get("b.ts")!(42));
    await h.press({ wait: /lines 1-3 of 42/ });
  });

  it.each([
    ['@"my fi', '@"my file now.txt" now'],
    ['@"my fi"#L1', '@"my file now.txt"#L1 now'],
  ])("preserves following prose when completing %s mid-line", async (token, expected) => {
    const h = await renderInput({
      workspaceRoot: "/w",
      fileIcons: "off",
      listWorkspaceEntries: async () => listingOf([{ path: "my file now.txt", isDir: false }]),
      readWorkspaceFileLineCount: async () => 1,
    });
    await h.press(token + " now", L, L, L, L, { wait: /▎ my file now.txt/ }, "\t", "\r");
    expect(h.submits()).toEqual([[expected]]);
  });

  it.each(["x", "x#L1"])("prefers literal #L filenames when the partial index contains only %s", async (indexed) => {
    const probeWorkspacePath = vi.fn(async (_root: string, query: string) => ({ path: query, isDir: false }));
    const readWorkspaceFileLineCount = vi.fn(async () => 1);
    const h = await renderInput({
      workspaceRoot: "/w",
      fileIcons: "off",
      listWorkspaceEntries: async () => ({
        entries: [{ path: indexed, isDir: false }],
        complete: false,
        source: "readdir",
      }),
      probeWorkspacePath,
      readWorkspaceFileLineCount,
    });

    await h.press("@x#L1", { wait: /▎ x#L1/ }, "\t", "\r");
    expect(h.submits()).toEqual([["@x#L1 "]]);
    expect(probeWorkspacePath.mock.calls.map(([, query]) => query)).toEqual(indexed === "x" ? ["x#L1"] : []);
    expect(readWorkspaceFileLineCount).not.toHaveBeenCalled();
  });
});

describe("PromptInput @ mentions over a partial index", () => {
  const early = Array.from({ length: 60 }, (_, i) => ({ path: `zz-last-${i}.ts`, isDir: false }));

  it("finds a git file past the cap before 50 fuzzy matches, and Tab inserts it", async () => {
    const h = await renderInput({
      workspaceRoot: "/w",
      fileIcons: "off",
      listWorkspaceEntries: async () => listingOf(early, { complete: false, rest: ["late/z-last.ts"] }),
    });
    await h.press('@"z-last.ts', { wait: /late\/z-last\.ts/ });
    await h.press("\t");
    expect(h.frame()).toContain("> @late/z-last.ts ");
  });

  it("says the index is incomplete on a partial miss, and plainly on a complete one", async () => {
    const partial = await renderInput({
      workspaceRoot: "/w",
      fileIcons: "off",
      listWorkspaceEntries: async () => listingOf(early, { complete: false, rest: [] }),
    });
    await partial.press("@qqq", { wait: /index is incomplete/ });
    const complete = await renderInput({
      workspaceRoot: "/w",
      fileIcons: "off",
      listWorkspaceEntries: async () => listingOf(early),
    });
    await complete.press("@qqq", { wait: /No files match "qqq"/ });
  });

  it.each(["dismiss", "edit", "folder", "refresh"])("invalidates an earlier lookup on %s", async (action) => {
    const requests: Array<{ root: string; query: string; resolve: (hit: WorkspaceEntry) => void }> = [];
    const list = vi.fn(async () => listingOf([], { complete: false, source: "readdir" }));
    const h = await renderInput({
      workspaceRoot: "/a",
      fileIcons: "off",
      isTurnRunning: true,
      listWorkspaceEntries: list,
      probeWorkspacePath: (root, query) => new Promise((resolve) => requests.push({ root, query, resolve })),
    });
    await h.press("@file", { wait: /Indexing files/ });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    if (action === "folder") {
      await act(async () => h.instance.rerender(<PromptInput {...h.props} workspaceRoot="/b" />));
    } else {
      if (action === "dismiss") {
        await h.press(ESC);
        expect(h.props.onCancel).not.toHaveBeenCalled();
        expect(h.frame()).not.toContain("Indexing files");
      }
      if (action === "refresh") vi.setSystemTime(Date.now() + 6_000);
      try {
        await h.press(BS, "e");
      } finally {
        if (action === "refresh") vi.useRealTimers();
      }
    }
    expect(requests).toHaveLength(1);
    await act(async () => requests[0]!.resolve({ path: "stale", isDir: false }));
    expect(h.frame()).not.toContain("stale");
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]).toMatchObject({ root: action === "folder" ? "/b" : "/a", query: "file" });
    await act(async () => requests[1]!.resolve({ path: "file", isDir: false }));
    await h.press({ wait: /▎ file/ }, "\r");
    expect(h.frame()).toContain("> @file ");
    expect(h.submits()).toEqual([]);
  });

  it("looks up exact paths one at a time and shows the newest without another key", async () => {
    const calls: string[] = [];
    const held = new Map<string, { resolve: (e: WorkspaceEntry | null) => void; reject: (e: Error) => void }>();
    const probeWorkspacePath = vi.fn(
      (_root: string, query: string) =>
        new Promise<WorkspaceEntry | null>((resolve, reject) => {
          calls.push(query);
          held.set(query, { resolve, reject });
        }),
    );
    const h = await renderInput({
      workspaceRoot: "/w",
      fileIcons: "off",
      listWorkspaceEntries: async () => ({
        entries: [{ path: "a.txt", isDir: false }],
        complete: false,
        source: "readdir",
      }),
      probeWorkspacePath,
    });
    await h.press("@d", { wait: /Indexing files/ });
    await h.press("e");
    await h.press("p/Makefile");
    expect(calls).toEqual(["d"]);
    await act(async () => held.get("d")!.reject(new Error("io")));
    await vi.waitFor(() => expect(calls).toEqual(["d", "dep/Makefile"]));
    await act(async () => held.get("dep/Makefile")!.resolve({ path: "dep/Makefile", isDir: false }));
    await h.press({ wait: /▎ dep\/Makefile/ }, "\t");
    expect(h.frame()).toContain("> @dep/Makefile ");
    expect(calls).toEqual(["d", "dep/Makefile"]);

    await h.press("@other#L1", { wait: /Indexing files/ });
    await vi.waitFor(() => expect(held.has("other#L1")).toBe(true));
    await h.press("2");
    await act(async () => held.get("other#L1")!.resolve(null));
    await vi.waitFor(() => expect(calls.at(-1)).toBe("other#L12"));
    await act(async () => held.get("other#L12")!.resolve(null));
    await vi.waitFor(() => expect(calls.at(-1)).toBe("other"));
    await act(async () => held.get("other")!.resolve({ path: "other", isDir: false }));
    await h.press({ wait: /▎ other/ }, "\t");
    expect(h.frame()).toContain("> @dep/Makefile @other#L12 ");
  });
});

describe("PromptInput restore() and pendingDraft", () => {
  it("restores text and chips only into an empty input, and consumes each pendingDraft once", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const h = await renderInput({ ref });
    let restored: boolean | undefined;
    await h.press({ run: () => (restored = ref.current!.restore({ text: "look [Image #1] now", images: [PNG_A] })) });
    expect(restored).toBe(true);
    expect(h.frame()).toContain("look [Image #1] now");
    await h.press("\r");
    expect(h.submits()).toEqual([["look now", chipOf("look [Image #1] now")]]);

    await h.press("typed", { run: () => (restored = ref.current!.restore({ text: "old" })) });
    expect(restored).toBe(false);
    expect(h.frame()).toContain("typed");
    expect(h.frame()).not.toContain("old");

    const onPendingDraftConsumed = vi.fn();
    const props = defaultProps({ onPendingDraftConsumed });
    const p = await renderInput(props, <PromptInput {...props} pendingDraft={{ id: 1, text: "restored draft" }} />);
    expect(p.frame()).toContain("restored draft");
    expect(onPendingDraftConsumed).toHaveBeenLastCalledWith(1);
    await act(async () => {
      p.instance.rerender(<PromptInput {...props} pendingDraft={{ id: 2, text: "should not overwrite" }} />);
    });
    expect(p.frame()).toContain("restored draft");
    expect(p.frame()).not.toContain("should not overwrite");
    expect(onPendingDraftConsumed).not.toHaveBeenCalledWith(2);

    await p.press(CTRL_U);
    expect(p.frame()).toContain("should not overwrite");
    expect(onPendingDraftConsumed).toHaveBeenLastCalledWith(2);
    await p.press(CTRL_U);
    expect(p.frame()).not.toContain("should not overwrite");
  });

  it("saves and restores full DraftSnapshot with cursor, images, and folded pastes across remount without keeping selection", async () => {
    let saved: ReturnType<NonNullable<PromptInputProps["draftBinding"]>["read"]> = null;
    const draftBinding: NonNullable<PromptInputProps["draftBinding"]> = {
      read: () => saved,
      write: (next) => {
        saved = next;
      },
    };
    const first = await renderInput({ draftBinding });
    await first.press("hi ", CTRL_V, paste(PASTE_12), SHIFT_LEFT, SHIFT_LEFT);
    expect(saved).not.toBeNull();
    expect(saved!.images).toHaveLength(1);
    expect(saved!.pastes).toHaveLength(1);
    await act(async () => {
      first.instance.unmount();
    });

    const second = await renderInput({ draftBinding });
    expect(second.frame()).toContain("hi [Image #1] [Pasted 12 lines]");
    await second.press("X", "\r");
    expect(second.submits()).toEqual([[`hi X ${PASTE_12}`, chipOf(`hi [Image #1]X ${PASTE_12}`, [PNG_A])]]);
    expect(saved).toBeNull();
  });
});

describe("PromptInput chrome", () => {
  it.each([
    [
      "a border label sits in the top border, which keeps the bottom border's width",
      { columns: 40, borderLabel: { text: "xhigh" } },
      (f: string) => {
        const lines = f.split("\n");
        expect(lines[0]).toContain(" xhigh ");
        expect(lines[0]!.length).toBe(lines[lines.length - 1]!.length);
      },
    ],
    [
      "a border label is dropped when too narrow",
      { columns: 8, borderLabel: { text: "xhigh" } },
      (f: string) => {
        expect(f).not.toContain("xhigh");
      },
    ],
    [
      "CJK border label fits at exact cell width and aligns with bottom border",
      { columns: 10, borderLabel: { text: "最高" } },
      (f: string) => {
        const lines = f.split("\n");
        expect(lines[0]).toContain(" 最高 ");
        expect(cellWidth(lines[0]!)).toBe(10);
        expect(cellWidth(lines[0]!)).toBe(cellWidth(lines[lines.length - 1]!));
      },
    ],
    [
      "CJK border label is dropped one cell short of exact fit",
      { columns: 9, borderLabel: { text: "最高" } },
      (f: string) => {
        expect(f).not.toContain("最高");
      },
    ],
    [
      "emoji border label fits at exact cell width and aligns with bottom border",
      { columns: 8, borderLabel: { text: "🔥" } },
      (f: string) => {
        const lines = f.split("\n");
        expect(lines[0]).toContain(" 🔥 ");
        expect(cellWidth(lines[0]!)).toBe(8);
        expect(cellWidth(lines[0]!)).toBe(cellWidth(lines[lines.length - 1]!));
      },
    ],
    [
      "emoji border label is dropped one cell short of exact fit",
      { columns: 7, borderLabel: { text: "🔥" } },
      (f: string) => {
        expect(f).not.toContain("🔥");
      },
    ],
    [
      "combining-mark border label fits at exact cell width",
      { columns: 7, borderLabel: { text: "e\u0301" } },
      (f: string) => {
        const lines = f.split("\n");
        expect(lines[0]).toContain(" e\u0301 ");
        expect(cellWidth(lines[0]!)).toBe(7);
        expect(cellWidth(lines[0]!)).toBe(cellWidth(lines[lines.length - 1]!));
      },
    ],
    [
      "combining-mark border label drops at one cell short",
      { columns: 6, borderLabel: { text: "e\u0301" } },
      (f: string) => {
        expect(f).not.toContain("e\u0301");
      },
    ],
    [
      "a custom placeholder replaces the default",
      { placeholder: "Ask anything..." },
      (f: string) => {
        expect(f).toContain("Ask anything...");
      },
    ],
  ] as Array<[string, Partial<PromptInputProps>, (frame: string) => void]>)("%s", async (_name, props, check) => {
    const h = await renderInput(props);
    check(h.frame());
  });
});

describe("PromptInput long pastes and height cap", () => {
  const lines = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`).join("\n");
  const frameRows = (h: Rendered) =>
    h
      .frame()
      .split("\n")
      .filter((l) => l.length > 0).length;
  const LONG = lines(120, "line");
  const CLIP = lines(1000, "row");
  type Row = {
    props?: Partial<PromptInputProps>;
    keys: Step[];
    frame: RegExp;
    notFrame: RegExp;
    maxRows?: number;
    submit: string;
  };
  const ROWS: Record<string, Row> = {
    "a 120-line bracketed paste folds into one chip and sends verbatim": {
      keys: [paste(LONG)],
      frame: /\[Pasted 120 lines\]/,
      notFrame: /line-120/,
      maxRows: 4,
      submit: LONG,
    },
    "a 1000-line Ctrl+V clipboard text folds between typed text and sends verbatim": {
      props: { readClipboardContent: vi.fn(async (): Promise<ClipboardContent> => ({ kind: "text", text: CLIP })) },
      keys: ["prefix ", CTRL_V, { wait: /\[Pasted/ }, " suffix"],
      frame: /prefix \[Pasted 1000 lines\] suffix/,
      notFrame: /row-1000/,
      maxRows: 4,
      submit: `prefix ${CLIP} suffix`,
    },
    "exactly 10 lines fold": {
      keys: [paste(lines(10, "ten"))],
      frame: /\[Pasted 10 lines\]/,
      notFrame: /ten-1\b/,
      submit: lines(10, "ten"),
    },
    "a 4-line paste stays inline": {
      keys: [paste(lines(4, "short"))],
      frame: /short-1[\s\S]*short-4/,
      notFrame: /\[Pasted/,
      submit: lines(4, "short"),
    },
    "a 9-line paste stays inline": {
      keys: [paste(lines(9, "nine"))],
      frame: /nine-9/,
      notFrame: /\[Pasted/,
      submit: lines(9, "nine"),
    },
  };

  it.each(Object.entries(ROWS))("%s", async (_name, row) => {
    const h = await renderInput({ columns: 80, rows: 24, ...row.props });
    await h.press(...row.keys);
    expect(h.frame()).toMatch(row.frame);
    expect(h.frame()).not.toMatch(row.notFrame);
    if (row.maxRows) expect(frameRows(h)).toBeLessThanOrEqual(row.maxRows);
    await h.press("\r");
    expect(h.submits()).toEqual([[row.submit]]);
  });

  it("treats a paste chip as one unit for ←/→ and Backspace, and restore() folds a long draft again", async () => {
    const pasted = lines(15, "blk");
    const ref = React.createRef<PromptInputHandle>();
    const h = await renderInput({ ref, columns: 80, rows: 24 });
    await h.press("a", paste(pasted), L, "b");
    expect(h.frame()).toContain("ab[Pasted 15 lines]");
    await h.press(R, BS);
    expect(h.frame()).not.toContain("[Pasted");
    expect(h.frame()).toContain("> ab");

    await h.press({ run: () => (ref.current!.clear(), ref.current!.restore({ text: pasted })) });
    expect(h.frame()).toContain("[Pasted 15 lines]");
    await h.press("\r");
    expect(h.submits()).toEqual([[pasted]]);
  });

  it("keeps a folded paste verbatim when a prompt with an image is restored", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const h = await renderInput({ ref, columns: 80, rows: 24 });
    const displayText = `see ${PASTE_12} [Image #1] `;
    const sent = [`see ${PASTE_12}`, chipOf(displayText)];
    await h.press("see ", paste(PASTE_12), " ", CTRL_V, "\r");
    expect(h.submits()).toEqual([sent]);

    await h.press({ run: () => ref.current!.restore({ text: displayText, images: [PNG_A] }) }, "\r");
    expect(h.submits()).toEqual([sent, sent]);
  });

  it("caps the height of a long typed prompt and scrolls to keep the cursor row in view", async () => {
    const typed = lines(15, "manual");
    const h = await renderInput({ columns: 80, rows: 24 });
    await h.press(...typed.split("\n").flatMap((line, i) => (i === 0 ? [line] : ["\n", line])));
    expect(frameRows(h)).toBeLessThanOrEqual(11);
    expect(h.frame()).toContain("manual-15");
    expect(h.frame()).not.toMatch(/manual-1\b/);
    expect(h.frame()).toMatch(/↑ \d+ more lines/);

    await h.press(...Array<string>(14).fill(UP));
    expect(frameRows(h)).toBeLessThanOrEqual(11);
    expect(h.frame()).toMatch(/manual-1\b/);
    expect(h.frame()).not.toContain("manual-15");
    expect(h.frame()).toMatch(/↓ \d+ more lines/);

    await h.press("\r");
    expect(h.submits()).toEqual([[typed]]);
  });
});

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

async function renderDropdown(props: React.ComponentProps<typeof PromptDropdown>) {
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(PromptDropdown, props));
  });
  return instance;
}

const SAMPLE_ENTRIES: WorkspaceEntry[] = [
  { path: "src", isDir: true },
  { path: "src/ui", isDir: true },
  { path: "src/ui/App.tsx", isDir: false },
  { path: "src/cli.ts", isDir: false },
  { path: "README.md", isDir: false },
];

async function renderPrompt(overrides?: Partial<React.ComponentProps<typeof PromptInput>>) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const listWorkspaceEntries = vi.fn(async () => listingOf(SAMPLE_ENTRIES));

  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(
      React.createElement(PromptInput, {
        isTurnRunning: false,
        availableCommands: [],
        workspaceRoot: "/workspace",
        fileIcons: "off",
        listWorkspaceEntries,
        onSubmit,
        onCancel,
        onOpenSwitcher: vi.fn(),
        ...overrides,
      }),
    );
  });

  return { instance, onSubmit, onCancel, listWorkspaceEntries };
}

describe("PromptInput history cycling (ArrowUp/ArrowDown) and Ctrl+R search", () => {
  it("Ctrl+C closes history search and stashes the cleared draft where ↑ finds it", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const { instance, props, type } = await renderInput({ ref, historyEntries: ["older"] });
    const frame = () => instance.lastFrame() ?? "";

    await type("\x12");
    expect(frame()).toContain("reverse-i-search");
    await act(async () => {
      expect(ref.current?.clear()).toBe(true);
    });
    expect(frame()).not.toContain("reverse-i-search");

    await type("half-written idea");
    await act(async () => {
      ref.current?.clear();
    });
    expect(frame()).not.toContain("half-written idea");

    await type("\u001b[A");
    expect(frame()).toContain("> half-written idea");
    await type("\u001b[A");
    expect(frame()).toContain("> older");

    await type("\u001b[B");
    await type("\u001b[B");
    await type("sent");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("sent");
    await type("\u001b[A");
    expect(frame()).toContain("> older");
  });

  it("does not repeat a stashed draft that equals the newest history entry", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const { instance, type } = await renderInput({ ref, historyEntries: ["older", "same"] });

    await type("same");
    await act(async () => {
      ref.current?.clear();
    });
    await type("\u001b[A");
    await type("\u001b[A");
    expect(instance.lastFrame() ?? "").toContain("> older");
  });

  it("bolds the matched text even when lower-casing changes the entry's length", () => {
    expect(formatHistorySearchLine("x", "İİx", 1, 1, 80).matched).toBe("x");
    expect(formatHistorySearchLine("a.b", "xa.b", 1, 1, 80).matched).toBe("a.b");
  });

  it("budgets suffix first in formatHistorySearchLine, keeps cursor visible, and highlights noncontiguous matches strictly within preview", () => {
    const longMatch = `fix login bug ${"details ".repeat(20)}`;
    const narrow = formatHistorySearchLine("fix", longMatch, 1, 4, 40);
    const fullText = `${narrow.head}${narrow.before}${narrow.matched}${narrow.after}`;
    expect(fullText).toContain("(1/4)");
    expect(cellWidth(fullText)).toBeLessThanOrEqual(38);

    const longQuery = formatHistorySearchLine("q".repeat(50), "some match", 2, 5, 36);
    const longQueryText = `${longQuery.head}${longQuery.before}${longQuery.matched}${longQuery.after}`;
    expect(longQueryText).toContain("(2/5)");
    expect(cellWidth(longQueryText)).toBeLessThanOrEqual(34);

    const compact = formatHistorySearchLine("abc", "abcdef", 1, 10, 24, 1);
    expect(compact.head).toContain("abc");
    expect(compact.headAtCursor).toBe("b");

    const noMatch = formatHistorySearchLine("q".repeat(50), null, 0, 0, 24);
    const noMatchText = `${noMatch.head}${noMatch.before}${noMatch.matched}${noMatch.after}`;
    expect(noMatchText).toContain("(no match)");
    expect(cellWidth(noMatchText)).toBeLessThanOrEqual(22);

    const tiny = formatHistorySearchLine("abc", "abcdef", 1, 2, 6);
    expect(cellWidth(`${tiny.head}${tiny.before}${tiny.matched}${tiny.after}`)).toBeLessThanOrEqual(4);

    const fuzzy = formatHistorySearchLine("flb", "fix login bug", 1, 2, 80, 1);
    expect(fuzzy.headAtCursor).toBe("l");
    const highlighted = fuzzy.previewSegments.filter((s) => s.matched).map((s) => s.text);
    expect(highlighted).toEqual(["f", "l", "b"]);
    expect(fuzzy.suffix).toBe(" (1/2)");

    expect(filterHistoryMatches(["fix old", "fix new", "add theme", "fix old"], "fix")).toEqual(["fix old", "fix new"]);
    expect(filterHistoryMatches(["fix login bug", "add dark theme"], "flb")).toEqual(["fix login bug"]);
  });

  it("Ctrl+R steps once per press even when two presses arrive before a render", async () => {
    const { instance, type } = await renderInput({ historyEntries: ["one x", "two x", "three x"] });

    await type("\x12");
    await type("x");
    await act(async () => {
      instance.stdin.write("\x12");
      instance.stdin.write("\x12");
    });
    expect(instance.lastFrame() ?? "").toContain("three x (3/3)");
  });

  it("Ctrl+R steps back to newer matches and accepts with a cursor motion", async () => {
    const onSubmit = vi.fn();
    const { instance, type } = await renderInput({
      onSubmit,
      historyEntries: ["alpha one", "beta two", "alpha three"],
    });
    const frame = () => instance.lastFrame() ?? "";

    await type("\x12");
    await type("alpha");
    expect(frame()).toContain("alpha three");
    await type("\x12");
    expect(frame()).toContain("alpha one");
    await type("\u001b[B");
    expect(frame()).toContain("alpha three");
    await type("\x12");
    await type("\x13");
    expect(frame()).toContain("alpha three");

    await type("\u001b[H");
    expect(frame()).not.toContain("reverse-i-search");
    await type("X");
    await type("\r");
    expect(onSubmit).toHaveBeenLastCalledWith("Xalpha three");

    await type("\x12");
    await type("beta");
    await type("\u001b[D");
    await type("X");
    await type("\r");
    expect(onSubmit).toHaveBeenLastCalledWith("beta twXo");
  });
});

describe("PromptInput editing, wrapping and slash gating", () => {
  it("never runs a slash command on a bare `/` and needs the full name for destructive ones", async () => {
    const { instance, props, type } = await renderInput();

    await type("/");
    await type("\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /");

    await type("cl");
    await type("\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /clear");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("/clear");

    await type("/mod");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("/model");
  });

  it("submits text and a trailing Enter that arrive in one chunk", async () => {
    const { props, type } = await renderInput();

    await type("one chunk\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("one chunk");

    await type("/model\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("/model");
  });

  it("turns a backslash and Enter in one chunk into a line break", async () => {
    const { props, type } = await renderInput();

    await type("foo\\\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    await type("bar\r");
    expect(props.onSubmit).toHaveBeenCalledWith("foo\nbar");
  });

  it("keeps line breaks and tabs of an unbracketed paste and never submits it", async () => {
    const { instance, props, type } = await renderInput();

    await type("a\rb\rc");
    await type("x\ty\nz\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("cx");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("a\nb\ncx\ty\nz\n");
  });

  it("edits and moves over whole grapheme clusters", async () => {
    const { instance, props, type } = await renderInput();

    await type("a😀");
    await type("\u007f");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("a");

    await type("👩‍💻");
    await type("\u001b[D");
    await type("x");
    expect(instance.lastFrame() ?? "").not.toContain("\ufffd");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("x👩‍💻");

    await type("e\u0301z");
    await type("\u001b[D");
    await type("\u001b[D");
    await type("\u001b[3~");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("z");
  });

  it("strips terminal controls from agy command names and descriptions", async () => {
    const { instance, type } = await renderInput({
      columns: 80,
      availableCommands: [{ name: "evil\u001b]0;pwned\u0007", description: "do \u001b[31mred\u0007" }],
    });

    await type("/evil");
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("do red");
    expect(frame).not.toContain("\u001b]0;");
    expect(frame).not.toContain("\u0007");
  });

  it("runs a typed command alias as typed", async () => {
    const { props, type } = await renderInput();

    await type("/thought");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("/thought");
  });

  it("keeps the empty prompt three rows tall on a narrow terminal", async () => {
    for (const columns of [24, 40, 60, 100]) {
      const { instance } = await renderInput({ columns });
      expect((instance.lastFrame() ?? "").split("\n")).toHaveLength(3);
    }
  });

  it("keeps the slash menu height constant while arrowing through long descriptions", async () => {
    const { instance, type } = await renderInput({
      columns: 60,
      availableCommands: [
        {
          name: "review-everything",
          description: "Review every changed file in the workspace, then summarise the risks it found in detail",
        },
      ],
    });
    await type("/");
    const heights = new Set<number>();
    for (let i = 0; i < 30; i += 1) {
      heights.add((instance.lastFrame() ?? "").split("\n").length);
      await type("\u001b[B");
    }
    expect([...heights]).toHaveLength(1);
  });

  it("moves between visual rows by cell width for wide characters and tabs", async () => {
    const { props, type } = await renderInput({ columns: 30, historyEntries: ["older"] });

    await type("日本語".repeat(5));
    await type("\u001b[A");
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith(`日本語X${"日本語".repeat(4)}`);

    await type(`\u001b[200~${"\t".repeat(6)}abcdefgh\u001b[201~`);
    await type("\u001b[A");
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith(`${"\t".repeat(2)}X${"\t".repeat(4)}abcdefgh`);
  });

  it("supports readline motions, forward deletes and yanking the last kill", async () => {
    const { instance, type, submit } = await renderInput();

    await type("ab");
    await type("\x02");
    await type("X");
    await type("\x06");
    await type("Y");
    expect(await submit()).toBe("aXbY");

    await type("hello world");
    await type("\x17");
    await type("\x01");
    await type("\x19");
    expect(await submit()).toBe("worldhello ");

    await type("one two");
    await type("\x01");
    await type("\u001bd");
    await type("\x04");
    await type("\x19");
    expect(await submit()).toBe("onetwo");

    await type("\x04");
    await type("\x19");
    expect(instance.lastFrame() ?? "").not.toContain("> one");
  });

  it("Ctrl+B and Ctrl+F collapse a selection like ← and →", async () => {
    const { type, submit } = await renderInput();

    await type("abcd");
    await type("\u001b[1;2D");
    await type("\u001b[1;2D");
    await type("\x02");
    await type("X");
    await type("\u001b[1;2C");
    await type("\x06");
    await type("Y");
    expect(await submit()).toBe("abXcYd");
  });

  it("Home/End move within the visual row and Alt+arrows move or select by word", async () => {
    const { type, submit } = await renderInput({ columns: 20 });

    await type("aaaa bbbb cccc dddd");
    await type("\u001b[H");
    await type("X");
    await type("\u001b[F");
    await type("Y");
    expect(await submit()).toBe("aaaa bbbb ccccX ddddY");

    await type("one two three");
    await type("\u001b[1;3D");
    await type("\u001b[1;3D");
    await type("[");
    await type("\u001b[1;3C");
    await type("]");
    expect(await submit()).toBe("one [two] three");

    await type("keep drop");
    await type("\u001b[1;4D");
    await type("\u007f");
    expect(await submit()).toBe("keep ");

    await type("abc def");
    await type("\u001b[1;2H");
    await type("\u007f");
    await type("x");
    expect(await submit()).toBe("x");
  });

  it("moves Home to the start of the row the caret is drawn on", async () => {
    const { instance, props, type } = await renderInput({ columns: 16 });

    await type("aaaa bbbbbbbb");
    await type("\u001b[H");
    await type("X");
    const xRow = (instance.lastFrame() ?? "").split("\n").find((line) => line.includes("X"))!;
    expect(xRow.replace(/[│>]/g, "").trimStart()).toMatch(/^X/);
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith(expect.stringContaining("X"));
  });

  it("never splits a grapheme cluster across rows", async () => {
    const family = "👨‍👩‍👧";
    const { instance, props, type } = await renderInput({ columns: 12 });

    await type(`abcd${family}z`);
    expect(instance.lastFrame() ?? "").toContain(family);
    await type("\u001b[H");
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith(`abcd${family}Xz`);
  });

  it("clears a whitespace-only draft on Enter without sending it", async () => {
    const { props, type } = await renderInput();

    await type("   ");
    await type("\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    await type("x");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("x");
  });
});

describe("prompt caret without colour", () => {
  it("still draws the caret in inverse video under NO_COLOR", async () => {
    const { default: chalk } = await import("chalk");
    const prevLevel = chalk.level;
    const prevNoColor = process.env.NO_COLOR;
    chalk.level = 1;
    process.env.NO_COLOR = "1";
    try {
      const { instance } = await renderPrompt();
      await act(async () => instance.stdin.write("abcdef"));
      await act(async () => instance.stdin.write("\u001b[D"));
      await vi.waitFor(() => expect(instance.lastFrame() ?? "").toContain("\u001b[7mf"));
    } finally {
      chalk.level = prevLevel;
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
      await act(async () => cleanup());
    }
  });
});

describe("Ctrl+R search with keys batched in one chunk", () => {
  it("accepts the match for the query typed just before Enter", async () => {
    const onSubmit = vi.fn();
    const { instance, type } = await renderInput({
      onSubmit,
      historyEntries: ["beta two", "alpha three"],
    });
    await type("\x12");
    await act(async () => {
      instance.stdin.write("b");
      instance.stdin.write("\r");
    });
    await act(async () => {});
    expect(instance.lastFrame() ?? "").toContain("beta two");
    expect(instance.lastFrame() ?? "").not.toContain("alpha three");
  });

  it("sends keys typed right after Ctrl+R to the search", async () => {
    const { instance } = await renderInput({ historyEntries: ["beta two", "alpha three"] });
    await act(async () => {
      instance.stdin.write("\x12");
      instance.stdin.write("b");
    });
    await act(async () => {});
    expect(instance.lastFrame() ?? "").toContain("beta two");
  });

  it("accepts the match when the query text and Enter arrive together", async () => {
    const { type, instance } = await renderInput({ historyEntries: ["fix bug", "other"] });
    await type("\x12");
    await type("fix\r");
    expect(instance.lastFrame() ?? "").not.toContain("reverse-i-search");
    expect(instance.lastFrame() ?? "").toContain("> fix bug");
  });

  it("accepts the match on xterm Ctrl+Enter instead of force-sending the hidden draft", async () => {
    const onForceSend = vi.fn();
    const { type, instance } = await renderInput({ historyEntries: ["alpha"], onForceSend });
    await type("dr");
    await type("\x12");
    await type("\u001b[27;5;13~");
    expect(onForceSend).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toContain("reverse-i-search");
    expect(instance.lastFrame() ?? "").toContain("> alpha");
  });

  it("does not put xterm Shift+Enter into the hidden draft", async () => {
    const { type, submit, instance } = await renderInput({ historyEntries: ["alpha"] });
    await type("dr");
    await type("\x12");
    await type("\u001b[27;2;13~");
    await pressEsc(instance.stdin);
    expect(await submit()).toBe("dr");
  });

  it("adds a bracketed paste to the query instead of the hidden draft", async () => {
    const { type, instance } = await renderInput({ historyEntries: ["beta two", "alpha three"] });
    await type("draft");
    await type("\x12");
    await type("\u001b[200~bet\u001b[201~");
    await act(async () => {});
    expect(instance.lastFrame() ?? "").toContain("reverse-i-search `bet`");
    await pressEsc(instance.stdin);
    expect(instance.lastFrame() ?? "").toContain("> draft");
    expect(instance.lastFrame() ?? "").not.toContain("draftbet");
  });
});

describe("Enter batched with other input", () => {
  it("submits once when two Enter presses arrive together", async () => {
    const { type, props } = await renderInput();
    await type("abc");
    await type("\r\r");
    expect(props.onSubmit).toHaveBeenCalledWith("abc");
  });

  it("submits text followed by CRLF", async () => {
    const { type, props } = await renderInput();
    await type("hello\r\n");
    expect(props.onSubmit).toHaveBeenCalledWith("hello");
  });

  it("strips escape and control characters from a bracketed paste", async () => {
    const { type, submit } = await renderInput();
    await type("\u001b[200~a\u001b[31mb\u001b[0mc\u0007d\u0008e\u001b[201~");
    expect(await submit()).toBe("abcde");
  });
});

describe("PromptInput undo and redo", () => {
  const CTRL_UNDERSCORE = "\x1f";
  const ALT_Z = "\u001bz";
  const ALT_SHIFT_Z = "\u001bZ";

  it("coalesces adjacent typing and breaks groups on cursor moves without recording a move", async () => {
    const h = await renderInput();
    await h.press("f", "o", "o", L, R, "b", "a", "r");
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("> foo");
    expect(h.frame()).not.toContain("foobar");
    await h.press(ALT_Z);
    expect(h.frame()).not.toContain("foo");
    await h.press(ALT_SHIFT_Z);
    expect(h.frame()).toContain("> foo");
    await h.press(ALT_SHIFT_Z);
    expect(h.frame()).toContain("> foobar");
    expect(await h.submit()).toBe("foobar");
  });

  it("coalesces repeated same-direction deletion and separates opposite directions", async () => {
    const h = await renderInput();
    await h.press("abcdef", L, L, BS, BS);
    expect(h.frame()).toContain("> abef");
    await h.press(FWD_DEL, FWD_DEL);
    expect(h.frame()).toContain("> ab");
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("> abef");
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("> abcdef");
    expect(await h.submit()).toBe("abcdef");
  });

  it("recovers deleted image chips and folded paste chips on undo", async () => {
    const h = await renderInput();
    await h.press("see ", CTRL_V, BS, BS);
    expect(h.frame()).not.toContain("[Image #1]");
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("see [Image #1]");
    await h.press("\r");
    expect(h.submits()).toEqual([["see", chipOf("see [Image #1] ")]]);

    await h.press("log ", paste(PASTE_12), BS);
    expect(h.frame()).not.toContain("[Pasted 12 lines]");
    await h.press(ALT_Z);
    expect(h.frame()).toContain("[Pasted 12 lines]");
    expect(await h.submit()).toBe(`log ${PASTE_12}`);
  });

  it("treats paste, completion, yank, and external editor replacement as separate edits and clears redo on new edit", async () => {
    const editDraft = vi.fn(async () => ({ kind: "edited" as const, text: "edited externally" }));
    const h = await renderInput({
      availableCommands: SAMPLE_COMMANDS,
      editDraft,
    });
    await h.press("/goa", "\t");
    expect(h.frame()).toContain("> /goal ");
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("> /goa");
    await h.press(CTRL_U, "keep ", "\u0019");
    expect(h.frame()).toContain("> keep /goa");
    await h.press(ALT_Z);
    expect(h.frame()).toContain("> keep ");
    await h.press("x");
    await h.press(ALT_SHIFT_Z);
    expect(h.frame()).toContain("> keep x");

    await h.press(CTRL_G);
    await vi.waitFor(() => expect(h.frame()).toContain("edited externally"));
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("> keep x");
    expect(await h.submit()).toBe("keep x");
  });

  it("resets undo state on submission and session change, and caps the stack at 50 entries", async () => {
    const h = await renderInput({ sessionKey: "s-1" });
    await h.press("first", "\r", CTRL_UNDERSCORE);
    expect(h.frame()).not.toContain("> first");

    for (let i = 0; i < 60; i += 1) {
      await h.press(paste(`${i},`));
    }
    for (let i = 0; i < 55; i += 1) {
      await h.press(CTRL_UNDERSCORE);
    }
    const remaining = (await h.submit()) as string;
    expect(remaining.split(",").filter(Boolean)).toHaveLength(10);

    await h.press("before-switch");
    await act(async () => {
      h.instance.rerender(<PromptInput {...h.props} sessionKey="s-2" />);
    });
    await h.press(CTRL_UNDERSCORE);
    expect(h.frame()).toContain("before-switch");

    const baseKey = {
      upArrow: false,
      downArrow: false,
      leftArrow: false,
      rightArrow: false,
      pageDown: false,
      pageUp: false,
      home: false,
      end: false,
      return: false,
      escape: false,
      ctrl: false,
      shift: false,
      tab: false,
      backspace: false,
      delete: false,
      meta: false,
      super: false,
      hyper: false,
      capsLock: false,
      numLock: false,
    };
    const ctx = { shellActive: false, hasOpenHelp: false, hasIdleNavigate: false };
    expect(routePromptKey(EMPTY_STATE, "_", { ...baseKey, ctrl: true }, ctx)).toEqual({ kind: "undo" });
    expect(routePromptKey(EMPTY_STATE, "\x1f", baseKey, ctx)).toEqual({ kind: "undo" });
    expect(routePromptKey(EMPTY_STATE, "z", { ...baseKey, meta: true }, ctx)).toEqual({ kind: "undo" });
    expect(routePromptKey(EMPTY_STATE, "Z", { ...baseKey, meta: true, shift: true }, ctx)).toEqual({ kind: "redo" });
  });
});

describe("PromptInput kill ring and Alt+Y yank-pop", () => {
  const CTRL_Y = "\u0019";
  const ALT_D = "\u001bd";
  const ALT_Y = "\u001by";

  it("prepends consecutive backward kills and appends consecutive forward kills", async () => {
    const h = await renderInput();
    await h.press("one two three", CTRL_W, CTRL_W);
    expect(h.frame()).toContain("> one");
    await h.press(CTRL_A, CTRL_Y);
    expect(await h.submit()).toBe("two threeone ");

    await h.press("alpha beta gamma", CTRL_A, ALT_D, ALT_D);
    expect(h.frame()).toContain(">  gamma");
    await h.press(CTRL_E, " ", CTRL_Y);
    expect(await h.submit()).toBe(" gamma alpha beta");
  });

  it("cycles kill ring entries on Alt+Y immediately after Ctrl+Y and invalidates on unrelated input", async () => {
    const h = await renderInput();
    await h.press("first", CTRL_U);
    await h.press("second", CTRL_U);
    await h.press("third", CTRL_U);
    await h.press("head ", CTRL_Y, " tail");
    expect(h.frame()).toContain("> head third tail");

    await h.press(ALT_Y);
    expect(h.frame()).toContain("> head third tail");

    await h.press(CTRL_U, "prefix ", CTRL_Y);
    expect(h.frame()).toContain("> prefix head third tail");
    await h.press(ALT_Y);
    expect(h.frame()).toContain("> prefix third");
    await h.press(ALT_Y);
    expect(h.frame()).toContain("> prefix second");
    await h.press(ALT_Y);
    expect(h.frame()).toContain("> prefix first");
    await h.press(ALT_Y);
    expect(h.frame()).toContain("> prefix head third tail");

    await h.press(L, ALT_Y);
    expect(await h.submit()).toBe("prefix head third tail");
  });

  it("bounds the kill ring to 50 entries, prevents orphan chip IDs on yank, and isolates shell kills", async () => {
    const onRunCommand = vi.fn(() => true);
    const h = await renderInput({ onRunCommand, sessionKey: "s-kill" });
    for (let i = 1; i <= 55; i += 1) {
      await h.press(`k${i}`, CTRL_U);
    }
    await h.press(CTRL_Y);
    expect(h.frame()).toContain("> k55");
    for (let i = 0; i < 49; i += 1) {
      await h.press(ALT_Y);
    }
    expect(h.frame()).toContain("> k6");
    await h.press(ALT_Y);
    expect(h.frame()).toContain("> k55");

    await h.press(CTRL_U, "pic ", CTRL_V, "end", CTRL_U, CTRL_Y);
    const submitted = (await h.submit()) as string;
    expect(submitted).not.toMatch(/[\ue000-\uf8ff]/);
    expect(submitted).not.toContain("[Image #");
    expect(submitted).toContain("pic ");
    expect(submitted).toContain("end");

    await h.press("!", "shell-secret", CTRL_U, BS, CTRL_Y, ALT_Y);
    expect(h.frame()).not.toContain("shell-secret");
  });

  it("resets the kill ring on submission", async () => {
    const h = await renderInput();
    await h.press("secret", CTRL_U, "send me", "\r");
    expect(h.submits()).toEqual([["send me"]]);
    await h.press(CTRL_Y, ALT_Y);
    expect(h.frame()).not.toContain("secret");
  });
});

describe("PromptInput structured stash and Alt+S", () => {
  const ALT_S = "\u001bs";

  it("toggles stash and pop on Alt+S preserving text, cursor, images, and folded pastes", async () => {
    const h = await renderInput();
    await h.press("look ", CTRL_V, paste(PASTE_12), L);
    await h.press(ALT_S);
    expect(h.frame()).not.toContain("look");
    expect(h.frame()).not.toContain("[Image #1]");
    expect(h.frame()).not.toContain("[Pasted 12 lines]");

    await h.press(ALT_S);
    expect(h.frame()).toContain("look [Image #1] [Pasted 12 lines]");
    await h.press("X", "\r");
    expect(h.submits()).toEqual([[`look X${PASTE_12}`, chipOf(`look [Image #1] X${PASTE_12}`, [PNG_A])]]);
  });

  it("swaps draft and stash when both slots are populated on Alt+S", async () => {
    const h = await renderInput();
    await h.press("first ", CTRL_V, ALT_S, "second");
    expect(h.frame()).toContain("> second");
    await h.press(ALT_S);
    expect(h.frame()).toContain("first [Image #1]");
    expect(h.frame()).not.toContain("second");
    await h.press(ALT_S);
    expect(h.frame()).toContain("> second");
    await h.press(ALT_S, "\r");
    expect(h.submits()).toEqual([["first", chipOf("first [Image #1] ")]]);
    await h.press(ALT_S);
    expect(h.frame()).toContain("> second");
  });

  it("recalls structured Ctrl+C stash via ↑ without flattening chips or leaking into shell mode", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const onRunCommand = vi.fn(() => true);
    const h = await renderInput({
      ref,
      historyEntries: ["older prompt"],
      onRunCommand,
      sessionKey: "s-stash",
    });
    await h.press("check ", CTRL_V, paste(PASTE_12));
    await act(async () => {
      expect(ref.current?.clear()).toBe(true);
    });
    expect(h.frame()).not.toContain("[Image #1]");

    await h.press("!", "echo hi", ALT_S, BS);
    await h.press(CTRL_U, BS);
    await h.press(UP);
    expect(h.frame()).toContain("check [Image #1] [Pasted 12 lines]");
    await h.press(UP);
    expect(h.frame()).toContain("> older prompt");
    await h.press(DOWN, "\r");
    expect(h.submits()).toEqual([[`check ${PASTE_12}`, chipOf(`check [Image #1] ${PASTE_12}`, [PNG_A])]]);
  });

  it("discards shell clipboard reads after returning to the prompt", async () => {
    let finish!: (content: ClipboardContent) => void;
    const h = await renderInput({
      sessionKey: "shell",
      onRunCommand: () => true,
      readClipboardContent: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await h.press("!", CTRL_V, "\x7f");
    await act(async () => finish({ kind: "text", text: "shell-only" }));
    await h.press("prompt", "\r");
    expect(h.submits()).toEqual([["prompt"]]);
  });

  it("invalidates pending clipboard and image-path reads when Alt+S stashes, swaps, or pops a draft", async () => {
    const clipboardResolvers: Array<{
      resolve: (content: { kind: "text"; text: string } | { kind: "image"; image: PromptImage }) => void;
      reject: (error: Error) => void;
    }> = [];
    const imageLoadResolvers: Array<(image: PromptImage | null) => void> = [];
    const onAttachError = vi.fn();

    const h = await renderInput({
      onAttachError,
      readClipboardContent: () =>
        new Promise((resolve, reject) => {
          clipboardResolvers.push({ resolve, reject });
        }),
      loadPastedImage: () =>
        new Promise((resolve) => {
          imageLoadResolvers.push(resolve);
        }),
    });

    await h.press("draft one ", CTRL_V);
    expect(clipboardResolvers).toHaveLength(1);
    await h.press(ALT_S);
    expect(h.frame()).not.toContain("draft one");

    await act(async () => {
      clipboardResolvers[0]!.resolve({ kind: "text", text: "stale clipboard" });
    });
    await flushMicrotasks();
    expect(h.frame()).not.toContain("stale clipboard");

    await h.press("draft two ", paste("/tmp/shot.png"));
    expect(imageLoadResolvers).toHaveLength(1);
    await h.press(ALT_S);
    expect(h.frame()).toContain("draft one");
    expect(h.frame()).not.toContain("draft two");

    await act(async () => {
      imageLoadResolvers[0]!(PNG_A);
    });
    await flushMicrotasks();
    expect(h.frame()).not.toContain("[Image #1]");
    expect(h.frame()).not.toContain("/tmp/shot.png");

    await h.press(CTRL_U, CTRL_V);
    expect(clipboardResolvers).toHaveLength(2);
    await h.press(ALT_S);
    expect(h.frame()).toContain("draft two");

    await act(async () => {
      clipboardResolvers[1]!.reject(new Error("late clipboard error"));
    });
    await flushMicrotasks();
    expect(onAttachError).not.toHaveBeenCalled();
    expect(h.frame()).toContain("draft two");
  });

  it("registers undo, redo, yankPop, and stashDraft in shortcuts catalog", () => {
    expect(SHORTCUTS).toHaveProperty("undo");
    expect(SHORTCUTS).toHaveProperty("redo");
    expect(SHORTCUTS).toHaveProperty("yankPop");
    expect(SHORTCUTS).toHaveProperty("stashDraft");
    const editingIds = SHORTCUT_GROUPS.find((g) => g.title === "Editing")?.ids ?? [];
    expect(editingIds).toEqual(expect.arrayContaining(["undo", "redo", "yankPop", "stashDraft"]));
  });
});

describe("PromptInput slash argument completion", () => {
  it("completes /config, /quota, /focus, /color, and /remote-control via Tab and Enter", async () => {
    const h = await renderInput();
    await h.press("/config ", "\t", "th", "\t");
    expect(h.frame()).toContain("/config get theme");
    expect(h.submits()).toEqual([]);
    await h.press("\r");
    expect(h.submits()).toEqual([["/config get theme"]]);

    await h.press("/config ", DOWN, "\r", "th", "\r", "da", "\r");
    expect(h.submits().at(-1)).toEqual(["/config set theme dark"]);

    await h.press("/quota r", "\r");
    expect(h.submits().at(-1)).toEqual(["/quota refresh"]);

    await h.press("/focus ", "\r");
    expect(h.submits().at(-1)).toEqual(["/focus "]);

    await h.press("/focus m", "\r");
    expect(h.submits().at(-1)).toEqual(["/focus minimal"]);

    await h.press("/color te", "\r");
    expect(h.submits().at(-1)).toEqual(["/color teal"]);

    await h.press("/remote-control st", DOWN, "\r");
    expect(h.submits().at(-1)).toEqual(["/remote-control status"]);

    await h.press("/remote-control status", L, L, L, L, L, "\r");
    expect(h.submits().at(-1)).toEqual(["/remote-control status"]);

    await h.press("/quota off", L, L, "\r");
    expect(h.submits().at(-1)).toEqual(["/quota off"]);

    await h.press("/quota off", L, L, "\t", "\r");
    expect(h.submits().at(-1)).toEqual(["/quota on"]);

    await h.press("/remote-control status", L, L, L, L, L, DOWN, DOWN, "\r");
    expect(h.submits().at(-1)).toEqual(["/remote-control stop"]);

    await h.press("/config set orchestrator.maxParallel 6", "\r");
    expect(h.submits().at(-1)).toEqual(["/config set orchestrator.maxParallel 6"]);

    // Free-form model IDs must not be replaced by a fuzzy-matched reset token on bare Enter
    await h.press("/config set orchestrator.planner.model ne", "\r");
    expect(h.submits().at(-1)).toEqual(["/config set orchestrator.planner.model ne"]);

    // Explicit arrow navigation or Tab still applies the reset token
    await h.press("/config set orchestrator.planner.model ne", DOWN, "\r");
    expect(h.submits().at(-1)).toEqual(["/config set orchestrator.planner.model unset"]);
    await h.press("/config set orchestrator.builder.model ne", "\t", "\r");
    expect(h.submits().at(-1)).toEqual(["/config set orchestrator.builder.model none"]);
  });

  it("preserves attachments and surrounding text when Tab-completing a slash argument", async () => {
    const h = await renderInput({ imagesSupported: true, readClipboardImage: vi.fn(async () => PNG_A) });
    await h.press("/focus m", CTRL_V, L, L, "\t");
    expect(h.frame()).toContain("/focus minimal");
    expect(h.frame()).toContain("[Image #1]");
    expect(h.submits()).toEqual([]);
  });

  it.each([
    ["src", ["SRC", "src"]],
    ["~", ["./~"]],
  ] as const)("preserves typed /add-dir %s on Enter", async (query, dirs) => {
    const h = await renderInput({ workspaceRoot: "/ws", suggestDirectories: async () => [...dirs] });
    await h.press("/add-dir " + query);
    await vi.waitFor(() => expect(h.frame()).toContain(dirs[0] + "/"));
    await h.press("\r");
    expect(h.submits()).toEqual([["/add-dir " + query]]);
  });

  it("suggests /add-dir directories asynchronously, drops stale results on query/session change, and preserves manual paths", async () => {
    const pending: Array<{ root: string; query: string; resolve: (dirs: string[]) => void }> = [];
    const suggestDirectories = vi.fn(
      (root: string, query: string) =>
        new Promise<string[]>((resolve) => {
          pending.push({ root, query, resolve });
        }),
    );

    const h = await renderInput({
      workspaceRoot: "/ws-a",
      sessionKey: "s-1",
      suggestDirectories,
    });
    await h.press("/add-dir s");
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await h.press("r");
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    await act(async () => {
      pending[0]!.resolve(["stale-dir"]);
    });
    await flushMicrotasks();
    expect(h.frame()).not.toContain("stale-dir");

    await act(async () => {
      pending[1]!.resolve(["src", "scripts"]);
    });
    await vi.waitFor(() => expect(h.frame()).toContain("src/"));
    await h.press("\t");
    expect(h.frame()).toContain("/add-dir src/");
    await h.press("\r");
    expect(h.submits().at(-1)).toEqual(["/add-dir src/"]);

    await h.press("/add-dir /outside/manual", "\r");
    expect(h.submits().at(-1)).toEqual(["/add-dir /outside/manual"]);

    const beforeSwitch = pending.length;
    await h.press("/add-dir a");
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(beforeSwitch));
    const staleForSession1 = pending.at(-1)!;
    await act(async () => {
      h.instance.rerender(<PromptInput {...h.props} workspaceRoot="/ws-b" sessionKey="s-2" />);
    });
    await act(async () => {
      staleForSession1.resolve(["alpha-from-s1"]);
    });
    await flushMicrotasks();
    expect(h.frame()).not.toContain("alpha-from-s1");
  });
});

describe("PromptInput @ mention ranking, dirty boost, and match highlighting", () => {
  it("boosts dirty Git files, discards stale status lookups on cwd change, and degrades outside Git repos", async () => {
    const entries: WorkspaceEntry[] = [
      { path: "src/a/item.ts", isDir: false },
      { path: "src/z/item.ts", isDir: false },
    ];
    let resolveStatusA!: (status: {
      kind: "repo";
      root: string;
      branch: string | null;
      files: Array<{ path: string; side: "unstaged"; kind: "M"; added: null; removed: null }>;
      omitted: number;
    }) => void;
    const readWorkingTreeStatus = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStatusA = resolve;
          }),
      )
      .mockResolvedValueOnce({ kind: "not-a-repo", folder: "/ws-plain" });

    const h = await renderInput({
      workspaceRoot: "/ws-git",
      listWorkspaceEntries: vi.fn(async () => listingOf(entries)),
      readWorkingTreeStatus,
    });
    await h.press("@item");
    await vi.waitFor(() => expect(h.frame()).toContain("src/a/item.ts"));
    await act(async () => {
      resolveStatusA({
        kind: "repo",
        root: "/ws-git",
        branch: "main",
        files: [{ path: "src/z/item.ts", side: "unstaged", kind: "M", added: null, removed: null }],
        omitted: 0,
      });
    });
    await vi.waitFor(() => {
      const frame = h.frame();
      expect(frame.indexOf("src/z/item.ts")).toBeGreaterThan(-1);
      expect(frame.indexOf("src/z/item.ts")).toBeLessThan(frame.indexOf("src/a/item.ts"));
    });

    await act(async () => {
      h.instance.rerender(<PromptInput {...h.props} workspaceRoot="/ws-plain" />);
    });
    await vi.waitFor(() => {
      const frame = h.frame();
      expect(frame.indexOf("src/a/item.ts")).toBeLessThan(frame.indexOf("src/z/item.ts"));
    });
  });

  it("highlights matched spans in PromptDropdown while preserving column alignment and grapheme clusters", async () => {
    const items: DropdownItem[] = [
      { id: "1", label: "cafe\u0301/App.tsx", description: "Main UI", matchIndices: [0, 6, 7, 8] },
      { id: "2", label: "src/other.ts", description: "Other file", matchIndices: [4, 5] },
    ];
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<PromptDropdown items={items} selectedIndex={0} columns={40} />);
    });
    const raw = instance.lastFrame() ?? "";
    const stripped = plain(raw);
    expect(stripped).toContain("cafe\u0301/App.tsx");
    expect(stripped).toContain("Main UI");
    expect(stripped).toContain("Other file");
    const lines = stripped.split("\n");
    const row1 = lines.find((l) => l.includes("Main UI"))!;
    const row2 = lines.find((l) => l.includes("Other file"))!;
    expect(cellWidth(row1.slice(0, row1.indexOf("Main UI")))).toBe(
      cellWidth(row2.slice(0, row2.indexOf("Other file"))),
    );
    expect(buildHighlightedRuns("cafe\u0301/App.tsx", 20, [3, 6, 7, 8])).toEqual({
      runs: [
        { text: "caf", matched: false },
        { text: "e\u0301", matched: true },
        { text: "/", matched: false },
        { text: "App", matched: true },
        { text: ".tsx", matched: false },
      ],
      width: 12,
    });
    expect(buildHighlightedRuns("📄 src/ui/App.tsx", 12, [10, 11, 12])).toEqual({
      runs: [
        { text: "📄 src/ui/", matched: false },
        { text: "A", matched: true },
        { text: "…", matched: false },
      ],
      width: 12,
    });
    expect(computeHighlightIndices("📄 src/ui/App.tsx", "app", 3)).toEqual([10, 11, 12]);
    expect(computeHighlightIndices("📄 src/ui/App.tsx", "", 3)).toBeUndefined();

    const manyItems: DropdownItem[] = Array.from({ length: 50 }, (_, index) => ({
      id: `src/app-${index}.ts`,
      label: `📄 src/app-${index}.ts`,
      highlightOffset: 3,
    }));
    await act(async () => {
      instance.rerender(
        <PromptDropdown items={manyItems} selectedIndex={0} maxVisible={5} columns={40} highlightQuery="app" />,
      );
    });
    const firstWindow = plain(instance.lastFrame() ?? "");
    expect(firstWindow).toContain("src/app-0.ts");
    expect(firstWindow).toContain("↓ 45 more");
    expect(firstWindow).not.toContain("src/app-20.ts");

    await act(async () => {
      instance.rerender(
        <PromptDropdown items={manyItems} selectedIndex={20} maxVisible={5} columns={40} highlightQuery="app" />,
      );
    });
    const scrolledWindow = plain(instance.lastFrame() ?? "");
    expect(scrolledWindow).toContain("src/app-20.ts");
    expect(scrolledWindow).not.toContain("src/app-0.ts");
  });

  it("opens Command Palette on Ctrl+P in prompt owner, leaves shell and history search alone, and registers shortcut", async () => {
    const onOpenHelp = vi.fn();
    const onRunCommand = vi.fn(() => true);
    const h = await renderInput({
      onOpenHelp,
      onRunCommand,
      historyEntries: ["alpha", "beta"],
      sessionKey: "s-palette",
    });
    await h.press("\u0010");
    expect(onOpenHelp).toHaveBeenCalledTimes(1);

    await h.press("draft", "\u0010");
    expect(onOpenHelp).toHaveBeenCalledTimes(2);

    await h.press(CTRL_U, "!", "ls", "\u0010");
    expect(onOpenHelp).toHaveBeenCalledTimes(2);

    await h.press(CTRL_U, BS, CTRL_R, "\u0010");
    expect(onOpenHelp).toHaveBeenCalledTimes(2);
    expect(SHORTCUTS).toHaveProperty("commandPalette");
  });
});

describe("PromptInput $ skills picker and placeholder hints", () => {
  it("recalls a literal stash over an identical skill history entry", async () => {
    const h = await renderInput({
      availableCommands: [{ name: "deslop", description: "Clean up code" }],
      historyEntries: ["$deslop"],
    });
    await h.press(paste("$deslop"), "\u001bs", UP, "\r");
    expect(h.submits()).toEqual([["$deslop"]]);
  });

  it("opens on leading $, fuzzy-filters advertised skills, prefills on Tab or hinted args, submits /<name> on Enter, and ignores dollar text, paste, and shell", async () => {
    const onRunCommand = vi.fn(() => true);
    const skills: AvailableCommand[] = [
      { name: "compact", description: "Compact context" },
      { name: "deslop", description: "Clean up code" },
      { name: "deploy", description: "Deploy target", input: { hint: "env" } },
    ];
    const h = await renderInput({
      availableCommands: skills,
      onRunCommand,
      sessionKey: "s-skills",
    });

    // Empty prompt placeholder hints /, @, and $
    expect(h.frame()).toContain("/commands · @ files · $ skills");

    // Bare $ lists only skills (not agy builtin /compact), bare $ + Enter does not fire
    await h.press("$");
    expect(h.frame()).toContain("$deslop");
    expect(h.frame()).toContain("$deploy");
    expect(h.frame()).not.toContain("$compact");
    await h.press("\r");
    expect(h.submits()).toEqual([]);

    // Filtering to $des + Enter submits exact advertised /deslop
    await h.press("des", "\r");
    expect(h.submits()).toEqual([["/deslop"]]);

    // Hinted skill ($dep + Enter) prefills "/deploy " instead of submitting
    await h.press("$dep", "\r");
    expect(h.frame()).toContain("> /deploy ");
    expect(h.submits()).toEqual([["/deslop"]]);
    await h.press("prod", "\r");
    expect(h.submits()).toEqual([["/deslop"], ["/deploy prod"]]);

    // Tab always prefills "/<name> "
    await h.press("$des", "\t");
    expect(h.frame()).toContain("> /deslop ");
    await h.press(CTRL_U);

    // No match shows clean emptyLabel
    await h.press("$zzz");
    expect(h.frame()).toContain('No skills match "zzz"');
    await h.press(CTRL_U);

    // Ordinary dollar text, bracketed paste, and shell input stay plain text
    await h.press("$100", "\r");
    expect(h.submits().at(-1)).toEqual(["$100"]);
    await h.press("cost $deslop", "\r");
    expect(h.submits().at(-1)).toEqual(["cost $deslop"]);
    await h.press(paste("$deslop"));
    expect(h.frame()).not.toContain("Clean up code");
    await h.press("\r");
    expect(h.submits().at(-1)).toEqual(["$deslop"]);
    await h.press("!", "echo $deslop");
    expect(h.frame()).not.toContain("Clean up code");
  });

  it("shows a clean emptyLabel when no skills are advertised and omits $ trigger when slashFilter restricts to sessionless", async () => {
    const h = await renderInput({ availableCommands: [{ name: "compact", description: "Compact" }] });
    await h.press("$");
    expect(h.frame()).toContain("No skills advertised");

    const sessionless = await renderInput({
      availableCommands: [],
      slashFilter: (name) => name === "config",
    });
    expect(sessionless.frame()).toContain("/commands · @ files");
    expect(sessionless.frame()).not.toContain("$ skills");
    await sessionless.press("$");
    expect(sessionless.frame()).not.toContain("No skills");
  });

  it("preserves pasted literal-input intent across session switches, Alt+S stash restore, and undo without keeping transient Esc dismissal", async () => {
    const skills: AvailableCommand[] = [{ name: "deslop", description: "Clean up code" }];
    const slots = new Map<string, ReturnType<NonNullable<PromptInputProps["draftBinding"]>["read"]>>();
    let activeSlot = "s1";
    const draftBinding: NonNullable<PromptInputProps["draftBinding"]> = {
      slotKey: () => activeSlot,
      read: () => slots.get(activeSlot) ?? null,
      write: (next) => {
        if (next) slots.set(activeSlot, next);
        else slots.delete(activeSlot);
      },
    };
    const props = defaultProps({
      availableCommands: skills,
      draftBinding,
      sessionKey: "s1",
    });
    const h = await renderInput(props, <PromptInput {...props} />);
    const switchTo = async (key: string) => {
      activeSlot = key;
      await act(async () => {
        h.instance.rerender(<PromptInput {...props} sessionKey={key} />);
      });
    };

    // Session switch preserves pasted literal-input intent
    await h.press(paste("$deslop"));
    expect(h.frame()).not.toContain("Clean up code");
    await switchTo("s2");
    expect(h.frame()).not.toContain("$deslop");
    await switchTo("s1");
    expect(h.frame()).toContain("$deslop");
    expect(h.frame()).not.toContain("Clean up code");
    await h.press("\r");
    expect(h.submits()).toEqual([["$deslop"]]);

    // Alt+S stash and restore preserves pasted literal-input intent
    await h.press(paste("$deslop"), "\u001bs");
    expect(h.frame()).not.toContain("$deslop");
    await h.press("\u001bs");
    expect(h.frame()).toContain("$deslop");
    expect(h.frame()).not.toContain("Clean up code");
    await h.press("\r");
    expect(h.submits()).toEqual([["$deslop"], ["$deslop"]]);

    // Undo back to pasted state preserves literal-input intent
    await h.press(paste("$deslop"), "x", "\x1f");
    expect(h.frame()).toContain("$deslop");
    expect(h.frame()).not.toContain("Clean up code");
    await h.press("\r");
    expect(h.submits()).toEqual([["$deslop"], ["$deslop"], ["$deslop"]]);

    // Cancelling Ctrl+R history search (Ctrl+G and Esc) preserves pasted literal-input intent
    await h.press(paste("$deslop"), CTRL_R, CTRL_G);
    expect(h.frame()).toContain("$deslop");
    expect(h.frame()).not.toContain("Clean up code");
    await h.press("\r");
    expect(h.submits().at(-1)).toEqual(["$deslop"]);

    await h.press(paste("$deslop"), CTRL_R, ESC);
    expect(h.frame()).toContain("$deslop");
    expect(h.frame()).not.toContain("Clean up code");
    await h.press("\r");
    expect(h.submits().at(-1)).toEqual(["$deslop"]);

    // Transient Esc dismissal on typed $deslop is NOT preserved across session switch
    await h.press("$deslop");
    expect(h.frame()).toContain("Clean up code");
    await pressEsc(h.instance.stdin);
    expect(h.frame()).not.toContain("Clean up code");
    await switchTo("s2");
    await switchTo("s1");
    expect(h.frame()).toContain("Clean up code");
    await h.press("\r");
    expect(h.submits().at(-1)).toEqual(["/deslop"]);
  });
});
