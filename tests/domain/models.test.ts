import { describe, expect, it } from "vitest";
import {
  baseModelId,
  extractModelThoughtLevels,
  isClaudeModel,
  isOrchestratorModel,
  isValidEffortLevel,
  quotaPoolForModel,
  VALID_EFFORT_LEVELS,
} from "../../src/domain/models.js";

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
