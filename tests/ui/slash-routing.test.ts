import { describe, expect, it, vi } from "vitest";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import type { SessionState } from "../../src/types/acp.js";
import type { Overlay } from "../../src/ui/app/overlay.js";
import {
  dispatchSessionlessSlash,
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
    for (const key of ["?", "←", "→", "Shift+Tab", "Ctrl+Enter", "Ctrl+V", "PgUp/PgDn", "Esc"]) {
      expect(help).toContain(key);
    }
  });

  it("dispatchSlash handles /commands identically to /help", () => {
    const helpCtx = makeCtx(["compact"]);
    const cmdCtx = makeCtx(["compact"]);
    expect(dispatchSlash(helpCtx.ctx, parse("/help"))).toBe("handled");
    expect(dispatchSlash(cmdCtx.ctx, parse("/commands"))).toBe("handled");
    expect(cmdCtx.ctx.store.appendSystemMessage).toHaveBeenCalledWith(
      "s-1",
      (helpCtx.ctx.store.appendSystemMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[1],
    );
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
    expect(permMatches).toContain("permissions");
  });
});

describe("dispatchSessionlessSlash", () => {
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
      toggleChatDetail: vi.fn(() => "focused" as const),
      showStatusNotice: vi.fn(),
      sendInitPrompt: vi.fn(),
    } as unknown as SessionlessSlashContext;
    return { ctx, opened };
  }

  it("handles /usage, /quota, /quota off, /config, /resume, and /help with session === null", () => {
    const { ctx, opened } = makeSessionlessCtx();
    expect(isSessionlessSlashCommand("usage")).toBe(true);
    expect(isSessionlessSlashCommand("fork")).toBe(false);

    expect(dispatchSessionlessSlash(ctx, parse("/usage"))).toBe("handled");
    expect(dispatchSessionlessSlash(ctx, parse("/quota"))).toBe("handled");
    expect(dispatchSessionlessSlash(ctx, parse("/quota off"))).toBe("handled");
    expect(ctx.setQuotaEnabled).toHaveBeenCalledWith(false);
    expect(dispatchSessionlessSlash(ctx, parse("/config"))).toBe("handled");
    expect(dispatchSessionlessSlash(ctx, parse("/resume"))).toBe("handled");
    expect(dispatchSessionlessSlash(ctx, parse("/help"))).toBe("handled");
    expect(ctx.showStatusNotice).toHaveBeenCalledWith(formatHelpText([]));
    expect(dispatchSessionlessSlash(ctx, parse("/commands"))).toBe("handled");
    expect(ctx.showStatusNotice).toHaveBeenLastCalledWith(formatHelpText([]));

    expect(opened).toEqual([
      { kind: "settings", tab: "usage" },
      { kind: "settings", tab: "usage" },
      { kind: "settings", tab: "usage" },
      { kind: "settings", tab: "config" },
      { kind: "sessions", focus: "resume" },
    ]);
  });

  it("returns needs_session for session-scoped commands and unknown for unrecognized ones", () => {
    const { ctx, opened } = makeSessionlessCtx();
    expect(dispatchSessionlessSlash(ctx, parse("/fork"))).toBe("needs_session");
    expect(dispatchSessionlessSlash(ctx, parse("/compact"))).toBe("needs_session");
    expect(dispatchSessionlessSlash(ctx, parse("/doesnotexist"))).toBe("unknown");
    expect(opened).toEqual([]);
  });
});
