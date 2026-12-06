import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { AvailableCommand, SessionState } from "../../src/types/acp.js";

const renderedBoxProps: Array<{ borderColor?: string }> = [];

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  const TrackedBox: typeof actual.Box = (props) => {
    renderedBoxProps.push({ borderColor: props.borderColor });
    return React.createElement(actual.Box, props);
  };
  return { ...actual, Box: TrackedBox };
});

const { PromptInput } = await import("../../src/ui/PromptInput.js");
const { ConfigPicker } = await import("../../src/ui/ConfigPicker.js");

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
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

  it("opens local pickers for /model, /mode, and /thought without calling onSubmit", async () => {
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    for (const [cmd, expectedKind] of [
      ["/model", "model"],
      ["/mode", "mode"],
      ["/thought", "thought_level"],
      ["/effort", "thought_level"],
    ] as const) {
      await act(async () => {
        instance.stdin.write(cmd);
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onOpenPicker).toHaveBeenCalledWith(expectedKind);
    }

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits agent slash commands like /goal fix bug verbatim", async () => {
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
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
    expect(onOpenPicker).not.toHaveBeenCalled();
  });

  it("renders slash autocomplete suggestions and supports Tab completion", async () => {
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
          onOpenPicker: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("/model");
    expect(frame).toContain("/mode");
    expect(frame).toContain("/thought");
    expect(frame).toContain("/effort");
    expect(frame).toContain("/context");
    expect(frame).toContain("↓ 7 more");

    await act(async () => {
      instance.stdin.write("go");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    await act(async () => {
      instance.stdin.write("ship it");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledWith("/goal ship it");
  });

  it("runs a highlighted no-arg command immediately on Enter without sending partial text", async () => {
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    // "/" opens menu (/clear at 0, /new at 1); Down + Enter runs "/new" immediately, never "/".
    await act(async () => {
      instance.stdin.write("/");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("/new");
    expect(onOpenPicker).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toContain("> /new");

    // Partial no-arg agent command: "/com" + Enter runs "/compact" immediately, never "/com".
    await act(async () => {
      instance.stdin.write("/com");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenLastCalledWith("/compact");
  });

  it("opens a highlighted picker command immediately on Enter and clears input", async () => {
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    // "/mo" highlights /model; Down moves to /mode; Enter opens the mode picker immediately.
    await act(async () => {
      instance.stdin.write("/mo");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onOpenPicker).toHaveBeenCalledTimes(1);
    expect(onOpenPicker).toHaveBeenCalledWith("mode");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toContain("> /mo");

    // Pressing Enter again does not submit anything since input was cleared.
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onOpenPicker).toHaveBeenCalledTimes(1);
  });

  it("inserts '/<command> ' on Enter for commands with arguments and keeps cursor in input", async () => {
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    // "/go" highlights /goal (has hint); Enter completes to "/goal " without submitting.
    await act(async () => {
      instance.stdin.write("/go");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(onOpenPicker).not.toHaveBeenCalled();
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
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: true,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/com");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).not.toHaveBeenCalled();

    // Clearing and navigating "/" -> Down -> Down (/model) still opens picker during a turn.
    for (let i = 0; i < 4; i++) {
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
    expect(onOpenPicker).toHaveBeenCalledWith("model");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("completes highlighted suggestions with Tab without submitting", async () => {
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: sampleCommands,
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    // Tab on /mo + Down completes "/mode" into input without opening picker yet.
    await act(async () => {
      instance.stdin.write("/mo");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });

    expect(onOpenPicker).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /mode");

    // Next Enter opens the mode picker.
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onOpenPicker).toHaveBeenCalledWith("mode");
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
          onOpenPicker: vi.fn(),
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
          onOpenPicker: vi.fn(),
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
          onOpenPicker: vi.fn(),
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

  it("opens switcher on Left arrow when empty, and moves cursor when non-empty", async () => {
    const onOpenSwitcher = vi.fn();
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher,
          onOpenPicker: vi.fn(),
        }),
      );
    });

    // Left arrow on empty input opens switcher
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);

    // Type "ab", press Left arrow, type "X" -> "aXb"
    await act(async () => {
      instance.stdin.write("ab");
    });
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(onOpenSwitcher).toHaveBeenCalledTimes(1);

    await act(async () => {
      instance.stdin.write("X");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("aXb");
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
          onOpenPicker: vi.fn(),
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
          onOpenPicker: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("ignores input when disabled is true", async () => {
    const onSubmit = vi.fn();
    const onOpenSwitcher = vi.fn();
    const onCancel = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          disabled: true,
          isTurnRunning: true,
          availableCommands: [],
          onSubmit,
          onCancel,
          onOpenSwitcher,
          onOpenPicker: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[D");
      instance.stdin.write("hello\r");
      instance.stdin.write("\u001b");
    });

    expect(onOpenSwitcher).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("ConfigPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("navigates models with Down + Enter and calls onSelectModel", async () => {
    const session = makeSession({ modelId: "gemini-2.5-pro" });
    const onSelectModel = vi.fn();
    const onSelectConfig = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "model",
          session,
          onSelectModel,
          onSelectConfig,
          onClose,
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Select Model");
    expect(frame).toContain("Gemini 2.5 Pro");
    expect(frame).toContain("Gemini 2.5 Flash");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelectModel).toHaveBeenCalledWith("gemini-2.5-flash");
    expect(onSelectConfig).not.toHaveBeenCalled();
  });

  it("navigates modes with Down + Enter and calls onSelectConfig('mode', value)", async () => {
    const session = makeSession({ modeId: "default" });
    const onSelectModel = vi.fn();
    const onSelectConfig = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session,
          onSelectModel,
          onSelectConfig,
          onClose: vi.fn(),
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("Select Mode");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelectConfig).toHaveBeenCalledWith("mode", "accept-edits");
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("navigates thought levels with Down + Enter and calls onSelectConfig('thought_level', value)", async () => {
    const session = makeSession({ thoughtLevel: "low" });
    const onSelectConfig = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "thought_level",
          session,
          onSelectModel: vi.fn(),
          onSelectConfig,
          onClose: vi.fn(),
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("Select Thinking Level");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelectConfig).toHaveBeenCalledWith("thought_level", "high");
  });

  it("closes on Esc without selecting", async () => {
    const session = makeSession();
    const onSelectModel = vi.fn();
    const onSelectConfig = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "model",
          session,
          onSelectModel,
          onSelectConfig,
          onClose,
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onSelectConfig).not.toHaveBeenCalled();
  });

  it("opens local color picker for /color without calling onSubmit and applies accentColor to prompt border (#38)", async () => {
    renderedBoxProps.length = 0;
    const onSubmit = vi.fn();
    const onOpenPicker = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          accentColor: "magenta",
          onSubmit,
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker,
        }),
      );
    });

    expect(renderedBoxProps.some((b) => b.borderColor === "magenta")).toBe(true);

    await act(async () => {
      instance.stdin.write("/color");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onOpenPicker).toHaveBeenCalledWith("color");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("renders ConfigPicker for kind='color' with default and palette options and calls onSelectColor (#38)", async () => {
    const session = makeSession();
    const onSelectColor = vi.fn();
    const onSelectModel = vi.fn();
    const onSelectConfig = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "color",
          session,
          currentColor: "cyan",
          onSelectModel,
          onSelectConfig,
          onSelectColor,
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Select session color");
    expect(frame).toContain("default");
    expect(frame).toContain("cyan");
    expect(frame).toContain("magenta");
    expect(frame).toContain("(current)");

    // Current is cyan (index 1); press Down twice -> green -> yellow, press Enter.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelectColor).toHaveBeenCalledWith("yellow");
    expect(onSelectModel).not.toHaveBeenCalled();
    expect(onSelectConfig).not.toHaveBeenCalled();
  });

  it("windows options to maxVisibleOptions and scrolls smoothly with ↑/↓ indicators (BUGS_OPEN #2)", async () => {
    const manyModes = Array.from({ length: 12 }, (_, i) => ({
      id: `mode-${i}`,
      name: `Mode ${String(i).padStart(2, "0")}`,
      description: `Description ${i}`,
    }));
    const session = makeSession({
      modeId: "mode-0",
      availableModes: manyModes,
    });
    const onSelectConfig = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session,
          maxVisibleOptions: 5,
          onSelectModel: vi.fn(),
          onSelectConfig,
          onClose: vi.fn(),
        }),
      );
    });

    // Initial window: first 5 options + "↓ 7 more", height <= 4 chrome + 5 options + 1 indicator = 10
    const initialFrame = instance.lastFrame() ?? "";
    expect(initialFrame).toContain("Mode 00");
    expect(initialFrame).toContain("Mode 04");
    expect(initialFrame).not.toContain("Mode 05");
    expect(initialFrame).not.toMatch(/↑ \d+ more/);
    expect(initialFrame).toContain("↓ 7 more");
    expect(initialFrame.split("\n").length).toBeLessThanOrEqual(10);

    // Move down 4 times to Mode 04 (still inside initial window)
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const edgeFrame = instance.lastFrame() ?? "";
    expect(edgeFrame).toContain("❯ Mode 04");
    expect(edgeFrame).toContain("↓ 7 more");
    expect(edgeFrame).not.toMatch(/↑ \d+ more/);

    // Move down 1 more to Mode 05 -> window shifts to [1..5] with both indicators
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    const middleFrame = instance.lastFrame() ?? "";
    expect(middleFrame).not.toContain("Mode 00");
    expect(middleFrame).toContain("Mode 01");
    expect(middleFrame).toContain("❯ Mode 05");
    expect(middleFrame).not.toContain("Mode 06");
    expect(middleFrame).toContain("↑ 1 more");
    expect(middleFrame).toContain("↓ 6 more");
    expect(middleFrame.split("\n").length).toBeLessThanOrEqual(11);

    // Move down to the bottom (Mode 11)
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const bottomFrame = instance.lastFrame() ?? "";
    expect(bottomFrame).toContain("Mode 07");
    expect(bottomFrame).toContain("❯ Mode 11");
    expect(bottomFrame).not.toContain("Mode 06");
    expect(bottomFrame).toContain("↑ 7 more");
    expect(bottomFrame).not.toMatch(/↓ \d+ more/);

    // Move up 5 times back to Mode 06 -> window shifts to [6..10]
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[A");
      });
    }
    const scrolledUpFrame = instance.lastFrame() ?? "";
    expect(scrolledUpFrame).toContain("❯ Mode 06");
    expect(scrolledUpFrame).toContain("Mode 10");
    expect(scrolledUpFrame).not.toContain("Mode 11");
    expect(scrolledUpFrame).toContain("↑ 6 more");
    expect(scrolledUpFrame).toContain("↓ 1 more");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectConfig).toHaveBeenCalledWith("mode", "mode-6");
  });

  it("initializes scroll window around a non-zero active option", async () => {
    const manyModes = Array.from({ length: 12 }, (_, i) => ({
      id: `mode-${i}`,
      name: `Mode ${String(i).padStart(2, "0")}`,
    }));
    const session = makeSession({
      modeId: "mode-9",
      availableModes: manyModes,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session,
          maxVisibleOptions: 5,
          onSelectModel: vi.fn(),
          onSelectConfig: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Mode 09");
    expect(frame).toContain("↑ 5 more");
    expect(frame).toContain("↓ 2 more");
    expect(frame.split("\n").length).toBeLessThanOrEqual(11);
  });

  it("collapses newlines in option descriptions so each item stays on a single row", async () => {
    const session = makeSession({
      modeId: "m-0",
      availableModes: [
        { id: "m-0", name: "Mode 00", description: "Line one\nLine two\r\nLine three" },
        { id: "m-1", name: "Mode 01", description: "Second option" },
      ],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session,
          onSelectModel: vi.fn(),
          onSelectConfig: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toMatch(/^│ .*Mode 00.*Line one Line two Line three.*│$/m);
    expect(frame.split("\n")).toHaveLength(6);
  });

  it("falls back safely when maxVisibleOptions or maxHeightRows is NaN", async () => {
    const session = makeSession({ modeId: "default" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session,
          maxVisibleOptions: Number.NaN,
          maxHeightRows: Number.NaN,
          onSelectModel: vi.fn(),
          onSelectConfig: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Select Mode");
    expect(frame).toContain("❯ Default");
    expect(frame).toContain("Accept Edits");
  });
});
