import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { SessionState } from "../../src/types/acp.js";
import { ModelPicker } from "../../src/ui/ModelPicker.js";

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
    expect(frame).toContain("● High");
    expect(frame).toContain("○ Extra");

    // Move down to Claude Opus 5.5 -> shows only Low / Medium / High (no Extra / Max), initialized to medium default
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Claude Opus 5.5");
    expect(frame).toContain("● Medium");
    expect(frame).toContain("○ High");
    expect(frame).not.toContain("Extra");
    expect(frame).not.toContain("Max");

    // Right arrow changes Opus effort to High
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("● High");

    // Move down to Orchestrator (Neon) -> switches effort row to "Effort: fixed by model" and ignores ←/→
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Orchestrator (Neon)");
    expect(frame).toContain("Effort: fixed by model");
    await act(async () => {
      instance.stdin.write("\u001b[C");
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("Effort: fixed by model");

    // Moving back up to Claude Opus preserves its per-model chosen effort ("High")
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    expect(instance.lastFrame() ?? "").toContain("● High");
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
    expect(instance.lastFrame() ?? "").toContain("● High");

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

    // Move to Orchestrator (fixed effort -> effort undefined) and confirm with Enter twice
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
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
    expect(frame.split("\n")).toHaveLength(8);
  });

  it("shows 'Effort: configured after selecting' for non-Orchestrator models without mapped levels and 'Effort: fixed by model' only for Orchestrator", async () => {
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
    expect(instance.lastFrame() ?? "").toContain("Effort: fixed by model");

    // Move down twice more to Bare Model (index 4, non-Orchestrator with no entry in modelThoughtLevels)
    await act(async () => {
      instance.stdin.write("\u001b[B");
      instance.stdin.write("\u001b[B");
    });
    const bareFrame = instance.lastFrame() ?? "";
    expect(bareFrame).toContain("❯ Bare Model");
    expect(bareFrame).toContain("Effort: configured after selecting");
    expect(bareFrame).not.toContain("Effort: fixed by model");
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
});
