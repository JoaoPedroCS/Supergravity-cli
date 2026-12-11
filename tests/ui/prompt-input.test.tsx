import { cleanup, render } from "ink-testing-library";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClipboardContent } from "../../src/input/clipboard.js";
import { ClipboardImageError } from "../../src/input/clipboard.js";
import type { AskQuestionPickerHandle } from "../../src/ui/AskQuestionPicker.js";
import type { WorkspaceEntry } from "../../src/input/workspace-files.js";
import type { AvailableCommand, SessionState, PromptImage } from "../../src/types/acp.js";
import { PromptDropdown, type DropdownItem } from "../../src/ui/PromptDropdown.js";
import { formatHistorySearchLine } from "../../src/ui/use-history-search.js";
import {
  PromptInput,
  type PromptInputHandle,
  type PromptInputProps,
} from "../../src/ui/PromptInput.js";
import { isCtrlEnterSequence, isShiftEnterSequence } from "../../src/ui/prompt-keys.js";
import {
  computeMouseSelection,
  computeVisualRows,
  moveCursorVerticallyVisual,
  visualPointToHit,
} from "../../src/ui/prompt-wrap.js";
import {
  EMPTY_STATE,
  getSelectionRange,
  insertAt,
  moveCursor,
} from "../../src/ui/prompt-editing.js";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";

// ---- slash menu, editing and submit ----
function promptSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Test Session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      {
        modelId: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        description: "Reasoning model",
      },
      {
        modelId: "gemini-2.5-flash",
        name: "Gemini 2.5 Flash",
        description: "Fast model",
      },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default", description: "Ask before edits" },
      {
        id: "accept-edits",
        name: "Accept Edits",
        description: "Auto-approve file edits",
      },
    ],
    thoughtLevel: "low",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

describe("PromptInput", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const sampleCommands: AvailableCommand[] = [
    {
      name: "goal",
      description: "Run an autonomous goal",
      input: { hint: "goal description" },
    },
    {
      name: "compact",
      description: "Compact conversation history",
    },
  ];

  it("routes local picker slash commands through onSubmit", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    for (const cmd of ["/model", "/mode", "/thought", "/effort"]) {
      await act(async () => {
        instance.stdin.write(cmd);
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSubmit).toHaveBeenLastCalledWith(cmd);
    }

    expect(onSubmit).toHaveBeenCalledTimes(4);
  });

  it("submits a slash command immediately when pasted with Enter", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledWith("/model");
    expect(instance.lastFrame() ?? "").not.toContain("> /model");
  });

  it("submits agent slash commands like /goal fix bug verbatim", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/goal fix bug");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/goal fix bug");
  });

  it("runs a highlighted no-arg command immediately on Enter without sending partial text", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    // "/" opens the menu; Down twice + Enter runs the highlighted "/model" at once, never "/".
    await act(async () => {
      instance.stdin.write("/");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/model");
    expect(instance.lastFrame() ?? "").not.toContain("> /model");

    // Partial no-arg agent command: "/comp" + Enter runs "/compact" immediately, never "/comp".
    await act(async () => {
      instance.stdin.write("/comp");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith("/compact");
  });

  it("submits a highlighted picker command immediately on Enter and clears input", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/perm");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledWith("/permissions-mode");
    expect(instance.lastFrame() ?? "").not.toContain("> /perm");

    // Pressing Enter again does not submit anything since input was cleared.
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("inserts '/<command> ' on Enter for commands with arguments and keeps cursor in input", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    // "/goa" highlights /goal (has hint); Enter completes to "/goal " without submitting.
    await act(async () => {
      instance.stdin.write("/goa");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /goal");

    // Typing arguments and pressing Enter submits the full command.
    await act(async () => {
      instance.stdin.write("fix bug");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/goal fix bug");

    // Exact match for an arg-taking command ("/goal" + Enter) also completes without submitting.
    await act(async () => {
      instance.stdin.write("/goal");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("> /goal");
  });

  it("never submits typed text while the slash menu is open even when a turn is running", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: true,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/comp");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    // The highlighted command is submitted (the App queues it mid-turn), never the partial "/comp".
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/compact");
    onSubmit.mockClear();

    // Clearing and navigating "/" -> Down -> Down (/model) routes the local command normally.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        instance.stdin.write("\u007f");
      });
    }
    await act(async () => {
      instance.stdin.write("/");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("/model");
  });

  it("completes highlighted suggestions with Tab without submitting", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    // Tab on /perm completes "/permissions-mode" into input.
    await act(async () => {
      instance.stdin.write("/perm");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /permissions-mode ");

    // Next Enter dispatches the local command.
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("/permissions-mode");
  });

  it("Enter selects the arrow-highlighted lower suggestion even when input exactly matches a picker command", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [
            ...sampleCommands,
            { name: "model-x", description: "Agent model variant" },
          ],
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    // "/model" matches /model at index 0 and /model-x at index 1; Down + Enter submits "/model-x".
    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/model-x");
  });

  it("Tab completes the arrow-highlighted lower suggestion instead of index 0", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    // "/permissions" matches /permissions at index 0 and /permissions-mode at index 1.
    await act(async () => {
      instance.stdin.write("/permissions");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("> /permissions-mode ");
  });

  it("routes /mode through onSubmit while hiding it from the /mo dropdown", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/mo");
    });
    const moFrame = stripAnsi(instance.lastFrame() ?? "");
    expect(moFrame).toContain("/model");
    expect(moFrame).toContain("/permissions-mode");
    expect(
      moFrame.split("\n").some((line) => /^│\s*[❯ ]?\s*\/mode\b/.test(line)),
    ).toBe(false);

    await act(async () => {
      instance.stdin.write("de");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledWith("/mode");
  });

  it("Enter after Esc submits the exact local slash command", async () => {
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledWith("/model");
  });

  it("submits a fully typed argument-less agent command on the first Enter", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("/compact");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("/compact");
  });

  it("inserts line breaks with \\+Enter and Alt+Enter, then submits the multi-line text", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("one\\");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("two");
    });
    await act(async () => {
      instance.stdin.write("\u001b\r");
    });
    await act(async () => {
      instance.stdin.write("three");
    });
    expect(onSubmit).not.toHaveBeenCalled();
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("one");
    expect(frame).toContain("two");
    expect(frame).toContain("three");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("one\ntwo\nthree");
  });

  it("inserts bracketed pastes verbatim with normalized line breaks", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[200~Error: boom\r\n  at a()\r  at b()\u001b[201~");
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("Error: boom\n  at a()\n  at b()");
  });

  it("invokes onCancel on Esc only when isTurnRunning is true", async () => {
    const onCancel = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          onSubmit: vi.fn(),
          onCancel,
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => {
      instance.rerender(
        React.createElement(PromptInput, {
          isTurnRunning: true,
          availableCommands: [],
          onSubmit: vi.fn(),
          onCancel,
          onOpenSwitcher: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders default /commands placeholder and supports custom placeholder", async () => {
    const def = await renderInput();
    expect(def.instance.lastFrame() ?? "").toContain("/commands to see available commands");

    const custom = await renderInput({ placeholder: "Ask anything..." });
    expect(custom.instance.lastFrame() ?? "").toContain("Ask anything...");
    expect(custom.instance.lastFrame() ?? "").not.toContain("/commands to see available commands");
  });

  it("calls onOpenHelp when ? is pressed on empty input without inserting '?', and inserts '?' on non-empty input", async () => {
    const onOpenHelp = vi.fn();
    const { instance, props, type } = await renderInput({ onOpenHelp });

    await type("?");
    expect(onOpenHelp).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("/commands to see available commands");

    await type("why");
    await type("?");
    expect(onOpenHelp).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("> why?");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("why?");
  });
});

// ---- prompt-dropdown ----
const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

async function renderDropdown(props: React.ComponentProps<typeof PromptDropdown>) {
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(PromptDropdown, props));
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
      {
        id: "clear",
        label: "/clear",
        description: "Start fresh",
        group: "Supergravity",
      },
      {
        id: "compact",
        label: "/compact",
        description: "Compact context",
        group: "agy",
      },
      {
        id: "deslop",
        label: "/deslop",
        description: "Clean code",
        group: "Skills",
      },
    ];

    const { lastFrame } = await renderDropdown({
      items,
      selectedIndex: 0,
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
      maxVisible: 1,
      columns: 80,
    });
    const skillsOnlyText = stripAnsi(skillsOnlyFrame() ?? "");
    expect(skillsOnlyText).toContain("Skills");
    expect(skillsOnlyText).not.toContain("Supergravity");
    expect(skillsOnlyText).not.toContain("agy");
  });

  it("never draws more rows than maxHeightRows, however small", async () => {
    const items: DropdownItem[] = Array.from({ length: 6 }, (_, i) => ({
      id: `item-${i}`,
      label: `/item-${i}`,
      description: `A description long enough to need the footer line ${"x".repeat(60)}`,
      group: i < 3 ? "Supergravity" : "agy",
    }));
    for (let maxHeightRows = 0; maxHeightRows <= 8; maxHeightRows += 1) {
      const { lastFrame } = await renderDropdown({
        items,
        selectedIndex: 4,
        maxHeightRows,
        columns: 60,
      });
      const frame = stripAnsi(lastFrame() ?? "");
      const height = frame === "" ? 0 : frame.split("\n").length;
      expect(height).toBeLessThanOrEqual(maxHeightRows);
      if (maxHeightRows > 0) {
        expect(frame).toContain("/item-4");
      }
    }
  });

  it("keeps the prompt and its slash menu inside a short terminal", async () => {
    for (const rows of [7, 8, 9, 12]) {
      const { instance, type } = await renderInput({ columns: 60, rows });
      await type("/");
      const lines = (instance.lastFrame() ?? "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.some((line) => line.includes("> /"))).toBe(true);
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
      maxVisible: 8,
      maxHeightRows: 8,
      columns: 80,
    });

    const lines = stripAnsi(lastFrame() ?? "")
      .split("\n")
      .filter((l) => l.length > 0);
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.join("\n")).toContain("▎ /item-4");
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
        }),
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

// ---- prompt-mentions ----
const stripMentionAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

const SAMPLE_ENTRIES: WorkspaceEntry[] = [
  { path: "src", isDir: true },
  { path: "src/ui", isDir: true },
  { path: "src/ui/App.tsx", isDir: false },
  { path: "src/cli.ts", isDir: false },
  { path: "README.md", isDir: false },
];

async function renderPrompt(overrides?: Partial<React.ComponentProps<typeof PromptInput>>) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const listWorkspaceEntries = vi.fn(async () => SAMPLE_ENTRIES);

  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(
      React.createElement(PromptInput, {
        isTurnRunning: false,
        availableCommands: [],
        workspaceRoot: "/workspace",
        fileIcons: "off",
        listWorkspaceEntries,
        onSubmit,
        onCancel,
        onOpenSwitcher: vi.fn(),
        ...overrides,
      }),
    );
  });

  return { instance, onSubmit, onCancel, listWorkspaceEntries };
}

