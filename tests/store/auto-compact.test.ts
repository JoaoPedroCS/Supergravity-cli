import { describe, expect, it } from "vitest";
import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  computeAutoCompactPercent,
  isValidAutoCompactOverride,
  parseAutoCompactOverride,
  resolveAutoCompactWindow,
} from "../../src/store/auto-compact.js";

describe("auto-compact", () => {
  it("defines DEFAULT_AUTO_COMPACT_TOKENS as 400_000", () => {
    expect(DEFAULT_AUTO_COMPACT_TOKENS).toBe(400_000);
  });

  describe("parseAutoCompactOverride", () => {
    it("parses bare positive integer token counts", () => {
      expect(parseAutoCompactOverride("300000")).toEqual({
        kind: "tokens",
        tokens: 300_000,
        normalized: "300000",
      });
      expect(parseAutoCompactOverride("  250000  ")).toEqual({
        kind: "tokens",
        tokens: 250_000,
        normalized: "250000",
      });
    });

    it("parses K and M shorthand with optional decimals", () => {
      expect(parseAutoCompactOverride("300k")).toEqual({
        kind: "tokens",
        tokens: 300_000,
        normalized: "300K",
      });
      expect(parseAutoCompactOverride("300K")).toEqual({
        kind: "tokens",
        tokens: 300_000,
        normalized: "300K",
      });
      expect(parseAutoCompactOverride("0.5k")).toEqual({
        kind: "tokens",
        tokens: 500,
        normalized: "0.5K",
      });
      expect(parseAutoCompactOverride("0.5m")).toEqual({
        kind: "tokens",
        tokens: 500_000,
        normalized: "0.5M",
      });
      expect(parseAutoCompactOverride("1M")).toEqual({
        kind: "tokens",
        tokens: 1_000_000,
        normalized: "1M",
      });
    });

    it("parses integer percentages 1..100", () => {
      expect(parseAutoCompactOverride("80%")).toEqual({
        kind: "percent",
        percent: 80,
        normalized: "80%",
      });
      expect(parseAutoCompactOverride("1%")).toEqual({
        kind: "percent",
        percent: 1,
        normalized: "1%",
      });
      expect(parseAutoCompactOverride("100%")).toEqual({
        kind: "percent",
        percent: 100,
        normalized: "100%",
      });
    });

    it("rejects invalid, non-positive, fractional bare/percent, or non-string inputs", () => {
      const invalidValues: unknown[] = [
        "off",
        "0",
        "-50",
        "-100",
        "-10%",
        "0%",
        "101%",
        "150%",
        "50.5%",
        "12.5",
        "abc",
        "",
        "   ",
        null,
        undefined,
        400000,
        "0K",
        "0M",
        "0.0001K",
        "NaN",
        "Infinity",
        {},
      ];
      for (const raw of invalidValues) {
        expect(parseAutoCompactOverride(raw)).toBeNull();
      }
    });
  });

  describe("isValidAutoCompactOverride", () => {
    it("returns true for valid strings and false otherwise", () => {
      expect(isValidAutoCompactOverride("300000")).toBe(true);
      expect(isValidAutoCompactOverride("300k")).toBe(true);
      expect(isValidAutoCompactOverride("0.5K")).toBe(true);
      expect(isValidAutoCompactOverride("0.5m")).toBe(true);
      expect(isValidAutoCompactOverride("80%")).toBe(true);

      expect(isValidAutoCompactOverride("off")).toBe(false);
      expect(isValidAutoCompactOverride("0")).toBe(false);
      expect(isValidAutoCompactOverride("50.5%")).toBe(false);
      expect(isValidAutoCompactOverride("101%")).toBe(false);
      expect(isValidAutoCompactOverride("")).toBe(false);
      expect(isValidAutoCompactOverride(null)).toBe(false);
      expect(isValidAutoCompactOverride(undefined)).toBe(false);
    });
  });

  describe("resolveAutoCompactWindow", () => {
    it("uses default 400K clamped to model window when override is absent or invalid", () => {
      expect(resolveAutoCompactWindow(1_048_576, undefined)).toEqual({
        windowTokens: 400_000,
        label: "400K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(200_000, undefined)).toEqual({
        windowTokens: 200_000,
        label: "200K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(1_048_576, "off")).toEqual({
        windowTokens: 400_000,
        label: "400K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(0, undefined)).toEqual({
        windowTokens: 0,
        label: "0K",
        isOverride: false,
      });
    });

    it("resolves percent and token overrides and clamps to model window", () => {
      expect(resolveAutoCompactWindow(1_048_576, "80%")).toEqual({
        windowTokens: Math.round(1_048_576 * 0.8),
        label: "80%",
        isOverride: true,
      });
      expect(resolveAutoCompactWindow(1_048_576, "600K")).toEqual({
        windowTokens: 600_000,
        label: "600K",
        isOverride: true,
      });
      expect(resolveAutoCompactWindow(200_000, "600K")).toEqual({
        windowTokens: 200_000,
        label: "600K",
        isOverride: true,
      });
    });
  });

  describe("computeAutoCompactPercent", () => {
    it("computes percent against default and custom auto-compact windows", () => {
      expect(computeAutoCompactPercent({ used: 40_000, size: 1_048_576 })).toBe(10);
      expect(computeAutoCompactPercent({ used: 50_000, size: 200_000 })).toBe(25);
      expect(computeAutoCompactPercent({ used: 100, size: 0 })).toBe(0);
      expect(computeAutoCompactPercent({ used: 300_000, size: 1_048_576 }, "600K")).toBe(50);
      expect(
        computeAutoCompactPercent(
          { used: Math.round(1_048_576 * 0.4), size: 1_048_576 },
          "80%",
        ),
      ).toBe(50);
      expect(computeAutoCompactPercent({ used: 100_000, size: 200_000 }, "600K")).toBe(50);
      expect(computeAutoCompactPercent({ used: 600_000, size: 1_048_576 })).toBe(150);
      expect(computeAutoCompactPercent({ used: 100, size: 0 }, "600K")).toBe(0);
    });
  });
});
