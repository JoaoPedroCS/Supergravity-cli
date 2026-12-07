import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { Text } from "ink";
import {
  AGY_DEFAULT_BLUE,
  buildShimmerPalette,
  getModelPaletteEntry,
  resolveColorMode,
  resolveModelTheme,
  scaleEffortHex,
  ThemeProvider,
  useTheme,
} from "../../src/ui/theme.js";

describe("theme engine", () => {
  describe("getModelPaletteEntry & resolveModelTheme exact hexes at medium effort", () => {
    const cases: Array<[string, string]> = [
      ["gemini-4-neon", "#FF2E4D"],
      ["gemini-4-hydrogen", "#EEF3FF"],
      ["gemini-4-argon", "#A970FF"],
      ["gemini-4-carbon", "#7A8491"],
      ["orchestrator", "#F7BC1B"],
      ["claude-opus-5-5", "#D9622B"],
      ["claude-fable-5-2", "#E8735A"],
      ["claude-sonnet-5-5", "#F59E0B"],
      ["claude-haiku-5-5", "#FDBA74"],
      ["future-model-9", AGY_DEFAULT_BLUE],
    ];

    it.each(cases)("maps %s to %s", (modelId, expectedHex) => {
      expect(getModelPaletteEntry(modelId).hex).toBe(expectedHex);
      const theme = resolveModelTheme(modelId, "medium", {
        colorMode: "truecolor",
      });
      expect(theme.accent).toBe(expectedHex);
      expect(theme.baseAccent).toBe(expectedHex);
      expect(theme.userBar).toBe(expectedHex);
      expect(theme.supportsTint).toBe(true);
    });

    it("strips effort suffixes via baseModelId", () => {
      expect(getModelPaletteEntry("gemini-4-neon-high").hex).toBe("#FF2E4D");
      expect(getModelPaletteEntry("claude-opus-5-5-xhigh").hex).toBe("#D9622B");
    });
  });

  describe("scaleEffortHex", () => {
    const models = [
      ["gemini-4-neon", "#FF2E4D"],
      ["gemini-4-carbon", "#7A8491"],
      ["gemini-4-hydrogen", "#EEF3FF"],
      ["claude-opus-5-5", "#D9622B"],
    ] as const;

    it.each(models)(
      "produces distinct hexes for low, medium, high, and xhigh on %s (%s)",
      (_name, baseHex) => {
        const low = scaleEffortHex(baseHex, "low");
        const medium = scaleEffortHex(baseHex, "medium");
        const unset = scaleEffortHex(baseHex, undefined);
        const high = scaleEffortHex(baseHex, "high");
        const xhigh = scaleEffortHex(baseHex, "xhigh");

        expect(medium).toBe(baseHex);
        expect(unset).toBe(baseHex);
        expect(new Set([low, medium, high, xhigh]).size).toBe(4);
        for (const hex of [low, medium, high, xhigh]) {
          expect(hex).toMatch(/^#[0-9A-F]{6}$/i);
        }
      },
    );
  });

  describe("resolveColorMode", () => {
    it('returns "none" when NO_COLOR is set and non-empty', () => {
      expect(resolveColorMode({ NO_COLOR: "1", COLORTERM: "truecolor" })).toBe(
        "none",
      );
    });

    it("does not disable color when NO_COLOR is empty string", () => {
      expect(resolveColorMode({ NO_COLOR: "" })).toBe("ansi16");
      expect(resolveColorMode({ NO_COLOR: "", COLORTERM: "truecolor" })).toBe(
        "truecolor",
      );
    });

    it('returns "none" when TERM is dumb', () => {
      expect(resolveColorMode({ TERM: "dumb", COLORTERM: "truecolor" })).toBe(
        "none",
      );
    });

    it('returns "truecolor" when COLORTERM is truecolor or 24bit', () => {
      expect(resolveColorMode({ COLORTERM: "truecolor" })).toBe("truecolor");
      expect(resolveColorMode({ COLORTERM: "24bit" })).toBe("truecolor");
    });

    it('returns "ansi16" when COLORTERM is unset', () => {
      expect(resolveColorMode({})).toBe("ansi16");
    });
  });

  describe("colorMode fallbacks", () => {
    it('returns undefined tokens, empty shimmerPalette, and supportsTint=false under colorMode: "none"', () => {
      const theme = resolveModelTheme("gemini-4-neon", "high", {
        colorMode: "none",
      });
      expect(theme.colorMode).toBe("none");
      expect(theme.accent).toBeUndefined();
      expect(theme.baseAccent).toBeUndefined();
      expect(theme.dimAccent).toBeUndefined();
      expect(theme.userBar).toBeUndefined();
      expect(theme.shimmerPalette).toEqual([]);
      expect(theme.supportsTint).toBe(false);
    });

    it('returns named ANSI fallback and supportsTint=false under colorMode: "ansi16"', () => {
      const unknownTheme = resolveModelTheme("future-model-9", "medium", {
        colorMode: "ansi16",
      });
      expect(unknownTheme.colorMode).toBe("ansi16");
      expect(unknownTheme.accent).toBe("blueBright");
      expect(unknownTheme.baseAccent).toBe("blueBright");
      expect(unknownTheme.userBar).toBe("blueBright");
      expect(unknownTheme.supportsTint).toBe(false);
      expect(unknownTheme.shimmerPalette.length).toBe(2);
    });

    it("builds 5-stepped hexes for truecolor shimmerPalette", () => {
      const palette = buildShimmerPalette("#4285F4", "truecolor", "blueBright");
      expect(palette.length).toBe(5);
      for (const hex of palette) {
        expect(hex).toMatch(/^#[0-9A-F]{6}$/i);
      }
    });
  });

  describe("ThemeProvider & useTheme", () => {
    function ThemeProbe(): React.JSX.Element {
      const theme = useTheme();
      return React.createElement(
        Text,
        null,
        `${theme.modelId}|${theme.accent ?? "none"}|${String(theme.supportsTint)}`,
      );
    }

    it("provides resolved model theme via React context", () => {
      const { lastFrame, unmount } = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-argon", effort: "medium", colorMode: "truecolor" },
          React.createElement(ThemeProbe),
        ),
      );
      expect(lastFrame()).toContain("gemini-4-argon|#A970FF|true");
      unmount();
    });
  });
});
