import { Box, Text, render as inkRender } from "ink";
import { cleanup, render } from "ink-testing-library";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import React from "react";
import { act, createRef } from "react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { INK_RENDER_OPTIONS } from "../../src/cli.js";
import { type AskQuestionPickerHandle } from "../../src/ui/AskQuestionPicker.js";
import { PromptInput, type PromptInputHandle } from "../../src/ui/PromptInput.js";
import { AnimationClock, animationsEnabled, useAnimationTick } from "../../src/ui/animation-clock.js";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";
import { useSuspendKey } from "../../src/ui/app/use-suspend-key.js";
import { withPlatform } from "../helpers/env.js";
import {
  BEGIN_SYNC_OUTPUT,
  CURSOR_HOME,
  DEFAULT_RESIZE_THROTTLE_MS,
  DISABLE_AUTOWRAP,
  ENABLE_AUTOWRAP,
  END_SYNC_OUTPUT,
  RESIZE_SUBSCRIBE_SYMBOL,
  createSmoothResizeStdout,
  extractPrintableInput,
  extractSgrMouseClicks,
  extractSgrMousePointerEvents,
  extractSgrMouseWheelEvents,
  isSgrMouseSequence,
  supportsHyperlinks,
} from "../../src/ui/terminal.js";
import { useTerminalSize } from "../../src/ui/text-layout.js";
import { subscribeSgrMouse } from "../../src/ui/mouse-events.js";
import { resolveColorMode } from "../../src/ui/theme.js";
import { main } from "../../src/cli.js";
import { DEFAULT_ANIMATION_INTERVAL_MS } from "../../src/ui/animation-clock.js";
import { createInMemoryConfigStore } from "../../src/store/local-config.js";

class FakeStdout extends EventEmitter {
  isTTY = true;
  columns = 80;
  rows = 24;
  readonly writes: string[] = [];
  write(data: string | Uint8Array): boolean {
    this.writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    return true;
  }
}

/** Fake TTY streams for a real Ink render; `written()` is every byte Ink wrote. */
function fakeTty() {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const chunks: string[] = [];
  stdout.on("data", (c: Buffer) => chunks.push(c.toString()));
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  return {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as PassThrough & NodeJS.ReadStream,
    written: () => chunks.join(""),
    lastChunk: () => chunks.at(-1) ?? "",
  };
}

