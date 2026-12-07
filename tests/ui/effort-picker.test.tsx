import React, { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnStatRecord } from "../../src/store/local-stats.js";
import type { SessionState } from "../../src/types/acp.js";

interface TrackedTextCall {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
  underline?: boolean;
}

const trackedTextCalls: TrackedTextCall[] = [];

function flattenText(children: React.ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(flattenText).join("");
  }
  if (React.isValidElement(children)) {
    return flattenText((children.props as { children?: React.ReactNode }).children);
  }
  return "";
}

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  const TrackedText: typeof actual.Text = (props) => {
    trackedTextCalls.push({
      text: flattenText(props.children),
      color: props.color,
      bold: props.bold,
      dimColor: props.dimColor,
      underline: props.underline,
    });
    return React.createElement(actual.Text, props);
  };
  return { ...actual, Text: TrackedText };
});

const { cleanup, render } = await import("ink-testing-library");
const { EffortBar, EffortPicker } = await import("../../src/ui/EffortPicker.js");
const { getEffortLevelColor } = await import("../../src/ui/effort-catalog.js");

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Test Session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

describe("EffortBar", () => {
  beforeEach(() => {
    trackedTextCalls.length = 0;
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders offered levels in a single horizontal row with painted track up to selectedIndex", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortBar, {
          levels: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "XHigh" },
          ],
          selectedIndex: 1,
          currentValue: "medium",
          modelId: "gemini-4-neon",
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    const lines = frame.split("\n").filter((l) => l.trim().length > 0);
    expect(lines).toHaveLength(1);
    const barLine = lines[0]!;
    expect(barLine).toContain("● Low");
    expect(barLine).toContain("━━");
    expect(barLine).toContain("● Medium");
    expect(barLine).toContain("──");
    expect(barLine).toContain("○ High");
    expect(barLine).toContain("○ Extra");
    expect(barLine).not.toContain("Max");

    // Verify palette colors, bold highlight on selected label, underline on current, and dim after selectedIndex
    const lowDot = trackedTextCalls.find((c) => c.text === "●" && c.color === getEffortLevelColor("low", "gemini-4-neon"));
    const medTrack = trackedTextCalls.find((c) => c.text === " ━━ ");
    const medLabel = trackedTextCalls.find((c) => c.text === "Medium");
    const highLabel = trackedTextCalls.find((c) => c.text === "High");
    const dimTrack = trackedTextCalls.find((c) => c.text === " ── ");
    expect(lowDot).toBeDefined();
    expect(medTrack?.color).toBe(getEffortLevelColor("medium", "gemini-4-neon"));
    expect(medLabel).toMatchObject({
      color: getEffortLevelColor("medium", "gemini-4-neon"),
      bold: true,
      underline: true,
      dimColor: false,
    });
    expect(highLabel).toMatchObject({
      color: undefined,
      bold: false,
      dimColor: true,
    });
    expect(dimTrack?.dimColor).toBe(true);
  });

  it("handles empty levels and unfocused state without throwing", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortBar, {
          levels: [],
          selectedIndex: 0,
          modelId: "gemini-pro-orchestrator-neon",
          isFocused: false,
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toBe("");
  });
});