async function flushAsync(ms = 35): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("PromptInput border label", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const plainFrame = (i: ReturnType<typeof render>) =>
    (i.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");

  it("draws the label in the top border with the same width as the bottom border", async () => {
    const { instance } = await renderPrompt({
      columns: 40,
      borderLabel: { text: "xhigh" },
    });
    const lines = plainFrame(instance).split("\n");
    const top = lines[0] ?? "";
    const bottom = lines[lines.length - 1] ?? "";
    expect(top.startsWith("╭")).toBe(true);
    expect(top.endsWith(" xhigh ─╮")).toBe(true);
    expect(top.length).toBe(bottom.length);
  });

  it("drops the label when the terminal is too narrow", async () => {
    const { instance } = await renderPrompt({
      columns: 8,
      borderLabel: { text: "xhigh" },
    });
    expect(plainFrame(instance)).not.toContain("xhigh");
  });
});

describe("PromptInput @ mentions", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens dropdown on @, navigates with arrows, and completes a file with Tab/Enter without submitting", async () => {
    const { instance, onSubmit } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("check @");
    });
    await flushAsync();

    const openFrame = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(openFrame).toContain("▎ src/");
    expect(openFrame).toContain("README.md");

    // Move down to README.md (index 4).
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    expect(stripMentionAnsi(instance.lastFrame() ?? "")).toContain("▎ README.md");

    // Tab inserts @README.md  and closes dropdown without submitting.
    await act(async () => {
      instance.stdin.write("\t");
    });
    const afterTab = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(afterTab).toContain("> check @README.md ");
    expect(afterTab).not.toContain("src/cli.ts");
    expect(onSubmit).not.toHaveBeenCalled();

    // Now test Enter on a file completion.
    await act(async () => {
      instance.stdin.write("@cli");
    });
    await flushAsync();
    expect(stripMentionAnsi(instance.lastFrame() ?? "")).toContain("▎ src/cli.ts");

    await act(async () => {
      instance.stdin.write("\r");
    });
    const afterEnter = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(afterEnter).toContain("> check @README.md @src/cli.ts ");
    expect(afterEnter).not.toContain("❯ src/cli.ts");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("selecting a folder inserts @dir/ without trailing space and keeps dropdown open filtered to dir/*", async () => {
    const { instance, onSubmit } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("@ui");
    });
    await flushAsync();

    const frame = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(frame).toContain("▎ src/ui/");

    await act(async () => {
      instance.stdin.write("\r");
    });

    const afterFolder = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(afterFolder).toContain("> @src/ui/");
    // Dropdown stays open filtered to children under src/ui/.
    expect(afterFolder).toContain("src/ui/App.tsx");
    expect(afterFolder).not.toContain("README.md");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("dismisses @ dropdown on Esc without altering text and submits plain @path text unchanged", async () => {
    const { instance, onSubmit } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("inspect @src/cli.ts");
    });
    await flushAsync();
    expect(stripMentionAnsi(instance.lastFrame() ?? "")).toContain("▎ src/cli.ts");

    await act(async () => {
      instance.stdin.write("\u001b");
    });
    await flushAsync();

    const afterEsc = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(afterEsc).toContain("> inspect @src/cli.ts");
    expect(afterEsc).not.toContain("❯ src/cli.ts");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("inspect @src/cli.ts");
  });

  it("never opens dropdown for email addresses like user@domain.com", async () => {
    const { instance, listWorkspaceEntries } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("email user@domain.com");
    });
    await flushAsync();

    const frame = stripMentionAnsi(instance.lastFrame() ?? "");
    expect(frame).toContain("> email user@domain.com");
    expect(frame).not.toContain("src/cli.ts");
    expect(listWorkspaceEntries).not.toHaveBeenCalled();
  });

  it("says when @ files are still indexing and when nothing matches", async () => {
    let resolveEntries!: (entries: WorkspaceEntry[]) => void;
    const { instance, type } = await renderInput({
      workspaceRoot: "/workspace",
      fileIcons: "off",
      listWorkspaceEntries: () =>
        new Promise<WorkspaceEntry[]>((resolve) => {
          resolveEntries = resolve;
        }),
    });

    const lines = () => (instance.lastFrame() ?? "").split("\n");
    const promptOnly = lines().length;

    await type("@");
    expect(lines().length).toBeGreaterThan(promptOnly);

    await act(async () => {
      resolveEntries([{ path: "src/cli.ts", isDir: false }]);
    });
    expect(instance.lastFrame() ?? "").toContain("src/cli.ts");

    await type("zzzz");
    expect(lines().filter((line) => line.includes("zzzz"))).toHaveLength(2);
  });
});

// ---- prompt-images ----
const CTRL_V = "\u0016";
const PNG_A: PromptImage = { data: "QUFB", mimeType: "image/png" };
const PNG_B: PromptImage = { data: "QkJC", mimeType: "image/png" };

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

async function renderInput(overrides: Partial<PromptInputProps> = {}) {
  const props: PromptInputProps = {
    isTurnRunning: false,
    availableCommands: [],
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onOpenSwitcher: vi.fn(),
    imagesSupported: true,
    onAttachError: vi.fn(),
    ...overrides,
  };
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(PromptInput, props));
  });
  const type = async (text: string) => {
    await act(async () => {
      instance.stdin.write(text);
    });
  };
  const submit = async (): Promise<unknown> => {
    await type("\r");
    return vi.mocked(props.onSubmit).mock.lastCall?.[0];
  };
  return { instance, props, type, submit };
}

describe("PromptInput image attachments (Ctrl+V)", () => {
  it("discards an async pasted-image result when Ctrl+C clears the draft", async () => {
    let resolveImage!: (image: PromptImage) => void;
    const loadPastedImage = vi.fn(
      () =>
        new Promise<PromptImage>((resolve) => {
          resolveImage = resolve;
        }),
    );
    const ref = React.createRef<PromptInputHandle>();
    const askRef = React.createRef<AskQuestionPickerHandle>();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      function PromptWithCtrlC(): React.JSX.Element {
        useCtrlCExit({
          exitWindowMs: 1_000,
          overlayOpen: false,
          askOpen: false,
          promptRef: ref,
          askRef,
        });
        return (
          <PromptInput
            ref={ref}
            isTurnRunning={false}
            availableCommands={[]}
            onSubmit={vi.fn()}
            onCancel={vi.fn()}
            onOpenSwitcher={vi.fn()}
            imagesSupported
            loadPastedImage={loadPastedImage}
          />
        );
      }
      instance = render(<PromptWithCtrlC />);
    });

    await act(async () => {
      instance.stdin.write("draft ");
    });
    await act(async () => {
      instance.stdin.write("/images/photo.png");
    });
    expect(loadPastedImage).toHaveBeenCalledWith(
      "/images/photo.png",
      expect.objectContaining({ imagesSupported: true }),
    );

    await act(async () => {
      instance.stdin.write("\u0003");
    });
    await act(async () => {
      resolveImage(PNG_A);
    });

    expect(instance.lastFrame()).not.toContain("[Image #1]");
    expect(instance.lastFrame()).toContain("/commands to see available commands");
  });

  it("pastes a clipboard image as an [Image #N] chip and sends it with the stripped text", async () => {
    const images = [PNG_A, PNG_B];
    const readClipboardImage = vi.fn(async () => images.shift()!);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("compare ");
    await type(CTRL_V);
    await type("with ");
    await type(CTRL_V);

    expect(readClipboardImage).toHaveBeenCalledTimes(2);
    expect(instance.lastFrame()).toContain("compare [Image #1] with [Image #2]");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("compare with", {
      images: [PNG_A, PNG_B],
      displayText: "compare [Image #1] with [Image #2] ",
    });
    expect(instance.lastFrame()).not.toContain("[Image #");
  });

  it("sends an image on its own and restarts the numbering for the next prompt", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type(CTRL_V);
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("", {
      images: [PNG_A],
      displayText: "[Image #1] ",
    });

    await type(CTRL_V);
    expect(instance.lastFrame()).toContain("[Image #1]");
  });

  it("Backspace on the chip removes the whole chip and its image", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("look ");
    await type(CTRL_V);
    await type("\u007f"); // the trailing space after the chip
    await type("\u007f"); // the chip itself
    expect(instance.lastFrame()).not.toContain("[Image");
    expect(instance.lastFrame()).toContain("look");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("look ");
  });

  it("moves the cursor over a chip as one unit so text can't be typed inside it", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("look ");
    await type(CTRL_V);
    await type("\u001b[D"); // over the trailing space
    await type("\u001b[D"); // over the whole chip
    await type("x");
    expect(instance.lastFrame()).toContain("look x[Image #1]");
    await type("\u001b[C"); // over the whole chip again
    await type("y");
    expect(instance.lastFrame()).toContain("look x[Image #1]y");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("look xy", {
      images: [PNG_A],
      displayText: "look x[Image #1]y ",
    });
  });

  it("treats typed [Image #N] text as plain text, never as the attached chip", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { props, type } = await renderInput({ readClipboardImage });

    await type(CTRL_V);
    await type("vs [Image #1]");
    await type("\u007f"); // deletes the typed "]" only, not the attached image
    await type("]");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("vs [Image #1]", {
      images: [PNG_A],
      displayText: "[Image #1] vs [Image #1]",
      imagesFirst: true,
    });
  });

  it("does not attach anything when agy lacks image support", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({
      readClipboardImage,
      imagesSupported: false,
    });

    await type(CTRL_V);
    expect(readClipboardImage).not.toHaveBeenCalled();
    expect(props.onAttachError).toHaveBeenCalledWith("Images aren't supported by this agy version");
    expect(instance.lastFrame()).not.toContain("[Image");
  });

  it("reports clipboard errors without touching the input", async () => {
    const readClipboardImage = vi.fn(async () => {
      throw new ClipboardImageError("No image in the clipboard");
    });
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("hi");
    await type(CTRL_V);
    await vi.waitFor(() => {
      expect(props.onAttachError).toHaveBeenCalledWith("No image in the clipboard");
    });
    expect(instance.lastFrame()).toContain("hi");
    expect(instance.lastFrame()).not.toContain("[Image");
  });
});

