import { agyFixtures, checkAgyPayload } from "../helpers/agy-contract.js";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  asBuilderSessionId,
  asPlannerSessionId,
  parseAbsolutePath,
  parseSessionId,
  parseSlotId,
  parseTaskId,
  parseWorkspaceRoot,
  requireAbsolutePath,
  requireSessionId,
  requireSlotId,
  requireTaskId,
  requireWorkspaceRoot,
  type AbsolutePath,
  type BuilderSessionId,
  type PlannerSessionId,
  type SessionId,
  type SlotId,
  type TaskId,
  type WorkspaceRoot,
} from "../../src/domain/ids.js";
import { parseAccountTier, parseInitializeResponse } from "../../src/acp/agent-info.js";
import type { OrchestratorManager } from "../../src/acp/orchestrator.js";
import type { LocalOpenSessionsStore } from "../../src/store/local-open-sessions.js";
import type { SessionStore } from "../../src/store/session-store.js";
import { absPath, sid } from "../helpers/ids.js";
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
  quotaPoolForModel,
  resolveModelSpec,
  VALID_EFFORT_LEVELS,
} from "../../src/domain/models.js";
import { type SessionState } from "../../src/types/acp.js";
import {
  getDefaultEffortForModel,
  getEffortDescription,
  getEffortLevelsForModel,
  getOrchestratorPresetInfo,
} from "../../src/ui/effort-catalog.js";

