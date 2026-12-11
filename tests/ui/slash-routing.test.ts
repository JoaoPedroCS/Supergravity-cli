import { describe, expect, it, vi } from "vitest";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import { createInMemoryConfigStore } from "../../src/store/local-config.js";
import { createSessionState, SessionStore } from "../../src/store/session-store.js";
import type { SessionState } from "../../src/types/acp.js";
import type { NewSessionDefaults } from "../../src/ui/new-session.js";
import type { Overlay } from "../../src/ui/app/overlay.js";
import {
  dispatchSlash,
  isSessionlessSlashCommand,
  LOCAL_SLASH_HANDLERS,
  type SessionlessSlashContext,
  type SlashContext,
} from "../../src/ui/app/slash-dispatch.js";
import {
  LOCAL_SLASH_COMMANDS,
  parseSlashCommand,
  buildSlashSuggestions,
  classifyAgentCommand,
  formatCompactFeedback,
  formatHelpText,
} from "../../src/ui/slash-commands.js";
import { SHORTCUT_GROUPS } from "../../src/ui/shortcuts.js";

// ---- slash-dispatch ----
function makeCtx(commands: string[] = ["compact"]): {
  ctx: SlashContext;
  opened: Overlay[];
} {
  const opened: Overlay[] = [];
  const session = {
    sessionId: "s-1",
    cwd: "/w",
    availableCommands: commands.map((name) => ({ name, description: name })),
  } as unknown as SessionState;
  const ctx = {
    session,
    store: {
      appendSystemMessage: vi.fn(),
      setSessionLocalTitle: vi.fn(),
      setSessionLocalColor: vi.fn(),
      setActiveSession: vi.fn(),
    },
    client: { createSession: vi.fn(async () => "s-new") },
    workspaceRoot: "/w",
    openOverlay: (o: Overlay) => opened.push(o),
    setBannerError: vi.fn(),
    setQuotaEnabled: vi.fn(),
  } as unknown as SlashContext;
  return { ctx, opened };
}

function parse(text: string) {
  const slash = parseSlashCommand(text);
  if (!slash) {
    throw new Error("not a slash command");
  }
  return slash;
}

describe("LOCAL_SLASH_HANDLERS", () => {
  it("has a handler for every local command without a pickerKind", () => {
    for (const cmd of LOCAL_SLASH_COMMANDS.filter((c) => !c.pickerKind)) {
      expect(typeof LOCAL_SLASH_HANDLERS[cmd.name], cmd.name).toBe("function");
    }
  });

  it("opens the matching picker for every pickerKind command", () => {
    for (const cmd of LOCAL_SLASH_COMMANDS.filter((c) => c.pickerKind)) {
      const { ctx, opened } = makeCtx();
      expect(dispatchSlash(ctx, parse(`/${cmd.name}`))).toBe("handled");
      expect(opened).toEqual([{ kind: "picker", picker: cmd.pickerKind }]);
    }
  });

  it("does not list /compact as a local handler", () => {
    expect(LOCAL_SLASH_HANDLERS.compact).toBeUndefined();
  });
});

