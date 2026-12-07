import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import {
  buildOccupancyGrid,
  type GridCell,
  ContextPanel,
} from "../../src/ui/ContextPanel.js";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Context Session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

const GLYPHS = { used: "█", threshold: "┆", free: "░" } as const;
const toLines = (grid: readonly (readonly GridCell[])[]): string[] =>
  grid.map((row) => row.map((cell) => GLYPHS[cell]).join(""));

describe("buildOccupancyGrid", () => {
  it("builds a default 20x3 (60-cell) grid proportional to occupancy", () => {
    const empty = toLines(buildOccupancyGrid(0, 1_000_000, 1_000_000));
    expect(empty).toHaveLength(3);
    expect(empty.every((row) => Array.from(row).length === 20)).toBe(true);
    expect(empty.join("")).toBe("░".repeat(60));

    const quarter = toLines(buildOccupancyGrid(250_000, 1_000_000, 1_000_000));
    expect(quarter).toHaveLength(3);
    const quarterChars = Array.from(quarter.join(""));
    expect(quarterChars.filter((c) => c === "█")).toHaveLength(15);
    expect(quarterChars.filter((c) => c === "░")).toHaveLength(45);
    expect(quarterChars.filter((c) => c === "┆")).toHaveLength(0);

    const full = toLines(buildOccupancyGrid(1_000_000, 1_000_000, 1_000_000));
    expect(full.join("")).toBe("█".repeat(60));
  });

  it("places a threshold marker (┆) when autoCompactWindow is distinct from 100% and omits it at 100%", () => {
    // 40% auto-compact threshold (400K / 1M), 25% used
    const withThreshold = toLines(buildOccupancyGrid(250_000, 1_000_000, 400_000));
    const chars = Array.from(withThreshold.join(""));
    expect(chars).toHaveLength(60);
    expect(chars.filter((c) => c === "█")).toHaveLength(15);
    expect(chars.filter((c) => c === "┆")).toHaveLength(1);
    expect(chars.indexOf("┆")).toBe(24);
    expect(chars.filter((c) => c === "░")).toHaveLength(44);

    // 200K model window with autoCompactWindow clamped to 200K (== 100%) -> no marker
    const noMarker = toLines(buildOccupancyGrid(50_000, 200_000, 200_000));
    expect(noMarker.join("")).not.toContain("┆");
  });

  it("supports compact 20x1 grid and guards invalid/zero sizes safely", () => {
    const compact = buildOccupancyGrid(500_000, 1_000_000, 1_000_000, 20, 1);
    expect(compact).toHaveLength(1);
    expect(toLines(compact)[0]).toBe("█".repeat(10) + "░".repeat(10));

    const zeroSize = buildOccupancyGrid(100, 0, 400_000);
    expect(zeroSize).toHaveLength(3);
    expect(toLines(zeroSize).join("")).toBe("░".repeat(60));
  });

  it("returns semantic cells rather than glyphs", () => {
    expect(buildOccupancyGrid(500, 1000, 800, 10, 1)).toEqual([
      [
        "used", "used", "used", "used", "used",
        "free", "free", "free", "threshold", "free",
      ],
    ]);
  });
});

