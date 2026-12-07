import { describe, expect, it } from "vitest";
import { extractSessionMetadata, parseSessionConfig } from "../../src/acp/session-config.js";

describe("parseSessionConfig", () => {
  it("flattens grouped options for mode, model and thought level", () => {
    const parsed = parseSessionConfig([
      {
        id: "model",
        type: "select",
        currentValue: "m1",
        options: [
          { group: "A", options: [{ value: "m1", name: "M1", description: "first" }] },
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