describe("dispatchSlash", () => {
  it("returns unknown for an unadvertised command and forward for an advertised one", () => {
    const { ctx } = makeCtx(["compact"]);
    expect(dispatchSlash(ctx, parse("/foo"))).toBe("unknown");
    expect(dispatchSlash(ctx, parse("/compact keep tests"))).toBe("forward");
  });

  it("does not treat inherited object keys as local commands", () => {
    const { ctx } = makeCtx([]);
    expect(dispatchSlash(ctx, parse("/constructor"))).toBe("unknown");
    expect(dispatchSlash(ctx, parse("/toString"))).toBe("unknown");
  });

  it("opens the settings tabs and context panel through openOverlay", () => {
    const { ctx, opened } = makeCtx();
    dispatchSlash(ctx, parse("/config"));
    dispatchSlash(ctx, parse("/usage"));
    dispatchSlash(ctx, parse("/context"));
    expect(opened).toEqual([
      { kind: "settings", tab: "config" },
      { kind: "settings", tab: "usage" },
      { kind: "context" },
    ]);
  });

  it("opens the resume sessions overlay with an optional filter", () => {
    const { ctx, opened } = makeCtx();
    dispatchSlash(ctx, parse("/resume"));
    dispatchSlash(ctx, parse("/resume auth bug"));
    expect(opened).toEqual([
      { kind: "sessions", focus: "resume" },
      { kind: "sessions", focus: "resume", resumeFilter: "auth bug" },
    ]);
  });

  it("forwards an advertised command that shares a name with a picker command when it has arguments", () => {
    const { ctx, opened } = makeCtx(["model"]);
    expect(dispatchSlash(ctx, parse("/model gpt"))).toBe("forward");
    expect(opened).toEqual([]);
  });

  it("switches to plan mode on /plan with no args when plan mode is available", () => {
    const { ctx } = makeCtx([]);
    ctx.session.availableModes = [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ];
    ctx.client.setConfigOption = vi.fn(async () => {});
    ctx.client.sendPrompt = vi.fn(async () => {});

    expect(dispatchSlash(ctx, parse("/plan"))).toBe("handled");
    expect(ctx.client.setConfigOption).toHaveBeenCalledWith("s-1", "mode", "plan");
    expect(ctx.client.sendPrompt).not.toHaveBeenCalled();
  });

  it("sets banner error on /plan when plan mode is unavailable", () => {
    const { ctx } = makeCtx([]);
    ctx.session.availableModes = [{ id: "default", name: "Default" }];
    ctx.client.setConfigOption = vi.fn(async () => {});
    ctx.client.sendPrompt = vi.fn(async () => {});

    expect(dispatchSlash(ctx, parse("/plan"))).toBe("handled");
    expect(ctx.setBannerError).toHaveBeenCalledWith("Plan mode isn't available in this session");
    expect(ctx.client.setConfigOption).not.toHaveBeenCalled();
    expect(ctx.client.sendPrompt).not.toHaveBeenCalled();
  });

  it("forwards /plan <task> when advertised and returns unknown when not advertised", () => {
    const { ctx: advertisedCtx } = makeCtx(["plan"]);
    advertisedCtx.session.availableModes = [{ id: "plan", name: "Plan" }];
    advertisedCtx.client.setConfigOption = vi.fn(async () => {});
    expect(dispatchSlash(advertisedCtx, parse("/plan refactor auth"))).toBe("forward");
    expect(advertisedCtx.client.setConfigOption).not.toHaveBeenCalled();

    const { ctx: unadvertisedCtx } = makeCtx([]);
    unadvertisedCtx.session.availableModes = [{ id: "plan", name: "Plan" }];
    unadvertisedCtx.client.setConfigOption = vi.fn(async () => {});
    expect(dispatchSlash(unadvertisedCtx, parse("/plan refactor auth"))).toBe("unknown");
    expect(unadvertisedCtx.client.setConfigOption).not.toHaveBeenCalled();
  });

  it("handles /init when idle (missing vs existing AGENTS.md) and blocks during a running turn", () => {
    const { ctx: idleMissing } = makeCtx([]);
    idleMissing.session.status = "idle";
    idleMissing.sendInitPrompt = vi.fn();
    idleMissing.agentsFileExists = () => false;
    expect(dispatchSlash(idleMissing, parse("/init"))).toBe("handled");
    expect(idleMissing.sendInitPrompt).toHaveBeenCalledTimes(1);

    const { ctx: idleExisting, opened } = makeCtx([]);
    idleExisting.session.status = "idle";
    idleExisting.sendInitPrompt = vi.fn();
    idleExisting.agentsFileExists = () => true;
    expect(dispatchSlash(idleExisting, parse("/init"))).toBe("handled");
    expect(opened).toEqual([{ kind: "init_confirm" }]);
    expect(idleExisting.sendInitPrompt).not.toHaveBeenCalled();

    const { ctx: busy, opened: busyOpened } = makeCtx([]);
    busy.session.status = "working";
    busy.sendInitPrompt = vi.fn();
    busy.agentsFileExists = () => false;
    expect(dispatchSlash(busy, parse("/init"))).toBe("handled");
    expect(busy.setBannerError).toHaveBeenCalledWith("Wait for the turn to finish before /init");
    expect(busy.sendInitPrompt).not.toHaveBeenCalled();
    expect(busyOpened).toEqual([]);
  });
  it("opens mode picker for /permissions-mode, /permissions, and hidden alias /mode", () => {
    for (const cmd of ["/permissions-mode", "/permissions", "/mode"]) {
      const { ctx, opened } = makeCtx();
      expect(dispatchSlash(ctx, parse(cmd)), cmd).toBe("handled");
      expect(opened, cmd).toEqual([{ kind: "picker", picker: "mode" }]);
    }
  });

  it("supports /config get and /config set for orchestrator keys and subagents.maxParallel alias", () => {
    const configStore = createInMemoryConfigStore();
    const { ctx, opened } = makeCtx();
    ctx.showStatusNotice = vi.fn();
    ctx.updateConfig = (patch) => {
      ctx.localConfig = configStore.update(patch);
    };
    ctx.localConfig = configStore.get();

    // /config get defaults
    expect(dispatchSlash(ctx, parse("/config get orchestrator.enabled"))).toBe("handled");
    expect(ctx.store.appendSystemMessage).toHaveBeenLastCalledWith(
      "s-1",
      "orchestrator.enabled = false",
    );
    expect(dispatchSlash(ctx, parse("/config get subagents.maxParallel"))).toBe("handled");
    expect(ctx.store.appendSystemMessage).toHaveBeenLastCalledWith(
      "s-1",
      "subagents.maxParallel = 3",
    );

    // /config set valid values
    expect(dispatchSlash(ctx, parse("/config set orchestrator.enabled true"))).toBe("handled");
    expect(configStore.get().orchestrator?.enabled).toBe(true);

    expect(dispatchSlash(ctx, parse("/config set subagents.maxParallel 5"))).toBe("handled");
    expect(configStore.get().orchestrator?.maxParallel).toBe(5);

    expect(dispatchSlash(ctx, parse("/config set orchestrator.planner.model claude-opus"))).toBe("handled");
    expect(configStore.get().orchestrator?.planner.model).toBe("claude-opus");

    expect(dispatchSlash(ctx, parse("/config set orchestrator.planner.effort high"))).toBe("handled");
    expect(configStore.get().orchestrator?.planner.effort).toBe("high");

    expect(dispatchSlash(ctx, parse("/config set orchestrator.builder.model gemini-flash"))).toBe("handled");
    expect(configStore.get().orchestrator?.builder.model).toBe("gemini-flash");

    // Invalid builder models are rejected, not persisted.
    for (const bad of ["gemini flash", "orchestrator-hydrogen"]) {
      expect(dispatchSlash(ctx, parse(`/config set orchestrator.builder.model ${bad}`))).toBe("handled");
      expect(configStore.get().orchestrator?.builder.model).toBe("gemini-flash");
    }

    expect(dispatchSlash(ctx, parse("/config set orchestrator.builder.effort xhigh"))).toBe("handled");
    expect(configStore.get().orchestrator?.builder.effort).toBe("xhigh");
    expect(ctx.store.appendSystemMessage).toHaveBeenLastCalledWith(
      "s-1",
      expect.stringContaining("tier-spread savings"),
    );

    expect(dispatchSlash(ctx, parse("/config set orchestrator.builderIdleTtlSeconds 600"))).toBe("handled");
    expect(configStore.get().orchestrator?.builderIdleTtlSeconds).toBe(600);

    expect(dispatchSlash(ctx, parse("/config set orchestrator.plannerCacheKeepalive.enabled on"))).toBe("handled");
    expect(configStore.get().orchestrator?.plannerCacheKeepalive.enabled).toBe(true);

    // Clearing optional value with "default"
    expect(dispatchSlash(ctx, parse("/config set orchestrator.builder.model default"))).toBe("handled");
    expect(configStore.get().orchestrator?.builder.model).toBeUndefined();

    // Validation errors
    expect(dispatchSlash(ctx, parse("/config set orchestrator.maxParallel 0"))).toBe("handled");
    expect(ctx.setBannerError).toHaveBeenLastCalledWith(
      expect.stringContaining("integer >= 1"),
    );
    expect(configStore.get().orchestrator?.maxParallel).toBe(5);

    expect(dispatchSlash(ctx, parse("/config set orchestrator.builderIdleTtlSeconds 30"))).toBe("handled");
    expect(ctx.setBannerError).toHaveBeenLastCalledWith(
      expect.stringContaining("integer >= 60"),
    );

    expect(dispatchSlash(ctx, parse("/config get unknown.key"))).toBe("handled");
    expect(ctx.setBannerError).toHaveBeenLastCalledWith(
      expect.stringContaining("Unknown config key"),
    );

    expect(opened).toEqual([]);
  });
});

