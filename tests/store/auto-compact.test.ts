import { describe, expect, it } from "vitest";
import {
  DEFAULT_AUTO_COMPACT_TOKENS,
  computeAutoCompactPercent,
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

  describe("resolveAutoCompactWindow", () => {
    it("uses default 400K clamped to model window when override is absent or invalid", () => {
      expect(resolveAutoCompactWindow(1_048_576, null)).toEqual({
        windowTokens: 400_000,
        label: "400K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(200_000, null)).toEqual({
        windowTokens: 200_000,
        label: "200K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(1_048_576, parseAutoCompactOverride("off"))).toEqual({
        windowTokens: 400_000,
        label: "400K",
        isOverride: false,
      });
      expect(resolveAutoCompactWindow(0, null)).toEqual({
        windowTokens: 0,
        label: "0K",
        isOverride: false,
      });
    });

    it("resolves percent and token overrides and clamps to model window", () => {
      expect(resolveAutoCompactWindow(1_048_576, parseAutoCompactOverride("80%"))).toEqual({
        windowTokens: Math.round(1_048_576 * 0.8),
        label: "80%",
        isOverride: true,
      });
      expect(resolveAutoCompactWindow(1_048_576, parseAutoCompactOverride("600K"))).toEqual({
        windowTokens: 600_000,
        label: "600K",
        isOverride: true,
      });
      expect(resolveAutoCompactWindow(200_000, parseAutoCompactOverride("600K"))).toEqual({
        windowTokens: 200_000,
        label: "600K",
        isOverride: true,
      });
    });
  });

  describe("computeAutoCompactPercent", () => {
    it("computes percent of the auto-compact window", () => {
      expect(computeAutoCompactPercent(300_000, 600_000)).toBe(50);
      expect(computeAutoCompactPercent(40_000, 400_000)).toBe(10);
      expect(computeAutoCompactPercent(600_000, 400_000)).toBe(150);
    });

    it("returns 0 when the window is not positive", () => {
      expect(computeAutoCompactPercent(100, 0)).toBe(0);
      expect(computeAutoCompactPercent(100, -5)).toBe(0);
    });
  });
});
