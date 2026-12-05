import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Box, Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { Mascot, supportsTruecolor } from "../../src/mascot/Mascot.js";
import {
  MASCOT_FRAMES,
  MASCOT_FULL_ROWS,
  MASCOT_HEAD_ROWS,
  MASCOT_WIDTH,
} from "../../src/mascot/sprites.generated.js";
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

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

describe("MASCOT_FRAMES", () => {
  it("contains all 7 MascotState keys with full and head frames in truecolor and 256 colors", () => {
    expect(Object.keys(MASCOT_FRAMES).sort()).toEqual([...ALL_MASCOT_STATES].sort());

    for (const state of ALL_MASCOT_STATES) {
      for (const variant of ["full", "head"] as const) {
        const frames = MASCOT_FRAMES[state][variant];
        expect(frames.truecolor.length).toBeGreaterThan(0);
        expect(frames.ansi256.length).toBeGreaterThan(0);
        for (const frame of frames.truecolor) {
          expect(frame).toMatch(TRUECOLOR_REGEX);
          expect(frame).not.toMatch(ANSI256_REGEX);
          expect(frame).toMatch(HALF_BLOCK_REGEX);
        }
        for (const frame of frames.ansi256) {
          expect(frame).toMatch(ANSI256_REGEX);
          expect(frame).not.toMatch(TRUECOLOR_REGEX);
          expect(frame).toMatch(HALF_BLOCK_REGEX);
        }
      }
    }
  });

  it("keeps the native 34x48 sprite: 34 columns, 24 rows full and 10 rows for the head crop", () => {
    expect(MASCOT_WIDTH).toBe(34);
    expect(MASCOT_FULL_ROWS).toBe(24);
    expect(MASCOT_HEAD_ROWS).toBe(10);
    for (const mode of ["truecolor", "ansi256"] as const) {
      const full = MASCOT_FRAMES.idle.full[mode][0]!.split("\n");
      const head = MASCOT_FRAMES.idle.head[mode][0]!.split("\n");
      expect(full).toHaveLength(24);
      expect(head).toHaveLength(10);
      for (const line of [...full, ...head]) {
        expect(Array.from(stripAnsi(line))).toHaveLength(34);
      }
      // The head crop is exactly the top 10 rows of the full sprite.
      expect(head).toEqual(full.slice(0, 10));
    }
  });

  it("uses the same frames for every state for now", () => {
    for (const state of ALL_MASCOT_STATES) {
      expect(MASCOT_FRAMES[state]).toEqual(MASCOT_FRAMES.idle);
    }
  });
});

describe("<Mascot />", () => {
  const originalColorterm = process.env.COLORTERM;

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    if (originalColorterm === undefined) {
      delete process.env.COLORTERM;
    } else {
      process.env.COLORTERM = originalColorterm;
    }
  });

  it("renders the 10-row head crop by default in truecolor", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Mascot, { state: "waiting_input" }));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toMatch(HALF_BLOCK_REGEX);
    expect(frame).toMatch(TRUECOLOR_REGEX);
    expect(frame.split("\n")).toHaveLength(10);
  });

  it("renders the full 24-row sprite and falls back to 256 colors when COLORTERM is unset", async () => {
    delete process.env.COLORTERM;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Mascot, { state: "idle", variant: "full" }));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toMatch(ANSI256_REGEX);
    expect(frame.split("\n")).toHaveLength(24);
  });

  it("preserves its sprite geometry inside a constrained horizontal row", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { flexDirection: "row", width: 60 },
          React.createElement(Mascot, { state: "waiting_approval" }),
          React.createElement(
            Box,
            { flexDirection: "column", marginLeft: 1 },
            React.createElement(Text, null, "Model: gemini-2.5-pro-experimental"),
            React.createElement(Text, null, "CWD: /workspace/anti-friction"),
          ),
        ),
      );
    });
    const lines = (instance.lastFrame() ?? "").split("\n");
    expect(lines).toHaveLength(10);
    expect(Array.from(stripAnsi(lines[0]!)).slice(0, 34).join("")).toBe(
      Array.from(stripAnsi(MASCOT_FRAMES.idle.head.truecolor[0]!.split("\n")[0]!)).join(""),
    );
  });
});