describe("createSmoothResizeStdout", () => {
  it("coalesces rapid resizes on a fixed cadence, suppresses unsynchronized clear writes, and repaints atomically inside BSU/ESU", () => {
    vi.useFakeTimers();
    try {
      expect(DISABLE_AUTOWRAP).toBe("\u001b[?7l");
      expect(ENABLE_AUTOWRAP).toBe("\u001b[?7h");
      expect(DEFAULT_RESIZE_THROTTLE_MS).toBeGreaterThan(0);

      const realStdout = new FakeStdout();
      const controller = createSmoothResizeStdout(realStdout as unknown as NodeJS.WriteStream, { throttleMs: 34 });
      const inkResizeListener = vi.fn();
      controller.stdout.on("resize", inkResizeListener);

      const reactResizeListener = vi.fn();
      const subscribe = (controller.stdout as unknown as Record<symbol, (fn: () => void) => () => void>)[
        RESIZE_SUBSCRIBE_SYMBOL
      ];
      if (!subscribe) throw new Error("Missing resize subscription");
      const unsubscribeReact = subscribe(reactResizeListener);

      const instance = {
        clear: vi.fn(() => {
          // Simulates Ink's log.clear() writing unsynchronized eraseLines to stdout.
          controller.stdout.write("\u001b[2K\u001b[1A");
        }),
      };
      controller.attach(instance);

      // Rapid drag events within one throttle window coalesce into one update,
      // and committed dimensions stay frozen until the flush so renders never mismatch.
      realStdout.columns = 100;
      realStdout.emit("resize");
      expect(controller.stdout.columns).toBe(80);
      // Stale-dimension frames (e.g. an animation tick) emitted while a resize is
      // pending are dropped instead of writing misaligned diffs to the resized viewport.
      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write("stale-80-col-frame");
      controller.stdout.write(END_SYNC_OUTPUT);
      expect(realStdout.writes).toEqual([]);

      vi.advanceTimersByTime(15);
      realStdout.columns = 90;
      realStdout.emit("resize");
      vi.advanceTimersByTime(15);
      realStdout.columns = 84;
      realStdout.emit("resize");

      expect(inkResizeListener).not.toHaveBeenCalled();
      expect(reactResizeListener).not.toHaveBeenCalled();
      expect(realStdout.writes).toEqual([]);

      // Fixed cadence fires at 34ms (not reset by intermediate events during drag).
      vi.advanceTimersByTime(4);
      expect(controller.stdout.columns).toBe(84);
      expect(inkResizeListener).not.toHaveBeenCalled();
      expect(instance.clear).toHaveBeenCalledTimes(1);
      expect(reactResizeListener).toHaveBeenCalledTimes(1);
      // Unsynchronized clear writes from instance.clear() must never reach realStdout.
      expect(realStdout.writes).toEqual([]);

      // The next synchronized frame repaints atomically from cursor home in a single write.
      const lines = Array.from({ length: 24 }, (_, i) => `row-${i}`);
      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write(lines.join("\n"));
      controller.stdout.write(END_SYNC_OUTPUT);

      expect(realStdout.writes).toHaveLength(1);
      const frame = realStdout.writes[0]!;
      expect(frame.startsWith(BEGIN_SYNC_OUTPUT)).toBe(true);
      expect(frame.endsWith(END_SYNC_OUTPUT)).toBe(true);
      expect(frame).toContain(CURSOR_HOME);
      expect(frame).toContain("row-0");
      expect(frame).toContain("row-23");

      // A normal non-resize synchronized frame is also coalesced into one atomic write without home-clear.
      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write("\u001b[1Aupdated");
      controller.stdout.write(END_SYNC_OUTPUT);
      expect(realStdout.writes).toHaveLength(2);
      expect(realStdout.writes[1]).toBe(`${BEGIN_SYNC_OUTPUT}\u001b[1Aupdated${END_SYNC_OUTPUT}`);

      // A spurious resize with identical size does nothing.
      realStdout.emit("resize");
      vi.advanceTimersByTime(100);
      expect(reactResizeListener).toHaveBeenCalledTimes(1);

      // A round-trip shrink-then-restore within one window still triggers a clean repaint.
      realStdout.columns = 70;
      realStdout.emit("resize");
      realStdout.columns = 84;
      realStdout.emit("resize");
      vi.advanceTimersByTime(34);
      expect(reactResizeListener).toHaveBeenCalledTimes(2);

      // Disposing cancels pending timers and detaches listeners.
      realStdout.rows = 40;
      realStdout.emit("resize");
      unsubscribeReact();
      controller.dispose();
      vi.advanceTimersByTime(100);
      expect(reactResizeListener).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drives a real Ink fullscreen app across shrink and grow drags with zero unsynchronized clears or stale frames", async () => {
    const rawChunks: string[] = [];
    const realStdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 30,
    });
    const origWrite = realStdout.write.bind(realStdout);
    realStdout.write = ((chunk: unknown, ...args: unknown[]) => {
      rawChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
    }) as typeof realStdout.write;

    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    function ResizableDemo(): React.JSX.Element {
      const { columns, rows } = useTerminalSize();
      return (
        <Box flexDirection="column" width={columns} height={rows}>
          <Text>{`HEADER ${columns}x${rows}`}</Text>
          <Box flexGrow={1} />
          <Text>{`FOOTER ${columns}x${rows}`}</Text>
        </Box>
      );
    }

    const controller = createSmoothResizeStdout(realStdout as unknown as NodeJS.WriteStream, { throttleMs: 20 });
    const instance = inkRender(<ResizableDemo />, {
      ...INK_RENDER_OPTIONS,
      interactive: true,
      stdout: controller.stdout,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    });
    controller.attach(instance);

    try {
      await vi.waitFor(() => {
        const joined = stripVTControlCharacters(rawChunks.join(""));
        expect(joined).toContain("HEADER 100x30");
        expect(joined).toContain("FOOTER 100x30");
      });

      // Capture only writes emitted during and after resize drags.
      rawChunks.length = 0;

      // Rapid shrink drag (both width and height shrinking).
      for (const [cols, rows] of [
        [95, 28],
        [88, 26],
        [80, 24],
      ] as const) {
        realStdout.columns = cols;
        realStdout.rows = rows;
        realStdout.emit("resize");
        await new Promise((r) => setTimeout(r, 8));
      }

      await vi.waitFor(() => {
        const joined = stripVTControlCharacters(rawChunks.join(""));
        expect(joined).toContain("HEADER 80x24");
        expect(joined).toContain("FOOTER 80x24");
      });

      // Rapid grow drag (both width and height growing).
      for (const [cols, rows] of [
        [92, 27],
        [104, 31],
        [110, 32],
      ] as const) {
        realStdout.columns = cols;
        realStdout.rows = rows;
        realStdout.emit("resize");
        await new Promise((r) => setTimeout(r, 8));
      }

      await vi.waitFor(() => {
        const joined = stripVTControlCharacters(rawChunks.join(""));
        expect(joined).toContain("HEADER 110x32");
        expect(joined).toContain("FOOTER 110x32");
      });

      // One more resize is a sync point: any clear or flash still pending from the
      // drags would be written before this frame.
      realStdout.rows = 33;
      realStdout.emit("resize");
      await vi.waitFor(() => {
        expect(stripVTControlCharacters(rawChunks.join(""))).toContain("FOOTER 110x33");
      });

      const frameWrites = rawChunks.filter((c) => c.length > 0);
      expect(frameWrites.length).toBeGreaterThan(0);

      for (const chunk of frameWrites) {
        // Never emit an unsynchronized screen clear or line erase.
        if (
          chunk.includes("\u001b[2J") ||
          chunk.includes("\u001b[2K") ||
          chunk.includes("\u001b[K") ||
          chunk.includes("\u001b[J")
        ) {
          expect(chunk.startsWith(BEGIN_SYNC_OUTPUT)).toBe(true);
          expect(chunk.endsWith(END_SYNC_OUTPUT)).toBe(true);
        }
        // Never emit CSI 2J at all (avoids scrollback push / blanking).
        expect(chunk).not.toContain("\u001b[2J");
        // Never emit a stale 100x30 frame after resize began.
        expect(stripVTControlCharacters(chunk)).not.toContain("100x30");
      }
    } finally {
      controller.dispose();
      instance.unmount();
      await instance.waitUntilExit().catch(() => {});
    }
  });
});

