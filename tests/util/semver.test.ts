import { describe, expect, it } from "vitest";
import { compareSemver, extractVersion, parseSemver } from "../../src/util/semver.js";

describe("semver", () => {
  it("compares numerically", () => {
    expect(compareSemver("1.5.22", "1.5.3")).toBeGreaterThan(0);
    expect(compareSemver("1.5.3", "1.5.22")).toBeLessThan(0);
    expect(compareSemver("1.5.3", "1.5.3")).toBe(0);
    expect(compareSemver("x", "1.0.0")).toBe(0);
    // A leading "v" must not turn a version gate into "equal".
    expect(compareSemver("v1.5.20", "1.5.22")).toBeLessThan(0);
    expect(parseSemver("v1.5.20")).toEqual([1, 5, 20]);
  });
  it("parses and extracts", () => {
    expect(parseSemver(" 1.2.3-beta")).toEqual([1, 2, 3]);
    expect(parseSemver("nope")).toBeNull();
    expect(extractVersion("agy v1.5.22 ok")).toBe("1.5.22");
    expect(extractVersion("none")).toBeUndefined();
  });
});
