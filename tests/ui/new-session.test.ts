import { describe, expect, it, vi } from "vitest";
import {
  buildDefaultsTemplateSession,
  createSessionWithDefaults,
  formatDefaultsLabel,
} from "../../src/ui/new-session.js";
import type { SessionState } from "../../src/types/acp.js";

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-new",
    cwd: "/ws",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "claude-sonnet", name: "Claude Sonnet 5.5" },
      { modelId: "orchestrator-fast", name: "Orchestrator Fast" },
    ],
    modeId: "default",
    availableModes: [],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    modelThoughtLevels: { "claude-sonnet": ["medium", "high"] },
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

function setup(
  overrides: {
    createSession?: () => Promise<string>;
    setModel?: () => Promise<void>;
  } = {},
) {
  const client = {
    createSession: vi.fn(overrides.createSession ?? (async () => "s-new")),
    setModel: vi.fn(overrides.setModel ?? (async () => {})),
    setConfigOption: vi.fn(async () => {}),
  };
  const store = { getSession: vi.fn(() => makeSession()) };
  return { client, store };
}

describe("createSessionWithDefaults", () => {
  it("only creates the session with null defaults", async () => {
    const { client, store } = setup();
    const r = await createSessionWithDefaults(client, store, "/ws", null);
    expect(r).toEqual({ sessionId: "s-new", warnings: [] });
    expect(client.setModel).not.toHaveBeenCalled();
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("applies model then effort", async () => {
    const { client, store } = setup();
    await createSessionWithDefaults(client, store, "/ws", {
      modelId: "claude-sonnet",
      effort: "high",
    });
    expect(client.setModel).toHaveBeenCalledWith("s-new", "claude-sonnet");
    expect(client.setConfigOption).toHaveBeenCalledWith(
      "s-new",
      "thought_level",
      "high",
    );
  });

  it("warns for a missing model and still returns the id", async () => {
    const { client, store } = setup();
    const r = await createSessionWithDefaults(client, store, "/ws", {
      modelId: "ghost",
      effort: "high",
    });
    expect(r.sessionId).toBe("s-new");
    expect(r.warnings[0]).toBe("Default model ghost isn't available in this session");
    expect(client.setModel).not.toHaveBeenCalled();
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("never sets effort for Orchestrator", async () => {
    const { client, store } = setup();
    await createSessionWithDefaults(client, store, "/ws", {
      modelId: "orchestrator-fast",
      effort: "high",
    });
    expect(client.setModel).toHaveBeenCalled();
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("warns and skips effort when setModel rejects", async () => {
    const { client, store } = setup({
      setModel: async () => {
        throw new Error("boom");
      },
    });
    const r = await createSessionWithDefaults(client, store, "/ws", {
      modelId: "claude-sonnet",
      effort: "high",
    });
    expect(r.warnings).toEqual(["Failed to apply default model: boom"]);
    expect(client.setConfigOption).not.toHaveBeenCalled();
  });

  it("rejects when createSession rejects", async () => {
    const { client, store } = setup({
      createSession: async () => {
        throw new Error("nope");
      },
    });
    await expect(
      createSessionWithDefaults(client, store, "/ws", { modelId: "x" }),
    ).rejects.toThrow("nope");
  });
});

describe("formatDefaultsLabel", () => {
  it("labels defaults", () => {
    const t = makeSession();
    expect(formatDefaultsLabel(t, null)).toBe("agy default");
    expect(formatDefaultsLabel(null, null)).toBe("agy default");
    expect(
      formatDefaultsLabel(t, { modelId: "claude-sonnet", effort: "high" }),
    ).toBe("Claude Sonnet 5.5 · high");
    expect(formatDefaultsLabel(t, { modelId: "orchestrator-fast" })).toBe(
      "Orchestrator Fast · preset",
    );
  });
});

describe("buildDefaultsTemplateSession", () => {
  it("overlays defaults and clears transcript state", () => {
    const t = buildDefaultsTemplateSession(makeSession(), {
      modelId: "claude-sonnet",
      effort: "high",
    });
    expect(t.modelId).toBe("claude-sonnet");
    expect(t.thoughtLevel).toBe("high");
    expect(t.entries).toEqual([]);
  });
});
