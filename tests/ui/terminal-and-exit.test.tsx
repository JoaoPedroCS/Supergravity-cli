import { Box, Text, render as inkRender } from "ink";
import { cleanup, render } from "ink-testing-library";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import React from "react";
import { act, createRef, type RefObject } from "react";
import { describe, expect, it, test, vi, afterEach, beforeEach } from "vitest";
import { INK_RENDER_OPTIONS, main } from "../../src/cli.js";
import { type AskQuestionPickerHandle } from "../../src/ui/AskQuestionPicker.js";
import { PromptInput, type PromptInputHandle } from "../../src/ui/PromptInput.js";
import {
  AnimationClock,
  DEFAULT_ANIMATION_INTERVAL_MS,
  animationsEnabled,
  sharedAnimationClock,
  useAnimationTick,
} from "../../src/ui/animation-clock.js";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";
import {
  BEGIN_SYNC_OUTPUT,
  CURSOR_HOME,
  DEFAULT_RESIZE_THROTTLE_MS,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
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
import { createInMemoryConfigStore } from "../../src/store/local-config.js";

// ---- terminal ----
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

describe("createSmoothResizeStdout", () => {
  it("coalesces rapid resizes on a fixed cadence, suppresses unsynchronized clear writes, and repaints atomically inside BSU/ESU", () => {
    vi.useFakeTimers();
    try {
      expect(DISABLE_AUTOWRAP).toBe("\u001b[?7l");
      expect(ENABLE_AUTOWRAP).toBe("\u001b[?7h");
      expect(DEFAULT_RESIZE_THROTTLE_MS).toBeGreaterThan(0);

      const realStdout = new FakeStdout();
      const controller = createSmoothResizeStdout(
        realStdout as unknown as NodeJS.WriteStream,
        { throttleMs: 34 },
      );
      const inkResizeListener = vi.fn();
      controller.stdout.on("resize", inkResizeListener);

      const reactResizeListener = vi.fn();
      const subscribe = (
        controller.stdout as unknown as Record<
          symbol,
          (fn: () => void) => () => void
        >
      )[RESIZE_SUBSCRIBE_SYMBOL];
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
      rawChunks.push(
        typeof chunk === "string"
          ? chunk
          : Buffer.from(chunk as Uint8Array).toString("utf8"),
      );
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

    const controller = createSmoothResizeStdout(
      realStdout as unknown as NodeJS.WriteStream,
      { throttleMs: 20 },
    );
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

      // Wait past any pending timers to confirm no delayed clear/flash arrives.
      await new Promise((r) => setTimeout(r, 80));

      const frameWrites = rawChunks.filter((c) => c.length > 0);
      expect(frameWrites.length).toBeGreaterThan(0);

      for (const chunk of frameWrites) {
        // Never emit an unsynchronized screen clear or line erase.
        if (chunk.includes("\u001b[2J") || chunk.includes("\u001b[2K") || chunk.includes("\u001b[K") || chunk.includes("\u001b[J")) {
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

describe("SGR mouse reporting helpers (#45)", () => {
  it("exports enable/disable sequences and recognizes SGR mouse sequences", () => {
    expect(ENABLE_SGR_MOUSE).toBe("\u001b[?1000h\u001b[?1002h\u001b[?1006h");
    expect(DISABLE_SGR_MOUSE).toBe("\u001b[?1002l\u001b[?1000l\u001b[?1006l");
    expect(ENABLE_SGR_MOUSE).toContain("?1002h");
    expect(DISABLE_SGR_MOUSE).toContain("?1002l");

    expect(isSgrMouseSequence("[<0;10;5M")).toBe(true);
    expect(isSgrMouseSequence("[<64;10;5M")).toBe(true);
    expect(isSgrMouseSequence("abc")).toBe(false);
  });

  it("extracts SGR left-button clicks and ignores releases, wheel, right-click, and plain text", () => {
    expect(extractSgrMouseClicks("\x1b[<0;12;5M")).toEqual([{ x: 12, y: 5 }]);
    expect(extractSgrMouseClicks("\x1b[<0;12;5m")).toEqual([]);
    expect(extractSgrMouseClicks("\x1b[<64;12;5M")).toEqual([]);
    expect(extractSgrMouseClicks("\x1b[<65;12;5M")).toEqual([]);
    expect(extractSgrMouseClicks("\x1b[<2;12;5M")).toEqual([]);
    expect(extractSgrMouseClicks("hello world")).toEqual([]);
    expect(
      extractSgrMouseClicks("abc\x1b[<0;3;4M\x1b[<64;3;4M\x1b[<0;8;9M\x1b[<0;8;9m"),
    ).toEqual([
      { x: 3, y: 4 },
      { x: 8, y: 9 },
    ]);
  });

  it("extracts SGR pointer press/drag/release events and ignores wheel events", () => {
    expect(extractSgrMousePointerEvents("\u001b[<0;5;3M")).toEqual([
      { kind: "press", button: 0, x: 5, y: 3 },
    ]);
    expect(extractSgrMousePointerEvents("\u001b[<32;10;3M")).toEqual([
      { kind: "drag", button: 32, x: 10, y: 3 },
    ]);
    expect(extractSgrMousePointerEvents("\u001b[<0;10;3m")).toEqual([
      { kind: "release", button: 0, x: 10, y: 3 },
    ]);
    expect(extractSgrMousePointerEvents("\u001b[<64;5;3M\u001b[<65;5;3Mhello")).toEqual([]);
    expect(
      extractSgrMousePointerEvents("\u001b[<0;5;3M\u001b[<64;5;3M\u001b[<32;10;3M\u001b[<0;10;3m"),
    ).toEqual([
      { kind: "press", button: 0, x: 5, y: 3 },
      { kind: "drag", button: 32, x: 10, y: 3 },
      { kind: "release", button: 0, x: 10, y: 3 },
    ]);

    expect(isSgrMouseSequence("[<32;10;3M")).toBe(true);
    expect(isSgrMouseSequence("[<0;10;3m")).toBe(true);
    expect(isSgrMouseSequence("[<32;10;3M[<0;10;3m")).toBe(true);
  });

  it("ignores Shift-modified wheel events in extractSgrMouseWheelEvents", () => {
    expect(extractSgrMouseWheelEvents("\u001b[<64;10;10M")).toEqual(["up"]);
    expect(extractSgrMouseWheelEvents("\u001b[<65;10;10M")).toEqual(["down"]);
    // Shift (bit 2 = 4) + wheel up (64) = 68; Shift + wheel down (65) = 69.
    expect(extractSgrMouseWheelEvents("\u001b[<68;10;10M")).toEqual([]);
    expect(extractSgrMouseWheelEvents("\u001b[<69;10;10M")).toEqual([]);
    expect(extractSgrMouseWheelEvents("\u001b[<68;10;10M\u001b[<64;10;10M")).toEqual(["up"]);
  });
});

describe("supportsHyperlinks (#11)", () => {
  it("does not assume OSC 8 from truecolor alone", () => {
    expect(supportsHyperlinks({ COLORTERM: "truecolor" })).toBe(false);
    expect(supportsHyperlinks({ COLORTERM: "24bit" })).toBe(false);
  });

  it("detects known hyperlink-capable terminals", () => {
    expect(supportsHyperlinks({ WT_SESSION: "1" })).toBe(true);
    expect(supportsHyperlinks({ KITTY_WINDOW_ID: "1" })).toBe(true);
    expect(supportsHyperlinks({ VTE_VERSION: "5000" })).toBe(true);
    expect(supportsHyperlinks({ TERM_PROGRAM: "WezTerm" })).toBe(true);
    expect(supportsHyperlinks({ FORCE_HYPERLINK: "1" })).toBe(true);
  });

  it("honours opt-outs", () => {
    expect(supportsHyperlinks({ NO_HYPERLINKS: "1", WT_SESSION: "1" })).toBe(false);
    expect(supportsHyperlinks({ TERM: "dumb", WT_SESSION: "1" })).toBe(false);
  });
});

describe("resolveColorMode", () => {
  it.each([
    [{ NO_COLOR: "1", COLORTERM: "truecolor" }, "none"],
    [{ NO_COLOR: "", COLORTERM: "truecolor" }, "truecolor"],
    [{ NO_COLOR: "" }, "ansi16"],
    [{ TERM: "dumb", COLORTERM: "truecolor" }, "none"],
    [{ COLORTERM: "24bit" }, "truecolor"],
    [{}, "ansi16"],
  ] as const)("%o -> %s", (env, mode) => {
    expect(resolveColorMode(env)).toBe(mode);
  });
});

// ---- animation-clock ----
describe("animationsEnabled", () => {
  it("returns true when color is supported and stdout is a TTY", () => {
    expect(animationsEnabled({ TERM: "xterm-256color" }, true)).toBe(true);
  });

  it("returns false when NO_COLOR is set (non-empty)", () => {
    expect(animationsEnabled({ NO_COLOR: "1", TERM: "xterm-256color" }, true)).toBe(false);
  });

  it("returns false when TERM is dumb", () => {
    expect(animationsEnabled({ TERM: "dumb" }, true)).toBe(false);
  });

  it("returns false when stdout is not a TTY", () => {
    expect(animationsEnabled({ TERM: "xterm-256color" }, false)).toBe(false);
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

  function TickProbe({
    active,
    clock,
  }: {
    active: boolean;
    clock: AnimationClock;
  }) {
    const tick = useAnimationTick(active, clock);
    return React.createElement(Text, null, `tick:${tick}`);
  }

  it("does not subscribe when inactive, subscribes when active, and stops on toggle or unmount", async () => {
    const clock = new AnimationClock({ enabled: true });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(
        React.createElement(TickProbe, { active: false, clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(
        React.createElement(TickProbe, { active: true, clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:2");

    await act(async () => {
      instance.rerender(
        React.createElement(TickProbe, { active: false, clock }),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(
        React.createElement(TickProbe, { active: true, clock }),
      );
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

// ---- use-ctrl-c-exit ----
function Harness(props: {
  overlayOpen: boolean;
  askOpen?: boolean;
  promptRef: RefObject<PromptInputHandle | null>;
  askRef: RefObject<AskQuestionPickerHandle | null>;
}): React.JSX.Element {
  const { exitNotice } = useCtrlCExit({
    exitWindowMs: 1000,
    overlayOpen: props.overlayOpen,
    askOpen: props.askOpen ?? false,
    promptRef: props.promptRef,
    askRef: props.askRef,
  });
  return <Text>{exitNotice ?? "no notice"}</Text>;
}

function refs() {
  const clear = vi.fn(() => true);
  const copySelection = vi.fn(() => false);
  const promptRef = createRef<PromptInputHandle>() as {
    current: PromptInputHandle | null;
  };
  promptRef.current = { clear, copySelection } as unknown as PromptInputHandle;
  const askRef = createRef<AskQuestionPickerHandle>();
  return { clear, promptRef, askRef };
}

describe("useCtrlCExit draft guard", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("does not clear the prompt draft while an overlay is open and arms exit instead", async () => {
    const { clear, promptRef, askRef } = refs();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Harness overlayOpen promptRef={promptRef} askRef={askRef} />,
      );
    });
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    expect(clear).not.toHaveBeenCalled();
    expect(instance.lastFrame()).toContain("Press Ctrl+C again to exit");
  });

  it("clears the prompt draft first when no overlay is open", async () => {
    const { clear, promptRef, askRef } = refs();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Harness overlayOpen={false} promptRef={promptRef} askRef={askRef} />,
      );
    });
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame()).toContain("no notice");
  });

  it("ignores Ctrl+Shift+C so clipboard copy does not clear the prompt or arm exit", async () => {
    const { clear, promptRef, askRef } = refs();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Harness overlayOpen={false} promptRef={promptRef} askRef={askRef} />,
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[99;6u");
    });
    expect(clear).not.toHaveBeenCalled();
    expect(instance.lastFrame()).toContain("no notice");
  });

  describe("with a real PromptInput", () => {
    const SHIFT_LEFT = "\u001b[1;2D";
    const RIGHT = "\u001b[C";

    async function mountPrompt() {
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
      return { instance, type, copied };
    }

    it("copies the selection on legacy Ctrl+C without clearing, then clears once nothing is selected", async () => {
      const { instance, type, copied } = await mountPrompt();
      await type("hello world");
      for (let i = 0; i < 5; i += 1) {
        await type(SHIFT_LEFT);
      }
      await type("\u0003");
      expect(copied).toEqual(["world"]);
      expect(instance.lastFrame()).toContain("hello world");
      expect(instance.lastFrame()).not.toContain("Press Ctrl+C again to exit");

      await type(RIGHT);
      await type("\u0003");
      expect(copied).toEqual(["world"]);
      expect(instance.lastFrame()).not.toContain("hello world");
    });

    it("kitty Ctrl+Shift+C with no selection leaves the prompt and shows no notice", async () => {
      const { instance, type, copied } = await mountPrompt();
      await type("hello world");
      await type("\u001b[99;6u");
      expect(copied).toEqual([]);
      expect(instance.lastFrame()).toContain("hello world");
      expect(instance.lastFrame()).not.toContain("Press Ctrl+C again to exit");
    });

    it("kitty-encoded Ctrl+C behaves like \\x03", async () => {
      const { instance, type } = await mountPrompt();
      await type("hello");
      await type("\u001b[99;5u");
      expect(instance.lastFrame()).not.toContain("hello");
      expect(instance.lastFrame()).not.toContain("Press Ctrl+C again to exit");
      await type("\u001b[99;5u");
      expect(instance.lastFrame()).toContain("Press Ctrl+C again to exit");
    });
  });
});

test("INK_RENDER_OPTIONS enables Ink incrementalRendering", () => {
  expect(INK_RENDER_OPTIONS.incrementalRendering).toBe(true);
});

test("subscribeSgrMouse shares a single stdin data listener across multiple subscribers", () => {
  const emitter = new EventEmitter();
  const u1 = subscribeSgrMouse(emitter, () => {});
  const u2 = subscribeSgrMouse(emitter, () => {});
  const u3 = subscribeSgrMouse(emitter, () => {});
  expect(emitter.listenerCount("data")).toBe(1);
  u1();
  u2();
  u3();
  expect(emitter.listenerCount("data")).toBe(0);
});

test("subscribeSgrMouse skips buffers without 0x1b before decoding and dispatches ESC chunks", () => {
  const emitter = new EventEmitter();
  const received: string[] = [];
  const unsub = subscribeSgrMouse(emitter, (chunk) => {
    received.push(chunk);
  });

  const plainBuf = Buffer.from("hello world");
  const toStringSpy = vi.spyOn(plainBuf, "toString");
  emitter.emit("data", plainBuf);
  expect(toStringSpy).not.toHaveBeenCalled();
  expect(received).toEqual([]);

  emitter.emit("data", "plain string");
  expect(received).toEqual([]);

  emitter.emit("data", Buffer.from("\u001b[<0;5;3M"));
  emitter.emit("data", "\u001b");
  expect(received).toEqual(["\u001b[<0;5;3M", "\u001b"]);

  unsub();
  expect(emitter.listenerCount("data")).toBe(0);
});

test("extractPrintableInput filters escape sequences, SGR mouse reports, and control characters", () => {
  expect(extractPrintableInput("hello")).toBe("hello");
  expect(extractPrintableInput("a\u0000b\u001fc\u007fd")).toBe("abcd");
  expect(extractPrintableInput("\u001b[A")).toBe("");
  expect(extractPrintableInput("[<0;10;5M")).toBe("");
  expect(extractPrintableInput("\u001b[<32;10;5M")).toBe("");
  expect(extractPrintableInput("")).toBe("");
});

test("extractPrintableInput preserves printable text around escape sequences", () => {
  expect(extractPrintableInput("hello\u001b[A")).toBe("hello");
});

test("extractPrintableInput removes single-character ESC sequences and preserves other text", () => {
  expect(
    extractPrintableInput(
      "left\u001b7middle\u001bc\u001b[31mgreen\u001b]8;;url\u0007link\u001b]8;;\u001b\\\u0000right",
    ),
  ).toBe("leftmiddlegreenlinkright");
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
  it.each([
    [{ FORCE_COLOR: "0", COLORTERM: "truecolor" }, "none"],
    [{ FORCE_COLOR: "1", COLORTERM: "truecolor" }, "ansi16"],
    [{ FORCE_COLOR: "2" }, "truecolor"],
    [{ FORCE_COLOR: "3" }, "truecolor"],
    [{ FORCE_COLOR: "3", NO_COLOR: "1" }, "none"],
  ] as const)("%o -> %s", (env, mode) => {
    expect(resolveColorMode(env)).toBe(mode);
  });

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
        main(["--debug"], { XDG_STATE_HOME: notADir }, {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }) as never,
          resolveWorkspaceRoot: async () => "/workspace/app",
          stdin: { isTTY: true },
          stdout: fakeTtyOut(writes) as never,
          stderr: (m) => errors.push(m),
          render: vi.fn() as never,
        }),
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
