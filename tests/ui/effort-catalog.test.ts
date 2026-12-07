import { describe, expect, it } from "vitest";
import { VALID_EFFORT_LEVELS } from "../../src/store/local-config.js";
import type { SessionState } from "../../src/types/acp.js";
import {
  extractModelThoughtLevels,
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
  getModelUseCase,
  getOrchestratorPresetInfo,
  isClaudeModel,
  isOrchestratorModel,
} from "../../src/ui/effort-catalog.js";

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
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

describe("effort-catalog", () => {
  it("detects Claude and Orchestrator models accurately", () => {
    expect(isClaudeModel("claude-opus-5-5")).toBe(true);
    expect(isClaudeModel("claude-sonnet-5-5")).toBe(true);
    expect(isClaudeModel("claude-haiku-5-5")).toBe(true);
    expect(isClaudeModel("claude-fable-5-2")).toBe(true);
    expect(isClaudeModel("gemini-4-neon")).toBe(false);
    expect(isClaudeModel("gemini-pro-orchestrator-neon")).toBe(false);

    expect(isOrchestratorModel("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isOrchestratorModel("gemini-pro-orchestrator")).toBe(true);
    expect(isOrchestratorModel("gemini-pro-orchestrator-argon")).toBe(true);
    expect(isOrchestratorModel("gemini-4-neon")).toBe(false);
    expect(isOrchestratorModel("claude-opus-5-5")).toBe(false);
  });

  it("returns verified defaults per model and null for Orchestrator or unverified models", () => {
    expect(getDefaultEffortForModel("gemini-4-neon")).toBe("medium");
    expect(getDefaultEffortForModel("claude-opus-5-5")).toBe("medium");
    expect(getDefaultEffortForModel("claude-haiku-5-5")).toBe("medium");
    expect(getDefaultEffortForModel("claude-sonnet-5-5")).toBe("high");
    expect(getDefaultEffortForModel("gemini-pro-orchestrator-neon")).toBeNull();
    expect(getDefaultEffortForModel("gemini-pro-orchestrator")).toBeNull();
  });

  it("returns exact official descriptions, Extra label for xhigh, accurate isDefault flags, and no invented multipliers", () => {
    expect(getEffortDescription("low", "gemini-4-neon")).toEqual({
      label: "Low",
      description:
        "Faster responses, lighter reasoning: quick lookups, syntax checks, straightforward edits",
      isDefault: false,
    });
    expect(getEffortDescription("medium", "gemini-4-neon")).toEqual({
      label: "Medium",
      description: "Balanced speed and reasoning for everyday software work",
      isDefault: true,
    });
    expect(getEffortDescription("high", "gemini-4-neon")).toEqual({
      label: "High",
      description: "Deeper reasoning: complex architecture, subtle bugs, multi-file refactors",
      isDefault: false,
    });
    expect(getEffortDescription("xhigh", "gemini-4-neon")).toEqual({
      label: "Extra",
      description: "Extra-high reasoning, only on models that offer it",
      isDefault: false,
    });
    expect(getEffortDescription("max", "gemini-4-neon")).toEqual({
      label: "Max",
      description: "Highest reasoning budget, only on models that offer it",
      isDefault: false,
    });

    expect(getEffortDescription("low", "claude-opus-5-5")).toEqual({
      label: "Low",
      description:
        "Quick exchanges you review each time: brainstorming, first sketch, small change like a rename",
      isDefault: false,
    });
    expect(getEffortDescription("medium", "claude-opus-5-5")).toEqual({
      label: "Medium",
      description: "Day-to-day work with a clear scope, like a new feature",
      isDefault: true,
    });
    expect(getEffortDescription("high", "claude-opus-5-5")).toEqual({
      label: "High",
      description: "Work where verification matters or edge cases are likely, like fixing a bug",
      isDefault: false,
    });
    expect(getEffortDescription("high", "claude-sonnet-5-5").isDefault).toBe(true);
    expect(getEffortDescription("medium", "claude-sonnet-5-5").isDefault).toBe(false);
    expect(getEffortDescription("xhigh", "claude-sonnet-5-5")).toEqual({
      label: "Extra",
      description: "Deeper reasoning at higher token spend; long-running agentic and coding work",
      isDefault: false,
    });
    expect(getEffortDescription("max", "claude-opus-5-5")).toEqual({
      label: "Max",
      description: "Hardest problems; diminishing returns and prone to overthinking",
      isDefault: false,
    });

    for (const model of ["gemini-4-neon", "claude-opus-5-5"]) {
      for (const level of VALID_EFFORT_LEVELS) {
        const desc = getEffortDescription(level, model).description;
        expect(desc).not.toMatch(/\d+[x×]/i);
      }
    }
  });

  it("returns distinct per-level colors with blue-to-gold hexes for Gemini and Claude palette for Claude", () => {
    const geminiColors = VALID_EFFORT_LEVELS.map((l) =>
      getEffortLevelColor(l, "gemini-4-neon"),
    );
    expect(geminiColors).toEqual(["#38BDF8", "#60A5FA", "#A78BFA", "#F7BC1B", "#F59E0B"]);
    expect(new Set(geminiColors).size).toBe(5);

    const claudeColors = VALID_EFFORT_LEVELS.map((l) =>
      getEffortLevelColor(l, "claude-opus-5-5"),
    );
    expect(new Set(claudeColors).size).toBe(5);
    expect(claudeColors).not.toEqual(geminiColors);
    for (const c of claudeColors) {
      expect(c).toBeTruthy();
    }
  });

  it("returns concise official model use-cases when published and null otherwise", () => {
    expect(getModelUseCase("gemini-4-neon")).toEqual(expect.any(String));
    expect(getModelUseCase("gemini-4-carbon")).toEqual(expect.any(String));
    expect(getModelUseCase("gemini-4-hydrogen")).toEqual(expect.any(String));
    expect(getModelUseCase("claude-opus-5-5")).toEqual(expect.any(String));
    expect(getModelUseCase("claude-sonnet-5-5")).toEqual(expect.any(String));
    expect(getModelUseCase("unverified-custom-model")).toBeNull();
  });

  it("extracts per-model thought levels ordered by VALID_EFFORT_LEVELS", () => {
    const mapped = extractModelThoughtLevels(
      [
        { modelId: "gemini-4-neon-xhigh" },
        { modelId: "gemini-4-neon-low" },
        { modelId: "claude-opus-5-5-medium" },
        { modelId: "gemini-pro-orchestrator-neon" },
      ],
      ["gemini-4-neon", "claude-opus-5-5", "gemini-pro-orchestrator-neon"],
    );

    expect(mapped).toEqual({
      "gemini-4-neon": ["low", "xhigh"],
      "claude-opus-5-5": ["medium"],
      "gemini-pro-orchestrator-neon": [],
    });
  });

  it("resolves effort levels for active vs other models and returns [] for Orchestrator", () => {
    const session = makeSession({
      modelId: "gemini-4-neon",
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
      },
    });

    expect(getEffortLevelsForModel(session, "gemini-4-neon")).toBe(
      session.availableThoughtLevels,
    );
    expect(getEffortLevelsForModel(session, "claude-opus-5-5")).toEqual([
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ]);
    expect(getEffortLevelsForModel(session, "gemini-pro-orchestrator-neon")).toEqual([]);
    expect(getEffortLevelsForModel(session, "unmapped-model")).toEqual([]);
  });

  it("returns verified Planner/Executor specs for known Orchestrator presets and safe fallback for unknown IDs", () => {
    expect(getOrchestratorPresetInfo("gemini-pro-orchestrator", "Orchestrator (Carbon)")).toEqual({
      modelId: "gemini-pro-orchestrator",
      shortName: "Carbon",
      planner: {
        modelName: "Gemini 4 Carbon",
        modelId: "gemini-4-carbon",
        effort: "high",
      },
      executor: {
        modelName: "Gemini 4 Hydrogen",
        modelId: "gemini-4-hydrogen",
        effort: "high",
      },
    });

    expect(getOrchestratorPresetInfo("gemini-pro-orchestrator-neon")).toEqual({
      modelId: "gemini-pro-orchestrator-neon",
      shortName: "Neon",
      planner: {
        modelName: "Gemini 4 Neon",
        modelId: "gemini-4-neon",
        effort: "preset",
      },
      executor: {
        modelName: "Gemini 4 Hydrogen",
        modelId: "gemini-4-hydrogen",
        effort: "preset",
      },
    });

    expect(getOrchestratorPresetInfo("gemini-pro-orchestrator-argon")).toEqual({
      modelId: "gemini-pro-orchestrator-argon",
      shortName: "Argon",
      planner: {
        modelName: "Gemini 4 Argon",
        modelId: "gemini-4-argon",
        effort: "preset",
      },
      executor: {
        modelName: "Gemini 4 Hydrogen",
        modelId: "gemini-4-hydrogen",
        effort: "preset",
      },
    });

    const unknownWithParen = getOrchestratorPresetInfo(
      "gemini-pro-orchestrator-foo",
      "Orchestrator (Foo)",
    );
    expect(unknownWithParen.modelId).toBe("gemini-pro-orchestrator-foo");
    expect(unknownWithParen.shortName).toBe("Foo");
    expect(unknownWithParen.planner.effort).toBe("preset");
    expect(unknownWithParen.executor.effort).toBe("preset");
    expect(unknownWithParen.planner.modelName).not.toMatch(/Gemini|Claude/i);
    expect(unknownWithParen.executor.modelName).not.toMatch(/Gemini|Claude/i);

    const unknownWithPlainName = getOrchestratorPresetInfo(
      "custom-orchestrator",
      "Custom Orchestrator",
    );
    expect(unknownWithPlainName.shortName).toBe("Custom Orchestrator");
    expect(unknownWithPlainName.planner.effort).toBe("preset");
    expect(unknownWithPlainName.executor.effort).toBe("preset");

    const unknownWithoutName = getOrchestratorPresetInfo("custom-orchestrator");
    expect(unknownWithoutName.shortName).toBe("custom-orchestrator");
    expect(unknownWithoutName.planner.effort).toBe("preset");
    expect(unknownWithoutName.executor.effort).toBe("preset");
  });
});
