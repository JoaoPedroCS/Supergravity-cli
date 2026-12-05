import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { CLEAR_SCREEN, installResizeClear } from "../../src/ui/terminal.js";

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
