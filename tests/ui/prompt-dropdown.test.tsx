import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { PromptDropdown, type DropdownItem } from "../../src/ui/PromptDropdown.js";
import { PromptInput } from "../../src/ui/PromptInput.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const stripAnsi = (text: string): string =>
  text.replace(/\x1b\[[0-9;]*m/g, "");

async function renderDropdown(props: React.ComponentProps<typeof PromptDropdown>) {
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(PromptDropdown, props), {
      columns: props.columns,
    });
  });
  return instance;
}

describe("PromptDropdown", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders group headings only for groups with visible items", async () => {
    const items: DropdownItem[] = [
      { id: "clear", label: "/clear", description: "Start fresh", group: "Supergravity" },
      { id: "compact", label: "/compact", description: "Compact context", group: "agy" },
      { id: "deslop", label: "/deslop", description: "Clean code", group: "Skills", singleLineDescription: true },
    ];

    const { lastFrame } = await renderDropdown({
      items,
      selectedIndex: 0,
      windowStart: 0,
      columns: 80,
    });

    const text = stripAnsi(lastFrame() ?? "");
    expect(text).toContain("Supergravity");
    expect(text).toContain("agy");
    expect(text).toContain("Skills");

    // When only Skills are visible in the slice, Supergravity and agy headings are omitted.
    const { lastFrame: skillsOnlyFrame } = await renderDropdown({
      items,
      selectedIndex: 2,
      windowStart: 2,
      maxVisible: 1,
      columns: 80,
    });
    const skillsOnlyText = stripAnsi(skillsOnlyFrame() ?? "");
    expect(skillsOnlyText).toContain("Skills");
    expect(skillsOnlyText).not.toContain("Supergravity");
    expect(skillsOnlyText).not.toContain("agy");
  });

  it("truncates a skill with a 4-line 200-char description to one line even when selected", async () => {
    const longDesc =
      "Line one of this skill description is quite long and detailed.\n" +
      "Line two explains even more about when to invoke it.\n" +
      "Line three covers edge cases and safety rules.\n" +
      "Line four finishes the 200+ character explanation.";

    const items: DropdownItem[] = [
      {
        id: "my-skill",
        label: "/my-skill",
        description: longDesc,
        group: "Skills",
        singleLineDescription: true,
      },
    ];

    const { lastFrame } = await renderDropdown({
      items,
      selectedIndex: 0,
      windowStart: 0,
      columns: 80,
    });

    const lines = stripAnsi(lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.trim().length > 0);
    // Border top + "Skills" heading + 1 skill row + border bottom = 4 lines.
    expect(lines).toHaveLength(4);
    const skillRow = lines.find((l) => l.includes("/my-skill"));
    expect(skillRow).toBeDefined();
    expect(skillRow).toContain("…");
    expect(lines.join("\n")).not.toContain("Line four finishes");
  });

  it("windows with ↑ N more / ↓ N more and keeps highlighted row visible at 80 and 40 cols", async () => {
    const items: DropdownItem[] = Array.from({ length: 12 }, (_, i) => ({
      id: `cmd-${i}`,
      label: `/cmd-${i}`,
      description: `Description for command ${i}`,
      group: i < 6 ? "Supergravity" : "agy",
    }));

    for (const columns of [80, 40]) {
      const { lastFrame } = await renderDropdown({
        items,
        selectedIndex: 6,
        windowStart: 2,
        maxVisible: 5,
        columns,
      });

      const text = stripAnsi(lastFrame() ?? "");
      expect(text).toContain("↑ 2 more");
      expect(text).toContain("↓ 5 more");
      expect(text).toContain("❯ /cmd-6");
      for (const line of text.split("\n")) {
        expect(Array.from(line).length).toBeLessThanOrEqual(columns);
      }
    }
  });

  it("shrinks visible items when maxHeightRows is tight so short terminals never overflow", async () => {
    const items: DropdownItem[] = Array.from({ length: 10 }, (_, i) => ({
      id: `item-${i}`,
      label: `/item-${i}`,
      description: `Item ${i}`,
      group: i < 5 ? "Supergravity" : "agy",
    }));

    const { lastFrame } = await renderDropdown({
      items,
      selectedIndex: 4,
      windowStart: 0,
      maxVisible: 8,
      maxHeightRows: 8,
      columns: 80,
    });

    const lines = stripAnsi(lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.length > 0);
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.join("\n")).toContain("❯ /item-4");
  });

  it("renders single-column layout when no item has a description and emptyLabel when empty", async () => {
    const { lastFrame: noDescFrame } = await renderDropdown({
      items: [{ id: "a", label: "src/index.ts" }, { id: "b", label: "src/app.ts" }],
      selectedIndex: 0,
      windowStart: 0,
      columns: 60,
    });
    expect(stripAnsi(noDescFrame() ?? "")).toContain("❯ src/index.ts");

    const { lastFrame: emptyFrame } = await renderDropdown({
      items: [],
      selectedIndex: 0,
      windowStart: 0,
      columns: 60,
      emptyLabel: "No matches",
    });
    expect(stripAnsi(emptyFrame() ?? "")).toContain("No matches");
  });

  it("dismisses the slash dropdown on Esc in PromptInput without clearing '/hel' text", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          onSubmit: vi.fn(),
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker: vi.fn(),
        }),
        { columns: 80, rows: 24 },
      );
    });

    await act(async () => {
      instance.stdin.write("/hel");
    });
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("Show available commands");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    const afterEsc = stripAnsi(instance.lastFrame() ?? "");
    expect(afterEsc).toContain("> /hel");
    expect(afterEsc).not.toContain("Show available commands");

    // Typing another character reopens the dropdown.
    await act(async () => {
      instance.stdin.write("p");
    });
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("Show available commands");
  });
});
