import React, { act } from "react";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionState } from "../../src/types/acp.js";

interface TrackedTextCall {
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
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
    });
    return React.createElement(actual.Text, props);
  };
  return { ...actual, Text: TrackedText };
});

const { cleanup, render } = await import("ink-testing-library");
const { render: inkRender } = await import("ink");
const { ModelPicker } = await import("../../src/ui/ModelPicker.js");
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
      { modelId: "custom-model", name: "Custom Model", description: "Custom fallback desc" },
      { modelId: "bare-model", name: "Bare Model" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    modelThoughtLevels: {
      "gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "claude-opus-5-5": ["low", "medium", "high"],
      "gemini-pro-orchestrator-neon": [],
      "custom-model": ["low", "high"],
    },
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

describe("ModelPicker", () => {
  beforeEach(() => {
    trackedTextCalls.length = 0;
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders vertical model list with official use-case lines, omits search bar and context line, and windows long lists", async () => {
    const manyModels = Array.from({ length: 10 }, (_, i) => ({
      modelId: i === 0 ? "gemini-4-neon" : `model-${i}`,
      name: i === 0 ? "Gemini 4 Neon" : `Model ${String(i).padStart(2, "0")}`,
      ...(i === 1 ? { description: "Fallback model description" } : {}),
    }));
    const session = makeSession({
      modelId: "gemini-4-neon",
      availableModels: manyModels,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          maxVisibleModels: 4,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const initialFrame = instance.lastFrame() ?? "";
    expect(initialFrame).toContain("Select Model");
    expect(initialFrame).toContain("❯ Gemini 4 Neon");
    expect(initialFrame).toContain("(current)");
    expect(initialFrame).toContain("Balanced depth and speed for everyday coding workflows");
    expect(initialFrame).toContain("Fallback model description");
    expect(initialFrame).toContain("Model 03");
    expect(initialFrame).not.toContain("Model 04");
    expect(initialFrame).toContain("↓ 6 more");
    expect(initialFrame).not.toMatch(/↑ \d+ more/);
    expect(initialFrame).not.toContain("Search");
    expect(initialFrame).not.toContain("Ctx:");
    expect(initialFrame).not.toContain("Context");

    // Scroll down to index 4 -> window shifts to [1..4] with ↑ 1 more and ↓ 5 more
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const scrolledFrame = instance.lastFrame() ?? "";
    expect(scrolledFrame).not.toContain("Gemini 4 Neon");
    expect(scrolledFrame).toContain("Model 01");
    expect(scrolledFrame).toContain("❯ Model 04");
    expect(scrolledFrame).not.toContain("Model 05");
    expect(scrolledFrame).toContain("↑ 1 more");
    expect(scrolledFrame).toContain("↓ 5 more");
  });

  it("renders inline EffortBar, updates effort per model with ←/→, handles Claude Opus levels, and marks Orchestrator fixed", async () => {
    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "high" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    // Active model starts at session.thoughtLevel ("high")
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("high");
    expect(frame).toContain("xhigh");
    expect(frame).not.toContain("Extra");

    // Move down to Claude Opus 5.5 -> shows only low / medium / high (no xhigh / max), initialized to medium default
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Claude Opus 5.5");
    expect(frame).toContain("medium");
    expect(frame).toContain("high");
    expect(frame).not.toContain("Extra");
    expect(frame).not.toContain("xhigh");
    expect(frame).not.toContain("max");

    // Right arrow changes Opus effort to high
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("●━━━━━━●━━━━━━◉");

    // Move down to Orchestrator -> shows grouped row + preset footer and ignores ← while → opens preset sub-view
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Orchestrator");
    expect(frame).toContain("Planner + Executor presets");
    expect(frame).toContain("→");
    expect(frame).toContain("Enter / → Choose Orchestrator preset (fixed effort)");
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("Enter / → Choose Orchestrator preset (fixed effort)");

    // Moving back up to Claude Opus preserves its per-model chosen effort ("high")
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    expect(instance.lastFrame() ?? "").toContain("●━━━━━━●━━━━━━◉");
  });

  it("immediately selects a different model on empty session (hasHistory: false) without confirmation", async () => {
    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "high" });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect,
          onClose,
        }),
      );
    });

    // Move to Claude Opus 5.5 and select Right -> High, then press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("claude-opus-5-5", "high");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows mid-session confirmation when switching to a different model with history, supports n/Esc back and Enter/y confirm", async () => {
    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "high" });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose,
        }),
      );
    });

    // Move to Claude Opus 5.5, change effort to High, press Enter -> confirmation warning
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const confirmFrame = instance.lastFrame() ?? "";
    expect(confirmFrame.toLowerCase()).toContain("uncached");
    expect(confirmFrame).toContain("Enter / y Confirm · Esc / n Back");

    // Pressing 'n' returns to picker list without calling onSelect or onClose
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("❯ Claude Opus 5.5");
    expect(instance.lastFrame() ?? "").toContain("high");

    // Press Enter again -> confirmation, then Esc -> returns to list
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Enter / y Confirm · Esc / n Back");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("❯ Claude Opus 5.5");

    // Press Enter -> confirmation, then 'y' -> calls onSelect
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("y");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("claude-opus-5-5", "high");
  });

  it("confirms mid-session switch with Enter on confirmation screen too", async () => {
    const session = makeSession({ modelId: "gemini-4-neon" });
    const onSelect = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });

    // Move to Orchestrator, open preset sub-view, select Neon -> confirmation, then confirm with Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("gemini-pro-orchestrator-neon", undefined);
  });

  it("immediately calls onSelect without confirmation when changing only effort on the current model even with history", async () => {
    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "medium" });
    const onSelect = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });

    // Change effort on current model from medium -> high and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("gemini-4-neon", "high");
  });

  it("handles empty availableModels and closes on Esc", async () => {
    const session = makeSession({ availableModels: [], modelId: "" });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect,
          onClose,
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("No models available.");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("collapses newlines in model descriptions so each model occupies strictly one row", async () => {
    const session = makeSession({
      modelId: "custom-multiline",
      availableModels: [
        {
          modelId: "custom-multiline",
          name: "Custom Multiline",
          description: "First line\nSecond line\r\nThird line",
        },
        {
          modelId: "bare-model",
          name: "Bare Model",
        },
      ],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toMatch(/^│ .*Custom Multiline.*First line Second line Third line.*│$/m);
    expect(frame.split("\n")).toHaveLength(9);
  });

  it("shows 'Effort: configured after selecting' for non-Orchestrator models without mapped levels and preset footer only for Orchestrator", async () => {
    const session = makeSession({ modelId: "gemini-4-neon" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    // Move down twice to Orchestrator (index 2)
    await act(async () => {
      instance.stdin.write("\u001b[B");
      instance.stdin.write("\u001b[B");
    });
    expect(instance.lastFrame() ?? "").toContain(
      "Enter / → Choose Orchestrator preset (fixed effort)",
    );

    // Move down twice more to Bare Model (index 4, non-Orchestrator with no entry in modelThoughtLevels)
    await act(async () => {
      instance.stdin.write("\u001b[B");
      instance.stdin.write("\u001b[B");
    });
    const bareFrame = instance.lastFrame() ?? "";
    expect(bareFrame).toContain("❯ Bare Model");
    expect(bareFrame).toContain("Effort: configured after selecting");
    expect(bareFrame).not.toContain("Choose Orchestrator preset");
  });

  it("falls back safely when maxVisibleModels or maxHeightRows is NaN", async () => {
    const session = makeSession({ modelId: "gemini-4-neon" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          maxVisibleModels: Number.NaN,
          maxHeightRows: Number.NaN,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const listFrame = instance.lastFrame() ?? "";
    expect(listFrame).toContain("Select Model");
    expect(listFrame).toContain("❯ Gemini 4 Neon");
    expect(listFrame).toContain("Claude Opus 5.5");
    expect(listFrame).toContain("Effort:");

    // Confirm screen should also stay intact with NaN maxHeightRows
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    const confirmFrame = instance.lastFrame() ?? "";
    expect(confirmFrame).toContain("Switch Model?");
    expect(confirmFrame.toLowerCase()).toContain("uncached");
    expect(confirmFrame).toContain("Enter / y Confirm · Esc / n Back");
  });

  it("groups multiple Orchestrator presets into a single top-level Orchestrator row with current preset indicator and relative ordering", async () => {
    const session = makeSession({
      modelId: "gemini-pro-orchestrator-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
        { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Gemini 4 Neon");
    expect(frame).toContain("❯ Orchestrator");
    expect(frame).toContain("(current · Neon)");
    expect(frame).toContain("Planner + Executor presets");
    expect(frame).toContain("→");
    expect(frame).toContain("Claude Opus 5.5");
    expect(frame).not.toContain("Orchestrator (Carbon)");
    expect(frame).not.toContain("Orchestrator (Argon)");
    expect(frame).toContain("Enter / → Choose Orchestrator preset (fixed effort)");

    // Preserves relative order: Gemini 4 Neon (0) -> Orchestrator (1) -> Claude Opus 5.5 (2)
    expect(frame.indexOf("Gemini 4 Neon")).toBeLessThan(frame.indexOf("Orchestrator"));
    expect(frame.indexOf("Orchestrator")).toBeLessThan(frame.indexOf("Claude Opus 5.5"));
  });

  it("opens Orchestrator preset sub-view via Enter or →, updates read-only Planner/Executor breakdown with ↑/↓, and returns via ← or Esc", async () => {
    const session = makeSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      ],
    });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect,
          onClose,
        }),
      );
    });

    // Move to Orchestrator row and open sub-view with Right arrow
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });

    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Orchestrator Presets");
    expect(frame).toContain("↑/↓ Preset · Enter Select · ← / Esc Back");
    expect(frame).toContain("❯ Neon");
    expect(frame).toContain("Carbon");
    expect(frame).toContain("Argon");
    expect(frame).toContain("Planner:");
    expect(frame).toContain("Gemini 4 Neon");
    expect(frame).toContain("Executor:");
    expect(frame).toContain("Gemini 4 Hydrogen");
    expect(frame).toContain("○ preset");
    expect(frame).toContain("(read-only)");
    expect(frame).not.toContain("Gemini 4 Carbon");

    // Move down to Carbon -> breakdown updates to Gemini 4 Carbon (High) and Gemini 4 Hydrogen (High)
    trackedTextCalls.length = 0;
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });

    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Carbon");
    expect(frame).toContain("Gemini 4 Carbon");
    expect(frame).toContain("Gemini 4 Hydrogen");
    expect(frame).toContain("● high");
    expect(frame).toContain("(read-only)");
    expect(frame).not.toContain("Gemini 4 Neon");

    // Painted effort dot & label use getEffortLevelColor("high", role.modelId)
    const highColorCarbon = getEffortLevelColor("high", "gemini-4-carbon");
    const highColorHydrogen = getEffortLevelColor("high", "gemini-4-hydrogen");
    expect(
      trackedTextCalls.some((c) => c.text === "●" && c.color === highColorCarbon),
    ).toBe(true);
    expect(
      trackedTextCalls.some(
        (c) => c.text === "high" && c.color === highColorCarbon && c.bold === true,
      ),
    ).toBe(true);
    expect(
      trackedTextCalls.some(
        (c) => c.text === "high" && c.color === highColorHydrogen && c.bold === true,
      ),
    ).toBe(true);

    // Move down to Argon -> breakdown updates to Gemini 4 Argon (preset)
    trackedTextCalls.length = 0;
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Argon");
    expect(frame).toContain("Gemini 4 Argon");
    expect(frame).toContain("○ preset");
    expect(
      trackedTextCalls.some(
        (c) => c.text.includes("○ preset") && c.dimColor === true,
      ),
    ).toBe(true);

    // Left arrow returns to top-level list preserving Orchestrator highlighted without calling onClose/onSelect
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Select Model");
    expect(frame).toContain("❯ Orchestrator");

    // Re-enter with Enter, then exit back to top-level list with Esc (without calling onClose)
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Select Model");
    expect(instance.lastFrame() ?? "").toContain("❯ Orchestrator");
  });

  it("pre-selects the currently active Orchestrator preset and selects immediately when hasHistory is false", async () => {
    const session = makeSession({
      modelId: "gemini-pro-orchestrator",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      ],
    });
    const onSelect = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("❯ Orchestrator");
    expect(instance.lastFrame() ?? "").toContain("(current · Carbon)");

    // Enter preset sub-view -> Carbon is pre-selected with (current)
    await act(async () => {
      instance.stdin.write("\r");
    });
    const subFrame = instance.lastFrame() ?? "";
    expect(subFrame).toContain("❯ Carbon");
    expect(subFrame).toContain("(current)");
    expect(subFrame).toContain("Gemini 4 Carbon");

    // Move down to Argon and press Enter -> immediately calls onSelect("gemini-pro-orchestrator-argon", undefined)
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("gemini-pro-orchestrator-argon", undefined);
  });

  it("confirms mid-session switch in Orchestrator preset sub-view, returning to sub-view on Esc/n and selecting on Enter/y", async () => {
    const session = makeSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      ],
    });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose,
        }),
      );
    });

    // Open Orchestrator preset sub-view and move to Carbon
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const confirmFrame = instance.lastFrame() ?? "";
    expect(confirmFrame).toContain("Switch Model?");
    expect(confirmFrame).toContain("Orchestrator (Carbon)");
    expect(confirmFrame.toLowerCase()).toContain("uncached");

    // 'n' returns to preset sub-view with Carbon still selected (not top-level list)
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    expect(instance.lastFrame() ?? "").toContain("❯ Carbon");

    // Re-enter confirmation and press Esc -> returns to preset sub-view
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    expect(instance.lastFrame() ?? "").toContain("❯ Carbon");

    // Re-enter confirmation and press 'y' -> calls onSelect("gemini-pro-orchestrator", undefined)
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("y");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("gemini-pro-orchestrator", undefined);
  });

  it("condenses Orchestrator preset sub-view chrome cleanly at maxHeightRows=4 and maxHeightRows=7 while keeping breakdown readable", async () => {
    const session = makeSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      ],
    });

    for (const budget of [7, 4]) {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(ModelPicker, {
            session,
            hasHistory: false,
            maxHeightRows: budget,
            onSelect: vi.fn(),
            onClose: vi.fn(),
          }),
        );
      });

      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      const frame = instance.lastFrame() ?? "";
      const lines = frame.split("\n").filter((l) => l.length > 0);
      expect(lines.length).toBeLessThanOrEqual(budget);
      expect(frame).toContain("Orchestrator Presets");
      expect(frame).toContain("❯ Neon");
      expect(frame).toContain("Planner:");
      expect(frame).toContain("(read-only)");

      if (budget === 4) {
        expect(frame).toContain("↓ 2 more");
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        const scrolled = instance.lastFrame() ?? "";
        const scrolledLines = scrolled.split("\n").filter((l) => l.length > 0);
        expect(scrolledLines.length).toBeLessThanOrEqual(4);
        expect(scrolled).toContain("❯ Carbon");
        expect(scrolled).toContain("Gemini 4 Carbon");
        expect(scrolled).toContain("(read-only)");
      }

      await act(async () => {
        cleanup();
      });
    }
  });

  it("handles single-preset fallback with mid-session guard, already-active preset without confirmation, and unknown orchestrator fallback in sub-view", async () => {
    // 1. Single Orchestrator preset with history triggers confirmation and Esc/n returns to sub-view
    const singlePresetSession = makeSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    });
    const onSelectSingle = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session: singlePresetSession,
          hasHistory: true,
          onSelect: onSelectSingle,
          onClose: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    expect(instance.lastFrame() ?? "").toContain("❯ Neon");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    expect(onSelectSingle).not.toHaveBeenCalled();

    await act(async () => {
      cleanup();
    });

    // 2. Selecting already-active Orchestrator preset skips confirmation even when hasHistory is true
    const onSelectSame = vi.fn();
    const activeOrchSession = makeSession({
      modelId: "gemini-pro-orchestrator-neon",
      availableModels: [
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      ],
    });
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session: activeOrchSession,
          hasHistory: true,
          onSelect: onSelectSame,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("❯ Neon");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectSame).toHaveBeenCalledTimes(1);
    expect(onSelectSame).toHaveBeenCalledWith("gemini-pro-orchestrator-neon", undefined);

    await act(async () => {
      cleanup();
    });

    // 3. Unknown Orchestrator preset derives shortName from parenthesized suffix without inventing models/efforts
    const unknownOrchSession = makeSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-foo", name: "Orchestrator (Foo)" },
      ],
    });
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session: unknownOrchSession,
          hasHistory: false,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    const unknownFrame = instance.lastFrame() ?? "";
    expect(unknownFrame).toContain("❯ Foo");
    expect(unknownFrame).toContain("Preset-managed");
    expect(unknownFrame).toContain("○ preset");
    expect(unknownFrame).toContain("(read-only)");
  });

  it("shows lowercase xhigh in inline effort bar, updates on ←/→, and fits 12-row and 40-col terminals with zero overflow", async () => {
    const session = makeSession({ modelId: "gemini-4-neon", thoughtLevel: "high" });
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 40, rows: 12 });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
    });
    let output = "";
    stdout.on("data", (chunk: Buffer | string) => {
      output += chunk.toString();
    });

    let inst!: ReturnType<typeof inkRender>;
    await act(async () => {
      inst = inkRender(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          maxHeightRows: 6,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          patchConsole: false,
        },
      );
      await new Promise((r) => setTimeout(r, 120));
    });

    const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    const clean1 = stripAnsi(output);
    expect(clean1).not.toContain("Extra");
    const renderedLines1 = clean1.split("\n").filter((l) => l.trim().length > 0);
    expect(renderedLines1.length).toBeLessThanOrEqual(6);
    for (const line of renderedLines1) {
      expect(line.length).toBeLessThanOrEqual(40);
    }

    output = "";
    await act(async () => {
      stdin.write("\u001b[C");
      await new Promise((r) => setTimeout(r, 120));
    });
    const clean2 = stripAnsi(output);
    expect(clean2).toContain("xhigh");
    expect(clean2).not.toContain("Extra");
    const renderedLines2 = clean2.split("\n").filter((l) => l.trim().length > 0);
    for (const line of renderedLines2) {
      expect(line.length).toBeLessThanOrEqual(40);
    }

    await act(async () => {
      inst.unmount();
    });
  });
});
