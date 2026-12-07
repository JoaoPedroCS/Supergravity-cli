import { describe, expect, it } from "vitest";
import {
  formatCachedTokens,
  formatContextPercent,
  formatExactTokens,
  formatLastTurnLine,
  formatSessionTotalsLine,
  formatTokenCount,
  severityColor,
} from "../../src/ui/token-format.js";

describe("token-format", () => {
  it("formatTokenCount", () => {
    expect(formatTokenCount(340)).toBe("340");
    expect(formatTokenCount(1200)).toBe("1.2k");
    expect(formatTokenCount(14200)).toBe("14.2k");
    expect(formatTokenCount(1048576)).toBe("1048k");
    expect(formatTokenCount(1048000)).toBe("1048k");
  });
  it("exact / percent / cached", () => {
    expect(formatExactTokens(1234567)).toBe("1,234,567");
    expect(formatContextPercent(1, 0)).toBe("0");
    expect(formatContextPercent(50, 100)).toBe("50");
    expect(formatCachedTokens(10, 0)).toBe("10 cached");
    expect(formatCachedTokens(10, 5)).toBe("15 cached (10 read, 5 write)");
  });
  it("severityColor", () => {
    expect(severityColor(95)).toBe("red");
    expect(severityColor(80)).toBe("yellow");
    expect(severityColor(79)).toBeUndefined();
  });
  it("last turn and session totals lines", () => {
    expect(formatLastTurnLine(null)).toBe("Last turn: No completed turns yet");
    expect(formatLastTurnLine({ inputTokens: 1000, outputTokens: 5 })).toBe(
      "Last turn: 1,000 in · 5 out · 0 thought · 0 cached",
    );
    expect(
      formatSessionTotalsLine({
        turns: 1, inputTokens: 1, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 4, totalTokens: 0,
      }),
    ).toBe("Session totals (1 turn): 1 in · 2 out · 4 thought · 3 cached");
  });
});