describe("terminal capabilities", () => {
  // env (+ whether stdout is a TTY) -> color mode, OSC 8 hyperlinks, animations.
  it.each([
    [{ COLORTERM: "truecolor" }, true, "truecolor", false, true],
    [{ COLORTERM: "24bit" }, true, "truecolor", false, true],
    [{ WT_SESSION: "1" }, true, "truecolor", true, true],
    [{ KITTY_WINDOW_ID: "1" }, true, "ansi16", true, true],
    [{ VTE_VERSION: "5000" }, true, "ansi16", true, true],
    [{ TERM_PROGRAM: "WezTerm" }, true, "ansi16", true, true],
    [{ FORCE_HYPERLINK: "1" }, true, "ansi16", true, true],
    [{ NO_HYPERLINKS: "1", WT_SESSION: "1" }, true, "truecolor", false, true],
    [{ TERM: "dumb", WT_SESSION: "1" }, true, "none", false, false],
    [{ NO_COLOR: "1", COLORTERM: "truecolor" }, true, "none", false, false],
    [{ NO_COLOR: "", COLORTERM: "truecolor" }, true, "truecolor", false, true],
    [{ NO_COLOR: "" }, true, "ansi16", false, true],
    [{ TERM: "dumb", COLORTERM: "truecolor" }, true, "none", false, false],
    [{}, true, "ansi16", false, true],
    [{ TERM: "xterm-256color" }, true, "ansi16", false, true],
    [{ TERM: "xterm-256color" }, false, "ansi16", false, false],
    [{ NO_COLOR: "1", TERM: "xterm-256color" }, true, "none", false, false],
    [{ TERM: "dumb" }, true, "none", false, false],
  ] as const)("%o (tty %s) -> %s, hyperlinks %s, animations %s", (env, tty, colorMode, hyperlinks, animations) => {
    expect(resolveColorMode(env)).toBe(colorMode);
    expect(supportsHyperlinks(env)).toBe(hyperlinks);
    expect(animationsEnabled(env, tty)).toBe(animations);
  });
});

