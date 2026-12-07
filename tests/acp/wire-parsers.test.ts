import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAccountTier, parseInitializeResponse } from "../../src/acp/agent-info.js";
import {
  extractSessionMetadata,
  parseSessionConfig,
  parseSingleConfigValue,
} from "../../src/acp/session-config.js";
import {
  baseModelId,
  extractModelThoughtLevels,
  isClaudeModel,
  isOrchestratorModel,
  isValidEffortLevel,
  quotaPoolForModel,
  VALID_EFFORT_LEVELS,
} from "../../src/domain/models.js";
import { type SessionState } from "../../src/types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelColor,
  getEffortLevelsForModel,
  getModelUseCase,
  getOrchestratorPresetInfo,
} from "../../src/ui/effort-catalog.js";

// ---- agent-info ----
describe("parseInitializeResponse", () => {
  it("parses the recorded agy 1.5.25 initialize response", () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../fixtures/acp/fork-and-resume.json"), "utf8"),
    ) as { initialize: unknown };
    const info = parseInitializeResponse(fixture.initialize);
    expect(info.version).toBe("1.5.25");
    expect(info.canLogout).toBe(true);
    expect(info.sessionCapabilities).toEqual({
      fork: true,
      resume: true,
      additionalDirectories: true,
    });
    expect(info.authMethods.map((m) => m.id)).toContain("oauth-personal");
    expect(info.authMethods[0]).toEqual({
      id: "oauth-personal",
      name: "Log in with Google",
    });
  });

  it("treats missing, null and false capabilities as not advertised", () => {
    const info = parseInitializeResponse({
      agentCapabilities: {
        sessionCapabilities: {
          fork: null,
          resume: false,
          additionalDirectories: {},
        },
      },
    });
    expect(info.sessionCapabilities).toEqual({
      fork: false,
      resume: false,
      additionalDirectories: true,
    });
    expect(info.canLogout).toBe(false);
    expect(info.authMethods).toEqual([]);
    expect(info.version).toBeUndefined();
  });

  it("never throws on garbage", () => {
    for (const raw of [
      undefined,
      null,
      5,
      "x",
      [],
      { agentCapabilities: 3, authMethods: [1, { id: 2 }, { id: "a" }] },
    ]) {
      expect(() => parseInitializeResponse(raw)).not.toThrow();
    }
    expect(parseInitializeResponse({ authMethods: [1, { id: "a" }] }).authMethods).toEqual([
      { id: "a", name: "a" },
    ]);
  });
});

describe("parseAccountTier", () => {
  it("reads the tier name and id and ignores upgradeUri", () => {
    const tier = parseAccountTier({
      antigravity: {
        tier: {
          name: "Google AI Pro",
          id: "g1-pro-tier",
          upgradeUri: "https://antigravity.google/g1-upgrade",
        },
      },
    });
    expect(tier).toEqual({ name: "Google AI Pro", id: "g1-pro-tier" });
  });

  it("reads the recorded session/new tier and returns null for the initialize shape", () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../fixtures/acp/fork-and-resume.json"), "utf8"),
    ) as {
      initialize: { agentCapabilities: { _meta: unknown } };
      forkLoadResponse: { _meta: unknown };
    };
    // initialize only flags tier support ({ tier: true }); the tier itself comes later.
    expect(fixture.initialize.agentCapabilities._meta).toMatchObject({
      antigravity: { tier: true },
    });
    expect(parseAccountTier(fixture.initialize.agentCapabilities._meta)).toBeNull();
    expect(parseAccountTier(fixture.forkLoadResponse._meta)?.name).toBe("Google AI Pro");
  });

  it("returns null for anything without a string name and never throws", () => {
    for (const meta of [
      undefined,
      null,
      3,
      { antigravity: { tier: true } },
      { antigravity: { tier: { id: "x" } } },
      { antigravity: { tier: { name: 4 } } },
      { antigravity: 1 },
    ]) {
      expect(parseAccountTier(meta)).toBeNull();
    }
  });
});