import { createConnectedClient } from "../helpers/fake-agy.js";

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

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("s-1"),
    cwd: absPath("/workspace/app"),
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

  it.each([
    "gemini-4-neon-preview-high",
    "custom-gemini-4-carbon",
    "claude-opus-6-0-medium",
    "claude-sonnet-5-5-preview",
    "gemini-pro-orchestrator-neon-2",
  ])("uses the fallback spec and no catalog default for %s", (id) => {
    expect(compareCatalog([id, baseModelId(id)]).unknown).toEqual([baseModelId(id)]);
    expect(resolveModelSpec(id)).toEqual(resolveModelSpec(""));
    expect(getDefaultEffortForModel(id)).toBeNull();
  });

  it.each([
    [" CLAUDE-OPUS-5-5-MAX ", "opus", "medium"],
    ["claude-opus", "opus", "high"],
    ["claude-haiku-4-5", "haiku", "high"],
    ["claude-fable", "fable", "high"],
    ["orchestrator", "orchestrator", null],
  ] as const)("recognizes the supported spelling %s in both catalog paths", (id, family, effort) => {
    expect(compareCatalog([id]).unknown).toEqual([]);
    expect(resolveModelSpec(id).family).toBe(family);
    expect(getDefaultEffortForModel(id)).toBe(effort);
  });

  it("keeps fork and live model lists session-local while logging drift once per connection", async () => {
    const log = vi.fn();
    const catalog = (value: string) => ({
      configOptions: [{ id: "model", type: "select", currentValue: value, options: [{ value, name: value }] }],
    });
    const { client, server, store } = createConnectedClient(
      {
        onSessionNew: (msg, child) => child.respond(msg.id!, { sessionId: "source" }),
        onSessionFork: (msg, child) =>
          child.respond(msg.id!, {
            sessionId: "copy",
            ...catalog("gemini-4-neon-preview"),
            models: {
              currentModelId: "gemini-4-neon-preview-low",
              availableModels: [{ modelId: "gemini-4-neon-preview-low", name: "Preview (low)" }],
            },
          }),
        onSessionLoad: (msg, child) =>
          child.respond(msg.id!, msg.params?.sessionId === "copy" ? {} : catalog("gemini-4-carbon")),
      },
      { debugLogger: { filePath: "test", log, close: vi.fn(), redact: vi.fn() } },
    );
    await client.start();
    try {
      const source = await client.createSession(absPath("/repo"));
      server.children[0]!.notify("session/update", {
        sessionId: source,
        update: { sessionUpdate: "config_option_update", ...catalog("claude-opus-6-0") },
      });
      await vi.waitFor(() => expect(store.getSession(source)?.availableModels[0]?.modelId).toBe("claude-opus-6-0"));
      const copy = await client.forkSession(source);
      const loadedId = sid("loaded");
      await client.loadSession(loadedId, absPath("/repo"));
      expect(store.getSession(loadedId)?.availableModels[0]?.modelId).toBe("gemini-4-carbon");
      expect(store.getSession(copy)?.availableModels[0]?.modelId).toBe("gemini-4-neon-preview");
      expect(store.getSession(copy)?.modelThoughtLevels?.["gemini-4-neon-preview"]).toEqual(["low"]);
      expect(log.mock.calls.filter(([, payload]) => payload.event === "catalog_drift")).toEqual([
        ["app", expect.objectContaining({ unknown: ["claude-opus-6-0"] })],
      ]);
    } finally {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    }
  });

  const fixtureDir = path.join(__dirname, "../fixtures/acp");
  const captures = fs.readdirSync(fixtureDir).filter((name) => /^models-\d+\.\d+\.\d+\.json$/.test(name));
  const baseline = `models-baseline-${CATALOG_VERIFIED_AGY}.synthetic.json`;
  it.each(captures.length ? captures : [baseline])("compares advertised base IDs in %s", (filename) => {
    const fixture = JSON.parse(fs.readFileSync(path.join(fixtureDir, filename), "utf8")) as {
      _synthetic?: boolean;
      agyVersion?: string;
      models: { availableModels: Array<{ modelId: string }> };
      configOptions: Array<{ id: string; options: Array<{ value: string }> }>;
    };
    if (filename === baseline) {
      expect(fixture._synthetic).toBe(true);
      expect(fixture.agyVersion).toBe(CATALOG_VERIFIED_AGY);
    } else {
      expect(fixture._synthetic).not.toBe(true);
    }

    const sources = {
      "models.availableModels": fixture.models.availableModels.map((model) => model.modelId),
      configOptions: fixture.configOptions.find((option) => option.id === "model")?.options.map((o) => o.value) ?? [],
    };
    const legacySet = new Set(LEGACY_MODEL_IDS);
    for (const [source, ids] of Object.entries(sources)) {
      const { unknown, neverAdvertised } = compareCatalog(ids);
      expect.soft(unknown, `${source} unknown`).toEqual([]);
      const missing = neverAdvertised.filter((id) => !legacySet.has(id));
      expect.soft(missing, `${source} missing`).toEqual([]);
      for (const id of ids) {
        expect.soft(resolveModelSpec(id).family, `${source} ${id}`).not.toBe("unknown");
      }
    }

    const drift = compareCatalog(["gemini-4-neon-high", "claude-opus-6-0-medium", "gemini-5-neon"]);
    expect(drift.unknown).toEqual(["claude-opus-6-0", "gemini-5-neon"]);
    expect(drift.neverAdvertised).toContain("claude-opus-5-5");

    expect(isCatalogVersionMatch("1.5.25")).toBe(true);
    expect(isCatalogVersionMatch("1.5.99")).toBe(true);
    expect(isCatalogVersionMatch("1.6.0")).toBe(false);
    expect(isCatalogVersionMatch(undefined)).toBe(false);
  });
});