describe("SGR mouse decoding", () => {
  const press = (button: number, x: number, y: number) => ({ kind: "press", button, x, y });
  const drag = (button: number, x: number, y: number) => ({ kind: "drag", button, x, y });
  const release = (button: number, x: number, y: number) => ({ kind: "release", button, x, y });

  // chunk -> left clicks, pointer press/drag/release events, wheel directions.
  it.each([
    ["\x1b[<0;12;5M", [{ x: 12, y: 5 }], [press(0, 12, 5)], []],
    ["\x1b[<0;12;5m", [], [release(0, 12, 5)], []],
    ["\x1b[<32;10;3M", [], [drag(32, 10, 3)], []],
    ["\x1b[<2;12;5M", [], [press(2, 12, 5)], []],
    ["\x1b[<64;10;10M", [], [], ["up"]],
    ["\x1b[<65;10;10M", [], [], ["down"]],
    // Shift (+4) turns the wheel into a different gesture: ignored.
    ["\x1b[<68;10;10M", [], [], []],
    ["\x1b[<69;10;10M", [], [], []],
    ["\x1b[<68;10;10M\x1b[<64;10;10M", [], [], ["up"]],
    ["\x1b[<64;5;3M\x1b[<65;5;3Mhello", [], [], ["up", "down"]],
    ["hello world", [], [], []],
    [
      "abc\x1b[<0;3;4M\x1b[<64;3;4M\x1b[<0;8;9M\x1b[<0;8;9m",
      [
        { x: 3, y: 4 },
        { x: 8, y: 9 },
      ],
      [press(0, 3, 4), press(0, 8, 9), release(0, 8, 9)],
      ["up"],
    ],
    [
      "\x1b[<0;5;3M\x1b[<64;5;3M\x1b[<32;10;3M\x1b[<0;10;3m",
      [{ x: 5, y: 3 }],
      [press(0, 5, 3), drag(32, 10, 3), release(0, 10, 3)],
      ["up"],
    ],
  ] as const)("%j", (chunk, clicks, pointer, wheel) => {
    expect(extractSgrMouseClicks(chunk)).toEqual(clicks);
    expect(extractSgrMousePointerEvents(chunk)).toEqual(pointer);
    expect(extractSgrMouseWheelEvents(chunk)).toEqual(wheel);
  });

  // Ink strips the leading ESC before useInput sees a sequence.
  it.each([
    ["[<0;10;5M", true],
    ["[<64;10;5M", true],
    ["[<32;10;3M", true],
    ["[<0;10;3m", true],
    ["[<32;10;3M[<0;10;3m", true],
    ["abc", false],
  ] as const)("isSgrMouseSequence(%j) -> %s", (input, expected) => {
    expect(isSgrMouseSequence(input)).toBe(expected);
  });

  it("subscribeSgrMouse shares one stdin listener and only decodes chunks that contain ESC", () => {
    const emitter = new EventEmitter();
    const received: string[] = [];
    const unsubscribers = [
      subscribeSgrMouse(emitter, (chunk) => received.push(chunk)),
      subscribeSgrMouse(emitter, () => {}),
      subscribeSgrMouse(emitter, () => {}),
    ];
    expect(emitter.listenerCount("data")).toBe(1);

    const plainBuf = Buffer.from("hello world");
    const toStringSpy = vi.spyOn(plainBuf, "toString");
    emitter.emit("data", plainBuf);
    emitter.emit("data", "plain string");
    expect(toStringSpy).not.toHaveBeenCalled();
    expect(received).toEqual([]);

    emitter.emit("data", Buffer.from("\u001b[<0;5;3M"));
    emitter.emit("data", "\u001b");
    expect(received).toEqual(["\u001b[<0;5;3M", "\u001b"]);

    for (const unsubscribe of unsubscribers) unsubscribe();
    expect(emitter.listenerCount("data")).toBe(0);
  });
});

