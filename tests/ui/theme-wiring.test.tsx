import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Force truecolor output on before Ink is imported.
const savedTerm = process.env.TERM;
process.env.FORCE_COLOR = "3";
process.env.COLORTERM = "truecolor";
process.env.TERM = "xterm-256color";
delete process.env.NO_COLOR;

const { Box } = await import("ink");
const { cleanup, render } = await import("ink-testing-library");
const { ThemeProvider } = await import("../../src/ui/theme.js");
const { Header } = await import("../../src/ui/Header.js");
const { PromptInput } = await import("../../src/ui/PromptInput.js");
const { ChatStream } = await import("../../src/ui/ChatStream.js");
const { ModelPicker } = await import("../../src/ui/ModelPicker.js");
const { SettingsModal } = await import("../../src/ui/SettingsModal.js");
const { EffortPicker } = await import("../../src/ui/EffortPicker.js");

const NEON_FG = "\x1b[38;2;255;46;77m";
const ARGON_FG = "\x1b[38;2;169;112;255m";

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Themed Session",
    status: "thinking",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-argon", name: "Gemini 4 Argon" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [
      {
        id: "e-1",
        role: "assistant",
        text: "Hello from assistant",
        blocks: [{ kind: "text", text: "Hello from assistant" }],
        toolCalls: [],
        timestamp: 1000,
      },
    ],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