describe("domain/ids opaque types and constructors", () => {
  it.each([
    ["empty string", ""],
    ["whitespace only", "   \t "],
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["object", {}],
    ["NUL byte", "s-1\0x"],
    ["newline", "s-1\nx"],
    ["carriage return", "s-1\rx"],
    ["__proto__", "__proto__"],
    ["constructor", "constructor"],
    ["prototype", "prototype"],
  ] as const)("rejects invalid opaque ID input: %s", (_label, raw) => {
    expect(parseSessionId(raw)).toBeNull();
    expect(parseTaskId(raw)).toBeNull();
    expect(parseSlotId(raw)).toBeNull();
    expect(() => requireSessionId(raw)).toThrow(/Invalid sessionId/);
    expect(() => requireTaskId(raw)).toThrow(/Invalid taskId/);
    expect(() => requireSlotId(raw)).toThrow(/Invalid slotId/);
  });

  it("preserves valid opaque IDs byte-for-byte", () => {
    const raw = "  opaque:ID/123+foo=bar  ";
    expect(parseSessionId(raw)).toBe(raw);
    expect(parseTaskId(raw)).toBe(raw);
    expect(parseSlotId(raw)).toBe(raw);
    expect(requireSessionId(raw)).toBe(raw);
    expect(requireTaskId(raw)).toBe(raw);
    expect(requireSlotId(raw)).toBe(raw);
  });

  it("narrows validated session IDs to planner or builder only when role matches", () => {
    const plain = requireSessionId("sess-ordinary");
    expect(asPlannerSessionId(plain, undefined)).toBeNull();
    expect(asBuilderSessionId(plain, undefined)).toBeNull();
    expect(asPlannerSessionId(plain, "builder")).toBeNull();
    expect(asBuilderSessionId(plain, "planner")).toBeNull();
    expect(asPlannerSessionId(plain, "planner")).toBe(plain);
    expect(asBuilderSessionId(plain, "builder")).toBe(plain);
  });

  it.each([
    ["POSIX absolute", "/repo/sub", "linux", true],
    ["POSIX relative", "repo/sub", "linux", false],
    ["POSIX dot", ".", "linux", false],
    ["POSIX empty", "", "linux", false],
    ["POSIX NUL", "/repo\0sub", "linux", false],
    ["POSIX __proto__", "__proto__", "linux", false],
    ["Windows drive", "C:\\repo\\sub", "win32", true],
    ["Windows UNC", "\\\\server\\share\\repo", "win32", true],
    ["Windows relative", "repo\\sub", "win32", false],
    ["Windows drive-relative", "C:repo", "win32", false],
    ["non-string", 123, "linux", false],
  ] as const)("validates AbsolutePath and WorkspaceRoot (%s)", (_label, raw, platform, valid) => {
    if (valid) {
      expect(parseAbsolutePath(raw, platform)).toBe(raw);
      expect(parseWorkspaceRoot(raw, platform)).toBe(raw);
      expect(requireAbsolutePath(raw, "path", platform)).toBe(raw);
      expect(requireWorkspaceRoot(raw, "root", platform)).toBe(raw);
    } else {
      expect(parseAbsolutePath(raw, platform)).toBeNull();
      expect(parseWorkspaceRoot(raw, platform)).toBeNull();
      expect(() => requireAbsolutePath(raw, "path", platform)).toThrow(/Invalid path/);
      expect(() => requireWorkspaceRoot(raw, "root", platform)).toThrow(/Invalid root/);
    }
  });

  it("enforces opaque brand separation at compile time", () => {
    const acceptSession = (id: SessionId): string => id;
    const acceptPlanner = (id: PlannerSessionId): string => id;
    const acceptBuilder = (id: BuilderSessionId): string => id;
    const acceptTask = (id: TaskId): string => id;
    const acceptSlot = (id: SlotId): string => id;
    const acceptAbsPath = (p: AbsolutePath): string => p;
    const acceptWorkspaceRoot = (r: WorkspaceRoot): string => r;

    const sessionId = requireSessionId("s-1");
    const plannerId = asPlannerSessionId(sessionId, "planner");
    const builderId = asBuilderSessionId(requireSessionId("b-1"), "builder");
    const taskId = requireTaskId("task-1");
    const slotId = requireSlotId("slot-1");
    const absPath = requireAbsolutePath("/repo/sub", "folder", "linux");
    const workspaceRoot = requireWorkspaceRoot("/repo", "root", "linux");

    expect(acceptSession(sessionId)).toBe("s-1");
    expect(acceptSession(plannerId)).toBe("s-1");
    expect(acceptSession(builderId)).toBe("b-1");
    expect(acceptPlanner(plannerId)).toBe("s-1");
    expect(acceptBuilder(builderId)).toBe("b-1");
    expect(acceptTask(taskId)).toBe("task-1");
    expect(acceptSlot(slotId)).toBe("slot-1");
    expect(acceptAbsPath(absPath)).toBe("/repo/sub");
    expect(acceptAbsPath(workspaceRoot)).toBe("/repo");
    expect(acceptWorkspaceRoot(workspaceRoot)).toBe("/repo");

    // Compile-time negative cases for mixed IDs and paths
    const checkNegativeTypes = () => {
      // @ts-expect-error raw string is not SessionId
      acceptSession("raw");
      // @ts-expect-error ordinary SessionId is not PlannerSessionId
      acceptPlanner(sessionId);
      // @ts-expect-error ordinary SessionId is not BuilderSessionId
      acceptBuilder(sessionId);
      // @ts-expect-error BuilderSessionId is not PlannerSessionId
      acceptPlanner(builderId);
      // @ts-expect-error PlannerSessionId is not BuilderSessionId
      acceptBuilder(plannerId);
      // @ts-expect-error TaskId is not SessionId
      acceptSession(taskId);
      // @ts-expect-error SlotId is not SessionId
      acceptSession(slotId);
      // @ts-expect-error SessionId is not TaskId
      acceptTask(sessionId);
      // @ts-expect-error SlotId is not TaskId
      acceptTask(slotId);
      // @ts-expect-error SessionId is not SlotId
      acceptSlot(sessionId);
      // @ts-expect-error TaskId is not SlotId
      acceptSlot(taskId);
      // @ts-expect-error raw string is not AbsolutePath
      acceptAbsPath("/repo");
      // @ts-expect-error raw string is not WorkspaceRoot
      acceptWorkspaceRoot("/repo");
      // @ts-expect-error AbsolutePath (session folder) is not WorkspaceRoot
      acceptWorkspaceRoot(absPath);
      // @ts-expect-error SessionId is not AbsolutePath
      acceptAbsPath(sessionId);
      // @ts-expect-error AbsolutePath is not SessionId
      acceptSession(absPath);

      const checkInterfaces = (
        store: SessionStore,
        openSessions: LocalOpenSessionsStore,
        orchestrator: OrchestratorManager,
      ) => {
        // @ts-expect-error TaskId cannot be passed to SessionStore.getSession
        store.getSession(taskId);
        // @ts-expect-error SlotId cannot be passed to SessionStore.getSession
        store.getSession(slotId);
        // @ts-expect-error raw string cannot be passed to SessionStore.setActiveSession
        store.setActiveSession("s-1");
        // @ts-expect-error AbsolutePath (session folder) cannot be passed as WorkspaceRoot
        openSessions.getForWorkspace(absPath);
        // @ts-expect-error SessionId cannot be passed as SlotId to bindParentSession
        orchestrator.bindParentSession(sessionId, plannerId);
        // @ts-expect-error ordinary SessionId cannot be passed as PlannerSessionId to bindParentSession
        orchestrator.bindParentSession(slotId, sessionId);
        // @ts-expect-error BuilderSessionId cannot be passed as PlannerSessionId to getBuildersForParent
        orchestrator.getBuildersForParent(builderId);
        // @ts-expect-error PlannerSessionId cannot be passed as BuilderSessionId to getBuilderWarmRemainingSeconds
        orchestrator.getBuilderWarmRemainingSeconds(plannerId);
        // @ts-expect-error SessionId cannot be passed to unbindSlot
        orchestrator.unbindSlot(sessionId);
      };
      expect(typeof checkInterfaces).toBe("function");
    };
    expect(typeof checkNegativeTypes).toBe("function");
  });
});

