import { Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { EventEmitter } from "node:events";
import React from "react";
import { act, createRef, type RefObject } from "react";
import { describe, expect, it, test, vi, afterEach, beforeEach } from "vitest";
import { INK_RENDER_OPTIONS } from "../../src/cli.js";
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
  CLEAR_SCREEN,
  DEFAULT_RESIZE_DEBOUNCE_MS,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  extractPrintableInput,
  extractSgrMouseClicks,
  extractSgrMousePointerEvents,
  installResizeClear,
  isSgrMouseSequence,
  parseSgrMouseWheel,
  supportsHyperlinks,
} from "../../src/ui/terminal.js";
import { subscribeSgrMouse } from "../../src/ui/mouse-events.js";
import { resolveColorMode } from "../../src/ui/theme.js";

// ---- terminal ----
class FakeStdout extends EventEmitter {
  columns = 80;
  rows = 24;
  readonly writes: string[] = [];
  write(data: string): boolean {
    this.writes.push(data);
    return true;
  }
}

describe("installResizeClear", () => {
  it("debounces rapid resizes by ~50ms, then clears once and triggers a redraw (#47)", () => {
    vi.useFakeTimers();
    try {
      expect(DISABLE_AUTOWRAP).toBe("\u001b[?7l");
      expect(ENABLE_AUTOWRAP).toBe("\u001b[?7h");
      expect(DEFAULT_RESIZE_DEBOUNCE_MS).toBe(50);

      const stdout = new FakeStdout();
      const order: string[] = [];
      const instance = { clear: vi.fn(() => order.push("clear")) };
      const onRedraw = vi.fn(() => order.push("redraw"));
      const dispose = installResizeClear(stdout, instance, {
        debounceMs: 50,
        onRedraw,
      });

      // Rapid drag events should coalesce into one clear + redraw after 50ms.
      stdout.columns = 100;
      stdout.emit("resize");
      vi.advanceTimersByTime(20);
      stdout.columns = 90;
      stdout.emit("resize");
      vi.advanceTimersByTime(20);
      stdout.columns = 80;
      stdout.emit("resize");

      expect(stdout.writes).toEqual([]);
      expect(onRedraw).not.toHaveBeenCalled();

      vi.advanceTimersByTime(50);
      expect(stdout.writes).toEqual([CLEAR_SCREEN]);
      expect(order).toEqual(["clear", "redraw"]);

      // A spurious resize with the same size does not blank the screen.
      stdout.emit("resize");
      vi.advanceTimersByTime(100);
      expect(stdout.writes).toHaveLength(1);

      // Disposing cancels any pending timer and removes the listener.
      stdout.rows = 50;
      stdout.emit("resize");
      dispose();
      vi.advanceTimersByTime(100);
      expect(stdout.writes).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SGR mouse reporting helpers (#45)", () => {
  it("exports enable/disable sequences and parses wheel up/down while ignoring other mouse events", () => {
    expect(ENABLE_SGR_MOUSE).toBe("\u001b[?1000h\u001b[?1002h\u001b[?1006h");
    expect(DISABLE_SGR_MOUSE).toBe("\u001b[?1002l\u001b[?1000l\u001b[?1006l");
    expect(ENABLE_SGR_MOUSE).toContain("?1002h");
    expect(DISABLE_SGR_MOUSE).toContain("?1002l");

    expect(parseSgrMouseWheel("\u001b[<64;10;5M")).toBe("up");
    expect(parseSgrMouseWheel("[<64;10;5M")).toBe("up");
    expect(parseSgrMouseWheel("\u001b[<65;10;5M")).toBe("down");
    expect(parseSgrMouseWheel("[<65;10;5M")).toBe("down");
    // Left click, release, motion, and normal text are ignored.
    expect(parseSgrMouseWheel("[<0;10;5M")).toBeNull();
    expect(parseSgrMouseWheel("[<0;10;5m")).toBeNull();
    expect(parseSgrMouseWheel("[<35;10;5M")).toBeNull();
    expect(parseSgrMouseWheel("hello")).toBeNull();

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
              onOpenPicker={vi.fn()}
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