describe("PromptInput unified Ctrl+V paste (readClipboardContent)", () => {
  let dir: string | undefined;
  const shotBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

  afterEach(() => {
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("attaches an image when readClipboardContent resolves { kind: 'image' }", async () => {
    const readClipboardContent = vi.fn(
      async (): Promise<ClipboardContent> => ({ kind: "image", image: PNG_A }),
    );
    const { instance, props, type } = await renderInput({ readClipboardContent });

    await type("see ");
    await type(CTRL_V);
    await vi.waitFor(() => {
      expect(instance.lastFrame()).toContain("see [Image #1]");
    });
    expect(props.onAttachError).not.toHaveBeenCalled();

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("see", {
      images: [PNG_A],
      displayText: "see [Image #1] ",
    });
  });

  it("inserts text (including image-path detection) when readClipboardContent resolves { kind: 'text' }", async () => {
    const readClipboardContent = vi.fn(
      async (): Promise<ClipboardContent> => ({ kind: "text", text: "hello world" }),
    );
    const { instance, props, type } = await renderInput({
      readClipboardContent,
      imagesSupported: false,
    });

    await type("say ");
    await type(CTRL_V);
    await vi.waitFor(() => {
      expect(instance.lastFrame()).toContain("say hello world");
    });
    expect(props.onAttachError).not.toHaveBeenCalled();

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("say hello world");

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-ctrlv-path-"));
    const shot = path.join(dir, "shot.png");
    fs.writeFileSync(shot, shotBytes);
    const readPathContent = vi.fn(
      async (): Promise<ClipboardContent> => ({ kind: "text", text: shot }),
    );
    const imgInput = await renderInput({ readClipboardContent: readPathContent });
    await imgInput.type(CTRL_V);
    await vi.waitFor(() => {
      expect(imgInput.instance.lastFrame()).toContain("[Image #1]");
    });
    await imgInput.type("\r");
    expect(imgInput.props.onSubmit).toHaveBeenCalledWith("", {
      images: [{ data: shotBytes.toString("base64"), mimeType: "image/png" }],
      displayText: "[Image #1] ",
    });
  });

  it("calls onAttachError only when neither image nor text can be read or when image is unsupported", async () => {
    const failingRead = vi.fn(async (): Promise<ClipboardContent> => {
      throw new ClipboardImageError("Clipboard is empty");
    });
    const failed = await renderInput({ readClipboardContent: failingRead });
    await failed.type("hi");
    await failed.type(CTRL_V);
    await vi.waitFor(() => {
      expect(failed.props.onAttachError).toHaveBeenCalledWith("Clipboard is empty");
    });
    expect(failed.instance.lastFrame()).toContain("hi");

    const imageRead = vi.fn(
      async (): Promise<ClipboardContent> => ({ kind: "image", image: PNG_A }),
    );
    const unsupported = await renderInput({
      readClipboardContent: imageRead,
      imagesSupported: false,
    });
    await unsupported.type(CTRL_V);
    await vi.waitFor(() => {
      expect(unsupported.props.onAttachError).toHaveBeenCalledWith(
        "Images aren't supported by this agy version",
      );
    });
    expect(unsupported.instance.lastFrame()).not.toContain("[Image");
  });
});

describe("PromptInput pasted image paths", () => {
  let dir: string;
  let shot: string;
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeShot(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-paste-"));
    shot = path.join(dir, "my shot.png");
    fs.writeFileSync(shot, bytes);
  }

  const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;

  it("attaches a bracketed-pasted image path (quoted, as dragged) as a chip", async () => {
    makeShot();
    const { instance, props, type } = await renderInput();

    await type("see ");
    await type(paste(`'${shot}'`));
    await flushAsync(35);
    expect(instance.lastFrame()).toContain("see [Image #1]");
    expect(instance.lastFrame()).not.toContain(dir);

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("see", {
      images: [{ data: bytes.toString("base64"), mimeType: "image/png" }],
      displayText: "see [Image #1] ",
    });
  });

  it("pastes the path as text and explains why when agy lacks image support", async () => {
    makeShot();
    const { instance, props, type } = await renderInput({
      imagesSupported: false,
    });
    await type(paste(shot));
    await flushAsync();
    expect(props.onAttachError).toHaveBeenCalledWith("Images aren't supported by this agy version");
    expect(instance.lastFrame()).toContain("my shot.png");
    expect(instance.lastFrame()).not.toContain("[Image");
  });
});

describe("PromptInput clipboard races and empty paste", () => {
  function deferred() {
    let resolve!: (image: PromptImage) => void;
    const promise = new Promise<PromptImage>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }
  const flush = () => new Promise((r) => setTimeout(r, 100));

  it("drops a late clipboard read after the input was cleared", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const ref = React.createRef<PromptInputHandle>();
    const { instance, type } = await renderInput({ readClipboardImage, ref });
    await type("draft ");
    await type(CTRL_V);
    await act(async () => {
      ref.current?.clear();
    });
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("drops a late clipboard read after the prompt was submitted", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const { instance, type } = await renderInput({ readClipboardImage });
    await type("go");
    await type(CTRL_V);
    await type("\r");
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("drops a late clipboard read after Enter ran a no-arg slash command", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const { instance, props, type } = await renderInput({
      readClipboardImage,
      availableCommands: [{ name: "usage", description: "usage" }],
    });
    await type("/usage");
    await type(CTRL_V);
    await type("\r");
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(props.onSubmit).toHaveBeenCalled();
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("attaches the clipboard image on an empty bracketed paste", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, type } = await renderInput({ readClipboardImage });
    await type("\u001b[200~\u001b[201~");
    await act(async () => {
      await flush();
    });
    expect(readClipboardImage).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame()).toContain("[Image #1]");
  });
});

describe("PromptInput Forward Delete (#9)", () => {
  const FWD_DELETE = "\u001b[3~";
  const LEFT = "\u001b[D";

  it("deletes the character at the cursor and is a no-op at the end", async () => {
    const { instance, props, type } = await renderInput();
    await type("abc");
    await type(FWD_DELETE);
    await type(LEFT);
    await type(LEFT);
    await type(FWD_DELETE); // deletes "b"
    await type("X"); // cursor stayed at index 1
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("aXc");
    expect(instance.lastFrame()).not.toContain("aXc");
  });

  it("removes a chip and its image only when the cursor sits on it", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });
    await type(CTRL_V);
    await type("x");
    await type(LEFT); // before "x"
    await type(LEFT); // between the chip and its trailing space
    await type(FWD_DELETE); // removes the space (not the chip just before the cursor)
    expect(instance.lastFrame()).toContain("[Image #1]");
    await type(LEFT); // onto the chip
    await type(FWD_DELETE);
    expect(instance.lastFrame()).not.toContain("[Image");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("x");
  });
});

describe("PromptInput restore()", () => {
  it("restores text and image chips only into an empty input", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const { instance, props, type } = await renderInput({
      ref,
    } as Partial<PromptInputProps>);
    let restored = false;
    await act(async () => {
      restored = ref.current!.restore({
        text: "look [Image #1] now",
        images: [PNG_A],
      });
    });
    expect(restored).toBe(true);
    expect(instance.lastFrame() ?? "").toContain("look [Image #1] now");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("look now", {
      images: [PNG_A],
      displayText: "look [Image #1] now",
    });

    await type("typed");
    await act(async () => {
      restored = ref.current!.restore({ text: "old" });
    });
    expect(restored).toBe(false);
    expect(instance.lastFrame() ?? "").toContain("typed");
    expect(instance.lastFrame() ?? "").not.toContain("old");
  });
});