describe("recorded agy contract", () => {
  const directory = path.join(__dirname, "../fixtures/acp");
  it("classifies every ACP capture and validates it before replay", () => {
    const files = fs.readdirSync(directory).filter((name) => name.endsWith(".json"));
    expect(files.sort()).toEqual(Object.keys(agyFixtures).sort());
    for (const [name, check] of Object.entries(agyFixtures)) {
      check(JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")), name);
    }
  });

  it.each([
    ["initialize", { protocolVersion: "1" }, "protocolVersion"],
    [
      "session/new",
      { sessionId: "s", models: { currentModelId: "m", availableModels: [{}] } },
      "models.availableModels[0].modelId",
    ],
    ["session/fork", {}, "sessionId"],
    ["session/update", { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t" } }, "update.title"],
    ["session/list", { sessions: {} }, "sessions"],
    [
      "session/update",
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text" } } },
      "update.content.text",
    ],
    [
      "session/update",
      { sessionId: "s", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: 1 }] } },
      "update.availableCommands[0].name",
    ],
  ] as const)("checks %s against %j at %s", (method, payload, field) => {
    expect(() => checkAgyPayload(method, payload)).toThrow(`${method}.${field}`);
  });

  it("requires an RPC envelope only for captured notifications", () => {
    const validate = agyFixtures["load-after-external-turn.json"];
    expect(() => validate({ updates: [{ sessionUpdate: "tool_call" }] }, "capture")).toThrow(
      "capture.updates[0].jsonrpc",
    );
  });
});
