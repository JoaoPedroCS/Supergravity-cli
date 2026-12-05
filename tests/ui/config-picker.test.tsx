import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { PromptInput } from "../../src/ui/PromptInput.js";
import { ConfigPicker } from "../../src/ui/ConfigPicker.js";
import type { AvailableCommand, SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/home/joao/Projects/Anti-friction",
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
    expect(frame).toContain("/goal");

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

  it("Enter on a highlighted suggestion completes it instead of submitting", async () => {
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

    // "/mo" highlights /model; Down moves to /mode; Enter completes, second Enter opens it.
    await act(async () => {
      instance.stdin.write("/mo");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onOpenPicker).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("> /mode");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onOpenPicker).toHaveBeenCalledWith("mode");

    // Agent command: "/com" + Enter completes to "/compact ", then Enter submits.
    await act(async () => {
      instance.stdin.write("/com");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("/compact ");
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
});
