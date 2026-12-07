import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Box, Text } from "ink";
import { cleanup, render } from "ink-testing-library";
import { Mascot, supportsTruecolor } from "../../src/mascot/Mascot.js";
import * as generatedSprites from "../../src/mascot/sprites.generated.js";
import {
  MASCOT_FULL_ROWS,
  MASCOT_SMALL_COLS,
  MASCOT_SMALL_ROWS,
  MASCOT_SPRITES,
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

describe("MASCOT_SPRITES", () => {
  it("contains all 7 MascotState keys with full and small frames in truecolor and 256 colors and no head crop", () => {
    expect(Object.keys(MASCOT_SPRITES).sort()).toEqual([...ALL_MASCOT_STATES].sort());
    expect("MASCOT_HEAD_ROWS" in generatedSprites).toBe(false);
    expect("MASCOT_HEAD_COLS" in generatedSprites).toBe(false);

    for (const state of ALL_MASCOT_STATES) {
      expect("head" in MASCOT_SPRITES[state]).toBe(false);
      for (const variant of ["full", "small"] as const) {
        const frames = MASCOT_SPRITES[state][variant];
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

  it("keeps native sprite dimensions: 34x24 full (genie_34x48) and 18x13 small (genie_18x26)", () => {
    expect(MASCOT_WIDTH).toBe(34);
    expect(MASCOT_FULL_ROWS).toBe(24);
    expect(MASCOT_SMALL_COLS).toBe(18);
    expect(MASCOT_SMALL_ROWS).toBe(13);
    for (const mode of ["truecolor", "ansi256"] as const) {
      const full = MASCOT_SPRITES.idle.full[mode][0]!.split("\n");
      const small = MASCOT_SPRITES.idle.small[mode][0]!.split("\n");
      expect(full).toHaveLength(24);
      expect(small).toHaveLength(13);
      for (const line of full) {
        expect(Array.from(stripAnsi(line))).toHaveLength(34);
      }
      for (const line of small) {
        expect(Array.from(stripAnsi(line))).toHaveLength(18);
      }
    }
  });

  it("provides 4 distinct flowing-gas frames for working/thinking and 1 static frame for other states", () => {
    expect(MASCOT_SPRITES.idle.full.truecolor).toHaveLength(1);
    expect(MASCOT_SPRITES.idle.small.truecolor).toHaveLength(1);

    for (const state of ["waiting_approval", "waiting_input", "done", "error"] as const) {
      expect(MASCOT_SPRITES[state]).toEqual(MASCOT_SPRITES.idle);
    }

    for (const state of ["working", "thinking"] as const) {
      for (const mode of ["truecolor", "ansi256"] as const) {
        const fullFrames = MASCOT_SPRITES[state].full[mode];
        const smallFrames = MASCOT_SPRITES[state].small[mode];
        expect(fullFrames).toHaveLength(4);
        expect(smallFrames).toHaveLength(4);
        expect(fullFrames[0]).toBe(MASCOT_SPRITES.idle.full[mode][0]);
        expect(smallFrames[0]).toBe(MASCOT_SPRITES.idle.small[mode][0]);
        expect(new Set(fullFrames).size).toBe(4);
        expect(new Set(smallFrames).size).toBe(4);
        for (const frame of fullFrames) {
          const lines = frame.split("\n");
          expect(lines).toHaveLength(24);
          for (const line of lines) {
            expect(Array.from(stripAnsi(line))).toHaveLength(34);
          }
        }
        for (const frame of smallFrames) {
          const lines = frame.split("\n");
          expect(lines).toHaveLength(13);
          for (const line of lines) {
            expect(Array.from(stripAnsi(line))).toHaveLength(18);
          }
        }
      }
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

  it("renders the 13-row small genie by default in truecolor", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(Mascot, { state: "waiting_input" }));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toMatch(HALF_BLOCK_REGEX);
    expect(frame).toMatch(TRUECOLOR_REGEX);
    const lines = frame.split("\n");
    expect(lines).toHaveLength(13);
    expect(lines.map(stripAnsi)).toEqual(
      MASCOT_SPRITES.idle.small.truecolor[0]!
        .split("\n")
        .map((line) => stripAnsi(line).trimEnd()),
    );
  });

  it("renders the 13-row small genie explicitly with variant='small'", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(Mascot, { state: "idle", variant: "small" }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("\n")).toHaveLength(13);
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

  it("preserves its 18-col x 13-row sprite geometry inside a constrained horizontal row", async () => {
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
            React.createElement(Text, null, "CWD: /workspace/supergravity"),
          ),
        ),
      );
    });
    const lines = (instance.lastFrame() ?? "").split("\n");
    expect(lines).toHaveLength(13);
    expect(Array.from(stripAnsi(lines[0]!)).slice(0, 18).join("")).toBe(
      Array.from(stripAnsi(MASCOT_SPRITES.idle.small.truecolor[0]!.split("\n")[0]!)).join(""),
    );
  });
});