// ---- slash-commands ----
describe("formatCompactFeedback and /compact help hint", () => {
  it("formats before -> after auto-compact percentages, after-only percentage, and fallback", () => {
    expect(
      formatCompactFeedback(
        { used: 244_000, size: 1_048_576 },
        { used: 36_000, size: 1_048_576 },
        null,
      ),
    ).toBe("Conversation compacted · context 61% → 9%");

    expect(
      formatCompactFeedback(null, { used: 36_000, size: 1_048_576 }, null),
    ).toBe("Conversation compacted · context 9%");

    expect(
      formatCompactFeedback(
        { used: 244_000, size: 0 },
        { used: 36_000, size: 1_048_576 },
        null,
      ),
    ).toBe("Conversation compacted · context 9%");

    expect(formatCompactFeedback(null, null, null)).toBe("Conversation compacted.");
    expect(
      formatCompactFeedback({ used: 244_000, size: 1_048_576 }, null, null),
    ).toBe("Conversation compacted.");
  });

  it("respects custom autoCompactOverride in formatCompactFeedback", () => {
    expect(
      formatCompactFeedback(
        { used: 300_000, size: 1_048_576 },
        { used: 60_000, size: 1_048_576 },
        parseAutoCompactOverride("600K"),
      ),
    ).toBe("Conversation compacted · context 50% → 10%");
  });

  it("reports next-turn update instead of an increased or unchanged percentage when agy reports summarization usage", () => {
    expect(
      formatCompactFeedback(
        { used: 216_000, size: 1_048_576 },
        { used: 220_000, size: 1_048_576 },
        null,
      ),
    ).toBe("Conversation compacted · context updates on next turn");

    expect(
      formatCompactFeedback(
        { used: 216_000, size: 1_048_576 },
        { used: 216_000, size: 1_048_576 },
        null,
      ),
    ).toBe("Conversation compacted · context updates on next turn");

    expect(
      formatCompactFeedback(
        { used: 0, size: 1_048_576 },
        { used: 14_500, size: 1_048_576 },
        null,
      ),
    ).toBe("Conversation compacted · context updates on next turn");
  });

  it("groups formatHelpText into Supergravity, agy, and Skills", () => {
    const help = formatHelpText([
      { name: "compact", description: "Compact context" },
      { name: "deslop", description: "Remove AI slop" },
    ]);
    expect(help).toContain("Supergravity:");
    expect(help).toContain("agy:");
    expect(help).toContain("Skills:");
    expect(help.indexOf("Supergravity:")).toBeLessThan(help.indexOf("agy:"));
    expect(help.indexOf("agy:")).toBeLessThan(help.indexOf("Skills:"));
  });

  it("formatHelpText strips terminal controls from agy commands", () => {
    const help = formatHelpText([{ name: "evil", description: "do \u001b[31mred\u0007" }]);
    expect(help).toContain("do red");
    expect(help).not.toContain("\u001b");
  });

  it("formatHelpText lists every shortcut", () => {
    const help = formatHelpText([]);
    for (const { shortcuts } of SHORTCUT_GROUPS) {
      for (const { keys } of shortcuts) {
        expect(help).toContain(keys);
      }
    }
  });

  it("formatHelpText lists /permissions-mode and omits a separate /mode bullet", () => {
    const help = formatHelpText([]);
    expect(help).toContain("/permissions-mode");
    const bullets = help
      .split("\n")
      .map((line) => line.trimStart())
      .filter((line) => line.startsWith("/"));
    expect(bullets.some((line) => line.startsWith("/permissions-mode"))).toBe(true);
    expect(bullets.some((line) => /^\/mode\b/.test(line))).toBe(false);
  });

  it("formatHelpText includes a Shortcuts section with all core keybindings", () => {
    const help = formatHelpText([]);
    expect(help).toContain("Shortcuts:");
    for (const key of ["?", "←", "→", "Shift+Tab", "Ctrl+G", "Ctrl+Enter", "Ctrl+V", "PgUp/PgDn", "Esc"]) {
      expect(help).toContain(key);
    }
  });

  it("dispatchSlash opens the help overlay for /help and /commands without writing to the transcript", () => {
    const { ctx, opened } = makeCtx(["compact"]);
    expect(dispatchSlash(ctx, parse("/help"))).toBe("handled");
    expect(dispatchSlash(ctx, parse("/commands"))).toBe("handled");
    expect(opened).toEqual([{ kind: "help" }, { kind: "help" }]);
    expect(ctx.store.appendSystemMessage).not.toHaveBeenCalled();
  });
});

