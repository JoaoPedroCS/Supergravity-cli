import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { ModeBar, formatModeDisplay } from "../../src/ui/ModeBar.js";
import { AnimationClock } from "../../src/ui/animation-clock.js";
import { ThemeProvider } from "../../src/ui/theme.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { AvailableMode, SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SHIFT_TAB = "\x1b[Z";
const MODES: AvailableMode[] = [
  { id: "default", name: "Default" },
  { id: "accept-edits", name: "Accept Edits" },
  { id: "auto", name: "Auto" },
  { id: "plan", name: "Plan" },
];

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Session",
    status: "done",
    modelId: "gemini-2.5-pro",
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    modeId: "default",
    availableModes: MODES,
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  } as SessionState;
}

function makeMockClient(store: SessionStore): AcpClientLike {
  return {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async (_id: string, _cfg: string, value: string) => {
      const s = store.getSession("s-1")!;
      store.upsertSession({ ...s, modeId: value });
    }),
    resolvePermission: vi.fn(),
  };
}

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

async function mountApp(
  store: SessionStore,
  client: AcpClientLike,
  columns = 100,
) {
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(
      React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      { columns, rows: 30 },
    );
  });
  const write = async (text: string) => {
    await act(async () => {
      instance.stdin.write(text);
    });
  };
  return { instance, write };
}

function seed(overrides: Partial<SessionState> = {}) {
  const store = new SessionStore();
  store.upsertSession(makeSession(overrides));
  store.setActiveSession("s-1");
  return store;
}

describe("formatModeDisplay", () => {
  it("maps known modes", () => {
    expect(formatModeDisplay("auto", MODES)).toEqual({
      prefix: "▸▸",
      label: "bypass permissions on",
      color: "red",
    });
    expect(formatModeDisplay("accept-edits", MODES)).toEqual({
      prefix: "▸▸",
      label: "accept edits on",
      color: "magenta",
    });
    expect(formatModeDisplay("plan", MODES)).toEqual({
      prefix: "▸▸",
      label: "plan mode on",
      color: "green",
    });
    expect(formatModeDisplay("default", MODES)).toEqual({
      prefix: "▸",
      label: "default permissions",
      dim: true,
    });
  });

  it("falls back to the advertised name for unknown modes", () => {
    expect(
      formatModeDisplay("custom", [{ id: "custom", name: "Custom Mode" }]),
    ).toEqual({ prefix: "▸▸", label: "Custom Mode", color: "cyan" });
  });
});

