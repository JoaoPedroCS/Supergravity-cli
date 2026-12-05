import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Box, Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { Mascot, supportsTruecolor } from "../../src/mascot/Mascot.js";
import { MASCOT_FRAMES } from "../../src/mascot/sprites.generated.js";
import type { MascotState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ALL_MASCOT_STATES: MascotState[] = [
  "idle",
  "thinking",
  "working",
  "waiting_approval",
  "waiting_input",
  "done",
  "error",
];

const HALF_BLOCK_REGEX = /[▀▄█]/;
const TRUECOLOR_REGEX = /\x1b\[(?:38|48);2;\d+;\d+;\d+m/;
const ANSI256_REGEX = /\x1b\[(?:38|48);5;\d+m/;

describe("supportsTruecolor", () => {
  it("returns true when COLORTERM is truecolor or 24bit and false otherwise", () => {
    expect(supportsTruecolor({ COLORTERM: "truecolor" })).toBe(true);
    expect(supportsTruecolor({ COLORTERM: "24bit" })).toBe(true);
    expect(supportsTruecolor({ COLORTERM: "TRUECOLOR" })).toBe(true);
    expect(supportsTruecolor({})).toBe(false);
    expect(supportsTruecolor({ COLORTERM: "16bit" })).toBe(false);
  });
});

describe("MASCOT_FRAMES", () => {
  it("contains all 7 MascotState keys with non-empty truecolor and ansi256 half-block frames", () => {
    expect(Object.keys(MASCOT_FRAMES).sort()).toEqual(
      [...ALL_MASCOT_STATES].sort(),
    );

    for (const state of ALL_MASCOT_STATES) {
      const variant = MASCOT_FRAMES[state];
      expect(variant.truecolor.length).toBeGreaterThan(0);
      expect(variant.ansi256.length).toBeGreaterThan(0);

      for (const frame of variant.truecolor) {
        expect(frame.length).toBeGreaterThan(0);
        expect(frame).toMatch(TRUECOLOR_REGEX);
        expect(frame).not.toMatch(ANSI256_REGEX);
        expect(frame).toMatch(HALF_BLOCK_REGEX);
      }

      for (const frame of variant.ansi256) {
        expect(frame.length).toBeGreaterThan(0);
        expect(frame).toMatch(ANSI256_REGEX);
        expect(frame).not.toMatch(TRUECOLOR_REGEX);
        expect(frame).toMatch(HALF_BLOCK_REGEX);
      }
    }
  });

  it("produces distinct state accents across mascot states", () => {
    const firstFrames = new Set(
      ALL_MASCOT_STATES.map((state) => MASCOT_FRAMES[state].truecolor[0]),
    );
    expect(firstFrames.size).toBe(ALL_MASCOT_STATES.length);
  });
});

describe("<Mascot />", () => {
  const originalColorterm = process.env.COLORTERM;

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.useRealTimers();
    if (originalColorterm === undefined) {
      delete process.env.COLORTERM;
    } else {
      process.env.COLORTERM = originalColorterm;
    }
  });

  it("renders a non-empty half-block frame for waiting_input", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Mascot, { state: "waiting_input" }));
    });
    const frame = instance.lastFrame() ?? "";

    expect(frame.trim().length).toBeGreaterThan(0);
    expect(frame).toMatch(HALF_BLOCK_REGEX);
    expect(frame).toMatch(TRUECOLOR_REGEX);
  });

  it("falls back to 256-color ANSI frames when COLORTERM is unset", async () => {
    delete process.env.COLORTERM;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Mascot, { state: "idle" }));
    });
    const frame = instance.lastFrame() ?? "";

    expect(frame.trim().length).toBeGreaterThan(0);
    expect(frame).toMatch(HALF_BLOCK_REGEX);
    expect(frame).toMatch(ANSI256_REGEX);
  });

  it("preserves its 8-row sprite geometry inside a constrained horizontal row", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { flexDirection: "row", width: 40 },
          React.createElement(Mascot, { state: "waiting_approval" }),
          React.createElement(
            Box,
            { flexDirection: "column", marginLeft: 1 },
            React.createElement(
              Text,
              null,
              "Model: gemini-2.5-pro-experimental",
            ),
            React.createElement(Text, null, "CWD: /workspace/anti-friction"),
          ),
        ),
      );
    });
    const frame = instance.lastFrame() ?? "";

    expect(frame.split("\n")).toHaveLength(8);
  });

  it("animates multi-frame states and resets frame index when state changes", async () => {
    vi.useFakeTimers();
    process.env.COLORTERM = "truecolor";

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Mascot, { state: "thinking" }));
    });
    const frame0 = instance.lastFrame() ?? "";
    expect(frame0.split("\n")).toHaveLength(8);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    const frame1 = instance.lastFrame() ?? "";
    expect(frame1.split("\n")).toHaveLength(8);
    expect(frame1).not.toBe(frame0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    const frame2 = instance.lastFrame() ?? "";
    expect(frame2).toBe(frame0);

    await act(async () => {
      instance.rerender(React.createElement(Mascot, { state: "done" }));
    });
    const doneFrame = instance.lastFrame() ?? "";
    expect(doneFrame.split("\n")).toHaveLength(8);
    expect(doneFrame).not.toBe(frame0);
    expect(doneFrame).not.toBe(frame1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(instance.lastFrame()).toBe(doneFrame);
  });
});