describe("classifyAgentCommand & buildSlashSuggestions", () => {
  const available = [
    { name: "deslop", description: "Remove AI slop" },
    { name: "compact", description: "Compact context" },
    { name: "swarm", description: "Run swarm" },
    { name: "future-unknown-cmd", description: "Unknown advertised command" },
    { name: "help", description: "Agent help (should be deduplicated by local)" },
  ];

  it("classifies built-in agy commands vs skills including unknown future commands", () => {
    expect(classifyAgentCommand("compact")).toBe("agy");
    expect(classifyAgentCommand("swarm")).toBe("agy");
    expect(classifyAgentCommand("deslop")).toBe("skills");
    expect(classifyAgentCommand("future-unknown-cmd")).toBe("skills");
  });

  it("groups supergravity -> agy -> skills, keeps unknown commands, and fuzzy-matches", () => {
    const all = buildSlashSuggestions("", available);
    const groups = all.map((s) => s.group);
    const firstAgy = groups.indexOf("agy");
    const firstSkill = groups.indexOf("skills");
    expect(firstAgy).toBeGreaterThan(0);
    expect(firstSkill).toBeGreaterThan(firstAgy);
    expect(all.some((s) => s.name === "future-unknown-cmd" && s.group === "skills")).toBe(
      true,
    );
    // Local /help wins over agent /help.
    expect(all.filter((s) => s.name === "help")).toHaveLength(1);
    expect(all.find((s) => s.name === "help")?.group).toBe("supergravity");

    const fuzzy = buildSlashSuggestions("cmp", available);
    expect(fuzzy[0]?.name).toBe("compact");
  });

  it("hoists exact name match to index 0", () => {
    const matches = buildSlashSuggestions("help", available);
    expect(matches[0]?.name).toBe("help");
  });

  it("hides /mode from autocomplete and suppresses advertised mode while keeping /permissions-mode", () => {
    const moMatches = buildSlashSuggestions("mo", []).map((s) => s.name);
    expect(moMatches).toContain("model");
    expect(moMatches).not.toContain("mode");

    const advertisedModeMatches = buildSlashSuggestions("mode", [
      { name: "mode", description: "agy mode" },
    ]).map((s) => s.name);
    expect(advertisedModeMatches).not.toContain("mode");

    const permMatches = buildSlashSuggestions("perm", []).map((s) => s.name);
    expect(permMatches).toContain("permissions-mode");
    expect(permMatches).not.toContain("permissions");
  });
});

