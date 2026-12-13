import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAccountTier, parseInitializeResponse } from "../../src/acp/agent-info.js";
import {
  extractSessionMetadata,
  parseConfigUpdate,
  parseModeUpdate,
  parseSessionConfig,
  parseSingleConfigValue,
} from "../../src/acp/session-config.js";
import {
  baseModelId,
  CATALOG_VERIFIED_AGY,
  compareCatalog,
  extractModelThoughtLevels,
  isCatalogVersionMatch,
  isClaudeModel,
  isOrchestratorModel,
  isValidEffortLevel,
  LEGACY_MODEL_IDS,
  MODEL_CATALOG,
  quotaPoolForModel,
  resolveModelSpec,
  VALID_EFFORT_LEVELS,
} from "../../src/domain/models.js";
import { type SessionState } from "../../src/types/acp.js";
import {
  getEffortDescription,
  getEffortLevelsForModel,
  getOrchestratorPresetInfo,
} from "../../src/ui/effort-catalog.js";

// ---- agent-info ----
const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, "../fixtures/acp/fork-and-resume.json"), "utf8")) as {
  initialize: { agentCapabilities: { _meta: unknown } };
  forkLoadResponse: { _meta: unknown };
};

describe("parseInitializeResponse", () => {
  it("parses the recorded agy 1.5.25 initialize response", () => {
    const info = parseInitializeResponse(recorded.initialize);
    expect(info.version).toBe("1.5.25");
    expect(info.canLogout).toBe(true);
    expect(info.sessionCapabilities).toEqual({
      fork: true,
      resume: true,
      additionalDirectories: true,
    });
    expect(info.authMethods[0]).toEqual({
      id: "oauth-personal",
      name: "Log in with Google",
    });
  });

  const NOTHING = {
    authMethods: [],
    canLogout: false,
    sessionCapabilities: { fork: false, resume: false, additionalDirectories: false },
  };
  it.each<[string, unknown, ReturnType<typeof parseInitializeResponse>]>([
    [
      "null and false capabilities are not advertised; an empty object is",
      { agentCapabilities: { sessionCapabilities: { fork: null, resume: false, additionalDirectories: {} } } },
      { ...NOTHING, sessionCapabilities: { fork: false, resume: false, additionalDirectories: true } },
    ],
    ["undefined", undefined, NOTHING],
    ["null", null, NOTHING],
    ["a number", 5, NOTHING],
    ["a string", "x", NOTHING],
    ["an array", [], NOTHING],
    [
      "malformed capabilities and auth methods (a method without a name uses its id)",
      { agentCapabilities: 3, authMethods: [1, { id: 2 }, { id: "a" }] },
      { ...NOTHING, authMethods: [{ id: "a", name: "a" }] },
    ],
  ])("never throws and advertises nothing it can't read: %s", (_name, raw, expected) => {
    expect(parseInitializeResponse(raw)).toEqual(expected);
  });
});

describe("parseAccountTier", () => {
  it.each<[string, unknown, ReturnType<typeof parseAccountTier>]>([
    [
      "name and id, ignoring upgradeUri",
      {
        antigravity: {
          tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://antigravity.google/g1-upgrade" },
        },
      },
      { name: "Google AI Pro", id: "g1-pro-tier" },
    ],
    [
      "the recorded session/load response",
      recorded.forkLoadResponse._meta,
      expect.objectContaining({ name: "Google AI Pro" }),
    ],
    // initialize only flags tier support ({ tier: true }); the tier itself comes later.
    ["the recorded initialize response", recorded.initialize.agentCapabilities._meta, null],
    ["a name without an id", { antigravity: { tier: { name: "Free" } } }, { name: "Free" }],
    ["undefined", undefined, null],
    ["null", null, null],
    ["a number", 3, null],
    ["tier: true", { antigravity: { tier: true } }, null],
    ["an id without a name", { antigravity: { tier: { id: "x" } } }, null],
    ["a non-string name", { antigravity: { tier: { name: 4 } } }, null],
    ["a blank name", { antigravity: { tier: { name: "  " } } }, null],
    ["a non-record antigravity", { antigravity: 1 }, null],
  ])("reads %s", (_name, meta, expected) => {
    expect(parseAccountTier(meta)).toEqual(expected);
  });
});

