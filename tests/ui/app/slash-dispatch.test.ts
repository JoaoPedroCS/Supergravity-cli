import { describe, expect, it, vi } from "vitest";
import {
  dispatchSlash,
  LOCAL_SLASH_HANDLERS,
  type SlashContext,
} from "../../../src/ui/app/slash-dispatch.js";
import type { Overlay } from "../../../src/ui/app/overlay.js";
import {
  LOCAL_SLASH_COMMANDS,
  parseSlashCommand,
} from "../../../src/ui/slash-commands.js";
import type { SessionState } from "../../../src/types/acp.js";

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
});
