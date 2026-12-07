import { describe, expect, it } from "vitest";
import { normalizeTurnUsage, turnTotalTokens } from "../../src/acp/usage.js";

describe("normalizeTurnUsage", () => {
  it("drops negative and non-finite numbers", () => {
    expect(normalizeTurnUsage({ inputTokens: -1, outputTokens: 5 })).toEqual({ outputTokens: 5 });
    expect(normalizeTurnUsage({ inputTokens: Number.NaN, thoughtTokens: Infinity })).toEqual({});
  });
  it("keeps valid fields", () => {
    expect(
      normalizeTurnUsage({ inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 4, thoughtTokens: 5, totalTokens: 6 }),
    ).toEqual({ inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 4, thoughtTokens: 5, totalTokens: 6 });
  });
  it("maps non-records to null and undefined to undefined", () => {
    expect(normalizeTurnUsage("x")).toBeNull();
    expect(normalizeTurnUsage(undefined)).toBeUndefined();
  });
});

describe("turnTotalTokens", () => {
  it("falls back to input + output + thought", () => {
    expect(turnTotalTokens({ inputTokens: 10, outputTokens: 5, thoughtTokens: 2 })).toBe(17);
  });
  it("uses the reported total when valid", () => {
    expect(turnTotalTokens({ totalTokens: 40, inputTokens: 10 })).toBe(40);
  });
});