// ---- session-config ----
describe("parseSessionConfig", () => {
  it.each<[string, unknown, Partial<ReturnType<typeof parseSessionConfig>>]>([
    [
      "grouped options for mode, model and thought level are flattened",
      [
        {
          id: "model",
          type: "select",
          currentValue: "m1",
          options: [
            { group: "A", options: [{ value: "m1", name: "M1", description: "first" }] },
            { value: "m2", name: "M2" },
          ],
        },
        { id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
        {
          category: "mode",
          id: "whatever",
          type: "select",
          currentValue: "plan",
          options: [{ value: "plan", name: "Plan" }],
        },
      ],
      {
        modelId: "m1",
        availableModels: [
          { modelId: "m1", name: "M1", description: "first" },
          { modelId: "m2", name: "M2", description: null },
        ],
        thoughtLevel: "high",
        availableThoughtLevels: [{ value: "high", name: "High", description: null }],
        modeId: "plan",
        availableModes: [{ id: "plan", name: "Plan", description: null }],
      },
    ],
    [
      // Guards the Orchestrator rule: a preset without thought_level clears effort.
      "a model option without a thought_level option clears the thought level",
      [
        {
          id: "model",
          type: "select",
          currentValue: "gemini-pro-orchestrator",
          options: [{ value: "gemini-pro-orchestrator", name: "Orchestrator" }],
        },
      ],
      {
        modelId: "gemini-pro-orchestrator",
        availableModels: [{ modelId: "gemini-pro-orchestrator", name: "Orchestrator", description: null }],
        thoughtLevel: "",
        availableThoughtLevels: [],
      },
    ],
    ["undefined", undefined, {}],
    ["a string", "x", {}],
  ])("%s", (_name, configOptions, expected) => {
    expect(parseSessionConfig(configOptions)).toEqual(expected);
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

describe("parseConfigUpdate and parseModeUpdate", () => {
  it.each<[string, Record<string, unknown>, Partial<ReturnType<typeof parseConfigUpdate>>, string | undefined]>([
    ["modeId", { modeId: "plan" }, { modeId: "plan" }, "plan"],
    ["currentModeId", { currentModeId: "plan" }, { modeId: "plan" }, "plan"],
    [
      "both mode aliases (config prefers modeId, mode update prefers currentModeId)",
      { modeId: "a", currentModeId: "b" },
      { modeId: "a" },
      "b",
    ],
    ["modelId", { modelId: "m1" }, { modelId: "m1" }, undefined],
    ["currentModelId", { currentModelId: "m1" }, { modelId: "m1" }, undefined],
    ["both model aliases", { modelId: "m1", currentModelId: "m2" }, { modelId: "m1" }, undefined],
    ["thoughtLevel", { thoughtLevel: "low" }, { thoughtLevel: "low" }, undefined],
    ["a configId/value echo", { configId: "thought_level", value: "high" }, { thoughtLevel: "high" }, undefined],
    [
      "configOptions plus a top-level alias",
      {
        configOptions: [
          { id: "mode", type: "select", currentValue: "plan", options: [{ value: "plan", name: "Plan" }] },
        ],
        modelId: "m1",
      },
      { modeId: "plan", availableModes: [{ id: "plan", name: "Plan", description: null }], modelId: "m1" },
      undefined,
    ],
    ["non-string values", { modeId: 1, modelId: null, thoughtLevel: 2, configId: "mode", value: 3 }, {}, undefined],
  ])("%s", (_name, update, expected, mode) => {
    expect(parseConfigUpdate(update)).toEqual(expected);
    expect(parseModeUpdate(update)).toBe(mode);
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

    const unknownWithParen = getOrchestratorPresetInfo("gemini-pro-orchestrator-foo", "Orchestrator (Foo)");
    expect(unknownWithParen.modelId).toBe("gemini-pro-orchestrator-foo");
    expect(unknownWithParen.shortName).toBe("Foo");
    expect(unknownWithParen.planner.effort).toBe("preset");
    expect(unknownWithParen.executor.effort).toBe("preset");
    expect(unknownWithParen.planner.modelName).not.toMatch(/Gemini|Claude/i);
    expect(unknownWithParen.executor.modelName).not.toMatch(/Gemini|Claude/i);

    const unknownWithPlainName = getOrchestratorPresetInfo("custom-orchestrator", "Custom Orchestrator");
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

  it("compares advertised base IDs against exact normalized catalog IDs", () => {
    const syntheticBaseline = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../fixtures/acp/models-baseline-1.5.25.synthetic.json"), "utf8"),
    ) as {
      _synthetic: boolean;
      agyVersion: string;
      configOptions: Array<{ id: string; options: Array<{ value: string }> }>;
    };
    expect(syntheticBaseline._synthetic).toBe(true);
    expect(syntheticBaseline.agyVersion).toBe(CATALOG_VERIFIED_AGY);

    const baselineIds = syntheticBaseline.configOptions.find((o) => o.id === "model")!.options.map((o) => o.value);
    const baselineDiff = compareCatalog(baselineIds);
    expect(baselineDiff.unknown).toEqual([]);
    for (const id of baselineIds) {
      expect(resolveModelSpec(id).family).not.toBe("unknown");
    }
    const legacySet = new Set(LEGACY_MODEL_IDS);
    for (const id of baselineDiff.neverAdvertised) {
      expect(legacySet.has(id)).toBe(true);
    }
    for (const entry of MODEL_CATALOG) {
      if (!entry.officialModelId) continue;
      expect(baselineIds.includes(entry.officialModelId) || legacySet.has(entry.officialModelId)).toBe(true);
    }

    // Broad substring lookalikes (e.g. a future opus-6 or neon-2) must still report as unknown.
    const drift = compareCatalog(["gemini-4-neon-high", "claude-opus-6-0-medium", "gemini-5-neon"]);
    expect(drift.unknown).toEqual(["claude-opus-6-0", "gemini-5-neon"]);
    expect(drift.neverAdvertised).toContain("claude-opus-5-5");

    expect(isCatalogVersionMatch("1.5.25")).toBe(true);
    expect(isCatalogVersionMatch("1.5.99")).toBe(true);
    expect(isCatalogVersionMatch("1.6.0")).toBe(false);
    expect(isCatalogVersionMatch(undefined)).toBe(false);
  });
});