describe("<ModeBar />", () => {
  it("shows the cycle hint only with more than one mode", async () => {
    let many!: ReturnType<typeof render>;
    await act(async () => {
      many = render(
        React.createElement(ModeBar, { modeId: "plan", availableModes: MODES }),
      );
    });
    expect(many.lastFrame()).toContain("plan mode on");
    expect(many.lastFrame()).toContain("(shift+tab to cycle)");
    await act(async () => {
      cleanup();
    });
    let one!: ReturnType<typeof render>;
    await act(async () => {
      one = render(
        React.createElement(ModeBar, {
          modeId: "default",
          availableModes: [MODES[0]!],
        }),
      );
    });
    expect(one.lastFrame()).toContain("default permissions");
    expect(one.lastFrame()).not.toContain("(shift+tab to cycle)");
  });

  it("renders lowercase effort badge, drops cycle hint first when narrow, and animates xhigh/high via clock", async () => {
    vi.useFakeTimers();
    try {
      const clock = new AnimationClock({ enabled: true, intervalMs: 100 });
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          React.createElement(
            ThemeProvider,
            { modelId: "gemini-4-neon", effort: "xhigh", colorMode: "truecolor" },
            React.createElement(ModeBar, {
              modeId: "plan",
              availableModes: MODES,
              thoughtLevel: "XHIGH",
              clock,
            }),
          ),
          { columns: 100 },
        );
      });

      const frame0 = inst.lastFrame() ?? "";
      expect(frame0).toContain("plan mode on");
      expect(frame0).toContain("(shift+tab to cycle)");
      expect(frame0).toContain("effort: xhigh");
      expect(clock.getSubscriberCount()).toBe(1);

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(clock.getTick()).toBe(1);

      await act(async () => {
        inst.unmount();
      });
      expect(clock.getSubscriberCount()).toBe(0);

      // Narrow width drops (shift+tab to cycle) first while keeping effort: xhigh
      let narrow!: ReturnType<typeof render>;
      await act(async () => {
        narrow = render(
          React.createElement(
            ThemeProvider,
            { modelId: "gemini-4-neon", effort: "xhigh", colorMode: "truecolor" },
            React.createElement(ModeBar, {
              modeId: "plan",
              availableModes: MODES,
              thoughtLevel: "xhigh",
              clock,
              maxWidth: 36,
            }),
          ),
          { columns: 36 },
        );
      });
      const narrowFrame = narrow.lastFrame() ?? "";
      expect(narrowFrame).toContain("plan mode on");
      expect(narrowFrame).toContain("effort: xhigh");
      expect(narrowFrame).not.toContain("(shift+tab to cycle)");
      await act(async () => {
        narrow.unmount();
      });
      expect(clock.getSubscriberCount()).toBe(0);

      // Low effort renders static text with 0 subscribers
      let lowInst!: ReturnType<typeof render>;
      await act(async () => {
        lowInst = render(
          React.createElement(
            ThemeProvider,
            { modelId: "gemini-4-neon", effort: "low", colorMode: "truecolor" },
            React.createElement(ModeBar, {
              modeId: "plan",
              availableModes: MODES,
              thoughtLevel: "low",
              clock,
            }),
          ),
          { columns: 100 },
        );
      });
      expect(lowInst.lastFrame()).toContain("effort: low");
      expect(clock.getSubscriberCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Shift+Tab mode cycling in <App />", () => {
  it("cycles in order, wraps, and never sends a prompt", async () => {
    const store = seed();
    const client = makeMockClient(store);
    const { write, instance } = await mountApp(store, client);

    for (const next of ["accept-edits", "auto", "plan", "default"]) {
      await write(SHIFT_TAB);
      await new Promise((r) => setTimeout(r, 120));
      expect(client.setConfigOption).toHaveBeenLastCalledWith("s-1", "mode", next);
    }
    expect(client.setConfigOption).toHaveBeenCalledTimes(4);
    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame()).toContain("default permissions");
  });

  it("preserves the typed draft and image chip", async () => {
    const store = seed();
    const client = makeMockClient(store);
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: { ...client, supportsImagePrompts: () => true },
          workspaceRoot: "/workspace/app",
          readClipboardImage: async () => ({ data: "QUFB", mimeType: "image/png" }),
        } as React.ComponentProps<typeof App>),
        { columns: 100, rows: 30 },
      );
    });
    const write = async (t: string) => {
      await act(async () => {
        instance.stdin.write(t);
      });
    };
    await write("hello ");
    await write("\u0016");
    await write(SHIFT_TAB);
    await new Promise((r) => setTimeout(r, 120));
    expect(client.setConfigOption).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame()).toContain("hello [Image #1]");
  });

  it("ignores overlapping presses while a request is pending", async () => {
    const store = seed();
    const client = makeMockClient(store);
    let resolve!: () => void;
    (client.setConfigOption as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise<void>((r) => (resolve = r)),
    );
    const { write } = await mountApp(store, client);
    await write(SHIFT_TAB);
    await write(SHIFT_TAB);
    expect(client.setConfigOption).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve();
    });
    await write(SHIFT_TAB);
    expect(client.setConfigOption).toHaveBeenCalledTimes(2);
  });

  it("is ignored while ConfigPicker is open", async () => {
    const store = seed();
    const client = makeMockClient(store);
    const { write, instance } = await mountApp(store, client);
    await write("/mode");
    await write("\r");
    await new Promise((r) => setTimeout(r, 120));
    expect(instance.lastFrame()).toContain("Accept Edits");
    await write(SHIFT_TAB);
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("is ignored while PermissionModal is open", async () => {
    const store = seed();
    store.setPendingPermission("s-1", {
      sessionId: "s-1",
      toolCallId: "tc-1",
      title: "Run",
      name: "bash",
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    });
    const client = makeMockClient(store);
    const { write } = await mountApp(store, client);
    await write(SHIFT_TAB);
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("is ignored while AskQuestionPicker is open", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    store.beginTurn("s-1", "Pick");
    store.applySessionUpdate("s-1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-ask-1",
      name: "ask_question",
      title: "ask_question",
      status: "pending",
      args: {
        questions: [{ question: "Which?", options: ["A", "B"], is_multi_select: false }],
      },
    });
    store.completeTurn("s-1", "end_turn");
    const client = makeMockClient(store);
    const { write, instance } = await mountApp(store, client);
    expect(instance.lastFrame()).toContain("Which?");
    await write(SHIFT_TAB);
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("is ignored while SessionSwitcher is open", async () => {
    const store = seed();
    const client = makeMockClient(store);
    const { write } = await mountApp(store, client);
    await write("\u001b[D");
    await new Promise((r) => setTimeout(r, 120));
    await write(SHIFT_TAB);
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("plain Tab completes slash suggestions without cycling", async () => {
    const store = seed();
    const client = makeMockClient(store);
    const { write, instance } = await mountApp(store, client);
    await write("/mo");
    await write("\t");
    await new Promise((r) => setTimeout(r, 120));
    expect(instance.lastFrame()).toContain("/mode");
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("shows the error banner on rejection without erroring the session", async () => {
    const store = seed();
    const client = makeMockClient(store);
    (client.setConfigOption as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("boom"),
    );
    const { write, instance } = await mountApp(store, client);
    await write(SHIFT_TAB);
    await new Promise((r) => setTimeout(r, 120));
    expect(instance.lastFrame()).toContain("Failed to change mode: boom");
    expect(store.getSession("s-1")?.status).toBe("done");
    expect(store.getSession("s-1")?.errorMessage).toBeUndefined();
  });
});

describe("ModeBar hidden under overlays (24-row terminal)", () => {
  async function openPicker(cmd: string, overrides: Partial<SessionState> = {}) {
    const store = seed(overrides);
    const client = makeMockClient(store);
    const { write, instance } = await mountApp(store, client);
    await write(cmd);
    await write("\r");
    await new Promise((r) => setTimeout(r, 120));
    return instance.lastFrame() ?? "";
  }

  it("keeps every /color option intact and drops the mode bar", async () => {
    const frame = await openPicker("/color");
    const lines = frame.split("\n");
    expect(lines.length).toBeLessThanOrEqual(24);
    for (const name of ["default", "cyan", "yellow", "magenta", "blue", "red", "green", "white"]) {
      expect(frame).toMatch(new RegExp(`^│ .*${name}.*│$`, "m"));
    }
    expect(frame).not.toContain("default permissions");
    expect(lines[lines.length - 1]).toContain("Ctx:");
    expect(lines[lines.length - 2]).toMatch(/^╰─+╯$/);
  });

  it("keeps the /mode picker options intact", async () => {
    const frame = await openPicker("/mode");
    for (const name of ["Default", "Accept Edits", "Auto", "Plan"]) {
      expect(frame).toMatch(new RegExp(`^│ .*${name}.*│$`, "m"));
    }
    expect(frame).not.toContain("default permissions");
  });

  it("keeps a long /model picker intact", async () => {
    const availableModels = Array.from({ length: 6 }, (_, i) => ({
      modelId: `m-${i}`,
      name: `Model Number ${i}`,
    }));
    const frame = await openPicker("/model", { availableModels, modelId: "m-0" });
    for (let i = 0; i < 6; i += 1) {
      expect(frame).toMatch(new RegExp(`^│ .*Model Number ${i}.*│$`, "m"));
    }
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
  });

  it("uses 4 bottom rows (no mode bar) while a permission is pending", async () => {
    const store = seed();
    store.setPendingPermission("s-1", {
      sessionId: "s-1",
      toolCallId: "tc-1",
      title: "Run",
      name: "bash",
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    });
    const { instance } = await mountApp(store, makeMockClient(store));
    const lines = (instance.lastFrame() ?? "").split("\n");
    const n = lines.length;
    expect(lines[n - 1]).toContain("Ctx:");
    expect(lines[n - 2]).toMatch(/^╰─+╯$/);
    expect(lines[n - 3]).toContain("> ");
    expect(lines[n - 4]).toMatch(/^╭─+╮$/);
    expect(instance.lastFrame()).not.toContain("default permissions");
  });
});