describe("extractPrintableInput", () => {
  it.each([
    ["hello", "hello"],
    ["", ""],
    ["a\u0000b\u001fc\u007fd", "abcd"],
    ["\u001b[A", ""],
    ["hello\u001b[A", "hello"],
    ["[<0;10;5M", ""],
    ["\u001b[<32;10;5M", ""],
    [
      "left\u001b7middle\u001bc\u001b[31mgreen\u001b]8;;url\u0007link\u001b]8;;\u001b\\\u0000right",
      "leftmiddlegreenlinkright",
    ],
    // C1 controls and 8-bit CSI / OSC (with ST) are stripped like their 7-bit forms.
    ["ok\u0080\u0085\u009b31mred\u009d52;c;aGVsbG8=\u009c\u009fend", "okredend"],
    // DCS payloads (7-bit and 8-bit) are dropped up to their string terminator.
    ["a\u001bPq#0;payload\u001b\\b\u0090payload\u009cc", "abc"],
  ])("%j -> %j", (input, expected) => {
    expect(extractPrintableInput(input)).toBe(expected);
  });
});

describe("AnimationClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shares one timer across two subscribers and stops when the last unsubscribes", () => {
    const clock = new AnimationClock();
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    const unsubA = clock.subscribe(listenerA);
    const unsubB = clock.subscribe(listenerB);

    expect(clock.getSubscriberCount()).toBe(2);
    expect(clock.isRunning()).toBe(true);

    vi.advanceTimersByTime(360);

    expect(clock.getTick()).toBe(3);
    expect(listenerA).toHaveBeenCalledTimes(3);
    expect(listenerB).toHaveBeenCalledTimes(3);

    unsubA();
    // Unsubscribing twice is a safe no-op.
    unsubA();
    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    unsubB();
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);

    vi.advanceTimersByTime(360);
    expect(clock.getTick()).toBe(3);
  });

  it("never starts a timer and keeps tick at 0 when disabled", () => {
    const clock = new AnimationClock({ enabled: false });
    const listener = vi.fn();

    expect(clock.isEnabled()).toBe(false);
    const unsub = clock.subscribe(listener);

    expect(clock.isRunning()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(clock.getTick()).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    unsub();
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });
});

describe("useAnimationTick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function TickProbe({ active, clock }: { active: boolean; clock: AnimationClock }) {
    const tick = useAnimationTick(active, clock);
    return React.createElement(Text, null, `tick:${tick}`);
  }

  it("does not subscribe when inactive, subscribes when active, and stops on toggle or unmount", async () => {
    const clock = new AnimationClock({ enabled: true });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(React.createElement(TickProbe, { active: false, clock }));
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(React.createElement(TickProbe, { active: true, clock }));
    });

    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:2");

    await act(async () => {
      instance.rerender(React.createElement(TickProbe, { active: false, clock }));
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(React.createElement(TickProbe, { active: true, clock }));
    });
    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      instance.unmount();
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });

  it("resumes a component that rendered while animations were off", async () => {
    let reduced = true;
    const clock = new AnimationClock({ enabled: () => !reduced });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(TickProbe, { active: true, clock }));
    });
    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      reduced = false;
      clock.sync();
    });
    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:2");
  });
});

describe("Ctrl+Z suspend", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("on Windows shows a notice, leaves no mode and stops nothing", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const modes = { leave: vi.fn(), enter: vi.fn() };
    function Harness(): React.JSX.Element {
      const [notice, setNotice] = React.useState("no notice");
      useSuspendKey(modes, () => false, setNotice);
      return <Text>{notice}</Text>;
    }
    await withPlatform("win32", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(<Harness />);
      });
      await act(async () => {
        instance.stdin.write("\u001a");
      });
      await vi.waitFor(() => expect(instance.lastFrame()).toMatch(/Windows/));
      await act(async () => {
        cleanup();
      });
    });
    expect(kill).not.toHaveBeenCalled();
    expect(modes.leave).not.toHaveBeenCalled();
  });
});