describe("PromptInput turn interrupt (Ctrl+X) and force-send (Ctrl+Enter)", () => {
  it("Ctrl+X calls onCancel when isTurnRunning is true even with slash dropdown open, and is a no-op when idle", async () => {
    const running = await renderInput({
      isTurnRunning: true,
      availableCommands: [{ name: "model", description: "Select model" }],
    });
    await running.type("/mod");
    await running.type("\u0018");
    expect(running.props.onCancel).toHaveBeenCalledTimes(1);
    expect(running.instance.lastFrame() ?? "").toContain("/mod");

    const idle = await renderInput({ isTurnRunning: false });
    await idle.type("draft");
    await idle.type("\u0018");
    expect(idle.props.onCancel).not.toHaveBeenCalled();
    expect(idle.instance.lastFrame() ?? "").toContain("draft");
  });

  it("Ctrl+Enter invokes onForceSend with draft/attachments and resets input, or sends empty string while running", async () => {
    const onForceSend = vi.fn();
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, type } = await renderInput({
      isTurnRunning: true,
      onForceSend,
      readClipboardImage,
    });

    await type("urgent ");
    await type(CTRL_V);
    await type("\u001b[13;5u");
    expect(onForceSend).toHaveBeenCalledWith("urgent", {
      images: [PNG_A],
      displayText: "urgent [Image #1] ",
    });
    expect(instance.lastFrame() ?? "").not.toContain("urgent");

    await type("\u001b[13;5u");
    expect(onForceSend).toHaveBeenCalledWith("");

    await type("xterm force");
    await type("\u001b[27;5;13~");
    expect(onForceSend).toHaveBeenCalledWith("xterm force");

    expect(isCtrlEnterSequence("\u001b[13;5u")).toBe(true);
    expect(isCtrlEnterSequence("[13;5u")).toBe(true);
    expect(isCtrlEnterSequence("\u001b[13;5:1u")).toBe(true);
    expect(isCtrlEnterSequence("\u001b[13;5:2u")).toBe(true);
    expect(isCtrlEnterSequence("\u001b[57414;5u")).toBe(true);
    expect(isCtrlEnterSequence("\u001b[57414;5:1u")).toBe(true);
    expect(isCtrlEnterSequence("\u001b[27;5;13~")).toBe(true);
    expect(isCtrlEnterSequence("\u001b[13;5:3u")).toBe(false);
    expect(isCtrlEnterSequence("[13;5:3u")).toBe(false);
    expect(isCtrlEnterSequence("\u001b[57414;5:3u")).toBe(false);
    expect(isCtrlEnterSequence("\r")).toBe(false);
  });

  it("ignores Kitty Ctrl+Enter key-release (:3u) and supports press/repeat, lock modifiers, and keypad Enter", async () => {
    const onForceSend = vi.fn();
    const onSubmit = vi.fn();
    const { type } = await renderInput({
      isTurnRunning: true,
      onForceSend,
      onSubmit,
    });

    // Press followed by release must only trigger force-send once (not re-trigger with "")
    await type("kitty press");
    await type("\u001b[13;5:1u");
    await type("\u001b[13;5:3u");
    expect(onForceSend).toHaveBeenCalledTimes(1);
    expect(onForceSend).toHaveBeenLastCalledWith("kitty press");

    // Keypad Enter + Ctrl and release
    await type("keypad");
    await type("\u001b[57414;5:1u");
    await type("\u001b[57414;5:3u");
    expect(onForceSend).toHaveBeenCalledTimes(2);
    expect(onForceSend).toHaveBeenLastCalledWith("keypad");

    // Ctrl+Enter with NumLock active (1 + 4 + 128 = 133)
    await type("numlock");
    await type("\u001b[13;133u");
    expect(onForceSend).toHaveBeenCalledTimes(3);
    expect(onForceSend).toHaveBeenLastCalledWith("numlock");

    // Raw LF (0x0a, sent by Zed/terminals for Shift+Enter) must insert a newline, never force-send
    await type("line1");
    await type("\n");
    await type("line2");
    expect(onForceSend).toHaveBeenCalledTimes(3);
    await type("\r");
    expect(onSubmit).toHaveBeenLastCalledWith("line1\nline2");
  });

  it("Ctrl+G invokes onForceSend with draft or empty input while running (legacy BEL and Kitty CSI-u)", async () => {
    const onForceSend = vi.fn();
    const { type } = await renderInput({
      isTurnRunning: true,
      onForceSend,
    });

    await type("send now");
    await type("\x07");
    expect(onForceSend).toHaveBeenCalledTimes(1);
    expect(onForceSend).toHaveBeenLastCalledWith("send now");

    // Empty input + Ctrl+G while running dispatches "" to promote the queued head
    await type("\x07");
    expect(onForceSend).toHaveBeenCalledTimes(2);
    expect(onForceSend).toHaveBeenLastCalledWith("");

    // Kitty CSI-u Ctrl+G press + release fires once
    await type("kitty g");
    await type("\u001b[103;5:1u");
    await type("\u001b[103;5:3u");
    expect(onForceSend).toHaveBeenCalledTimes(3);
    expect(onForceSend).toHaveBeenLastCalledWith("kitty g");

    // Ctrl+Shift+G does not trigger force-send
    await type("not shift");
    await type("\u001b[103;6u");
    expect(onForceSend).toHaveBeenCalledTimes(3);
  });

  it("supports Shift+Enter newline insertion via Kitty CSI-u and xterm modifyOtherKeys", async () => {
    expect(isShiftEnterSequence("\u001b[13;2u")).toBe(true);
    expect(isShiftEnterSequence("[13;2u")).toBe(true);
    expect(isShiftEnterSequence("\u001b[13;2:1u")).toBe(true);
    expect(isShiftEnterSequence("\u001b[13;2:2u")).toBe(true);
    expect(isShiftEnterSequence("\u001b[27;2;13~")).toBe(true);
    expect(isShiftEnterSequence("[27;2;13~")).toBe(true);
    expect(isShiftEnterSequence("\u001b[13;2:3u")).toBe(false);
    expect(isShiftEnterSequence("\u001b[13;5u")).toBe(false);
    expect(isShiftEnterSequence("\r")).toBe(false);
    expect(isShiftEnterSequence("hello")).toBe(false);

    // Kitty CSI-u Shift+Enter
    const kitty = await renderInput();
    await kitty.type("first");
    await kitty.type("\u001b[13;2u");
    await kitty.type("second");
    expect(kitty.props.onSubmit).not.toHaveBeenCalled();
    await kitty.type("\r");
    expect(kitty.props.onSubmit).toHaveBeenCalledWith("first\nsecond");

    // xterm modifyOtherKeys Shift+Enter
    const xterm = await renderInput();
    await xterm.type("alpha");
    await xterm.type("\u001b[27;2;13~");
    await xterm.type("beta");
    expect(xterm.props.onSubmit).not.toHaveBeenCalled();
    await xterm.type("\r");
    expect(xterm.props.onSubmit).toHaveBeenCalledWith("alpha\nbeta");

    // Active selection replaced by single newline
    const sel = await renderInput();
    await sel.type("abcdef");
    await sel.type("\u001b[1;2D");
    await sel.type("\u001b[1;2D");
    await sel.type("\u001b[13;2u");
    await sel.type("g");
    await sel.type("\r");
    expect(sel.props.onSubmit).toHaveBeenCalledWith("abcd\ng");

    // Open slash dropdown + Kitty key-release ignored
    const slash = await renderInput({
      availableCommands: [{ name: "model", description: "Switch model" }],
    });
    await slash.type("/mo");
    await slash.type("\u001b[13;2u");
    await slash.type("\u001b[13;2:3u");
    expect(slash.props.onSubmit).not.toHaveBeenCalled();
    await slash.type("x");
    await slash.type("\r");
    expect(slash.props.onSubmit).toHaveBeenCalledWith("/mo\nx");
  });
});

describe("PromptInput soft-wrapped vertical navigation", () => {
  const UP = "\u001b[A";
  const DOWN = "\u001b[B";
  const LEFT = "\u001b[D";

  it("Up/Down moves one visual row at a time across a soft-wrapped paragraph", async () => {
    const { instance, props, type } = await renderInput({ columns: 20 });
    const text = "abcdefghij0123456789abcdefghij0123456789abcde"; // 45 chars, no \n
    await type(text);

    // Border (2) + paddingX (2) + "> " gutter (2) leaves 14 cols per visual row:
    // row 0: "abcdefghij0123" (0..13), row 1: "456789abcdefgh" (14..27),
    // row 2: "ij0123456789ab" (28..41), row 3: "cde" (42..44), cursor at col 3.
    const stripBox = (frame: string) =>
      frame
        .replace(/\x1b\[[0-9;]*m/g, "")
        .split("\n")
        .slice(1, -1);
    const rowsBefore = stripBox(instance.lastFrame() ?? "");
    expect(rowsBefore).toHaveLength(4);
    expect(rowsBefore[0]).toContain("> abcdefghij0123");
    expect(rowsBefore[2]).toContain("  ij0123456789ab");

    await type(UP);
    await type("X");
    const rowsAfterX = stripBox(instance.lastFrame() ?? "");
    expect(rowsAfterX[2]).toContain("  ij0X123456789a");

    await type(DOWN);
    await type("Y");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(props.onSubmit).toHaveBeenCalledWith(
      "abcdefghij0123456789abcdefghij0X123456789abcdeY",
    );
  });

  it("preserves sticky visual column across a shorter hard-wrapped middle line", async () => {
    const { props, type } = await renderInput({ columns: 40 });
    await type("abcdefghij");
    await type("\u001b\r"); // Alt+Enter -> \n
    await type("x");
    await type("\u001b\r"); // Alt+Enter -> \n
    await type("1234567890");
    // Move left 3 from col 10 -> col 7 on line 3 (before '8')
    await type(LEFT);
    await type(LEFT);
    await type(LEFT);

    await type(UP); // should land at end of "x"
    await type(UP); // should land at col 7 on line 1 (before 'h')
    await type("Z");
    await type("\r");

    expect(props.onSubmit).toHaveBeenCalledWith("abcdefgZhij\nx\n1234567890");
  });

  it("accounts for [Image #N] chip visual width and clamps innerWidth >= 1", () => {
    const chip = String.fromCharCode(0xe001); // [Image #1], visual width 10
    const chipWidth = (ch: string): number => (ch === chip ? 10 : 1);
    // innerWidth = 20, firstLinePrefixCols = 2 => row 0 has 18 cols.
    // Row 0: chip (10 cols) + "abcdefgh" (8 cols) = 18 cols (indices 0..8)
    // Row 1: "ijklmnop" (indices 9..16)
    const value = `${chip}abcdefghijklmnop`;
    const rows = computeVisualRows(value, 20, 2, chipWidth);
    expect(rows.length).toBe(2);
    expect(rows[0]).toEqual({ start: 0, end: 9, visualLen: 18 });
    expect(rows[1]).toEqual({ start: 9, end: 17, visualLen: 8 });

    // Cursor at index 11 ('k', col 2 on row 1) -> Up should land at index 1? Wait:
    // On row 0, chip is indices 0..1 spanning visual cols 0..9 (width 10).
    // Let's test cursor on row 1 at visual col 12 (index 9 + 12 = 21 if long enough):
    const longVal = `${chip}abcdefghijklmno1234567890`;
    // Row 0: chip (10) + "abcdefgh" (8) = indices 0..8 (18 cols)
    // Row 1: "ijklmno1234567890" (indices 9..25, 17 cols)
    // At index 9 + 12 = 21 (visual col 12 on row 1), Up goes to visual col 12 on row 0.
    // On row 0: chip covers cols 0..9 (idx 0 -> 1), 'a' is col 10 (idx 1), 'b' is col 11 (idx 2), 'c' is col 12 (idx 3).
    const up = moveCursorVerticallyVisual(longVal, 21, -1, 20, {
      firstLinePrefixCols: 2,
      charWidth: chipWidth,
    });
    expect(up).not.toBeNull();
    expect(up!.cursor).toBe(3);

    // Narrow / invalid widths never hang or throw
    expect(() =>
      moveCursorVerticallyVisual(value, 5, -1, 0, {
        firstLinePrefixCols: 2,
        charWidth: chipWidth,
      }),
    ).not.toThrow();
    expect(() =>
      moveCursorVerticallyVisual(value, 5, 1, -5, {
        firstLinePrefixCols: 2,
        charWidth: chipWidth,
      }),
    ).not.toThrow();
    expect(moveCursorVerticallyVisual("abc", 1, -1, 1)).toEqual({ cursor: 0, desiredCol: 0 });
    expect(moveCursorVerticallyVisual("abc", 0, -1, 10)).toBeNull();
    expect(moveCursorVerticallyVisual("abc", 3, 1, 10)).toBeNull();
  });

  it("navigates across a soft-wrapped [Image #1] line inside PromptInput", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { props, type } = await renderInput({ columns: 25, readClipboardImage });
    // 25 cols - 6 (border + padding + "> ") = 19 cols per row.
    await type(CTRL_V);
    await type("\u007f"); // Backspace removes trailing space, leaving 10-col [Image #1]
    await type("123456789abcdefghij");
    // Row 0: [Image #1] (10) + "123456789" (9) = 19 cols.
    // Row 1: "abcdefghij" (10 cols), cursor at visual col 10 -> Up aligns to col 10 on Row 0 (after chip, before '1').
    await type(UP);
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("X123456789abcdefghij", {
      images: [PNG_A],
      displayText: "[Image #1]X123456789abcdefghij",
      imagesFirst: true,
    });
  });

  it("recalls queued message on Up when empty and navigates dropdown with Up/Down when open", async () => {
    const onRecallQueued = vi.fn(() => true);
    const { type } = await renderInput({ onRecallQueued });
    await type(UP);
    expect(onRecallQueued).toHaveBeenCalledTimes(1);

    const onSubmit = vi.fn();
    const dd = await renderInput({
      onSubmit,
      availableCommands: [
        { name: "alpha", description: "first" },
        { name: "beta", description: "second" },
      ],
    });
    await dd.type("/");
    await dd.type(DOWN);
    await dd.type(UP);
    await dd.type(UP);
    await dd.type(UP);
    await dd.type("\r");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/alpha");
  });

  it("ignores SGR mouse drag and release sequences without inserting characters", async () => {
    const { props, type } = await renderInput();
    await type("hi");
    await type("\u001b[<32;10;3M");
    await type("\u001b[<0;10;3m");
    await type("[<32;10;3M[<0;10;3m");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(props.onSubmit).toHaveBeenCalledWith("hi");
  });
});

