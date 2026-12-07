import { describe, expect, it } from "vitest";
import { fitLayout } from "../../src/ui/fit-layout.js";

const rows = { a: 9, b: 6, c: 4 } as const;
const measure = (l: keyof typeof rows): number => rows[l];
const candidates = ["a", "b", "c"] as const;

describe("fitLayout", () => {
  it("picks the first candidate that fits the budget", () => {
    expect(fitLayout(candidates, measure, 5)).toBe("c");
    expect(fitLayout(candidates, measure, 6)).toBe("b");
    expect(fitLayout(candidates, measure, 9.9)).toBe("a");
  });

  it("returns the first candidate for undefined or non-finite budgets", () => {
    expect(fitLayout(candidates, measure, undefined)).toBe("a");
    expect(fitLayout(candidates, measure, Number.NaN)).toBe("a");
    expect(fitLayout(candidates, measure, Infinity)).toBe("a");
  });

  it("returns the last candidate when nothing fits", () => {
    expect(fitLayout(candidates, measure, 2)).toBe("c");
    expect(fitLayout(candidates, measure, -3)).toBe("c");
  });
});
