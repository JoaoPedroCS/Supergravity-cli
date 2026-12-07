import { describe, expect, it } from "vitest";
import { errorMessage, isFiniteNonNegative, isRecord } from "../../src/util/guards.js";

describe("isRecord", () => {
  it("accepts plain objects only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
  });
});

describe("isFiniteNonNegative", () => {
  it("accepts finite numbers >= 0", () => {
    expect(isFiniteNonNegative(0)).toBe(true);
    expect(isFiniteNonNegative(3.5)).toBe(true);
    expect(isFiniteNonNegative(-1)).toBe(false);
    expect(isFiniteNonNegative(Number.NaN)).toBe(false);
    expect(isFiniteNonNegative(Infinity)).toBe(false);
    expect(isFiniteNonNegative("1")).toBe(false);
  });
});

describe("errorMessage", () => {
  it("handles Error, message objects and other values", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage({ message: "obj" })).toBe("obj");
    expect(errorMessage(42)).toBe("42");
    expect(errorMessage({ message: 1 })).toBe("[object Object]");
  });
});