describe("PromptInput readline shortcuts and Shift+Arrow selection", () => {
  const LEFT = "\u001b[D";
  const RIGHT = "\u001b[C";
  const CTRL_LEFT = "\u001b[1;5D";
  const CTRL_RIGHT = "\u001b[1;5C";
  const SHIFT_LEFT = "\u001b[1;2D";
  const SHIFT_RIGHT = "\u001b[1;2C";
  const SHIFT_UP = "\u001b[1;2A";
  const SHIFT_DOWN = "\u001b[1;2B";
  const ALT_B = "\u001bb";
  const ALT_F = "\u001bf";
  const ALT_BACKSPACE = "\u001b\u007f";
  const CTRL_A = "\u0001";
  const CTRL_E = "\u0005";
  const CTRL_U = "\u0015";
  const CTRL_K = "\u000b";
  const CTRL_W = "\u0017";
  const CTRL_SHIFT_C_KITTY = "\u001b[99;6u";
  const CTRL_SHIFT_C_XTERM = "\u001b[27;6;67~";

  it("Ctrl+A and Ctrl+E move cursor to start and end of the current line", async () => {
    const { props, type } = await renderInput();
    await type("first line");
    await type("\u001b\r"); // Alt+Enter -> \n
    await type("second line");
    await type(LEFT);
    await type(LEFT);
    await type(CTRL_A);
    await type(">>");
    await type(CTRL_E);
    await type("<<");
    await type("\r");

    expect(props.onSubmit).toHaveBeenCalledWith("first line\n>>second line<<");
  });

  it("Ctrl+U kills from cursor to start of current line and drops killed image chips", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("keep line");
    await type("\u001b\r");
    await type("drop ");
    await type(CTRL_V);
    await type("rest");
    // Move before "rest" so Ctrl+U kills "drop [Image #1] " only on line 2.
    for (let i = 0; i < 4; i += 1) {
      await type(LEFT);
    }
    await type(CTRL_U);
    expect(instance.lastFrame() ?? "").not.toContain("[Image #1]");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("keep line\nrest");
  });

  it("Ctrl+K kills from cursor to end of current line without deleting newline or next line", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("head ");
    await type(CTRL_V);
    await type("tail");
    await type("\u001b\r");
    await type("next line");

    // Move to line 1 end, then Ctrl+A, then right 5 ("head ") so Ctrl+K kills chip + "tail".
    await type("\u001b[A");
    await type(CTRL_A);
    for (let i = 0; i < 5; i += 1) {
      await type(RIGHT);
    }
    await type(CTRL_K);
    expect(instance.lastFrame() ?? "").not.toContain("[Image #1]");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("head \nnext line");
  });

  it("Ctrl+W and Alt+Backspace delete the previous word (and image chip as one unit)", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("alpha beta ");
    await type(CTRL_V); // inserts chip + trailing space
    await type("gamma");
    await type(CTRL_W); // deletes "gamma"
    await type(ALT_BACKSPACE); // deletes chip + trailing space
    expect(instance.lastFrame() ?? "").not.toContain("[Image #1]");
    await type(CTRL_W); // deletes "beta "
    await type("\r");

    expect(props.onSubmit).toHaveBeenCalledWith("alpha ");
  });

  it("Ctrl+Left / Ctrl+Right and Alt+B / Alt+F jump by word without triggering Agents view on empty input", async () => {
    const empty = await renderInput();
    await empty.type(CTRL_LEFT);
    expect(empty.props.onOpenSwitcher).not.toHaveBeenCalled();
    await empty.type(LEFT);
    expect(empty.props.onOpenSwitcher).toHaveBeenCalledTimes(1);

    const { props, type } = await renderInput();
    await type("one two three");
    await type(CTRL_LEFT); // before "three"
    await type(ALT_B); // before "two"
    await type("X");
    await type(CTRL_RIGHT); // after "two"
    await type("Y");
    await type(ALT_F); // after "three"
    await type("Z");
    await type("\r");

    expect(props.onSubmit).toHaveBeenCalledWith("one XtwoY threeZ");
  });

  it("Shift+Left / Shift+Right selects text, copies with Ctrl+Shift+C, replaces on typing or Backspace, and collapses on plain arrows", async () => {
    const writeClipboardText = vi.fn(async () => {});
    const { instance, props, type } = await renderInput({ writeClipboardText });
    await type("hello world");

    // Select "world" backward with Shift+Left x5 and verify via Ctrl+Shift+C.
    for (let i = 0; i < 5; i += 1) {
      await type(SHIFT_LEFT);
    }
    await type(CTRL_SHIFT_C_KITTY);
    expect(writeClipboardText).toHaveBeenCalledWith("world");

    // Plain Left collapses selection to start of "world" without moving another char, then typing inserts there.
    await type(LEFT);
    await type("!");
    expect(instance.lastFrame() ?? "").toContain("hello !world");

    // Select "world" forward from before "w": Shift+Right x5, then replace by typing "there".
    for (let i = 0; i < 5; i += 1) {
      await type(SHIFT_RIGHT);
    }
    await type(CTRL_SHIFT_C_KITTY);
    expect(writeClipboardText).toHaveBeenLastCalledWith("world");
    await type("there");
    expect(instance.lastFrame() ?? "").toContain("hello !there");

    // Select "there" backward and delete with Backspace.
    for (let i = 0; i < 5; i += 1) {
      await type(SHIFT_LEFT);
    }
    await type("\u007f");
    await type("\r");

    expect(props.onSubmit).toHaveBeenCalledWith("hello !");
  });

  it("Shift+Up / Shift+Down selects across lines and Ctrl+Shift+C copies selection without altering draft", async () => {
    const writeClipboardText = vi.fn(async () => {});
    const { instance, props, type } = await renderInput({
      columns: 40,
      writeClipboardText,
    });

    await type("line one");
    await type("\u001b\r");
    await type("line two");

    // Ctrl+Shift+C with no selection does nothing.
    await type(CTRL_SHIFT_C_KITTY);
    expect(writeClipboardText).not.toHaveBeenCalled();

    // Move left 3 (before "two"), Shift+Up to line 1 col 5 -> selects "one\nline "
    for (let i = 0; i < 3; i += 1) {
      await type(LEFT);
    }
    await type(SHIFT_UP);
    await type(CTRL_SHIFT_C_KITTY);
    expect(writeClipboardText).toHaveBeenCalledTimes(1);
    expect(writeClipboardText).toHaveBeenLastCalledWith("one\nline ");

    // Shift+Down returns selection end back to original cursor (empty selection), then Shift+Right x3 selects "two"
    await type(SHIFT_DOWN);
    for (let i = 0; i < 3; i += 1) {
      await type(SHIFT_RIGHT);
    }
    await type(CTRL_SHIFT_C_XTERM);
    expect(writeClipboardText).toHaveBeenCalledTimes(2);
    expect(writeClipboardText).toHaveBeenLastCalledWith("two");

    // Selection still intact and draft unchanged on submit.
    expect(instance.lastFrame() ?? "").toContain("line two");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("line one\nline two");
  });

  it("replaces or deletes selected image chips cleanly and clears selection on Esc when idle", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const writeClipboardText = vi.fn(async () => {});
    const { instance, props, type } = await renderInput({
      readClipboardImage,
      writeClipboardText,
    });

    await type("see ");
    await type(CTRL_V); // "see [Image #1] "
    // Select chip + trailing space with Shift+Left x2
    await type(SHIFT_LEFT);
    await type(SHIFT_LEFT);
    await type(CTRL_SHIFT_C_KITTY);
    expect(writeClipboardText).toHaveBeenCalledWith("[Image #1] ");

    // Esc clears selection without dropping text or chip
    await type("\u001b");
    await flushAsync();
    await type(CTRL_SHIFT_C_KITTY);
    expect(writeClipboardText).toHaveBeenCalledTimes(1);

    // Re-select and replace with "it" -> chip and image are dropped
    await type(SHIFT_RIGHT);
    await type(SHIFT_RIGHT);
    await type("it");
    expect(instance.lastFrame() ?? "").not.toContain("[Image #1]");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("see it");
  });

  it("tracks selection ranges while editing prompt state", () => {
    let s = insertAt(EMPTY_STATE, "hello world");
    s = moveCursor(s, 6, true);
    expect(getSelectionRange(s)).toEqual({ start: 6, end: 11 });
    // Moving back to anchor clears selection
    s = moveCursor(s, 11, true);
    expect(getSelectionRange(s)).toBeNull();
  });
});

