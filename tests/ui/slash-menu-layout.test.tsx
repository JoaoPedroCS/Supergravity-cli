import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { PromptInput } from "../../src/ui/PromptInput.js";
import {
  computeSlashMenuWidths,
  formatSingleLineDescription,
  resolvePickerChromeLayout,
  wrapDescriptionText,
} from "../../src/ui/slash-menu-layout.js";
import type { AvailableCommand } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const stripAnsi = (text: string): string =>
  text.replace(/\x1b\[[0-9;]*m/g, "");

const TEST_COMMANDS: AvailableCommand[] = [
  {
    name: "finishing-a-development-branch",
    description:
      "Use when implementation is complete, all tests pass, and you need to decide how to integrate the work.\nChoose merge, PR, or cleanup.",
  },
  {
    name: "compact",
    description:
      "Compact conversation context across turns to free space while keeping essential facts",
  },
  {
    name: "goal",
    description: "Run an autonomous multi-step goal in this workspace",
    input: { hint: "objective" },
  },
  {
    name: "extra-one",
    description: "First extra command for scrolling coverage",
  },
  {
    name: "extra-two",
    description: "Second extra command for scrolling coverage",
  },
];

function extractSuggestionBoxLines(frame: string): string[] {
  const lines = stripAnsi(frame).split("\n");
  const topBorder = lines.findIndex((line) => line.startsWith("╭"));
  const bottomBorder = lines.findIndex(
    (line, idx) => idx > topBorder && line.startsWith("╰"),
  );
  if (topBorder === -1 || bottomBorder === -1) {
    return [];
  }
  return lines.slice(topBorder, bottomBorder + 1);
}

async function renderPromptAtWidth(
  columns: number,
  availableCommands: AvailableCommand[] = TEST_COMMANDS,
) {
  let currentCols = columns;
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(
      React.createElement(PromptInput, {
        isTurnRunning: false,
        availableCommands,
        onSubmit: vi.fn(),
        onCancel: vi.fn(),
        onOpenSwitcher: vi.fn(),
        onOpenPicker: vi.fn(),
      }),
    );
  });

  Object.defineProperty(instance.stdout, "columns", {
    get: () => currentCols,
    configurable: true,
  });

  await act(async () => {
    instance.stdout.emit("resize");
  });

  const resizeTo = async (nextCols: number): Promise<void> => {
    currentCols = nextCols;
    await act(async () => {
      instance.stdout.emit("resize");
    });
  };

  return { instance, resizeTo };
}