describe("Ctrl+C: copy, clear, then double press to exit", () => {
  const NOTICE = "Press Ctrl+C again to exit";
  const CTRL_C = "\u0003";
  const KITTY_CTRL_C = "\u001b[99;5u";
  const KITTY_CTRL_SHIFT_C = "\u001b[99;6u";
  const WINDOW_MS = 2000;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Step = string | { advanceMs: number };
  const row = (
    name: string,
    opts: {
      overlay?: boolean;
      ask?: boolean;
      clearOther?: boolean;
      draft?: boolean;
      steps: Step[];
      /** Times the hook asked the prompt to clear (the stub says whether it had a draft). */
      cleared: number;
      clearedOther?: number;
      notice: boolean;
      exited: boolean;
    },
  ) => [name, opts] as const;

  it.each([
    row("an open overlay never clears the draft: the first press arms exit", {
      overlay: true,
      draft: true,
      steps: [CTRL_C],
      cleared: 0,
      notice: true,
      exited: false,
    }),
    row("with no overlay the first press clears a non-empty draft", {
      draft: true,
      steps: [CTRL_C],
      cleared: 1,
      notice: false,
      exited: false,
    }),
    row("Ctrl+Shift+C (kitty) never clears or arms", {
      draft: true,
      steps: [KITTY_CTRL_SHIFT_C],
      cleared: 0,
      notice: false,
      exited: false,
    }),
    row("ask_question open: the press clears typed Other text instead of the draft", {
      ask: true,
      clearOther: true,
      draft: true,
      steps: [CTRL_C],
      cleared: 0,
      clearedOther: 1,
      notice: false,
      exited: false,
    }),
    row("ask_question open with nothing typed: the press arms exit", {
      ask: true,
      clearOther: false,
      draft: true,
      steps: [CTRL_C],
      cleared: 0,
      clearedOther: 1,
      notice: true,
      exited: false,
    }),
    row("empty draft: a second press inside the window exits", {
      steps: [CTRL_C, { advanceMs: WINDOW_MS - 1 }, CTRL_C],
      cleared: 2,
      notice: false,
      exited: true,
    }),
    row("kitty-encoded Ctrl+C counts like \\x03", {
      steps: [KITTY_CTRL_C, KITTY_CTRL_C],
      cleared: 2,
      notice: false,
      exited: true,
    }),
    row("a second press after the window re-arms instead of exiting", {
      steps: [CTRL_C, { advanceMs: WINDOW_MS + 1 }, CTRL_C],
      cleared: 2,
      notice: true,
      exited: false,
    }),
    row("a re-armed window still exits on the next press inside it", {
      steps: [CTRL_C, { advanceMs: WINDOW_MS + 1 }, CTRL_C, { advanceMs: WINDOW_MS - 1 }, CTRL_C],
      cleared: 3,
      notice: false,
      exited: true,
    }),
  ])("%s", async (_name, opts) => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const clear = vi.fn(() => opts.draft === true);
    const copySelection = vi.fn(() => false);
    const clearOther = vi.fn(() => opts.clearOther === true);
    const promptRef = { current: { clear, copySelection } as unknown as PromptInputHandle };
    const askRef = { current: { clearOther } as unknown as AskQuestionPickerHandle };
    const app = { exited: false };
    function Harness(): React.JSX.Element {
      const { exitNotice } = useCtrlCExit({
        exitWindowMs: WINDOW_MS,
        overlayOpen: opts.overlay ?? false,
        askOpen: opts.ask ?? false,
        promptRef,
        askRef,
      });
      // exit(130) unmounts the tree: that is the observable exit.
      React.useEffect(
        () => () => {
          app.exited = true;
        },
        [],
      );
      return <Text>{exitNotice ?? "no notice"}</Text>;
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Harness />);
    });
    for (const step of opts.steps) {
      if (typeof step === "string") {
        await act(async () => {
          instance.stdin.write(step);
        });
      } else {
        now += step.advanceMs;
      }
    }
    expect(app.exited).toBe(opts.exited);
    expect(clear).toHaveBeenCalledTimes(opts.cleared);
    expect(clearOther).toHaveBeenCalledTimes(opts.clearedOther ?? 0);
    if (!opts.exited) {
      expect(instance.lastFrame()).toContain(opts.notice ? NOTICE : "no notice");
    }
    await act(async () => {
      cleanup();
    });
  });

  it("with a real PromptInput: copies a selection, clears the draft, then arms exit", async () => {
    const SHIFT_LEFT = "\u001b[1;2D";
    const RIGHT = "\u001b[C";
    const copied: string[] = [];
    const promptRef = createRef<PromptInputHandle>();
    const askRef = createRef<AskQuestionPickerHandle>();
    function Real(): React.JSX.Element {
      const { exitNotice } = useCtrlCExit({
        exitWindowMs: 1000,
        overlayOpen: false,
        askOpen: false,
        promptRef,
        askRef,
      });
      return (
        <>
          <PromptInput
            ref={promptRef}
            isTurnRunning={false}
            availableCommands={[]}
            onSubmit={vi.fn()}
            onCancel={vi.fn()}
            onOpenSwitcher={vi.fn()}
            imagesSupported
            onCopySelection={(text) => copied.push(text)}
          />
          <Text>{exitNotice ?? "no notice"}</Text>
        </>
      );
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Real />);
    });
    const type = async (text: string) => {
      await act(async () => {
        instance.stdin.write(text);
      });
    };

    // Legacy terminals send \x03 for Ctrl+Shift+C: with a selection it copies and keeps the draft.
    await type("hello world");
    for (let i = 0; i < 5; i += 1) await type(SHIFT_LEFT);
    await type(CTRL_C);
    expect(copied).toEqual(["world"]);
    expect(instance.lastFrame()).toContain("hello world");
    expect(instance.lastFrame()).not.toContain(NOTICE);

    // Kitty Ctrl+Shift+C with no selection does nothing at all.
    await type(RIGHT);
    await type(KITTY_CTRL_SHIFT_C);
    expect(copied).toEqual(["world"]);
    expect(instance.lastFrame()).toContain("hello world");
    expect(instance.lastFrame()).not.toContain(NOTICE);

    // Nothing selected: the first Ctrl+C (kitty-encoded) clears, the next one arms exit.
    await type(KITTY_CTRL_C);
    expect(instance.lastFrame()).not.toContain("hello world");
    expect(instance.lastFrame()).not.toContain(NOTICE);
    await type(CTRL_C);
    expect(copied).toEqual(["world"]);
    expect(instance.lastFrame()).toContain(NOTICE);
    await act(async () => {
      cleanup();
    });
  });
});