describe("dispatchSlash without an active session", () => {
  function makeSessionlessCtx(): {
    ctx: SessionlessSlashContext;
    opened: Overlay[];
  } {
    const opened: Overlay[] = [];
    const ctx = {
      session: null,
      store: {
        appendSystemMessage: vi.fn(),
        setSessionLocalTitle: vi.fn(),
        setSessionLocalColor: vi.fn(),
        setActiveSession: vi.fn(),
        getAgentInfo: vi.fn(() => undefined),
      },
      client: { createSession: vi.fn(async () => "s-new") },
      workspaceRoot: "/w",
      openOverlay: (o: Overlay) => opened.push(o),
      setBannerError: vi.fn(),
      setQuotaEnabled: vi.fn(),
      toggleChatDetail: vi.fn(() => "balanced" as const),
      showStatusNotice: vi.fn(),
      sendInitPrompt: vi.fn(),
    } as unknown as SessionlessSlashContext;
    return { ctx, opened };
  }

  it("handles /usage, /quota, /quota off, /config, /resume, and /help with session === null", () => {
    const { ctx, opened } = makeSessionlessCtx();
    expect(isSessionlessSlashCommand("usage")).toBe(true);
    expect(isSessionlessSlashCommand("fork")).toBe(false);

    expect(dispatchSlash(ctx, parse("/usage"))).toBe("handled");
    expect(dispatchSlash(ctx, parse("/quota"))).toBe("handled");
    expect(dispatchSlash(ctx, parse("/quota off"))).toBe("handled");
    expect(ctx.setQuotaEnabled).toHaveBeenCalledWith(false);
    expect(dispatchSlash(ctx, parse("/config"))).toBe("handled");
    expect(dispatchSlash(ctx, parse("/resume"))).toBe("handled");
    expect(dispatchSlash(ctx, parse("/help"))).toBe("handled");
    expect(dispatchSlash(ctx, parse("/commands"))).toBe("handled");

    expect(opened).toEqual([
      { kind: "settings", tab: "usage" },
      { kind: "settings", tab: "usage" },
      { kind: "settings", tab: "usage" },
      { kind: "settings", tab: "config" },
      { kind: "sessions", focus: "resume" },
      { kind: "help" },
      { kind: "help" },
    ]);
  });

  it("returns needs_session for session-scoped commands and unknown for unrecognized ones", () => {
    const { ctx, opened } = makeSessionlessCtx();
    expect(dispatchSlash(ctx, parse("/fork"))).toBe("needs_session");
    expect(dispatchSlash(ctx, parse("/compact"))).toBe("needs_session");
    expect(dispatchSlash(ctx, parse("/doesnotexist"))).toBe("unknown");
    expect(opened).toEqual([]);
  });
});