describe("slash menu layout (#23, #24, #25, #26)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("aligns columns, truncates long names with ellipsis without wrapping, and puts 2 spaces between columns (#23)", async () => {
    const { instance } = await renderPromptAtWidth(80);

    await act(async () => {
      instance.stdin.write("/");
    });
    // Scroll down 22 times to bring /finishing-a-development-branch into view alongside /reload.
    for (let i = 0; i < 22; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }

    const boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    const contentRows = boxLines.slice(1, -1);

    // Every visible row inside the 80-col box fits in <= 80 columns.
    for (const line of boxLines) {
      expect(Array.from(line).length).toBeLessThanOrEqual(80);
    }

    // Long name /finishing-a-development-branch (31 chars) is capped at 24 chars (30% of 80).
    const finishingRow = contentRows.find((line) =>
      line.includes("/finishing-a-developmen…"),
    );
    expect(finishingRow).toBeDefined();
    expect(boxLines.join("\n")).not.toContain("t-branch");

    // 2 spaces between name column (24 chars) and description column on every command row.
    // Border "│ " (2) + prefix "❯ "/"  " (2) + name (24) + gap "  " (2) = description starts at index 30.
    const reloadRow = contentRows.find((line) => line.includes("/reload"));
    expect(reloadRow).toBeDefined();
    expect(reloadRow!.indexOf("Rebuild this session's")).toBe(30);
    expect(finishingRow!.indexOf("Use when implementation")).toBe(30);
    expect(finishingRow!.slice(28, 30)).toBe("  ");
  });

  it("truncates unselected descriptions to one line and wraps+indents only the highlighted description (#24)", async () => {
    const { instance } = await renderPromptAtWidth(80);

    await act(async () => {
      instance.stdin.write("/");
    });

    // Initially /clear is highlighted; /finishing-a-development-branch is unselected -> 1 truncated line.
    let boxText = extractSuggestionBoxLines(instance.lastFrame() ?? "").join("\n");
    expect(boxText).not.toContain("Choose merge, PR, or cleanup.");

    // Navigate down once to highlight /new, then 7 more times to /rename (keeping /new visible)
    // and check that previously highlighted /new collapses back to 1 truncated line.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    expect(extractSuggestionBoxLines(instance.lastFrame() ?? "").join("\n")).toContain(
      "for /clear)",
    );

    for (let i = 0; i < 7; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const collapsedBoxLines = extractSuggestionBoxLines(
      instance.lastFrame() ?? "",
    );
    const newRows = collapsedBoxLines.filter((line) => line.includes("/new"));
    expect(newRows).toHaveLength(1);
    expect(newRows[0]).toContain("…");
    expect(collapsedBoxLines.join("\n")).not.toContain("(alias for /clear)");

    // Navigate down 12 more times to highlight /compact (agy group).
    for (let i = 0; i < 12; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }

    const highlightedBoxLines = extractSuggestionBoxLines(
      instance.lastFrame() ?? "",
    );
    const highlightedText = highlightedBoxLines.join("\n");
    // Highlighted agy item shows its full wrapped description, indented to col 30.
    expect(highlightedText).toContain("❯ /compact                  Compact conversation");
    expect(highlightedText).toContain("free space while keeping essential facts");

    const continuationLines = highlightedBoxLines.filter((line) =>
      line.includes("free space while keeping essential facts"),
    );
    expect(continuationLines).toHaveLength(1);
    // "│ " (2) + 28-space indent = content begins at column 30.
    expect(continuationLines[0]!.slice(0, 30)).toBe(`│ ${" ".repeat(28)}`);

    // Navigate down 2 more times to /finishing-a-development-branch (Skills group):
    // Skills stay single-line even when selected.
    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const skillBoxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    const skillRows = skillBoxLines.filter((line) =>
      line.includes("/finishing-a-developmen…"),
    );
    expect(skillRows).toHaveLength(1);
    expect(skillBoxLines.join("\n")).not.toContain("Choose merge, PR, or cleanup.");
  });

  it("caps visible items at 8 and scrolls smoothly with dim ↑/↓ N more hints (#25)", async () => {
    const { instance } = await renderPromptAtWidth(80);

    await act(async () => {
      instance.stdin.write("/");
    });

    // 18 local + 5 test commands + advertised extras; 8 visible, the rest below.
    let boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    expect(boxLines.join("\n")).not.toMatch(/↑ \d+ more/);
    expect(boxLines.join("\n")).toContain("↓ 17 more");
    const commandRowsInitial = boxLines.filter((line) => /│ [❯ ] \//.test(line));
    expect(commandRowsInitial).toHaveLength(8);

    // Move down to index 7 (last visible row): window should not scroll yet.
    for (let i = 0; i < 7; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    expect(boxLines.join("\n")).not.toMatch(/↑ \d+ more/);
    expect(boxLines.join("\n")).toContain("↓ 17 more");

    // Move down once more to index 8 (/help): window scrolls by 1 row.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    expect(boxLines.join("\n")).toContain("↑ 1 more");
    expect(boxLines.join("\n")).toContain("↓ 16 more");
    expect(boxLines.join("\n")).toContain("❯ /help");
    expect(boxLines.join("\n")).not.toContain("/clear");

    // Move up once to index 7: window stays at [1..8] without jumping back.
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    expect(boxLines.join("\n")).toContain("↑ 1 more");
    expect(boxLines.join("\n")).toContain("↓ 16 more");
    expect(boxLines.join("\n")).not.toContain("/clear");

    // Move up past the top of the window (index 1 -> 0) scrolls back to top.
    for (let i = 0; i < 7; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[A");
      });
    }
    boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    expect(boxLines.join("\n")).not.toMatch(/↑ \d+ more/);
    expect(boxLines.join("\n")).toContain("↓ 17 more");
    expect(boxLines.join("\n")).toContain("❯ /clear");

    // Wrapping upward from index 0 jumps cleanly to the bottom window.
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    boxLines = extractSuggestionBoxLines(instance.lastFrame() ?? "");
    expect(boxLines.join("\n")).toContain("↑ 17 more");
    expect(boxLines.join("\n")).not.toMatch(/↓ \d+ more/);
    expect(boxLines.join("\n")).toContain("❯ /extra-two");
  });

  it("handles unbroken tokens, empty descriptions, and hint widths deterministically", () => {
    expect(wrapDescriptionText("https://example.com/very/long/path", 12)).toEqual([
      "https://exam",
      "ple.com/very",
      "/long/path",
    ]);
    expect(wrapDescriptionText("", 20)).toEqual([""]);
    expect(formatSingleLineDescription("Line 1\n  Line 2\tLine 3", 14)).toBe(
      "Line 1 Line 2…",
    );
    const widths = computeSlashMenuWidths(
      [{ name: "goal", hint: "objective" }, { name: "clear" }],
      80,
    );
    // "/goal <objective>" is 17 chars (< 24 cap), so nameColWidth fits it exactly.
    expect(widths.nameColWidth).toBe(17);
    expect(widths.descColWidth).toBe(80 - 4 - 2 - 17 - 2);
  });

  it("recalculates column widths on terminal resize and matches 80 & 120 column snapshots (#26)", async () => {
    const { instance, resizeTo } = await renderPromptAtWidth(80);

    await act(async () => {
      instance.stdin.write("/");
    });
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }

    const frame80 = extractSuggestionBoxLines(instance.lastFrame() ?? "").join(
      "\n",
    );
    expect(frame80).toMatchInlineSnapshot(`
      "╭──────────────────────────────────────────────────────────────────────────────╮
      │ ↑ 13 more                                                                    │
      │ Supergravity                                                                 │
      │   /config                   Open settings, status, usage, and stats panel    │
      │   /focus                    Toggle focused / detailed chat view              │
      │   /fork                     Copy this conversation into a new session        │
      │   /add-dir <path>           Let this session work in another folder          │
      │   /reload                   Rebuild this session's transcript from agy's hi… │
      │   /logout                   Log out of agy (asks first)                      │
      │   /remote-control           Check agy remote control (start | stop)          │
      │ agy                                                                          │
      │ ❯ /compact                  Compact conversation context across turns to     │
      │                             free space while keeping essential facts         │
      │ ↓ 4 more                                                                     │
      ╰──────────────────────────────────────────────────────────────────────────────╯"
    `);

    await resizeTo(120);

    const frame120 = extractSuggestionBoxLines(
      instance.lastFrame() ?? "",
    ).join("\n");
    expect(frame120).toMatchInlineSnapshot(`
      "╭──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮
      │ ↑ 13 more                                                                                                            │
      │ Supergravity                                                                                                         │
      │   /config                          Open settings, status, usage, and stats panel                                     │
      │   /focus                           Toggle focused / detailed chat view                                               │
      │   /fork                            Copy this conversation into a new session                                         │
      │   /add-dir <path>                  Let this session work in another folder                                           │
      │   /reload                          Rebuild this session's transcript from agy's history                              │
      │   /logout                          Log out of agy (asks first)                                                       │
      │   /remote-control                  Check agy remote control (start | stop)                                           │
      │ agy                                                                                                                  │
      │ ❯ /compact                         Compact conversation context across turns to free space while keeping essential   │
      │                                    facts                                                                             │
      │ ↓ 4 more                                                                                                             │
      ╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯"
    `);
  });

  it("guards NaN and non-finite inputs in resolvePickerChromeLayout", () => {
    const nanFallback = resolvePickerChromeLayout({
      itemCount: 10,
      fallbackMaxVisible: Number.NaN,
    });
    expect(Number.isFinite(nanFallback.maxVisibleItems)).toBe(true);
    expect(nanFallback.maxVisibleItems).toBeGreaterThanOrEqual(1);
    expect(nanFallback.showBorder).toBe(true);

    const nanBudget = resolvePickerChromeLayout({
      itemCount: 10,
      fallbackMaxVisible: 6,
      maxHeightRows: Number.NaN,
      hasFooter: true,
    });
    expect(nanBudget).toEqual({
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: true,
      showFooter: true,
      combineIndicators: false,
      showIndicators: true,
      maxVisibleItems: 6,
    });

    const infBudget = resolvePickerChromeLayout({
      itemCount: 10,
      fallbackMaxVisible: Number.POSITIVE_INFINITY,
      maxHeightRows: Number.POSITIVE_INFINITY,
    });
    expect(Number.isFinite(infBudget.maxVisibleItems)).toBe(true);
    expect(infBudget.maxVisibleItems).toBeGreaterThanOrEqual(1);
    expect(infBudget.showBorder).toBe(true);
  });
});