describe("Model theme wiring across UI views", () => {
  afterEach(async () => {
    delete process.env.NO_COLOR;
    process.env.TERM = "xterm-256color";
    await act(async () => {
      cleanup();
    });
  });

  it("updates Header, PromptInput, ChatStream, ModelPicker, and SettingsModal immediately when switching from gemini-4-neon to gemini-4-argon", async () => {
    const session = makeSession();
    const renderViews = (modelId: string) =>
      React.createElement(
        ThemeProvider,
        { modelId, effort: "medium" },
        React.createElement(
          Box,
          { flexDirection: "column" },
          React.createElement(Header, {
            session: { ...session, modelId },
            showMascot: false,
          }),
          React.createElement(PromptInput, {
            isTurnRunning: false,
            availableCommands: [],
            columns: 80,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
            onOpenSwitcher: vi.fn(),
            onOpenPicker: vi.fn(),
          }),
          React.createElement(ChatStream, {
            entries: session.entries,
            activeTurn: null,
            hideTrailingChoices: false,
          }),
          React.createElement(ModelPicker, {
            session: { ...session, modelId },
            hasHistory: false,
            onSelect: vi.fn(),
            onClose: vi.fn(),
          }),
          React.createElement(SettingsModal, {
            initialTab: "status",
            session: { ...session, modelId },
            workspaceRoot: "/workspace/app",
            localConfig: { quotaEnabled: true },
            launchAutoCompact: null,
            quotaState: null,
            statsTurns: [],
            columns: 80,
            onToggleQuota: vi.fn(),
            onRefreshQuota: vi.fn(),
            onChangeDefaultEffort: vi.fn(),
            onChangeStickyHeader: vi.fn(),
            onChangeAutoCompactOverride: vi.fn(),
            onClose: vi.fn(),
          }),
        ),
      );

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(renderViews("gemini-4-neon"));
    });

    const neonFrame = inst.lastFrame() ?? "";
    expect(neonFrame).toContain(NEON_FG);
    expect(neonFrame).not.toContain(ARGON_FG);

    await act(async () => {
      inst.rerender(renderViews("gemini-4-argon"));
    });

    const argonFrame = inst.lastFrame() ?? "";
    expect(argonFrame).toContain(ARGON_FG);
    expect(argonFrame).not.toContain(NEON_FG);
  });

  it("updates each of Header, PromptInput, ChatStream, ModelPicker, and SettingsModal individually", async () => {
    const session = makeSession();

    const checkView = async (
      name: string,
      makeNode: (modelId: string) => React.ReactElement,
    ) => {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(
            ThemeProvider,
            { modelId: "gemini-4-neon", effort: "medium" },
            makeNode("gemini-4-neon"),
          ),
        );
      });
      const neonOut = inst.lastFrame() ?? "";
      expect(neonOut, `${name} should emit neon RGB`).toContain(NEON_FG);
      expect(neonOut, `${name} should not emit argon RGB`).not.toContain(
        ARGON_FG,
      );

      await act(async () => {
        inst.rerender(
          React.createElement(
            ThemeProvider,
            { modelId: "gemini-4-argon", effort: "medium" },
            makeNode("gemini-4-argon"),
          ),
        );
      });
      const argonOut = inst.lastFrame() ?? "";
      expect(argonOut, `${name} should emit argon RGB`).toContain(ARGON_FG);
      expect(argonOut, `${name} should not emit neon RGB`).not.toContain(
        NEON_FG,
      );

      await act(async () => {
        inst.unmount();
      });
    };

    await checkView("Header", (modelId) =>
      React.createElement(Header, {
        session: { ...session, modelId },
        showMascot: false,
      }),
    );

    await checkView("PromptInput", () =>
      React.createElement(PromptInput, {
        isTurnRunning: false,
        availableCommands: [],
        columns: 80,
        onSubmit: vi.fn(),
        onCancel: vi.fn(),
        onOpenSwitcher: vi.fn(),
        onOpenPicker: vi.fn(),
      }),
    );

    await checkView("ChatStream", () =>
      React.createElement(ChatStream, {
        entries: session.entries,
        activeTurn: null,
        hideTrailingChoices: false,
      }),
    );

    await checkView("ModelPicker", (modelId) =>
      React.createElement(ModelPicker, {
        session: { ...session, modelId },
        hasHistory: false,
        onSelect: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    await checkView("SettingsModal", (modelId) =>
      React.createElement(SettingsModal, {
        initialTab: "status",
        session: { ...session, modelId },
        workspaceRoot: "/workspace/app",
        localConfig: { quotaEnabled: true },
        launchAutoCompact: null,
        quotaState: null,
        statsTurns: [],
        columns: 80,
        onToggleQuota: vi.fn(),
        onRefreshQuota: vi.fn(),
        onChangeDefaultEffort: vi.fn(),
        onChangeStickyHeader: vi.fn(),
        onChangeAutoCompactOverride: vi.fn(),
        onClose: vi.fn(),
      }),
    );
  });

  it("emits no theme ANSI color sequences for Header, PromptInput, and EffortPicker when NO_COLOR=1", async () => {
    process.env.NO_COLOR = "1";
    const session = makeSession();

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "medium" },
          React.createElement(Header, {
            session,
            showMascot: false,
          }),
          React.createElement(PromptInput, {
            isTurnRunning: false,
            availableCommands: [],
            columns: 80,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
            onOpenSwitcher: vi.fn(),
            onOpenPicker: vi.fn(),
          }),
          React.createElement(EffortPicker, {
            session,
            onSelect: vi.fn(),
            onClose: vi.fn(),
          }),
        ),
      );
    });

    const frame = inst.lastFrame() ?? "";
    expect(frame).not.toContain(NEON_FG);
    expect(frame).not.toContain("\x1b[36m");
    if (savedTerm === undefined) {
      delete process.env.TERM;
    } else {
      process.env.TERM = savedTerm;
    }
  });

  it("preserves local /color magenta on PromptInput border under gemini-4-neon theme", async () => {
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(
          ThemeProvider,
          { modelId: "gemini-4-neon", effort: "medium" },
          React.createElement(PromptInput, {
            isTurnRunning: false,
            availableCommands: [],
            accentColor: "magenta",
            columns: 80,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
            onOpenSwitcher: vi.fn(),
            onOpenPicker: vi.fn(),
          }),
        ),
      );
    });

    const frame = inst.lastFrame() ?? "";
    expect(frame).toContain("\x1b[35m");
    expect(frame).not.toContain(NEON_FG);
  });
});
