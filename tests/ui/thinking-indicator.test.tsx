import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimationClock, animationsEnabled } from "../../src/ui/animation-clock.js";
import { resolveModelTheme, ThemeProvider } from "../../src/ui/theme.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

process.env.FORCE_COLOR = "3";
process.env.COLORTERM = "truecolor";
process.env.TERM = "xterm-256color";
delete process.env.NO_COLOR;

const { cleanup, render } = await import("ink-testing-library");
const { THINKING_GLYPHS, ThinkingIndicator } = await import(
  "../../src/ui/ThinkingIndicator.js"
);

function stripAnsi(s: string): string {
  return s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

function hexToRgbAnsi(hex: string): string {
  const value = parseInt(hex.slice(1), 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `\x1b[38;2;${r};${g};${b}m`;
}

describe("<ThinkingIndicator />", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.useRealTimers();
  });

  it("cycles THINKING_GLYPHS and tints output with the active model theme when active", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 100 });
    const theme = resolveModelTheme("gemini-4-neon", "high", {
      colorMode: "truecolor",
    });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "high", colorMode: "truecolor" },
          React.createElement(ThinkingIndicator, { active: true, clock }),
        ),
      );
    });

    expect(clock.getSubscriberCount()).toBe(1);
    const frame0 = instance.lastFrame() ?? "";
    expect(stripAnsi(frame0)).toContain(`${THINKING_GLYPHS[0]} Thinking…`);
    expect(frame0).toContain(hexToRgbAnsi(theme.accent!));

    const seenGlyphs: string[] = [THINKING_GLYPHS[0]!];
    for (let step = 1; step < THINKING_GLYPHS.length; step += 1) {
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      const frame = instance.lastFrame() ?? "";
      const plain = stripAnsi(frame);
      const expectedGlyph = THINKING_GLYPHS[step]!;
      expect(plain).toContain(`${expectedGlyph} Thinking…`);
      seenGlyphs.push(expectedGlyph);
    }

    expect(seenGlyphs).toEqual([...THINKING_GLYPHS]);

    await act(async () => {
      instance.unmount();
    });
    expect(clock.getSubscriberCount()).toBe(0);
  });

  it("renders static Thinking… with zero subscriptions when active={false}", async () => {
    const clock = new AnimationClock({ enabled: true, intervalMs: 100 });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "high", colorMode: "truecolor" },
          React.createElement(ThinkingIndicator, { active: false, clock }),
        ),
      );
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("✻ Thinking…");
  });

  it("renders static Thinking… with zero subscriptions when clock is disabled (NO_COLOR / non-TTY)", async () => {
    const noColorClock = new AnimationClock({
      enabled: () => animationsEnabled({ NO_COLOR: "1" }, true),
      intervalMs: 100,
    });
    const nonTtyClock = new AnimationClock({
      enabled: () => animationsEnabled({}, false),
      intervalMs: 100,
    });

    let inst1!: ReturnType<typeof render>;
    let inst2!: ReturnType<typeof render>;

    await act(async () => {
      inst1 = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", colorMode: "none" },
          React.createElement(ThinkingIndicator, {
            active: true,
            clock: noColorClock,
          }),
        ),
      );
      inst2 = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", colorMode: "truecolor" },
          React.createElement(ThinkingIndicator, {
            active: true,
            clock: nonTtyClock,
          }),
        ),
      );
    });

    expect(noColorClock.getSubscriberCount()).toBe(0);
    expect(nonTtyClock.getSubscriberCount()).toBe(0);
    expect(stripAnsi(inst1.lastFrame() ?? "")).toContain("✻ Thinking…");
    expect(stripAnsi(inst2.lastFrame() ?? "")).toContain("✻ Thinking…");
  });
});