describe("EffortPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders active model name, offered levels horizontally, painted track, and default description", async () => {
    const session = makeSession();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Gemini 4 Neon");
    const barLine = frame.split("\n").find((line) => line.includes("● Low"));
    expect(barLine).toBeDefined();
    expect(barLine).toContain("● Medium");
    expect(barLine).toContain("○ High");
    expect(barLine).toContain("○ Extra");
    expect(barLine).not.toContain("Max");
    expect(frame).toContain("(default)");
    expect(frame).toContain("Balanced speed and reasoning for everyday software work");
  });

  it("renders only the model's supported levels for Claude Opus and marks medium as default", async () => {
    const session = makeSession({
      modelId: "claude-opus-5-5",
      thoughtLevel: "medium",
      availableThoughtLevels: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Claude Opus 5.5");
    expect(frame).toContain("Low");
    expect(frame).toContain("Medium");
    expect(frame).toContain("High");
    expect(frame).not.toContain("Extra");
    expect(frame).not.toContain("Max");
    expect(frame).toContain("(default)");
    expect(frame).toContain("Day-to-day work with a clear scope, like a new feature");
  });

  it("moves highlight horizontally with Right/Left clamped at ends and updates description", async () => {
    const session = makeSession({ thoughtLevel: "medium" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    // Right -> High
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("● High");
    expect(frame).toContain("○ Extra");
    expect(frame).toContain("Deeper reasoning: complex architecture, subtle bugs, multi-file refactors");

    // Right -> Extra, then another Right stays clamped at Extra (does not wrap)
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("● Extra");
    expect(frame).toContain("Extra-high reasoning, only on models that offer it");

    // Left 3 times -> Low, then another Left stays clamped at Low
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
    }
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("● Low");
    expect(frame).toContain("○ Medium");
    expect(frame).toContain("Faster responses, lighter reasoning: quick lookups, syntax checks, straightforward edits");
  });

  it("calls onSelect(level, { saveAsDefault: false }) on Enter", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = makeSession({ thoughtLevel: "medium" });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, { session, onSelect, onClose }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("high", { saveAsDefault: false });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("calls onSelect(level, { saveAsDefault: true }) on s and S", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = makeSession({ thoughtLevel: "medium" });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, { session, onSelect, onClose }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("s");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("high", { saveAsDefault: true });

    await act(async () => {
      instance.stdin.write("S");
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("high", { saveAsDefault: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("calls onClose() on Esc without calling onSelect", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = makeSession();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, { session, onSelect, onClose }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows fixed-effort notice when availableThoughtLevels is empty (Orchestrator) and closes on Enter or Esc", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = makeSession({
      modelId: "gemini-pro-orchestrator-neon",
      thoughtLevel: "",
      availableThoughtLevels: [],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, { session, onSelect, onClose }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain(
      "Effort can't be changed for Orchestrator (Neon). Use /model to switch models.",
    );

    await act(async () => {
      instance.stdin.write("\u001b[C");
      instance.stdin.write("s");
    });
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("displays savedDefaultEffort indicator when passed and omits it when undefined", async () => {
    const session = makeSession();
    let withDefault!: ReturnType<typeof render>;
    await act(async () => {
      withDefault = render(
        React.createElement(EffortPicker, {
          session,
          savedDefaultEffort: "high",
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    expect(withDefault.lastFrame() ?? "").toContain("Saved default: high");
    await act(async () => {
      withDefault.unmount();
    });

    let withoutDefault!: ReturnType<typeof render>;
    await act(async () => {
      withoutDefault = render(
        React.createElement(EffortPicker, {
          session,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    expect(withoutDefault.lastFrame() ?? "").not.toContain("Saved default:");
  });

  it("uses getEffortLevelsForModel so an Orchestrator model ignores stale availableThoughtLevels", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = makeSession({
      modelId: "gemini-pro-orchestrator-neon",
      thoughtLevel: "medium",
      availableThoughtLevels: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
      ],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, { session, onSelect, onClose }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain(
      "Effort can't be changed for Orchestrator (Neon). Use /model to switch models.",
    );
    expect(frame).not.toContain("● Low");
    expect(frame).not.toContain("● Medium");

    await act(async () => {
      instance.stdin.write("s");
      instance.stdin.write("\r");
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("progressively condenses chrome across tight maxHeightRows and handles NaN safely", async () => {
    const variableSession = makeSession({ thoughtLevel: "medium" });
    for (const budget of [8, 6, 5, 4, 3, 2, 1]) {
      for (const savedDefaultEffort of ["high", undefined] as const) {
        let inst!: ReturnType<typeof render>;
        await act(async () => {
          inst = render(
            React.createElement(EffortPicker, {
              session: variableSession,
              savedDefaultEffort,
              maxHeightRows: budget,
              onSelect: vi.fn(),
              onClose: vi.fn(),
            } as React.ComponentProps<typeof EffortPicker>),
          );
        });
        const frame = inst.lastFrame() ?? "";
        const lines = frame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(frame).toContain("● Medium");
        if (budget >= 4 && savedDefaultEffort) {
          expect(frame).toContain("Saved default: high");
        }
        if (budget >= 2) {
          expect(frame).toContain("Balanced speed and reasoning");
        }
        if (budget === 1) {
          expect(frame).not.toContain("Effort —");
          expect(frame).not.toContain("Balanced speed and reasoning");
        }
        await act(async () => {
          inst.unmount();
        });
      }
    }

    const fixedSession = makeSession({
      modelId: "gemini-pro-orchestrator-neon",
      thoughtLevel: "",
      availableThoughtLevels: [],
    });
    for (const budget of [7, 5, 4, 3, 2, 1]) {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(EffortPicker, {
            session: fixedSession,
            savedDefaultEffort: "high",
            maxHeightRows: budget,
            onSelect: vi.fn(),
            onClose: vi.fn(),
          } as React.ComponentProps<typeof EffortPicker>),
        );
      });
      const frame = inst.lastFrame() ?? "";
      expect(frame.split("\n").length).toBeLessThanOrEqual(budget);
      expect(frame).toContain("Effort can't be changed");
      await act(async () => {
        inst.unmount();
      });
    }

    let nanInst!: ReturnType<typeof render>;
    await act(async () => {
      nanInst = render(
        React.createElement(EffortPicker, {
          session: variableSession,
          savedDefaultEffort: "high",
          maxHeightRows: Number.NaN,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        } as React.ComponentProps<typeof EffortPicker>),
      );
    });
    const nanFrame = nanInst.lastFrame() ?? "";
    expect(nanFrame).toContain("Effort — Gemini 4 Neon");
    expect(nanFrame).toContain("Balanced speed and reasoning");
    expect(nanFrame).toContain("Saved default: high");
  });

  it("truncates long descriptions and fixed-effort notices to one line and clips EffortBar on 80 and 35 cols", async () => {
    const variableSession = makeSession({ thoughtLevel: "low" });
    let inst80!: ReturnType<typeof render>;
    await act(async () => {
      inst80 = render(
        React.createElement(EffortPicker, {
          session: variableSession,
          savedDefaultEffort: "high",
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
        { columns: 80 },
      );
    });
    const frame80 = inst80.lastFrame() ?? "";
    // Full uncondensed height must stay 8 rows at 80 cols (no wrapped description line)
    expect(frame80.split("\n")).toHaveLength(8);
    expect(frame80).toContain("Faster responses, lighter reasoning");
    expect(frame80).toContain("…");
    await act(async () => {
      inst80.unmount();
    });

    // Narrow 35-col render clips EffortBar horizontally without wrapping
    let inst35!: ReturnType<typeof render>;
    await act(async () => {
      inst35 = render(
        React.createElement(EffortPicker, {
          session: variableSession,
          savedDefaultEffort: "high",
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
        { columns: 35 },
      );
    });
    expect((inst35.lastFrame() ?? "").split("\n")).toHaveLength(8);
    await act(async () => {
      inst35.unmount();
    });

    // Fixed-effort message at 80 cols stays 1 line instead of wrapping "models."
    const fixedSession = makeSession({
      modelId: "gemini-pro-orchestrator-neon",
      thoughtLevel: "",
      availableThoughtLevels: [],
    });
    let fixed80!: ReturnType<typeof render>;
    await act(async () => {
      fixed80 = render(
        React.createElement(EffortPicker, {
          session: fixedSession,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
        { columns: 80 },
      );
    });
    expect((fixed80.lastFrame() ?? "").split("\n")).toHaveLength(5);
  });

  it("shows measured effort multiplier when >= 5 turns exist for both target and default, and hides on default or < 5 turns", async () => {
    const statsTurns: TurnStatRecord[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 1000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "medium",
        inputTokens: 200,
        outputTokens: 200,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 100,
        totalTokens: 500,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 2000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "high",
        inputTokens: 400,
        outputTokens: 400,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 200,
        totalTokens: 1000,
      })),
      // Only 3 turns for xhigh -> < 5, should not show multiplier
      ...Array.from({ length: 3 }, (_, i) => ({
        ts: 3000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "xhigh",
        inputTokens: 600,
        outputTokens: 600,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 300,
        totalTokens: 1500,
      })),
    ];

    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "high" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session,
          statsTurns,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        } as React.ComponentProps<typeof EffortPicker>),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("≈2× vs medium · your last 5 turns");

    // Move left to medium (the model's default level) -> multiplier hidden
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").not.toContain("vs medium");

    // Move right twice to xhigh (< 5 turns) -> multiplier hidden
    await act(async () => {
      instance.stdin.write("\u001b[C");
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").not.toContain("vs medium");
  });

  it("fits within tight maxHeightRows (including 4-row budget for 12-row terminals) when both multiplier and savedDefaultEffort are present", async () => {
    const statsTurns: TurnStatRecord[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 1000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "medium",
        inputTokens: 200,
        outputTokens: 200,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 100,
        totalTokens: 500,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 2000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "high",
        inputTokens: 400,
        outputTokens: 400,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 200,
        totalTokens: 1000,
      })),
    ];

    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "high" });
    for (const budget of [9, 7, 5, 4, 3, 2, 1]) {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(EffortPicker, {
            session,
            savedDefaultEffort: "xhigh",
            statsTurns,
            maxHeightRows: budget,
            onSelect: vi.fn(),
            onClose: vi.fn(),
          } as React.ComponentProps<typeof EffortPicker>),
        );
      });
      const frame = inst.lastFrame() ?? "";
      expect(frame.split("\n").length).toBeLessThanOrEqual(budget);
      expect(frame).toContain("● High");
      if (budget >= 5) {
        expect(frame).toContain("≈2× vs medium · your last 5 turns");
        expect(frame).toContain("Saved default: xhigh");
      }
      if (budget >= 4) {
        expect(frame).toContain("Saved default: xhigh");
      }
      await act(async () => {
        inst.unmount();
      });
    }
  });
});
