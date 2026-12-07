import { describe, expect, it } from "vitest";
import {
  isClaudeModel,
  isOrchestratorModel,
  VALID_EFFORT_LEVELS,
} from "../../src/domain/models.js";
import type { SessionState } from "../../src/types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
  getModelUseCase,
  getOrchestratorPresetInfo,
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

  it("returns exact official descriptions, lowercase labels including xhigh, accurate isDefault flags, and no invented multipliers", () => {
    expect(getEffortDescription("low", "gemini-4-neon")).toEqual({
      label: "low",
      description:
        "Faster responses, lighter reasoning: quick lookups, syntax checks, straightforward edits",
      isDefault: false,
    });
    expect(getEffortDescription("medium", "gemini-4-neon")).toEqual({
      label: "medium",
      description: "Balanced speed and reasoning for everyday software work",
      isDefault: true,
    });
    expect(getEffortDescription("high", "gemini-4-neon")).toEqual({
      label: "high",
      description: "Deeper reasoning: complex architecture, subtle bugs, multi-file refactors",
      isDefault: false,
    });
    expect(getEffortDescription("xhigh", "gemini-4-neon")).toEqual({
      label: "xhigh",
      description: "Extra-high reasoning, only on models that offer it",
      isDefault: false,
    });
    expect(getEffortDescription("max", "gemini-4-neon")).toEqual({
      label: "max",
      description: "Highest reasoning budget, only on models that offer it",
      isDefault: false,
    });

    expect(getEffortDescription("low", "claude-opus-5-5")).toEqual({
      label: "low",
      description:
        "Quick exchanges you review each time: brainstorming, first sketch, small change like a rename",
      isDefault: false,
    });
    expect(getEffortDescription("medium", "claude-opus-5-5")).toEqual({
      label: "medium",
      description: "Day-to-day work with a clear scope, like a new feature",
      isDefault: true,
    });
    expect(getEffortDescription("high", "claude-opus-5-5")).toEqual({
      label: "high",
      description: "Work where verification matters or edge cases are likely, like fixing a bug",
      isDefault: false,
    });
    expect(getEffortDescription("high", "claude-sonnet-5-5").isDefault).toBe(true);
    expect(getEffortDescription("medium", "claude-sonnet-5-5").isDefault).toBe(false);
    expect(getEffortDescription("xhigh", "claude-sonnet-5-5")).toEqual({
      label: "xhigh",
      description: "Deeper reasoning at higher token spend; long-running agentic and coding work",
      isDefault: false,
    });
    expect(getEffortDescription("max", "claude-opus-5-5")).toEqual({
      label: "max",
      description: "Hardest problems; diminishing returns and prone to overthinking",
      isDefault: false,
    });

    for (const model of ["gemini-4-neon", "claude-opus-5-5"]) {
      for (const level of VALID_EFFORT_LEVELS) {
        const info = getEffortDescription(level, model);
        expect(info.label).toBe(info.label.toLowerCase());
        expect(info.label).not.toBe("Extra");
        expect(info.description).not.toMatch(/\d+[x×]/i);
      }
    }
  });

  it("delegates getEffortLevelColor to resolveModelTheme accent", () => {
    const prevColorterm = process.env.COLORTERM;
    const prevNoColor = process.env.NO_COLOR;
    const prevTerm = process.env.TERM;
    process.env.COLORTERM = "truecolor";
    delete process.env.NO_COLOR;
    process.env.TERM = "xterm-256color";
    try {
      expect(getEffortLevelColor("medium", "gemini-4-neon")).toBe("#FF2E4D");
      const geminiColors = VALID_EFFORT_LEVELS.map((l) =>
        getEffortLevelColor(l, "gemini-4-neon"),
      );
      expect(geminiColors[0]).toBeTruthy();
      expect(geminiColors[1]).toBe("#FF2E4D");

      const claudeColors = VALID_EFFORT_LEVELS.map((l) =>
        getEffortLevelColor(l, "claude-opus-5-5"),
      );
      expect(claudeColors).not.toEqual(geminiColors);
      for (const c of claudeColors) {
        expect(c).toBeTruthy();
      }
    } finally {
      if (prevColorterm === undefined) delete process.env.COLORTERM;
      else process.env.COLORTERM = prevColorterm;
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
      if (prevTerm === undefined) delete process.env.TERM;
      else process.env.TERM = prevTerm;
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
      { value: "low", name: "low" },
      { value: "medium", name: "medium" },
      { value: "high", name: "high" },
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
