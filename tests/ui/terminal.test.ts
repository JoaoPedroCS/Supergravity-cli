import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  CLEAR_SCREEN,
  DISABLE_SGR_MOUSE,
  ENABLE_SGR_MOUSE,
  installResizeClear,
  isSgrMouseSequence,
  parseSgrMouseWheel,
} from "../../src/ui/terminal.js";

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
  it("clears the screen before other resize listeners when the size really changes", () => {
    const stdout = new FakeStdout();
    const order: string[] = [];
    stdout.on("resize", () => order.push("ink"));
    const instance = { clear: vi.fn(() => order.push("clear")) };
    const dispose = installResizeClear(stdout, instance);

    stdout.columns = 120;
    stdout.emit("resize");
    expect(stdout.writes).toEqual([CLEAR_SCREEN]);
    expect(order).toEqual(["clear", "ink"]);

    // A spurious resize with the same size does not blank the screen.
    stdout.emit("resize");
    expect(stdout.writes).toHaveLength(1);

    dispose();
    stdout.rows = 50;
    stdout.emit("resize");
    expect(stdout.writes).toHaveLength(1);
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
});