describe("/new vs /clear session lifecycle", () => {
  function makeSessionStoreCtx(opts?: {
    session?: SessionState | null;
    newSessionDefaults?: NewSessionDefaults | null;
    createImpl?: (cwd: string) => Promise<string>;
  }) {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const oldSession =
      opts?.session === undefined
        ? createSessionState("s-1", "/proj", {
            modelId: "claude-opus-5-5",
            availableModels: [
              { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
              { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
            ],
            modeId: "plan",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "plan", name: "Plan" },
            ],
            thoughtLevel: "high",
            availableThoughtLevels: [
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          })
        : opts.session;

    if (oldSession) {
      store.upsertSession(oldSession);
      store.setActiveSession(oldSession.sessionId);
    }

    let seq = 1;
    const client = {
      createSession: vi.fn(
        opts?.createImpl ??
          (async (cwd: string) => {
            seq += 1;
            const id = `s-${seq}`;
            store.upsertSession(
              createSessionState(id, cwd, {
                modelId: "gemini-4-neon",
                availableModels: [
                  { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
                ],
                modeId: "default",
                availableModes: [
                  { id: "default", name: "Default" },
                  { id: "plan", name: "Plan" },
                ],
                thoughtLevel: "medium",
                availableThoughtLevels: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              }),
            );
            return id;
          }),
      ),
      setModel: vi.fn(async (sessionId: string, modelId: string) => {
        store.applyConfig(sessionId, { modelId });
      }),
      setConfigOption: vi.fn(async (sessionId: string, configId: string, value: string) => {
        if (configId === "mode") store.applyConfig(sessionId, { modeId: value });
        if (configId === "thought_level") store.applyConfig(sessionId, { thoughtLevel: value });
      }),
      closeSession: vi.fn(async () => {}),
    };

    const removedWhileAbsent: boolean[] = [];
    const onRemovePersistedSession = vi.fn((sessionId: string) => {
      removedWhileAbsent.push(store.getSession(sessionId) === undefined);
    });

    const ctx = {
      session: oldSession,
      store,
      client,
      workspaceRoot: "/w",
      openOverlay: vi.fn(),
      setBannerError: vi.fn(),
      setQuotaEnabled: vi.fn(),
      toggleChatDetail: vi.fn(() => "balanced" as const),
      showStatusNotice: vi.fn(),
      sendInitPrompt: vi.fn(),
      newSessionDefaults: opts?.newSessionDefaults,
      onRemovePersistedSession,
    } as unknown as SessionlessSlashContext;

    return { ctx, store, client, onRemovePersistedSession, removedWhileAbsent };
  }

  it("/new creates a new session and activates it while keeping the previous session open", async () => {
    const { ctx, store, client } = makeSessionStoreCtx();
    expect(dispatchSlash(ctx as SlashContext, parse("/new"))).toBe("handled");

    await vi.waitFor(() => expect(store.getActiveSession()?.sessionId).toBe("s-2"));
    expect(store.getSession("s-1")).toBeDefined();
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
    expect(client.closeSession).not.toHaveBeenCalled();
  });

  it("/clear resets current session in place, carries over config & localMeta, and closes/removes old session", async () => {
    const { ctx, store, client, onRemovePersistedSession, removedWhileAbsent } =
      makeSessionStoreCtx();
    store.setSessionLocalTitle("s-1", "Auth work");
    store.setSessionLocalColor("s-1", "cyan");
    store.setSessionAdditionalDirectories("s-1", ["/extra"]);

    expect(dispatchSlash(ctx as SlashContext, parse("/clear"))).toBe("handled");

    await vi.waitFor(() => expect(store.getActiveSession()?.sessionId).toBe("s-2"));
    await vi.waitFor(() => expect(store.getSession("s-1")).toBeUndefined());

    expect(client.createSession).toHaveBeenCalledWith("/proj", { role: null });
    expect(client.setModel).toHaveBeenCalledWith("s-2", "claude-opus-5-5");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-2", "thought_level", "high");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-2", "mode", "plan");
    expect(client.closeSession).toHaveBeenCalledWith("s-1");
    expect(onRemovePersistedSession).toHaveBeenCalledTimes(1);
    expect(onRemovePersistedSession).toHaveBeenCalledWith("s-1");
    expect(removedWhileAbsent).toEqual([true]);

    const next = store.getSession("s-2");
    expect(next?.cwd).toBe("/proj");
    expect(next?.modelId).toBe("claude-opus-5-5");
    expect(next?.modeId).toBe("plan");
    expect(next?.thoughtLevel).toBe("high");
    expect(next?.additionalDirectories).toEqual(["/extra"]);
    expect(store.getSessionLocalMeta("s-2")).toMatchObject({
      title: "Auth work",
      color: "cyan",
      additionalDirectories: ["/extra"],
    });
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["s-2"]);
  });

  it("/clear leaves old session intact and active without closing it when createSession rejects", async () => {
    const { ctx, store, client, onRemovePersistedSession } = makeSessionStoreCtx({
      createImpl: async () => {
        throw new Error("spawn failed");
      },
    });
    store.setSessionLocalTitle("s-1", "Keep me");
    store.beginTurn("s-1", "hello");
    store.completeTurn("s-1", "end_turn");

    expect(dispatchSlash(ctx as SlashContext, parse("/clear"))).toBe("handled");

    await vi.waitFor(() =>
      expect(ctx.setBannerError).toHaveBeenCalledWith(expect.stringContaining("spawn failed")),
    );
    expect(client.closeSession).not.toHaveBeenCalled();
    expect(onRemovePersistedSession).not.toHaveBeenCalled();
    expect(store.getActiveSession()?.sessionId).toBe("s-1");
    expect(store.getSession("s-1")?.entries).toHaveLength(1);
    expect(store.getSessionLocalMeta("s-1")?.title).toBe("Keep me");
  });

  it("/clear when sessionless creates and activates a fresh session using newSessionDefaults", async () => {
    const { ctx, store, client } = makeSessionStoreCtx({
      session: null,
      newSessionDefaults: {
        modelId: "claude-opus-5-5",
        effort: "high",
        modeId: "plan",
      } as NewSessionDefaults,
    });

    expect(dispatchSlash(ctx, parse("/clear"))).toBe("handled");

    await vi.waitFor(() => expect(store.getActiveSession()?.sessionId).toBe("s-2"));
    expect(client.createSession).toHaveBeenCalledWith("/w", { role: null });
    expect(client.setModel).toHaveBeenCalledWith("s-2", "claude-opus-5-5");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-2", "thought_level", "high");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-2", "mode", "plan");
    expect(client.closeSession).not.toHaveBeenCalled();
  });
});

