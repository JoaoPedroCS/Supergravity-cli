import { describe, expect, it } from "vitest";
import { buildHeatmapGrid, intensityGlyph } from "../../src/ui/settings/heatmap.js";
import { formatLocalDateKey } from "../../src/store/local-stats.js";

// Wednesday 2026-07-15, local noon.
const NOW = new Date(2026, 6, 15, 12).getTime();
const key = (daysAgo: number): string =>
  formatLocalDateKey(new Date(2026, 6, 15 - daysAgo, 12).getTime());

describe("intensityGlyph", () => {
  it("maps token ratio to glyph buckets", () => {
    expect(intensityGlyph(0, 100)).toBe("·");
    expect(intensityGlyph(10, 0)).toBe("·");
    expect(intensityGlyph(25, 100)).toBe("░");
    expect(intensityGlyph(50, 100)).toBe("▒");
    expect(intensityGlyph(75, 100)).toBe("▓");
    expect(intensityGlyph(100, 100)).toBe("█");
  });
});

describe("buildHeatmapGrid", () => {
  it("builds 7 rows with future days blank and today's intensity in its weekday row", () => {
    const grid = buildHeatmapGrid(
      [
        { dateKey: key(0), tokens: 100, turns: 1 },
        { dateKey: key(7), tokens: 25, turns: 1 },
      ],
      2,
      7,
      NOW,
    );
    expect(grid).toHaveLength(7);
    // Today is Wednesday (row 3), last week column.
    expect(grid[3]).toBe("░█");
    // Thursday..Saturday of the current week are in the future.
    expect(grid[4]).toBe("· ");
    expect(grid[6]).toBe("· ");
  });

  it("collapses to a single row of weekly totals when rowsCount is 1", () => {
    const grid = buildHeatmapGrid(
      [
        { dateKey: key(0), tokens: 100, turns: 1 },
        { dateKey: key(8), tokens: 50, turns: 1 },
      ],
      2,
      1,
      NOW,
    );
    expect(grid).toEqual(["▒█"]);
  });

  it("clamps maxWeeks to 1..53", () => {
    expect(buildHeatmapGrid([], 0, 1, NOW)[0]).toHaveLength(1);
    expect(buildHeatmapGrid([], 500, 1, NOW)[0]).toHaveLength(53);
  });
});