// ---- session-config ----
describe("parseSessionConfig", () => {
  it("flattens grouped options for mode, model and thought level", () => {
    const parsed = parseSessionConfig([
      {
        id: "model",
        type: "select",
        currentValue: "m1",
        options: [
          {
            group: "A",
            options: [{ value: "m1", name: "M1", description: "first" }],
          },
          { value: "m2", name: "M2" },
        ],
      },
      {
        id: "thought_level",
        type: "select",
        currentValue: "high",
        options: [{ value: "high", name: "High" }],
      },
      {
        category: "mode",
        id: "whatever",
        type: "select",
        currentValue: "plan",
        options: [{ value: "plan", name: "Plan" }],
      },
    ]);
    expect(parsed.modelId).toBe("m1");
    expect(parsed.availableModels).toEqual([
      { modelId: "m1", name: "M1", description: "first" },
      { modelId: "m2", name: "M2", description: null },
    ]);
    expect(parsed.thoughtLevel).toBe("high");
    expect(parsed.availableThoughtLevels).toEqual([
      { value: "high", name: "High", description: null },
    ]);
    expect(parsed.modeId).toBe("plan");
    expect(parsed.availableModes).toEqual([{ id: "plan", name: "Plan", description: null }]);
  });

  it("clears thought level when a model option has no thought_level option (Orchestrator preset)", () => {
    const parsed = parseSessionConfig([
      {
        id: "model",
        type: "select",
        currentValue: "gemini-pro-orchestrator",
        options: [{ value: "gemini-pro-orchestrator", name: "Orchestrator" }],
      },
    ]);
    expect(parsed.modelId).toBe("gemini-pro-orchestrator");
    expect(parsed.thoughtLevel).toBe("");
    expect(parsed.availableThoughtLevels).toEqual([]);
  });

  it("returns an empty patch for non-array input", () => {
    expect(parseSessionConfig(undefined)).toEqual({});
    expect(parseSessionConfig("x")).toEqual({});
  });
});

describe("extractSessionMetadata", () => {
  it("builds metadata from modes, models and configOptions", () => {
    const metadata = extractSessionMetadata({
      sessionId: "s",
      modes: { currentModeId: "d", availableModes: [{ id: "d", name: "D" }] },
      models: {
        currentModelId: "m1",
        availableModels: [{ modelId: "m1", name: "M1" }],
      },
    } as never);
    expect(metadata.modeId).toBe("d");
    expect(metadata.modelId).toBe("m1");
    expect(metadata.availableModes).toEqual([{ id: "d", name: "D", description: null }]);
    expect(metadata.thoughtLevel).toBe("");
  });
});

describe("parseSingleConfigValue", () => {
  it("maps a set_config_option echo onto the matching metadata field only", () => {
    expect(parseSingleConfigValue("thought_level", "high")).toEqual({
      thoughtLevel: "high",
    });
    expect(parseSingleConfigValue("mode", "plan")).toEqual({ modeId: "plan" });
    expect(parseSingleConfigValue("unknown_option", "x")).toEqual({});
  });
});

// ---- models ----
describe("domain/models", () => {
  it("validates effort levels", () => {
    for (const level of VALID_EFFORT_LEVELS) {
      expect(isValidEffortLevel(level)).toBe(true);
    }
    expect(isValidEffortLevel("ultra")).toBe(false);
  });

  it("baseModelId trims, lowercases and strips one effort suffix", () => {
    expect(baseModelId("Claude-Sonnet-5-5-HIGH")).toBe("claude-sonnet-5-5");
    expect(baseModelId("gemini-4-neon")).toBe("gemini-4-neon");
    expect(baseModelId("  gemini-4-neon-xhigh ")).toBe("gemini-4-neon");
  });

  it("classifies model families", () => {
    expect(isClaudeModel("claude-opus-5-5")).toBe(true);
    expect(isClaudeModel("gpt-5")).toBe(false);
    expect(isOrchestratorModel("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isOrchestratorModel("gemini-4-neon")).toBe(false);
  });

  it("quotaPoolForModel maps models to quota pools", () => {
    expect(quotaPoolForModel("gpt-5")).toBe("third_party");
    expect(quotaPoolForModel("claude-opus-5-5")).toBe("third_party");
    expect(quotaPoolForModel("gemini-pro-orchestrator")).toBe("gemini");
    expect(quotaPoolForModel("gemini-4-neon")).toBe("gemini");
    expect(quotaPoolForModel("llama")).toBeNull();
  });

  it("binds effort variants to the longest matching base model id", () => {
    expect(
      extractModelThoughtLevels(
        [{ modelId: "gemini-4-pro-high" }, { modelId: "gemini-4-low" }],
        ["gemini-4", "gemini-4-pro"],
      ),
    ).toEqual({ "gemini-4": ["low"], "gemini-4-pro": ["high"] });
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
});

// ---- effort-catalog ----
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
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

describe("effort-catalog", () => {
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

    expect(getEffortLevelsForModel(session, "gemini-4-neon")).toBe(session.availableThoughtLevels);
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

  it("never invents token multipliers in effort descriptions", () => {
    for (const model of ["gemini-4-neon", "claude-opus-5-5"]) {
      for (const level of VALID_EFFORT_LEVELS) {
        expect(getEffortDescription(level, model).description).not.toMatch(/\d+(\.\d+)?\s*[x×]/i);
      }
    }
  });
});
