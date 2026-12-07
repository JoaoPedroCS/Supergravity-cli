import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// Force chalk color output on before Ink is imported.
process.env.FORCE_COLOR = "1";
const { cleanup, render } = await import("ink-testing-library");
const { Header } = await import("../../src/ui/Header.js");
const { PromptInput } = await import("../../src/ui/PromptInput.js");
const { SessionSwitcher } = await import("../../src/ui/SessionSwitcher.js");

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Colored Session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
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

describe("ANSI accent color rendering (#38)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("emits visible ANSI color codes for PromptInput border, Header title, and SessionSwitcher badge when color is enabled", async () => {
    // 1. PromptInput border with magenta (\x1b[35m)
    let promptInst!: ReturnType<typeof render>;
    await act(async () => {
      promptInst = render(
        React.createElement(PromptInput, {
          isTurnRunning: false,
          availableCommands: [],
          accentColor: "magenta",
          onSubmit: vi.fn(),
          onCancel: vi.fn(),
          onOpenSwitcher: vi.fn(),
          onOpenPicker: vi.fn(),
        }),
      );
    });
    expect(promptInst.lastFrame() ?? "").toContain("\x1b[35m");
    await act(async () => {
      promptInst.unmount();
    });

    // 2. Header title with green (\x1b[32m)
    let headerInst!: ReturnType<typeof render>;
    await act(async () => {
      headerInst = render(
        React.createElement(Header, {
          session: makeSession(),
          accentColor: "green",
          showMascot: false,
        }),
      );
    });
    const headerFrame = headerInst.lastFrame() ?? "";
    expect(headerFrame).toContain("\x1b[42m");
    expect(headerFrame).toContain(" Colored Session ");
    expect(headerFrame).not.toContain("●");
    await act(async () => {
      headerInst.unmount();
    });

    // 3. SessionSwitcher open badge & dot with yellow (\x1b[33m)
    let switcherInst!: ReturnType<typeof render>;
    await act(async () => {
      switcherInst = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: () => {},
          onSubmitPrompt: () => {},
          badges: [
            {
              sessionId: "s-1",
              title: "Colored Session",
              cwd: "/workspace/app",
              status: "idle",
              badge: "Idle",
              isActive: true,
            },
          ],
          activeSessionId: "s-1",
          pastSessions: [],
          localMeta: { "s-1": { color: "yellow" } },
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const switcherFrame = switcherInst.lastFrame() ?? "";
    expect(switcherFrame).toContain("\x1b[32m[Idle]");
    expect(switcherFrame).toContain("\x1b[43m");
    expect(switcherFrame).toContain("\x1b[30m");
    expect(switcherFrame).not.toContain("●");
  });
});
