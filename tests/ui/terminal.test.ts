import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  CLEAR_SCREEN,
  DEFAULT_RESIZE_DEBOUNCE_MS,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  extractSgrMouseClicks,
  installResizeClear,
  isSgrMouseSequence,
  parseSgrMouseWheel,
  supportsHyperlinks,
} from "../../src/ui/terminal.js";
import { resolveColorMode } from "../../src/ui/theme.js";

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
    expect(ENABLE_SGR_MOUSE).toBe("\u001b[?1000h\u001b[?1006h");
    expect(DISABLE_SGR_MOUSE).toBe("\u001b[?1000l\u001b[?1006l");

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