describe("<ContextPanel />", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders model name, occupancy grid, used/size %, free space tokens & %, and Auto-compact line without invented categories", async () => {
    const session = makeSession({
      contextUsage: { used: 300_000, size: 1_048_576 },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ContextPanel, {
          session,
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Context Usage — Gemini 2.5 Pro");
    expect(frame).toContain("Esc Close");
    expect(frame).toContain("█");
    expect(frame).toContain("░");
    expect(frame).toContain("┆");
    expect(frame).toContain("300,000 / 1,048,576 tokens (28.6%)");
    expect(frame).toContain("Free: 748,576 tokens (71.4%)");
    expect(frame).toContain("75% of auto-compact (400K) · model window 1M");
    expect(frame).toContain("No completed turns yet");

    // Must never invent unexposed category breakdowns
    expect(frame).not.toMatch(/System prompt|MCP tools|Memory files|System tools/i);
  });

  it("respects launchAutoCompact with custom note and ignores invalid overrides", async () => {
    const session = makeSession({
      contextUsage: { used: 300_000, size: 1_048_576 },
    });

    let customInst!: ReturnType<typeof render>;
    await act(async () => {
      customInst = render(
        React.createElement(ContextPanel, {
          session,
          launchAutoCompact: parseAutoCompactOverride("600K"),
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });
    const customFrame = customInst.lastFrame() ?? "";
    expect(customFrame).toContain("50% of auto-compact (600K)");
    expect(customFrame.toLowerCase()).toContain("custom");
    await act(async () => {
      customInst.unmount();
    });

    let invalidInst!: ReturnType<typeof render>;
    await act(async () => {
      invalidInst = render(
        React.createElement(ContextPanel, {
          session,
          launchAutoCompact: parseAutoCompactOverride("off"),
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });
    const invalidFrame = invalidInst.lastFrame() ?? "";
    expect(invalidFrame).toContain("75% of auto-compact (400K)");
    expect(invalidFrame.toLowerCase()).not.toContain("custom");
    await act(async () => {
      invalidInst.unmount();
    });

    const pctSession = makeSession({
      contextUsage: { used: Math.round(1_048_576 * 0.4), size: 1_048_576 },
    });
    let pctInst!: ReturnType<typeof render>;
    await act(async () => {
      pctInst = render(
        React.createElement(ContextPanel, {
          session: pctSession,
          launchAutoCompact: parseAutoCompactOverride("80%"),
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });
    const pctFrame = pctInst.lastFrame() ?? "";
    expect(pctFrame).toContain("50% of auto-compact (80%)");
    expect(pctFrame.toLowerCase()).toContain("custom");
  });

  it("shows real ACP turnUsage breakdown and sessionUsage totals when present", async () => {
    const session = makeSession({
      contextUsage: { used: 25_000, size: 100_000 },
      turnUsage: {
        inputTokens: 1500,
        outputTokens: 300,
        thoughtTokens: 90,
        cachedReadTokens: 700,
        cachedWriteTokens: 100,
        totalTokens: 1800,
      },
      sessionUsage: {
        turns: 2,
        inputTokens: 2500,
        outputTokens: 500,
        thoughtTokens: 140,
        cachedReadTokens: 1200,
        cachedWriteTokens: 100,
        totalTokens: 3000,
      },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ContextPanel, {
          session,
          columns: 100,
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Last turn:");
    expect(frame).toContain("1,500 in");
    expect(frame).toContain("300 out");
    expect(frame).toContain("90 thought");
    expect(frame).toContain("800 cached (700 read, 100 write)");
    expect(frame).toContain("Session totals (2 turns):");
    expect(frame).toContain("2,500 in");
    expect(frame).toContain("500 out");
    expect(frame).toContain("140 thought");
    expect(frame).toContain("1,300 cached");
  });

  it("handles contextUsage: null and size <= 0 gracefully", async () => {
    const session = makeSession({
      contextUsage: null,
      turnUsage: null,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ContextPanel, {
          session,
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Context Usage — Gemini 2.5 Pro");
    expect(frame).toContain("Context window: not yet reported by agent");
    expect(frame).toContain("No completed turns yet");
    await act(async () => {
      instance.unmount();
    });

    let zeroSizeInst!: ReturnType<typeof render>;
    await act(async () => {
      zeroSizeInst = render(
        React.createElement(ContextPanel, {
          session: makeSession({ contextUsage: { used: 100, size: 0 } }),
          maxHeightRows: Number.NaN,
          columns: Number.NaN,
          onClose: vi.fn(),
        }),
      );
    });
    const zeroFrame = zeroSizeInst.lastFrame() ?? "";
    expect(zeroFrame).toContain("Context window: not yet reported by agent");
    expect(zeroFrame).toContain("╭");
  });

  it("closes on Esc and Enter", async () => {
    const onClose = vi.fn();
    const session = makeSession({
      contextUsage: { used: 25_000, size: 100_000 },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ContextPanel, {
          session,
          columns: 80,
          onClose,
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("progressively condenses chrome across tight maxHeightRows on both wide and narrow widths without overflowing", async () => {
    const session = makeSession({
      contextUsage: { used: 300_000, size: 1_048_576 },
      turnUsage: {
        inputTokens: 1500,
        outputTokens: 300,
        thoughtTokens: 90,
        cachedReadTokens: 700,
      },
      sessionUsage: {
        turns: 3,
        inputTokens: 4500,
        outputTokens: 900,
        thoughtTokens: 270,
        cachedReadTokens: 2100,
        cachedWriteTokens: 0,
        totalTokens: 5670,
      },
    });

    for (const width of [80, 46]) {
      for (const budget of [10, 8, 6, 4, 3, 2, 1]) {
        let inst!: ReturnType<typeof render>;
        await act(async () => {
          inst = render(
            React.createElement(ContextPanel, {
              session,
              maxHeightRows: budget,
              columns: width,
              onClose: vi.fn(),
            }),
          );
        });
        Object.defineProperty(inst.stdout, "columns", {
          get: () => width,
          configurable: true,
        });
        await act(async () => {
          inst.stdout.emit("resize");
        });
        const frame = inst.lastFrame() ?? "";
        const lines = frame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(budget);
        expect(frame).toContain("█");
        if (budget >= 3) {
          expect(frame).toContain("Context Usage — Gemini 2.5 Pro");
        }
        if (budget >= 2) {
          expect(frame).toContain("75% of auto-compact (400K)");
        }
        await act(async () => {
          inst.unmount();
        });
      }
    }

    // Specific checks on maxHeightRows={8} and maxHeightRows={4} at 80 cols
    let inst8!: ReturnType<typeof render>;
    await act(async () => {
      inst8 = render(
        React.createElement(ContextPanel, {
          session,
          maxHeightRows: 8,
          columns: 80,
          onClose: vi.fn(),
        }),
        { columns: 80 },
      );
    });
    const frame8 = inst8.lastFrame() ?? "";
    expect(frame8.split("\n").length).toBeLessThanOrEqual(8);
    expect(frame8).toContain("╭");
    expect(frame8).toContain("Last turn:");
    expect(frame8).toContain("Session totals (3 turns):");
    await act(async () => {
      inst8.unmount();
    });

    let inst4!: ReturnType<typeof render>;
    await act(async () => {
      inst4 = render(
        React.createElement(ContextPanel, {
          session,
          maxHeightRows: 4,
          columns: 80,
          onClose: vi.fn(),
        }),
        { columns: 80 },
      );
    });
    const frame4 = inst4.lastFrame() ?? "";
    expect(frame4.split("\n").length).toBeLessThanOrEqual(4);
    expect(frame4).toContain("Context Usage — Gemini 2.5 Pro");
    expect(frame4).toContain("75% of auto-compact (400K)");
    expect(frame4).toContain("Last turn:");
  });

  it("falls back to useWindowSize().columns when columns prop is omitted (side-by-side >= 58, stacked < 58)", async () => {
    const session = makeSession({
      contextUsage: { used: 25_000, size: 100_000 },
    });

    let currentCols = 80;
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(ContextPanel, {
          session,
          onClose: vi.fn(),
        }),
      );
    });
    Object.defineProperty(inst.stdout, "columns", {
      get: () => currentCols,
      configurable: true,
    });
    await act(async () => {
      inst.stdout.emit("resize");
    });

    const wideFrame = inst.lastFrame() ?? "";
    // Side-by-side layout puts Used: on the same line as the first grid row
    const usedRowWide = wideFrame.split("\n").find((l) => l.includes("Used:"));
    expect(usedRowWide).toContain("█");

    currentCols = 45;
    await act(async () => {
      inst.stdout.emit("resize");
    });

    const narrowFrame = inst.lastFrame() ?? "";
    // Stacked layout (< 58 cols) puts Used: on its own line below the grid
    const usedRowNarrow = narrowFrame.split("\n").find((l) => l.includes("Used:"));
    expect(usedRowNarrow).toBeDefined();
    expect(usedRowNarrow).not.toContain("█");
  });
});
