import { describe, expect, it } from "vitest";
import { fuzzyFilter, fuzzyScore } from "../../src/util/fuzzy.js";

describe("fuzzyScore", () => {
  it("returns 0 for an empty query", () => {
    expect(fuzzyScore("", "compact")).toBe(0);
    expect(fuzzyScore("", "")).toBe(0);
  });

  it("matches case-insensitive subsequences and returns null on non-match", () => {
    expect(fuzzyScore("cmp", "compact")).not.toBeNull();
    expect(fuzzyScore("CMP", "compact")).not.toBeNull();
    expect(fuzzyScore("xyz", "compact")).toBeNull();
    expect(fuzzyScore("compact-extra", "compact")).toBeNull();
  });

  it("ranks exact > prefix > boundary > contiguous > sparse subsequence", () => {
    const exact = fuzzyScore("plan", "plan")!;
    const prefix = fuzzyScore("plan", "plan-mode")!;
    const boundary = fuzzyScore("plan", "my-plan")!;
    const contiguous = fuzzyScore("plan", "myplan")!;
    const sparse = fuzzyScore("plan", "p_l_a_n")!;

    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(boundary);
    expect(boundary).toBeGreaterThan(contiguous);
    expect(contiguous).toBeGreaterThan(sparse);
  });

  it("prefers word/slash/hyphen boundary matches over earlier non-boundary matches", () => {
    const boundaryScore = fuzzyScore("plan", "ap-plan")!;
    const nonBoundaryScore = fuzzyScore("plan", "applan")!;
    expect(boundaryScore).toBeGreaterThan(nonBoundaryScore);
  });
});

describe("fuzzyFilter", () => {
  it("preserves input order on empty query", () => {
    const items = [{ name: "zebra" }, { name: "alpha" }, { name: "mango" }];
    const result = fuzzyFilter(items, "", (item) => item.name);
    expect(result).toEqual(items);
    expect(result).not.toBe(items);
  });

  it("filters and sorts by descending score with stable tie-breaking", () => {
    const items = [
      { name: "p_l_a_n" },
      { name: "my-plan" },
      { name: "other" },
      { name: "plan-mode" },
      { name: "plan" },
    ];
    const result = fuzzyFilter(items, "plan", (item) => item.name);
    expect(result.map((i) => i.name)).toEqual([
      "plan",
      "plan-mode",
      "my-plan",
      "p_l_a_n",
    ]);
  });
});