describe("/restart slash command", () => {
  function makeRestartCtx(statuses: Array<SessionState["status"]>, activeIndex: number | null) {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const sessions = statuses.map((status, i) => {
      const s = createSessionState(`s-${i + 1}`, "/w");
      s.status = status;
      store.upsertSession(s);
      return s;
    });
    const active = activeIndex === null ? null : sessions[activeIndex] ?? null;
    if (active) store.setActiveSession(active.sessionId);
    const opened: Overlay[] = [];
    const restartBackend = vi.fn();
    const ctx = {
      session: active,
      store,
      client: { restart: vi.fn(async () => {}) },
      workspaceRoot: "/w",
      openOverlay: (o: Overlay) => opened.push(o),
      setBannerError: vi.fn(),
      setQuotaEnabled: vi.fn(),
      toggleChatDetail: vi.fn(() => "balanced" as const),
      showStatusNotice: vi.fn(),
      sendInitPrompt: vi.fn(),
      restartBackend,
    } as unknown as SessionlessSlashContext;
    return { ctx, opened, restartBackend };
  }

  it("is sessionless, appears in slash suggestions, and restarts immediately when no turn is running", () => {
    expect(isSessionlessSlashCommand("restart")).toBe(true);
    expect(buildSlashSuggestions("res", []).map((s) => s.name)).toContain("restart");

    const { ctx, opened, restartBackend } = makeRestartCtx(["idle"], null);
    expect(dispatchSlash(ctx, parse("/restart"))).toBe("handled");
    expect(restartBackend).toHaveBeenCalledTimes(1);
    expect(opened).toEqual([]);
  });

  it("opens restart_confirm overlay with running turn count when any session has a running turn", () => {
    const { ctx, opened, restartBackend } = makeRestartCtx(["idle", "working", "thinking"], 0);
    expect(dispatchSlash(ctx, parse("/restart"))).toBe("handled");
    expect(restartBackend).not.toHaveBeenCalled();
    expect(opened).toEqual([{ kind: "restart_confirm", activeTurnCount: 2 }]);
  });
});