describe("kitty keyboard negotiation", () => {
  const renderOptions = (tty: ReturnType<typeof fakeTty>) => ({
    ...INK_RENDER_OPTIONS,
    alternateScreen: false,
    interactive: true,
    stdout: tty.stdout,
    stdin: tty.stdin,
    patchConsole: false,
  });

  it("queries the terminal, enables the protocol on an answer, delivers CSI-u keys and pops it on exit", async () => {
    const tty = fakeTty();
    const copied: string[] = [];
    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        <PromptInput
          isTurnRunning={false}
          availableCommands={[]}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          onOpenSwitcher={vi.fn()}
          onCopySelection={(text) => copied.push(text)}
        />,
        renderOptions(tty),
      );
    });
    await vi.waitFor(() => expect(tty.written()).toContain("\u001b[?u"));
    expect(tty.written()).not.toContain("\u001b[>1u");

    // The terminal answers "kitty supported, flags 0": Ink pushes disambiguate mode.
    await act(async () => {
      tty.stdin.write("\u001b[?0u");
    });
    await vi.waitFor(() => expect(tty.written()).toContain("\u001b[>1u"));

    await act(async () => {
      tty.stdin.write("hello");
    });
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        tty.stdin.write("\u001b[1;2D");
      });
    }
    await act(async () => {
      tty.stdin.write("\u001b[99;6u");
    });
    await vi.waitFor(() => expect(copied).toEqual(["hello"]));

    await act(async () => {
      instance.unmount();
    });
    await vi.waitFor(() => expect(tty.written()).toContain("\u001b[<u"));
  });

  it("leaves the protocol off when the terminal never answers the query", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const tty = fakeTty();
    let instance!: ReturnType<typeof inkRender>;
    try {
      await act(async () => {
        instance = inkRender(<Text>x</Text>, renderOptions(tty));
      });
      expect(tty.written()).toContain("\u001b[?u");
      // Past Ink's wait for an answer: the query is abandoned.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(tty.written()).not.toContain("\u001b[>1u");
      await act(async () => {
        instance.unmount();
      });
      expect(tty.written()).not.toContain("\u001b[<u");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reduced motion", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["1", "true"])("disables animations when SUPERGRAVITY_REDUCED_MOTION=%s, keeping colors", (value) => {
    const env = { TERM: "xterm-256color", SUPERGRAVITY_REDUCED_MOTION: value };
    expect(animationsEnabled(env, true)).toBe(false);
    expect(resolveColorMode(env)).not.toBe("none");
  });

  it("freezes a running clock when reduced motion turns on and resumes when it turns off", () => {
    vi.useFakeTimers();
    let reduced = false;
    const clock = new AnimationClock({ enabled: () => !reduced });
    const unsub = clock.subscribe(() => {});
    vi.advanceTimersByTime(DEFAULT_ANIMATION_INTERVAL_MS);
    expect(clock.getTick()).toBe(1);

    reduced = true;
    clock.sync();
    vi.advanceTimersByTime(300);
    expect(clock.getTick()).toBe(1);
    expect(clock.isRunning()).toBe(false);

    reduced = false;
    clock.sync();
    vi.advanceTimersByTime(DEFAULT_ANIMATION_INTERVAL_MS);
    expect(clock.getTick()).toBe(2);
    unsub();
  });

  it("round-trips reducedMotion through config.json", () => {
    const store = createInMemoryConfigStore();
    expect(store.get().reducedMotion).toBeUndefined();
    expect(store.update({ reducedMotion: true }).reducedMotion).toBe(true);
    expect(store.update({ reducedMotion: false }).reducedMotion).toBe(false);
  });
});