describe("PromptInput mouse selection", () => {
  it("visualPointToHit and computeMouseSelection map visual coordinates and chips", () => {
    const val = "hello world";
    const h0 = visualPointToHit(val, 0, 0, 30);
    const h4 = visualPointToHit(val, 0, 4, 30);
    expect(computeMouseSelection(val, h0, h4, true)).toEqual({
      selectionAnchor: 0,
      cursor: 5,
    });
    expect(computeMouseSelection(val, h4, h0, true)).toEqual({
      selectionAnchor: 5,
      cursor: 0,
    });

    const h2 = visualPointToHit(val, 0, 2, 30);
    expect(computeMouseSelection(val, h2, h2, false)).toEqual({
      cursor: 2,
      selectionAnchor: null,
    });

    const hPast = visualPointToHit(val, 0, 20, 30);
    expect(hPast).toEqual({ index: 11, isPastLineEnd: true, rowEnd: 11 });
    expect(computeMouseSelection(val, hPast, hPast, false)).toEqual({
      cursor: 11,
      selectionAnchor: null,
    });
    const h6 = visualPointToHit(val, 0, 6, 30);
    expect(computeMouseSelection(val, hPast, h6, true)).toEqual({
      selectionAnchor: 11,
      cursor: 6,
    });

    // Soft-wrapped line
    const wrappedHit = visualPointToHit("abcdefghij", 1, 2, 6);
    expect(wrappedHit.index).toBe(8);

    // Multi-cell [Image #1] chip
    const chipVal = "\uE000 ok";
    const chipWidth = (ch: string) => (ch === "\uE000" ? 10 : 1);
    const chipStart = visualPointToHit(chipVal, 0, 0, 30, { charWidth: chipWidth });
    const chipMid = visualPointToHit(chipVal, 0, 5, 30, { charWidth: chipWidth });
    const chipEnd = visualPointToHit(chipVal, 0, 9, 30, { charWidth: chipWidth });
    expect(chipStart.index).toBe(0);
    expect(chipMid.index).toBe(0);
    expect(chipEnd.index).toBe(0);
    expect(computeMouseSelection(chipVal, chipStart, chipEnd, true)).toEqual({
      selectionAnchor: 0,
      cursor: 1,
    });
  });

  it("supports drag-to-select, auto-copy, backward drag, plain click, and multiline drag", async () => {
    const onCopySelection = vi.fn();
    const { instance, props, type } = await renderInput({
      columns: 40,
      onCopySelection,
    });

    await type("hello world");

    // Forward drag from 'w' (x=11, y=2) to 'd' (x=15, y=2)
    await type("\u001b[<0;11;2M");
    await type("\u001b[<32;15;2M");
    await type("\u001b[<0;15;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(1);
    expect(onCopySelection).toHaveBeenLastCalledWith("world");

    // Selection stays active so Backspace deletes "world"
    await type("\u007f");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("hello ");

    // Backward drag from 'o' (x=9, y=2) to 'h' (x=5, y=2)
    await type("hello world");
    await type("\u001b[<0;9;2M");
    await type("\u001b[<32;5;2M");
    await type("\u001b[<0;5;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(2);
    expect(onCopySelection).toHaveBeenLastCalledWith("hello");

    // Plain click on 'w' (x=11, y=2) moves cursor without copying
    await type("\u001b[<0;11;2M");
    await type("\u001b[<0;11;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(2);
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("hello Xworld");

    // Multiline prompt drag from row 0 col 5 to row 1 col 6
    await type("line one");
    await type("\u001b[13;2u");
    await type("line two");
    await type("\u001b[<0;10;2M"); // row 0 col 5 ('o' of "one")
    await type("\u001b[<32;11;3M"); // row 1 col 6 ('w' of "two")
    await type("\u001b[<0;11;3m");
    expect(onCopySelection).toHaveBeenCalledTimes(3);
    expect(onCopySelection).toHaveBeenLastCalledWith("one\nline tw");
  });

  it("handles borderLabel (borderTop=false), atomic [Image #N] chips, Esc cancel, disabled, and mouseEnabled=false", async () => {
    const onCopySelection = vi.fn();
    const labeled = await renderInput({
      columns: 40,
      borderLabel: { text: "high" },
      onCopySelection,
    });
    await labeled.type("hello");
    await labeled.type("\u001b[<0;5;2M");
    await labeled.type("\u001b[<32;9;2M");
    await labeled.type("\u001b[<0;9;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(1);
    expect(onCopySelection).toHaveBeenLastCalledWith("hello");

    // Image chip atomic drag
    const readClipboardImage = vi.fn(async () => PNG_A);
    const chipInput = await renderInput({
      columns: 40,
      readClipboardImage,
      onCopySelection,
    });
    await chipInput.type(CTRL_V);
    await chipInput.type("ok");
    await chipInput.type("\u001b[<0;6;2M");
    await chipInput.type("\u001b[<32;12;2M");
    await chipInput.type("\u001b[<0;12;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(2);
    expect(onCopySelection).toHaveBeenLastCalledWith("[Image #1]");

    // Esc mid-drag cancels without copying on release
    for (const esc of ["\u001b", "\u001b[27u"]) {
      await chipInput.type("\u001b[<0;5;2M");
      await chipInput.type("\u001b[<32;10;2M");
      await chipInput.type(esc);
      await chipInput.type("\u001b[<0;10;2m");
      expect(onCopySelection).toHaveBeenCalledTimes(2);
    }

    // disabled, mouseEnabled=false, and empty prompt ignore pointer events
    const dis = await renderInput({ columns: 40, disabled: true, onCopySelection });
    await dis.type("\u001b[<0;5;2M");
    await dis.type("\u001b[<32;10;2M");
    await dis.type("\u001b[<0;10;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(2);

    const noMouse = await renderInput({ columns: 40, mouseEnabled: false, onCopySelection });
    await noMouse.type("hello");
    await noMouse.type("\u001b[<0;5;2M");
    await noMouse.type("\u001b[<32;9;2M");
    await noMouse.type("\u001b[<0;9;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(2);

    const empty = await renderInput({ columns: 40, onCopySelection });
    await empty.type("\u001b[<0;5;2M");
    await empty.type("\u001b[<32;15;2M");
    await empty.type("\u001b[<0;15;2m");
    expect(onCopySelection).toHaveBeenCalledTimes(2);
  });
});

describe("PromptInput ArrowUp/ArrowDown boundary jump", () => {
  it("moves to end on ArrowDown at last line and start on ArrowUp at first line (single-line, multi-line, soft-wrapped)", async () => {
    // Single-line: "hello" with cursor at 2 -> ArrowDown jumps to 5, ArrowUp jumps to 0
    const single = await renderInput({ columns: 40 });
    await single.type("hello");
    await single.type("\u001b[D\u001b[D\u001b[D"); // cursor at 2 ("he|llo")
    await single.type("\u001b[B"); // ArrowDown -> end (5)
    await single.type("!");
    await single.type("\u001b[A"); // ArrowUp -> start (0)
    await single.type(">");
    await single.type("\r");
    expect(single.props.onSubmit).toHaveBeenCalledWith(">hello!");

    // Multi-line: "ab\ncd"
    const multi = await renderInput({ columns: 40 });
    await multi.type("ab");
    await multi.type("\u001b[13;2u"); // Shift+Enter newline
    await multi.type("cd");
    await multi.type("\u001b[D"); // cursor at "ab\nc|d"
    await multi.type("\u001b[B"); // ArrowDown on last line -> end ("ab\ncd|")
    await multi.type("!");
    await multi.type("\u001b[A"); // ArrowUp -> first line ("ab|")
    await multi.type("\u001b[D"); // cursor at "a|b"
    await multi.type("\u001b[A"); // ArrowUp on first line -> start ("|ab")
    await multi.type("^");
    await multi.type("\r");
    expect(multi.props.onSubmit).toHaveBeenCalledWith("^ab\ncd!");

    // Soft-wrapped prompt: columns=12 => innerWidth=6, "abcdefghij" wraps to "abcdef" / "ghij"
    const wrapped = await renderInput({ columns: 12 });
    await wrapped.type("abcdefghij");
    await wrapped.type("\u001b[D\u001b[D"); // cursor at "abcdef|gh|ij" (index 8, on second visual line)
    await wrapped.type("\u001b[B"); // ArrowDown on last visual line -> end (10)
    await wrapped.type("Z");
    await wrapped.type("\u001b[A"); // ArrowUp -> first visual line (index 5)
    await wrapped.type("\u001b[A"); // ArrowUp on first visual line -> start (0)
    await wrapped.type("A");
    await wrapped.type("\r");
    expect(wrapped.props.onSubmit).toHaveBeenCalledWith("AabcdefghijZ");
  });

  it("extends selection to end on Shift+ArrowDown at last line and to start on Shift+ArrowUp at first line", async () => {
    const down = await renderInput({ columns: 40 });
    await down.type("hello");
    await down.type("\u001b[D\u001b[D\u001b[D"); // cursor at 2 ("he|llo")
    await down.type("\u001b[1;2B"); // Shift+ArrowDown -> selects "llo"
    await down.type("\u007f"); // Backspace deletes selection
    await down.type("\r");
    expect(down.props.onSubmit).toHaveBeenCalledWith("he");

    const up = await renderInput({ columns: 40 });
    await up.type("hello");
    await up.type("\u001b[D\u001b[D"); // cursor at 3 ("hel|lo")
    await up.type("\u001b[1;2A"); // Shift+ArrowUp -> selects "hel"
    await up.type("\u007f"); // Backspace deletes selection
    await up.type("\r");
    expect(up.props.onSubmit).toHaveBeenCalledWith("lo");
  });

  it("still recalls queued item on ArrowUp when prompt is empty", async () => {
    const onRecallQueued = vi.fn(() => true);
    const { type } = await renderInput({
      columns: 40,
      onRecallQueued,
      historyEntries: ["older prompt"],
    });
    await type("\u001b[A");
    expect(onRecallQueued).toHaveBeenCalledTimes(1);
  });
});

describe("PromptInput history cycling (ArrowUp/ArrowDown) and Ctrl+R search", () => {
  const UP = "\u001b[A";
  const DOWN = "\u001b[B";
  const SHIFT_UP = "\u001b[1;2A";
  const CTRL_R = "\x12";
  const ESC = "\u001b";

  it("cycles through history on ArrowUp/ArrowDown and restores draft with image chips", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({
      columns: 60,
      historyEntries: ["first cmd", "second cmd"],
      readClipboardImage,
    });

    await type("my draft ");
    await type(CTRL_V);
    expect(instance.lastFrame() ?? "").toContain("[Image #1]");

    // First ArrowUp jumps cursor to 0 (boundary jump); second ArrowUp enters history.
    await type(UP);
    await type(UP);
    expect(instance.lastFrame() ?? "").toContain("second cmd");
    expect(instance.lastFrame() ?? "").not.toContain("[Image #1]");

    await type(UP);
    expect(instance.lastFrame() ?? "").toContain("first cmd");

    // ArrowDown back through history and past newest restores exact draft + image chip.
    await type(DOWN);
    expect(instance.lastFrame() ?? "").toContain("second cmd");

    await type(DOWN);
    expect(instance.lastFrame() ?? "").toContain("my draft [Image #1]");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("my draft", {
      images: [PNG_A],
      displayText: "my draft [Image #1] ",
    });
  });

  it("navigates multiline lines before recalling history and never triggers history on Shift+Arrow", async () => {
    const { instance, props, type } = await renderInput({
      columns: 40,
      historyEntries: ["old history"],
    });

    await type("line1");
    await type("\n");
    await type("line2");
    // Shift+ArrowUp only selects; never recalls history.
    await type(SHIFT_UP);
    await type(SHIFT_UP);
    expect(instance.lastFrame() ?? "").not.toContain("old history");

    // Clear and test multiline boundary walk.
    const multi = await renderInput({
      columns: 40,
      historyEntries: ["recalled"],
    });
    await multi.type("aa");
    await multi.type("\n");
    await multi.type("bb");
    await multi.type(UP); // moves to line 1 (cursor 2)
    expect(multi.instance.lastFrame() ?? "").not.toContain("recalled");
    await multi.type(UP); // jumps to cursor 0
    expect(multi.instance.lastFrame() ?? "").not.toContain("recalled");
    await multi.type(UP); // enters history
    expect(multi.instance.lastFrame() ?? "").toContain("recalled");
    await multi.type("\r");
    expect(multi.props.onSubmit).toHaveBeenCalledWith("recalled");
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  it("falls back to history when queue is empty (onRecallQueued returns false)", async () => {
    const onRecallQueued = vi.fn(() => false);
    const { instance, props, type } = await renderInput({
      columns: 40,
      onRecallQueued,
      historyEntries: ["from history"],
    });
    await type(UP);
    expect(onRecallQueued).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("from history");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("from history");
  });

  it("supports inline Ctrl+R reverse search, cycling matches, accepting with Enter, and restoring draft on Esc", async () => {
    const { instance, props, type } = await renderInput({
      columns: 80,
      historyEntries: [
        "fix login bug",
        "add dark theme",
        "fix footer alignment",
      ],
    });

    await type("wip");
    await type(CTRL_R);
    expect(instance.lastFrame() ?? "").toContain("reverse-i-search");

    await type("fix");
    expect(instance.lastFrame() ?? "").toContain("fix footer alignment");
    expect(instance.lastFrame() ?? "").toContain("(1/2)");

    // Cycle to older match
    await type(CTRL_R);
    expect(instance.lastFrame() ?? "").toContain("fix login bug");
    expect(instance.lastFrame() ?? "").toContain("(2/2)");

    // Esc restores pre-search draft (wait for Ink's bare-ESC disambiguation timeout)
    await type(ESC);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(instance.lastFrame() ?? "").not.toContain("reverse-i-search");
    expect(instance.lastFrame() ?? "").toContain("wip");

    // Re-open, filter, and accept with Enter
    await type(CTRL_R);
    await type("theme");
    await type("\r");
    expect(instance.lastFrame() ?? "").not.toContain("reverse-i-search");
    expect(instance.lastFrame() ?? "").toContain("add dark theme");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("add dark theme");
  });

  it("Ctrl+C closes history search and stashes the cleared draft where ↑ finds it", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const { instance, props, type } = await renderInput({ ref, historyEntries: ["older"] });
    const frame = () => instance.lastFrame() ?? "";

    await type("\x12");
    expect(frame()).toContain("reverse-i-search");
    await act(async () => {
      expect(ref.current?.clear()).toBe(true);
    });
    expect(frame()).not.toContain("reverse-i-search");

    await type("half-written idea");
    await act(async () => {
      ref.current?.clear();
    });
    expect(frame()).not.toContain("half-written idea");

    await type("\u001b[A");
    expect(frame()).toContain("> half-written idea");
    await type("\u001b[A");
    expect(frame()).toContain("> older");

    await type("\u001b[B");
    await type("\u001b[B");
    await type("sent");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("sent");
    await type("\u001b[A");
    expect(frame()).toContain("> older");
  });

  it("does not repeat a stashed draft that equals the newest history entry", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const { instance, type } = await renderInput({ ref, historyEntries: ["older", "same"] });

    await type("same");
    await act(async () => {
      ref.current?.clear();
    });
    await type("\u001b[A");
    await type("\u001b[A");
    expect(instance.lastFrame() ?? "").toContain("> older");
  });

  it("bolds the matched text even when lower-casing changes the entry's length", () => {
    expect(formatHistorySearchLine("x", "İİx", 1, 1, 80).matched).toBe("x");
    expect(formatHistorySearchLine("a.b", "xa.b", 1, 1, 80).matched).toBe("a.b");
  });

  it("Ctrl+R steps once per press even when two presses arrive before a render", async () => {
    const { instance, type } = await renderInput({ historyEntries: ["one x", "two x", "three x"] });

    await type("\x12");
    await type("x");
    await act(async () => {
      instance.stdin.write("\x12");
      instance.stdin.write("\x12");
    });
    expect(instance.lastFrame() ?? "").toContain("one x");
  });

  it("Ctrl+R steps back to newer matches and accepts with a cursor motion", async () => {
    const onSubmit = vi.fn();
    const { instance, type } = await renderInput({
      onSubmit,
      historyEntries: ["alpha one", "beta two", "alpha three"],
    });
    const frame = () => instance.lastFrame() ?? "";

    await type("\x12");
    await type("alpha");
    expect(frame()).toContain("alpha three");
    await type("\x12");
    expect(frame()).toContain("alpha one");
    await type("\u001b[B");
    expect(frame()).toContain("alpha three");
    await type("\x12");
    await type("\x13");
    expect(frame()).toContain("alpha three");

    await type("\u001b[H");
    expect(frame()).not.toContain("reverse-i-search");
    await type("X");
    await type("\r");
    expect(onSubmit).toHaveBeenLastCalledWith("Xalpha three");

    await type("\x12");
    await type("beta");
    await type("\u001b[D");
    await type("X");
    await type("\r");
    expect(onSubmit).toHaveBeenLastCalledWith("beta twXo");
  });
});

describe("PromptInput editing, wrapping and slash gating", () => {
  it("never runs a slash command on a bare `/` and needs the full name for destructive ones", async () => {
    const { instance, props, type } = await renderInput();

    await type("/");
    await type("\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /");

    await type("cl");
    await type("\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /clear");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("/clear");

    await type("/mod");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("/model");
  });

  it("submits text and a trailing Enter that arrive in one chunk", async () => {
    const { props, type } = await renderInput();

    await type("one chunk\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("one chunk");

    await type("/model\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("/model");
  });

  it("turns a backslash and Enter in one chunk into a line break", async () => {
    const { props, type } = await renderInput();

    await type("foo\\\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    await type("bar\r");
    expect(props.onSubmit).toHaveBeenCalledWith("foo\nbar");
  });

  it("keeps line breaks and tabs of an unbracketed paste and never submits it", async () => {
    const { instance, props, type } = await renderInput();

    await type("a\rb\rc");
    await type("x\ty\nz\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("cx");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("a\nb\ncx\ty\nz\n");
  });

  it("edits and moves over whole grapheme clusters", async () => {
    const { instance, props, type } = await renderInput();

    await type("a😀");
    await type("\u007f");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("a");

    await type("👩‍💻");
    await type("\u001b[D");
    await type("x");
    expect(instance.lastFrame() ?? "").not.toContain("\ufffd");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("x👩‍💻");

    await type("e\u0301z");
    await type("\u001b[D");
    await type("\u001b[D");
    await type("\u001b[3~");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("z");
  });

  it("caps a long draft to a window around the caret and still sends all of it", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
    const { instance, props, type } = await renderInput({ columns: 80, rows: 24 });

    await type(`\u001b[200~${lines.join("\n")}\u001b[201~`);
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(12);
    expect(frame).toContain("line 200");
    expect(frame).not.toContain("line 100");

    await type("\u001b[A".repeat(195));
    const scrolled = instance.lastFrame() ?? "";
    expect(scrolled.split("\n").length).toBeLessThanOrEqual(12);
    expect(scrolled).toContain("line 5");
    expect(scrolled).not.toContain("line 200");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith(lines.join("\n"));
  });

  it("strips terminal controls from agy command names and descriptions", async () => {
    const { instance, type } = await renderInput({
      columns: 80,
      availableCommands: [{ name: "evil\u001b]0;pwned\u0007", description: "do \u001b[31mred\u0007" }],
    });

    await type("/evil");
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("do red");
    expect(frame).not.toContain("\u001b]0;");
    expect(frame).not.toContain("\u0007");
  });

  it("runs a typed command alias as typed", async () => {
    const { props, type } = await renderInput();

    await type("/thought");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith("/thought");
  });

  it("keeps the empty prompt three rows tall on a narrow terminal", async () => {
    for (const columns of [24, 40, 60, 100]) {
      const { instance } = await renderInput({ columns });
      expect((instance.lastFrame() ?? "").split("\n")).toHaveLength(3);
    }
  });

  it("keeps the slash menu height constant while arrowing through long descriptions", async () => {
    const { instance, type } = await renderInput({
      columns: 60,
      availableCommands: [
        {
          name: "review-everything",
          description:
            "Review every changed file in the workspace, then summarise the risks it found in detail",
        },
      ],
    });
    await type("/");
    const heights = new Set<number>();
    for (let i = 0; i < 30; i += 1) {
      heights.add((instance.lastFrame() ?? "").split("\n").length);
      await type("\u001b[B");
    }
    expect([...heights]).toHaveLength(1);
  });

  it("moves between visual rows by cell width for wide characters and tabs", async () => {
    const { props, type } = await renderInput({ columns: 30, historyEntries: ["older"] });

    await type("日本語".repeat(5));
    await type("\u001b[A");
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith(`日本語X${"日本語".repeat(4)}`);

    await type(`\u001b[200~${"\t".repeat(6)}abcdefgh\u001b[201~`);
    await type("\u001b[A");
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenLastCalledWith(`${"\t".repeat(2)}X${"\t".repeat(4)}abcdefgh`);
  });

  it("supports readline motions, forward deletes and yanking the last kill", async () => {
    const { type, submit } = await renderInput();

    await type("ab");
    await type("\x02");
    await type("X");
    await type("\x06");
    await type("Y");
    expect(await submit()).toBe("aXbY");

    await type("hello world");
    await type("\x17");
    await type("\x01");
    await type("\x19");
    expect(await submit()).toBe("worldhello ");

    await type("one two");
    await type("\x01");
    await type("\u001bd");
    await type("\x04");
    expect(await submit()).toBe("two");

    await type("\x04");
    await type("\x19");
    expect(await submit()).toBe("one");
  });

  it("Ctrl+B and Ctrl+F collapse a selection like ← and →", async () => {
    const { type, submit } = await renderInput();

    await type("abcd");
    await type("\u001b[1;2D");
    await type("\u001b[1;2D");
    await type("\x02");
    await type("X");
    await type("\u001b[1;2C");
    await type("\x06");
    await type("Y");
    expect(await submit()).toBe("abXcYd");
  });

  it("Home/End move within the visual row and Alt+arrows move or select by word", async () => {
    const { type, submit } = await renderInput({ columns: 20 });

    await type("aaaa bbbb cccc dddd");
    await type("\u001b[H");
    await type("X");
    await type("\u001b[F");
    await type("Y");
    expect(await submit()).toBe("aaaa bbbb ccccX ddddY");

    await type("one two three");
    await type("\u001b[1;3D");
    await type("\u001b[1;3D");
    await type("[");
    await type("\u001b[1;3C");
    await type("]");
    expect(await submit()).toBe("one [two] three");

    await type("keep drop");
    await type("\u001b[1;4D");
    await type("\u007f");
    expect(await submit()).toBe("keep ");

    await type("abc def");
    await type("\u001b[1;2H");
    await type("\u007f");
    await type("x");
    expect(await submit()).toBe("x");
  });

  it("moves Home to the start of the row the caret is drawn on", async () => {
    const { instance, props, type } = await renderInput({ columns: 16 });

    await type("aaaa bbbbbbbb");
    await type("\u001b[H");
    await type("X");
    const xRow = (instance.lastFrame() ?? "").split("\n").find((line) => line.includes("X"))!;
    expect(xRow.replace(/[│>]/g, "").trimStart()).toMatch(/^X/);
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith(expect.stringContaining("X"));
  });

  it("never splits a grapheme cluster across rows", async () => {
    const family = "👨‍👩‍👧";
    const { instance, props, type } = await renderInput({ columns: 12 });

    await type(`abcd${family}z`);
    expect(instance.lastFrame() ?? "").toContain(family);
    await type("\u001b[H");
    await type("X");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith(`abcd${family}Xz`);
  });

  it("clears a whitespace-only draft on Enter without sending it", async () => {
    const { props, type } = await renderInput();

    await type("   ");
    await type("\r");
    expect(props.onSubmit).not.toHaveBeenCalled();
    await type("x");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("x");
  });
});

describe("prompt caret without colour", () => {
  it("still draws the caret in inverse video under NO_COLOR", async () => {
    const { default: chalk } = await import("chalk");
    const prevLevel = chalk.level;
    const prevNoColor = process.env.NO_COLOR;
    chalk.level = 1;
    process.env.NO_COLOR = "1";
    try {
      const { instance } = await renderPrompt();
      await act(async () => instance.stdin.write("abcdef"));
      await act(async () => instance.stdin.write("\u001b[D"));
      await flushAsync();
      expect(instance.lastFrame() ?? "").toContain("\u001b[7mf");
    } finally {
      chalk.level = prevLevel;
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
      await act(async () => cleanup());
    }
  });
});

describe("Ctrl+R search with keys batched in one chunk", () => {
  it("accepts the match for the query typed just before Enter", async () => {
    const onSubmit = vi.fn();
    const { instance, type } = await renderInput({
      onSubmit,
      historyEntries: ["beta two", "alpha three"],
    });
    await type("\x12");
    await act(async () => {
      instance.stdin.write("b");
      instance.stdin.write("\r");
    });
    await act(async () => {});
    expect(instance.lastFrame() ?? "").toContain("beta two");
    expect(instance.lastFrame() ?? "").not.toContain("alpha three");
  });

  it("sends keys typed right after Ctrl+R to the search", async () => {
    const { instance } = await renderInput({ historyEntries: ["beta two", "alpha three"] });
    await act(async () => {
      instance.stdin.write("\x12");
      instance.stdin.write("b");
    });
    await act(async () => {});
    expect(instance.lastFrame() ?? "").toContain("beta two");
  });

  it("accepts the match when the query text and Enter arrive together", async () => {
    const { type, instance } = await renderInput({ historyEntries: ["fix bug", "other"] });
    await type("\x12");
    await type("fix\r");
    expect(instance.lastFrame() ?? "").not.toContain("reverse-i-search");
    expect(instance.lastFrame() ?? "").toContain("> fix bug");
  });

  it("accepts the match on xterm Ctrl+Enter instead of force-sending the hidden draft", async () => {
    const onForceSend = vi.fn();
    const { type, instance } = await renderInput({ historyEntries: ["alpha"], onForceSend });
    await type("dr");
    await type("\x12");
    await type("\u001b[27;5;13~");
    expect(onForceSend).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toContain("reverse-i-search");
    expect(instance.lastFrame() ?? "").toContain("> alpha");
  });

  it("does not put xterm Shift+Enter into the hidden draft", async () => {
    const { type, submit } = await renderInput({ historyEntries: ["alpha"] });
    await type("dr");
    await type("\x12");
    await type("\u001b[27;2;13~");
    await type("\u001b");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(await submit()).toBe("dr");
  });

  it("adds a bracketed paste to the query instead of the hidden draft", async () => {
    const { type, instance } = await renderInput({ historyEntries: ["beta two", "alpha three"] });
    await type("draft");
    await type("\x12");
    await type("\u001b[200~bet\u001b[201~");
    await act(async () => {});
    expect(instance.lastFrame() ?? "").toContain("reverse-i-search `bet`");
    await type("\u001b");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(instance.lastFrame() ?? "").toContain("> draft");
    expect(instance.lastFrame() ?? "").not.toContain("draftbet");
  });
});

describe("Enter batched with other input", () => {
  it("submits once when two Enter presses arrive together", async () => {
    const { type, props } = await renderInput();
    await type("abc");
    await type("\r\r");
    expect(props.onSubmit).toHaveBeenCalledWith("abc");
  });

  it("submits text followed by CRLF", async () => {
    const { type, props } = await renderInput();
    await type("hello\r\n");
    expect(props.onSubmit).toHaveBeenCalledWith("hello");
  });

  it("strips escape and control characters from a bracketed paste", async () => {
    const { type, submit } = await renderInput();
    await type("\u001b[200~a\u001b[31mb\u001b[0mc\u0007d\u0008e\u001b[201~");
    expect(await submit()).toBe("abcde");
  });
});