describe("slash menu ranking and aliases", () => {
  const advertised = [
    { name: "teamwork", description: "Work as a team" },
    { name: "compact", description: "Compact context" },
  ];

  it("ranks by match quality across groups", () => {
    expect(buildSlashSuggestions("te", advertised)[0]?.name).toBe("teamwork");
    expect(buildSlashSuggestions("res", advertised)[0]?.name).toBe("resume");
  });

  it("lists one row per command and matches its aliases", () => {
    const names = buildSlashSuggestions("", advertised).map((s) => s.name);
    expect(names.filter((name) => name === "effort")).toHaveLength(1);
    expect(names).not.toContain("thought");
    expect(names).not.toContain("permissions");
    expect(buildSlashSuggestions("thought", advertised)[0]?.name).toBe("effort");
    expect(buildSlashSuggestions("mode", advertised)[0]?.name).toBe("permissions-mode");
  });

  it("never puts a destructive command in the first row of the full menu", () => {
    expect(buildSlashSuggestions("", advertised)[0]?.destructive).toBeUndefined();
  });
});

describe("UI-only commands report through the status notice", () => {
  it("/focus, /rename and /color confirm without writing to the transcript", () => {
    const { ctx } = makeCtx();
    ctx.showStatusNotice = vi.fn();
    ctx.toggleChatDetail = vi.fn(() => "minimal" as const);

    for (const command of ["/focus minimal", "/rename Payments", "/color coral", "/color default"]) {
      expect(dispatchSlash(ctx, parse(command))).toBe("handled");
    }

    expect(ctx.showStatusNotice).toHaveBeenCalledTimes(4);
    expect(ctx.store.appendSystemMessage).not.toHaveBeenCalled();
  });
});

describe("/copy notice", () => {
  for (const osc52Only of [false, true]) {
    it(`${osc52Only ? "says" : "does not say"} the copy went by OSC 52 when the writer resolves ${osc52Only}`, async () => {
      const { ctx } = makeCtx();
      const showStatusNotice = vi.fn();
      Object.assign(ctx, {
        session: {
          ...ctx.session,
          entries: [{ id: "a-1", role: "assistant", text: "hello", toolCalls: [], blocks: [] }],
        },
        showStatusNotice,
        writeClipboardText: vi.fn(async () => osc52Only),
      });
      expect(dispatchSlash(ctx, parse("/copy"))).toBe("handled");
      await vi.waitFor(() => expect(showStatusNotice).toHaveBeenCalledTimes(1));
      const notice = String(showStatusNotice.mock.calls[0]![0]);
      expect(/OSC 52/.test(notice)).toBe(osc52Only);
    });
  }
});