describe("color mode from FORCE_COLOR", () => {
  it("stops animations under FORCE_COLOR=0", () => {
    expect(animationsEnabled({ TERM: "xterm-256color", FORCE_COLOR: "0" }, true)).toBe(false);
  });
});

describe("cli startup", () => {
  function fakeTtyOut(writes: string[]) {
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    stdout.write = ((chunk: string) => {
      writes.push(chunk);
      return true;
    }) as typeof stdout.write;
    return stdout;
  }

  it("keeps chalk's level under NO_COLOR so inverse and bold still render", async () => {
    const prevNoColor = process.env.NO_COLOR;
    const prevForce = process.env.FORCE_COLOR;
    const prevExitCode = process.exitCode;
    process.env.NO_COLOR = "1";
    delete process.env.FORCE_COLOR;
    try {
      await main([], process.env, {
        checkAgyAvailability: async () => ({ ok: false, error: "agy missing" }) as never,
        resolveWorkspaceRoot: async () => "/workspace/app",
        stdin: { isTTY: true },
        stdout: fakeTtyOut([]) as never,
        stderr: () => {},
      });
      expect(process.env.FORCE_COLOR).toBeUndefined();
    } finally {
      process.exitCode = prevExitCode;
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
      if (prevForce === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = prevForce;
    }
  });

  it("reports a setup error on its own line and removes the early signal handlers", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-startup-"));
    const notADir = path.join(tmp, "file");
    fs.writeFileSync(notADir, "x");
    const writes: string[] = [];
    const errors: string[] = [];
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const prevExitCode = process.exitCode;
    try {
      await expect(
        main(
          ["--debug"],
          { XDG_STATE_HOME: notADir },
          {
            checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }) as never,
            resolveWorkspaceRoot: async () => "/workspace/app",
            stdin: { isTTY: true },
            stdout: fakeTtyOut(writes) as never,
            stderr: (m) => errors.push(m),
            render: vi.fn() as never,
          },
        ),
      ).resolves.toBeUndefined();
      expect(writes.join("")).toContain("\r\u001b[2K");
      expect(errors.at(-1)).toMatch(/^sgy: /);
      expect(process.exitCode).toBe(1);
      expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
      expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
    } finally {
      process.exitCode = prevExitCode;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
