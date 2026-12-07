import { describe, expect, it } from "vitest";
import {
  getSessionPillForeground,
  normalizeSessionColor,
  resolveValidSessionColor,
  SESSION_ACCENT_COLORS,
} from "../../src/ui/session-colors.js";

describe("session-colors (#38)", () => {
  it("exposes the 7 supported Ink accent colors", () => {
    expect(SESSION_ACCENT_COLORS).toEqual([
      "cyan",
      "green",
      "yellow",
      "magenta",
      "blue",
      "red",
      "white",
    ]);
  });

  it("normalizes valid colors, default/reset, and rejects unknown values", () => {
    for (const color of SESSION_ACCENT_COLORS) {
      expect(normalizeSessionColor(color)).toBe(color);
      expect(normalizeSessionColor(`  ${color.toUpperCase()}  `)).toBe(color);
    }

    expect(normalizeSessionColor("default")).toBe("default");
    expect(normalizeSessionColor("  DEFAULT ")).toBe("default");
    expect(normalizeSessionColor("reset")).toBe("default");
    expect(normalizeSessionColor("  ReSeT  ")).toBe("default");

    expect(normalizeSessionColor("")).toBeNull();
    expect(normalizeSessionColor("   ")).toBeNull();
    expect(normalizeSessionColor("purple")).toBeNull();
    expect(normalizeSessionColor("#ff00ff")).toBeNull();
    expect(normalizeSessionColor("brightCyan")).toBeNull();
  });

  it("resolves only valid palette colors for UI rendering", () => {
    expect(resolveValidSessionColor("magenta")).toBe("magenta");
    expect(resolveValidSessionColor("  CYAN ")).toBe("cyan");
    expect(resolveValidSessionColor("default")).toBeUndefined();
    expect(resolveValidSessionColor("reset")).toBeUndefined();
    expect(resolveValidSessionColor("invalid")).toBeUndefined();
    expect(resolveValidSessionColor(undefined)).toBeUndefined();
  });

  it("picks a readable pill foreground for every color", () => {
    for (const c of ["cyan", "green", "yellow", "white"] as const) {
      expect(getSessionPillForeground(c)).toBe("black");
    }
    for (const c of ["magenta", "blue", "red"] as const) {
      expect(getSessionPillForeground(c)).toBe("white");
    }
  });
});
