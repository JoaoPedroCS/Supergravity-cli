import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import { createInMemoryConfigStore } from "../../src/store/local-config.js";
import { createSessionState, SessionStore } from "../../src/store/session-store.js";
import type { AbsolutePath, SessionId } from "../../src/domain/ids.js";
import { absPath, sid } from "../helpers/ids.js";
import type { SessionState, TranscriptEntry } from "../../src/types/acp.js";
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
  buildSkillSuggestions,
  classifyAgentCommand,
  isAdvertisedCommand,
  formatCompactFeedback,
  formatHelpText,
  buildHelpItems,
  filterHelpItems,
  getActiveSlashArg,
  applySlashArgCompletion,
  parseLeadingSkillQuery,
} from "../../src/ui/slash-commands.js";
import { CONFIG_KEY_ALIASES, getConfigValueCompletions, resolveConfigKey } from "../../src/ui/config-keys.js";
import { withPlatform } from "../helpers/env.js";
import { SHORTCUT_GROUPS, SHORTCUTS } from "../../src/ui/shortcuts.js";

function parse(text: string) {
  const slash = parseSlashCommand(text);
  if (!slash) throw new Error(`not a slash command: ${text}`);
  return slash;
}

let WS = "";
beforeAll(() => {
  WS = fs.mkdtempSync(path.join(os.tmpdir(), "sg-slash-"));
  for (const dir of ["my dir", "sub", "a\\b", "home/proj"]) {
    fs.mkdirSync(path.join(WS, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(WS, "AGENTS.md"), "# agents\n");
});
afterAll(() => fs.rmSync(WS, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
});

type Mode = "idle" | "running" | "none";

function harness(mode: Mode = "idle", commands: string[] = ["compact"]) {
  const opened: Overlay[] = [];
  const session =
    mode === "none"
      ? null
      : ({
          sessionId: "s-1",
          cwd: WS,
          status: mode === "running" ? "working" : "idle",
          availableCommands: commands.map((name) => ({ name, description: name })),
          availableModes: [
            { id: "default", name: "Default" },
            { id: "plan", name: "Plan" },
          ],
          availableModels: [],
          entries: [],
          additionalDirectories: [],
        } as unknown as SessionState);
  const store = {
    appendSystemMessage: vi.fn(),
    setSessionLocalTitle: vi.fn(),
    setSessionLocalColor: vi.fn(),
    setActiveSession: vi.fn(),
    getActiveSessionId: vi.fn((): string | null => session?.sessionId ?? null),
    getAgentInfo: vi.fn((): { canLogout?: boolean } | undefined => ({ canLogout: true })),
    listSessions: vi.fn(() => (session ? [session] : [])),
  };
  const client = {
    createSession: vi.fn(async () => "s-new"),
    setConfigOption: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    reloadSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => "s-fork"),
    addDirectory: vi.fn(async () => {}),
    isLoggedOut: vi.fn(() => false),
    restart: vi.fn(async () => {}) as (() => Promise<void>) | undefined,
  };
  const quotaManager = {
    getState: vi.fn(() => ({ enabled: true, snapshot: null as unknown })),
    refresh: vi.fn(async () => {}),
  };
  const remoteControl = {
    start: vi.fn(async () => ({ state: "active", instanceName: "box" })),
    stop: vi.fn(async () => ({ state: "inactive" })),
    status: vi.fn(async () => ({ state: "inactive" })),
  };
  const ctx = {
    session,
    store,
    client,
    quotaManager,
    remoteControl,
    workspaceRoot: WS,
    openOverlay: (o: Overlay) => opened.push(o),
    setBannerError: vi.fn(),
    setQuotaEnabled: vi.fn(),
    toggleChatDetail: vi.fn((explicit?: string) => explicit ?? "detailed"),
    showStatusNotice: vi.fn(),
    writeClipboardText: vi.fn(async (_text: string) => false),
    openScrollback: vi.fn(),
    sendInitPrompt: vi.fn(),
    restartBackend: vi.fn(),
    localConfig: undefined as SessionlessSlashContext["localConfig"],
    agentsFileExists: (() => false) as (() => boolean) | undefined,
  };
  return { ctx, opened, session, store, client, quotaManager, remoteControl };
}
type Harness = ReturnType<typeof harness>;

const reply = (id: string, text: string) => ({ id, role: "assistant", text }) as unknown as TranscriptEntry;
const fail = (message: string) =>
  vi.fn(async (..._args: unknown[]): Promise<never> => {
    throw new Error(message);
  });
const throwing = (message: string) => () => {
  throw new Error(message);
};

describe("slash catalog", () => {
  it("has a handler per local command, opens each picker, keeps /compact remote, and knows the sessionless set", () => {
    for (const cmd of LOCAL_SLASH_COMMANDS) {
      if (!cmd.pickerKind) {
        expect(typeof LOCAL_SLASH_HANDLERS[cmd.name], cmd.name).toBe("function");
        continue;
      }
      const h = harness();
      expect(dispatchSlash(h.ctx as unknown as SlashContext, parse(`/${cmd.name}`))).toBe("handled");
      expect(h.opened, cmd.name).toEqual([{ kind: "picker", picker: cmd.pickerKind }]);
    }
    expect(LOCAL_SLASH_HANDLERS.compact).toBeUndefined();
    expect(["usage", "restart", "fork"].map(isSessionlessSlashCommand)).toEqual([true, true, false]);
  });
});

interface DispatchRow {
  input: string;
  mode?: Mode;
  commands?: string[];
  platform?: NodeJS.Platform;
  setup?: (h: Harness) => void;
  result?: "handled" | "forward" | "unknown" | "needs_session";
  opened?: Overlay[];
  banner?: RegExp;
  system?: RegExp;
  notice?: RegExp;
  check?: (h: Harness) => void;
}

const usage: Overlay = { kind: "settings", tab: "usage" };
const home = () => {
  vi.stubEnv("HOME", path.join(WS, "home"));
  vi.stubEnv("USERPROFILE", path.join(WS, "home"));
};
const added = (rel: string) => (h: Harness) =>
  expect(h.client.addDirectory).toHaveBeenCalledWith("s-1", path.join(WS, rel));

const DISPATCH: DispatchRow[] = [
  { input: "/foo", result: "unknown" },
  { input: "/compact keep tests", result: "forward" },
  { input: "/constructor", commands: [], result: "unknown" },
  { input: "/toString", commands: [], result: "unknown" },
  { input: "/model gpt", commands: ["model"], result: "forward" },
  { input: "/model gpt", commands: [], result: "unknown" },
  { input: "/fork", mode: "none", result: "needs_session" },
  { input: "/compact", mode: "none", result: "needs_session" },
  { input: "/doesnotexist", mode: "none", result: "unknown" },
  { input: "/config", opened: [{ kind: "settings", tab: "config" }] },
  { input: "/usage", opened: [usage] },
  { input: "/export csv", commands: ["export"], banner: /Usage: \/export/ },
  { input: "/context", opened: [{ kind: "context" }] },
  { input: "/view", system: /No tool calls to view/ },
  { input: "/view", commands: ["view"], system: /No tool calls to view/ },
  { input: "/view last", commands: ["view"], banner: /Usage: \/view/ },
  { input: "/view", mode: "none", result: "needs_session" },
  { input: "/review", mode: "none", result: "needs_session" },
  { input: "/review invalid", commands: ["review"], banner: /Usage: \/review/ },
  { input: "/diff", commands: ["diff"], opened: [{ kind: "diff" }] },
  { input: "/diff HEAD~1", commands: ["diff"], opened: [{ kind: "diff", baseRef: "HEAD~1" }] },
  { input: "/diff one two", banner: /Usage: \/diff/ },
  { input: "/scrollback", mode: "none", result: "needs_session" },
  {
    input: "/scrollback",
    commands: ["scrollback"],
    notice: /No transcript/,
    check: (h) => {
      expect(h.ctx.openScrollback).not.toHaveBeenCalled();
      expect(h.client.sendPrompt).not.toHaveBeenCalled();
    },
  },
  {
    input: "/scrollback extra",
    commands: ["scrollback"],
    banner: /Usage: \/scrollback/,
    check: (h) => {
      expect(h.ctx.openScrollback).not.toHaveBeenCalled();
      expect(h.client.sendPrompt).not.toHaveBeenCalled();
    },
  },
  {
    input: "/scrollback",
    commands: ["scrollback"],
    setup: (h) => {
      h.session!.entries = [
        {
          ...reply("e1", "first visible line"),
          toolCalls: [],
          blocks: [{ kind: "text", text: "first visible line" }],
        } as TranscriptEntry,
        {
          ...reply("e2", "hidden internal"),
          hidden: true,
          toolCalls: [],
          blocks: [{ kind: "text", text: "hidden internal" }],
        } as TranscriptEntry,
      ];
    },
    check: (h) => {
      expect(h.ctx.openScrollback).toHaveBeenCalledTimes(1);
      const dumped = h.ctx.openScrollback.mock.calls[0]?.[0] as string;
      expect(dumped).toContain("first visible line");
      expect(dumped).not.toContain("hidden internal");
      expect(h.client.sendPrompt).not.toHaveBeenCalled();
    },
  },
  {
    input: "/scrollback",
    setup: (h) => {
      h.ctx.localConfig = { ...createInMemoryConfigStore().get(), chatDetail: "minimal" };
      h.session!.activeTurn = {
        id: "active-1",
        role: "assistant",
        text: "",
        toolCalls: [
          {
            toolCallId: "tc-run",
            name: "run_command",
            title: "Run tests",
            kind: "execute",
            status: "in_progress",
            command: "npm test",
            locations: [],
          },
        ],
        blocks: [{ kind: "tool_call", toolCallId: "tc-run" }],
      };
    },
    check: (h) => {
      expect(h.ctx.openScrollback).toHaveBeenCalledTimes(1);
      const dumped = h.ctx.openScrollback.mock.calls[0]?.[0] as string;
      expect(dumped).toContain("Working…");
      expect(dumped).toContain("Run tests");
      expect(dumped.trim()).not.toBe("◆");
      expect(h.client.sendPrompt).not.toHaveBeenCalled();
    },
  },
  {
    input: "/scrollback",
    setup: (h) => {
      delete (h.ctx as Partial<Harness["ctx"]>).openScrollback;
      h.session!.entries = [
        {
          ...reply("e1", "visible line"),
          toolCalls: [],
          blocks: [{ kind: "text", text: "visible line" }],
        } as TranscriptEntry,
      ];
    },
    notice: /isn't supported/,
    check: (h) => expect(h.client.sendPrompt).not.toHaveBeenCalled(),
  },
  {
    input: "/view",
    setup: (h) => {
      h.session!.entries = [
        {
          ...reply("e1", "done"),
          toolCalls: [
            { toolCallId: "t1", name: "read", title: "Read a.ts", status: "completed", kind: "read" },
            { toolCallId: "t2", name: "read", title: "Read b.ts", status: "completed", kind: "read" },
          ],
        } as TranscriptEntry,
      ];
    },
    opened: [{ kind: "tool_view", target: { sessionId: "s-1", entryId: "e1", toolCallId: "t2" } }],
  },
  ...[false, true].map(
    (expanded): DispatchRow => ({
      input: "/view",
      setup: (h) => {
        Object.assign(h.ctx, { transcriptView: { columns: 60, expanded } });
        const run = {
          toolCallId: "same",
          kind: "execute",
          name: "run",
          status: "completed",
          locations: [] as string[],
        } as const;
        h.session!.entries = [
          { ...reply("e1", ""), toolCalls: [{ ...run, title: "Run", rawOutput: { output: "x".repeat(100) } }] },
          {
            ...reply("e2", ""),
            toolCalls: [{ ...run, title: "Run", command: expanded ? "a".repeat(100) : "npm test" }],
          },
          { ...reply("e3", ""), toolCalls: [{ ...run, title: "ok", command: "ok" }] },
          { ...reply("e4", ""), hidden: true, toolCalls: [{ ...run, title: "hidden", command: "b".repeat(100) }] },
        ];
      },
      opened: [
        { kind: "tool_view", target: { sessionId: "s-1", entryId: expanded ? "e1" : "e2", toolCallId: "same" } },
      ],
    }),
  ),
  { input: "/resume", opened: [{ kind: "sessions", focus: "resume" }] },
  {
    input: "/resume auth bug",
    opened: [{ kind: "sessions", focus: "resume", resumeFilter: "auth bug" }],
  },
  { input: "/color", opened: [{ kind: "picker", picker: "color" }] },
  { input: "/usage", mode: "none", opened: [usage] },
  { input: "/config", mode: "none", opened: [{ kind: "settings", tab: "config" }] },
  { input: "/resume", mode: "none", opened: [{ kind: "sessions", focus: "resume" }] },
  { input: "/quota", opened: [usage], check: (h) => expect(h.quotaManager.refresh).toHaveBeenCalledWith() },
  {
    input: "/quota",
    setup: (h) => h.quotaManager.getState.mockReturnValue({ enabled: true, snapshot: {} }),
    opened: [usage],
    check: (h) => expect(h.quotaManager.refresh).not.toHaveBeenCalled(),
  },
  {
    input: "/quota refresh",
    opened: [usage],
    check: (h) => expect(h.quotaManager.refresh).toHaveBeenCalledWith({ force: true }),
  },
  {
    input: "/quota on",
    opened: [usage],
    check: (h) => {
      expect(h.ctx.setQuotaEnabled).toHaveBeenCalledWith(true);
      expect(h.quotaManager.refresh).toHaveBeenCalledWith({ force: true });
    },
  },
  {
    input: "/quota off",
    mode: "none",
    opened: [usage],
    check: (h) => expect(h.ctx.setQuotaEnabled).toHaveBeenCalledWith(false),
  },
  {
    input: "/quota",
    mode: "none",
    setup: (h) => delete (h.ctx as Partial<Harness["ctx"]>).quotaManager,
    opened: [usage],
  },
  { input: "/quota sometimes", banner: /Usage: \/quota/ },
  { input: "/help", opened: [{ kind: "help" }] },
  { input: "/commands", opened: [{ kind: "help" }] },
  { input: "/help", mode: "none", opened: [{ kind: "help" }] },
  { input: "/commands", mode: "none", opened: [{ kind: "help" }] },
  { input: "/restore", opened: [{ kind: "restore" }] },
  { input: "/restore extra", banner: /Usage: \/restore/ },
  { input: "/restore", mode: "none", result: "needs_session" },
  { input: "/restore", commands: ["restore"], opened: [{ kind: "restore" }] },
  {
    input: "/plan",
    commands: [],
    check: (h) => {
      expect(h.client.setConfigOption).toHaveBeenCalledWith("s-1", "mode", "plan");
      expect(h.client.sendPrompt).not.toHaveBeenCalled();
    },
  },
  {
    input: "/plan",
    commands: [],
    setup: (h) => (h.session!.availableModes = [{ id: "default", name: "Default" }]),
    banner: /Plan mode isn't available/,
    check: (h) => {
      expect(h.client.setConfigOption).not.toHaveBeenCalled();
      expect(h.client.sendPrompt).not.toHaveBeenCalled();
    },
  },
  { input: "/plan", setup: (h) => (h.client.setConfigOption = fail("mode refused")), banner: /mode refused/ },
  {
    input: "/plan refactor auth",
    commands: ["plan"],
    result: "forward",
    check: (h) => expect(h.client.setConfigOption).not.toHaveBeenCalled(),
  },
  {
    input: "/plan refactor auth",
    commands: [],
    result: "unknown",
    check: (h) => expect(h.client.setConfigOption).not.toHaveBeenCalled(),
  },
  { input: "/init", check: (h) => expect(h.ctx.sendInitPrompt).toHaveBeenCalledTimes(1) },
  {
    input: "/init",
    setup: (h) => (h.ctx.agentsFileExists = () => true),
    opened: [{ kind: "init_confirm" }],
    check: (h) => expect(h.ctx.sendInitPrompt).not.toHaveBeenCalled(),
  },
  {
    input: "/init",
    setup: (h) => (h.ctx.agentsFileExists = undefined),
    opened: [{ kind: "init_confirm" }],
    check: (h) => expect(h.ctx.sendInitPrompt).not.toHaveBeenCalled(),
  },
  {
    input: "/init",
    mode: "running",
    banner: /Wait for the turn to finish/,
    check: (h) => expect(h.ctx.sendInitPrompt).not.toHaveBeenCalled(),
  },
  {
    input: "/rename  Auth\nwork ",
    notice: /Renamed/,
    check: (h) => expect(h.store.setSessionLocalTitle).toHaveBeenCalledWith("s-1", "Auth work"),
  },
  {
    input: "/rename",
    system: /Usage: \/rename/,
    check: (h) => expect(h.store.setSessionLocalTitle).not.toHaveBeenCalled(),
  },
  {
    input: "/rename x",
    setup: (h) => h.store.setSessionLocalTitle.mockImplementation(throwing("disk full")),
    banner: /disk full/,
  },
  {
    input: "/color magenta",
    notice: /lavender/,
    check: (h) => expect(h.store.setSessionLocalColor).toHaveBeenCalledWith("s-1", "lavender"),
  },
  {
    input: "/color default",
    notice: /default/,
    check: (h) => expect(h.store.setSessionLocalColor).toHaveBeenCalledWith("s-1", undefined),
  },
  {
    input: "/color plaid",
    system: /Unknown color "plaid"/,
    check: (h) => expect(h.store.setSessionLocalColor).not.toHaveBeenCalled(),
  },
  {
    input: "/color teal",
    setup: (h) => h.store.setSessionLocalColor.mockImplementation(throwing("disk full")),
    banner: /disk full/,
  },
  { input: "/reload", check: (h) => expect(h.client.reloadSession).toHaveBeenCalledWith("s-1") },
  { input: "/reload", setup: (h) => (h.client.reloadSession = fail("reload broke")), banner: /reload broke/ },
  { input: "/fork", check: (h) => expect(h.store.setActiveSession).toHaveBeenCalledWith("s-fork") },
  { input: "/fork", setup: (h) => (h.client.forkSession = fail("fork broke")), banner: /fork broke/ },
  { input: "/add-dir", system: /Usage: \/add-dir/ },
  { input: `/add-dir "my dir"`, system: /Added folder/, check: added("my dir") },
  { input: "/add-dir my\\ dir", system: /Added folder/, check: added("my dir") },
  { input: "/add-dir sub", system: /Added folder/, check: added("sub") },
  { input: "/add-dir ~/proj", setup: home, system: /Added folder/, check: added("home/proj") },
  { input: "/add-dir ~", setup: home, system: /Added folder/, check: added("home") },
  { input: "/add-dir a\\b", platform: "linux", system: /Not a directory: ab$/ },
  { input: "/add-dir a\\b", platform: "win32", system: /Added folder/, check: added("a\\b") },
  {
    input: "/add-dir ~\\proj",
    platform: "win32",
    setup: home,
    system: /Added folder/,
    check: added("home/proj"),
  },
  {
    input: "/add-dir nowhere",
    system: /Not a directory: nowhere/,
    check: (h) => expect(h.client.addDirectory).not.toHaveBeenCalled(),
  },
  {
    input: "/add-dir sub",
    setup: (h) => (h.session!.additionalDirectories = [absPath(path.join(WS, "sub"))]),
    system: /Already added/,
    check: (h) => expect(h.client.addDirectory).not.toHaveBeenCalled(),
  },
  { input: "/add-dir sub", setup: (h) => (h.client.addDirectory = fail("not allowed")), banner: /not allowed/ },
  { input: "/logout", opened: [{ kind: "logout" }] },
  {
    input: "/logout",
    setup: (h) => h.store.getAgentInfo.mockReturnValue(undefined),
    banner: /doesn't support logout/,
  },
  {
    input: "/logout",
    mode: "none",
    setup: (h) => h.client.isLoggedOut.mockReturnValue(true),
    banner: /Logged out/,
  },
  {
    input: "/remote-control",
    system: /Remote control: inactive/,
    check: (h) => expect(h.remoteControl.status).toHaveBeenCalled(),
  },
  {
    input: `/remote-control start --name "box" --session`,
    system: /Remote control: active \(instance box\)/,
    check: (h) => expect(h.remoteControl.start).toHaveBeenCalledWith({ name: "box", session: true }),
  },
  {
    input: "/remote-control stop",
    mode: "none",
    notice: /Remote control: inactive/,
    check: (h) => expect(h.remoteControl.stop).toHaveBeenCalled(),
  },
  { input: "/remote-control status --session", banner: /Usage: \/remote-control/ },
  { input: "/remote-control launch", banner: /Usage: \/remote-control/ },
  {
    input: `/remote-control start --name "bad name"`,
    banner: /Invalid --name/,
    check: (h) => expect(h.remoteControl.start).not.toHaveBeenCalled(),
  },
  {
    input: "/remote-control",
    setup: (h) => delete (h.ctx as Partial<Harness["ctx"]>).remoteControl,
    banner: /unavailable/,
  },
  { input: "/remote-control start", setup: (h) => (h.remoteControl.start = fail("rc crashed")), banner: /rc crashed/ },
  {
    input: "/focus",
    notice: /detailed/,
    check: (h) => expect(h.ctx.toggleChatDetail).toHaveBeenCalledWith(undefined),
  },
  {
    input: "/focus focused",
    notice: /minimal/,
    check: (h) => expect(h.ctx.toggleChatDetail).toHaveBeenCalledWith("minimal"),
  },
  { input: "/focus balanced", notice: /balanced/ },
  {
    input: "/focus detailed",
    notice: /detailed/,
    check: (h) => expect(h.ctx.toggleChatDetail).toHaveBeenCalledWith("detailed"),
  },
  {
    input: "/focus loud",
    banner: /Usage: \/focus/,
    check: (h) => expect(h.ctx.toggleChatDetail).not.toHaveBeenCalled(),
  },
  { input: "/copy", notice: /Nothing to copy/ },
  {
    input: "/copy",
    setup: (h) => (h.session!.entries = [reply("e1", "the answer")]),
    notice: /Copied(?!.*OSC 52)/,
    check: (h) => expect(h.ctx.writeClipboardText).toHaveBeenCalledWith("the answer"),
  },
  {
    input: "/copy",
    setup: (h) => {
      h.session!.entries = [reply("e1", "the answer")];
      h.ctx.writeClipboardText = vi.fn(async () => true);
    },
    notice: /OSC 52/,
  },
  {
    input: "/copy",
    setup: (h) => (h.session!.entries = [reply("e1", "old"), reply("e2", "new")]),
    opened: [
      {
        kind: "copy",
        targets: [expect.objectContaining({ text: "new" }), expect.objectContaining({ text: "old" })],
      } as unknown as Overlay,
    ],
  },
  {
    input: "/copy",
    setup: (h) => {
      h.session!.entries = [reply("e1", "x")];
      h.ctx.writeClipboardText = fail("no xclip");
    },
    banner: /no xclip/,
  },
  { input: "/new", mode: "none", check: (h) => expect(h.store.setActiveSession).toHaveBeenCalledWith("s-new") },
  {
    input: "/new",
    setup: (h) => (h.client.createSession = fail("spawn failed")),
    banner: /Failed to create session: spawn failed/,
    check: (h) => expect(h.store.setActiveSession).not.toHaveBeenCalled(),
  },
  {
    input: "/new",
    mode: "none",
    setup: (h) => {
      Object.assign(h.ctx, { newSessionDefaults: { modelId: "m-x", modeId: "plan" } });
      Object.assign(h.store, { getSession: vi.fn(() => undefined) });
      Object.assign(h.client, { setModel: fail("model down"), setConfigOption: fail("mode down") });
    },
    banner: /model down · .*mode down/,
    check: (h) => expect(h.store.setActiveSession).toHaveBeenCalledWith("s-new"),
  },
  { input: "/restart", mode: "none", check: (h) => expect(h.ctx.restartBackend).toHaveBeenCalledTimes(1) },
  {
    input: "/restart",
    setup: (h) =>
      h.store.listSessions.mockReturnValue(
        (["idle", "working", "thinking"] as const).map((status) => ({ status }) as SessionState),
      ),
    opened: [{ kind: "restart_confirm", activeTurnCount: 2 }],
    check: (h) => expect(h.ctx.restartBackend).not.toHaveBeenCalled(),
  },
  { input: "/restart", setup: (h) => (h.client.restart = undefined), banner: /Restart is unavailable/ },
];

describe("dispatchSlash", () => {
  it("ignores stale forkSession resolution and rejection after switching away", async () => {
    const h = harness("idle");
    let resolveFork!: (id: string) => void;
    const forkPromise = new Promise<string>((resolve) => {
      resolveFork = resolve;
    });
    h.client.forkSession = vi.fn(() => forkPromise);

    expect(dispatchSlash(h.ctx as unknown as SessionlessSlashContext, parse("/fork"))).toBe("handled");
    h.store.getActiveSessionId.mockReturnValue("s-other");
    resolveFork("s-fork");
    await forkPromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(h.store.setActiveSession).not.toHaveBeenCalled();

    const hErr = harness("idle");
    let rejectFork!: (error: Error) => void;
    const failedFork = new Promise<string>((_resolve, reject) => {
      rejectFork = reject;
    });
    hErr.client.forkSession = vi.fn(() => failedFork);

    expect(dispatchSlash(hErr.ctx as unknown as SessionlessSlashContext, parse("/fork"))).toBe("handled");
    hErr.ctx.setBannerError.mockClear();
    hErr.store.getActiveSessionId.mockReturnValue("s-other");
    rejectFork(new Error("late fork failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(hErr.ctx.setBannerError).not.toHaveBeenCalled();
  });

  it.each(DISPATCH)("$input (session: $mode, platform: $platform)", async (row) => {
    const h = harness(row.mode, row.commands);
    row.setup?.(h);
    const run = () => dispatchSlash(h.ctx as unknown as SessionlessSlashContext, parse(row.input));
    expect(row.platform ? withPlatform(row.platform, run) : run()).toBe(row.result ?? "handled");
    await vi.waitFor(() => {
      if (row.banner) {
        expect(h.ctx.setBannerError).toHaveBeenCalledWith(expect.stringMatching(row.banner));
      }
      if (row.system) {
        expect(h.store.appendSystemMessage).toHaveBeenCalledWith("s-1", expect.stringMatching(row.system));
      }
      if (row.notice) {
        expect(h.ctx.showStatusNotice).toHaveBeenCalledWith(expect.stringMatching(row.notice));
      }
      row.check?.(h);
    });
    expect(h.opened).toEqual(row.opened ?? []);
    if (!row.banner) {
      expect(h.ctx.setBannerError.mock.calls.filter(([msg]) => msg !== null)).toEqual([]);
    }
    if (!row.system) expect(h.store.appendSystemMessage).not.toHaveBeenCalled();
    if (!row.notice && !row.check) expect(h.ctx.showStatusNotice).not.toHaveBeenCalled();
  });
});

describe("/config get|set", () => {
  const SEED = {
    orchestrator: {
      maxParallel: 4,
      planner: { effort: "medium" },
      builder: { model: "seed-builder", effort: "low" },
    },
  } as const;
  type ConfigRow = [
    input: string,
    expected: {
      feedback?: RegExp;
      banner?: RegExp;
      stored?: Record<string, unknown>;
      config?: Record<string, unknown>;
    },
    opts?: { mode?: Mode; models?: string[]; noUpdate?: boolean },
  ];
  const ROWS: ConfigRow[] = [
    ["/config get sharedCheckoutWarning", { feedback: /^sharedCheckoutWarning = true$/ }],
    ["/config get sharedCheckoutWarning", { feedback: /^sharedCheckoutWarning = true$/ }, { mode: "none" }],
    [
      "/config set sharedCheckoutWarning false",
      { feedback: /^Set sharedCheckoutWarning = false$/, config: { sharedCheckoutWarning: false } },
    ],
    [
      "/config set sharedCheckoutWarning off",
      { feedback: /^Set sharedCheckoutWarning = false$/, config: { sharedCheckoutWarning: false } },
    ],
    [
      "/config set sharedCheckoutWarning true",
      { feedback: /^Set sharedCheckoutWarning = true$/, config: { sharedCheckoutWarning: true } },
    ],
    [
      "/config set sharedCheckoutWarning on",
      { feedback: /^Set sharedCheckoutWarning = true$/, config: { sharedCheckoutWarning: true } },
    ],
    [
      "/config set sharedCheckoutWarning off",
      { feedback: /^Set sharedCheckoutWarning = false$/, config: { sharedCheckoutWarning: false } },
      { mode: "none" },
    ],
    ["/config set sharedCheckoutWarning maybe", { banner: /sharedCheckoutWarning expects true\|false\|on\|off/ }],
    ["/config get fileCheckpoints", { feedback: /^fileCheckpoints = false$/ }],
    ["/config get fileCheckpoints", { feedback: /^fileCheckpoints = false$/ }, { mode: "none" }],
    [
      "/config set fileCheckpoints true",
      { feedback: /^Set fileCheckpoints = true$/, config: { fileCheckpoints: true } },
    ],
    ["/config set fileCheckpoints on", { feedback: /^Set fileCheckpoints = true$/, config: { fileCheckpoints: true } }],
    [
      "/config set fileCheckpoints false",
      { feedback: /^Set fileCheckpoints = false$/, config: { fileCheckpoints: false } },
    ],
    [
      "/config set fileCheckpoints off",
      { feedback: /^Set fileCheckpoints = false$/, config: { fileCheckpoints: false } },
      { mode: "none" },
    ],
    ["/config set fileCheckpoints maybe", { banner: /fileCheckpoints expects true\|false\|on\|off/ }],
    ["/config get orchestrator.enabled", { feedback: /^orchestrator\.enabled = false$/ }],
    ["/config get subagents.maxParallel", { feedback: /^subagents\.maxParallel = 4$/ }],
    ["/config get orchestrator.builder.model", { feedback: /= seed-builder$/ }],
    ["/config get orchestrator.builder.effort", { feedback: /= low$/ }],
    ["/config get orchestrator.planner.model", { feedback: /= \(default\)$/ }],
    ["/config get orchestrator.planner.effort", { feedback: /= medium$/ }],
    ["/config get orchestrator.builderIdleTtlSeconds", { feedback: /= 300$/ }],
    ["/config get orchestrator.plannerCacheKeepalive.enabled", { feedback: /= false$/ }],
    ["/config get orchestrator.enabled", { feedback: /= false$/ }, { mode: "none" }],
    [
      "/config set orchestrator.enabled true",
      { feedback: /^Set orchestrator\.enabled = true$/, stored: { enabled: true } },
    ],
    ["/config set orchestrator.enabled off", { stored: { enabled: false } }],
    ["/config set orchestrator.enabled true", { stored: { enabled: true } }, { mode: "none" }],
    ["/config set orchestrator.enabled maybe", { banner: /expects true\|false/ }],
    ["/config set subagents.maxParallel 5", { stored: { maxParallel: 5 } }],
    ["/config set orchestrator.maxParallel 0", { banner: /integer >= 1/ }],
    [
      "/config set orchestrator.planner.model claude-opus",
      { stored: { planner: { model: "claude-opus", effort: "medium" } } },
    ],
    ["/config set orchestrator.planner.effort high", { stored: { planner: { effort: "high" } } }],
    ["/config set orchestrator.planner.effort default", { feedback: /\(default\)$/, stored: { planner: {} } }],
    ["/config set orchestrator.planner.effort ludicrous", { banner: /expects .*\|default/ }],
    [
      "/config set orchestrator.builder.model gemini-flash",
      { stored: { builder: { model: "gemini-flash", effort: "low" } } },
    ],
    ["/config set orchestrator.builder.model gemini flash", { banner: /single model id/ }],
    ["/config set orchestrator.builder.model orchestrator-hydrogen", { banner: /Orchestrator preset/ }],
    [
      "/config set orchestrator.builder.model claude-x",
      { banner: /unknown model "claude-x"/ },
      { models: ["gemini-flash"] },
    ],
    [
      "/config set orchestrator.builder.model gemini-flash",
      { stored: { builder: { model: "gemini-flash", effort: "low" } } },
      { models: ["gemini-flash"] },
    ],
    [
      "/config set orchestrator.builder.model default",
      { feedback: /\(default\)$/, stored: { builder: { effort: "low" } } },
    ],
    [
      "/config set orchestrator.builder.effort xhigh",
      { feedback: /tier-spread savings/, stored: { builder: { model: "seed-builder", effort: "xhigh" } } },
    ],
    ["/config set orchestrator.builderIdleTtlSeconds 600", { stored: { builderIdleTtlSeconds: 600 } }],
    ["/config set orchestrator.builderIdleTtlSeconds 30", { banner: /integer >= 60/ }],
    [
      "/config set orchestrator.plannerCacheKeepalive.enabled on",
      { stored: { plannerCacheKeepalive: expect.objectContaining({ enabled: true }) } },
    ],
    ["/config set orchestrator.plannerCacheKeepalive.enabled sure", { banner: /expects true\|false/ }],
    ["/config get unknown.key", { banner: /Unknown config key: unknown\.key/ }],
    ["/config set unknown.key 1", { banner: /Unknown config key/ }],
    ["/config set orchestrator.enabled true", { banner: /unavailable/ }, { noUpdate: true }],
    ["/config get", { banner: /Usage: \/config/ }],
    ["/config delete orchestrator.enabled", { banner: /Usage: \/config/ }],
  ];

  it.each(ROWS)("%s", (input, expected, opts = {}) => {
    const configStore = createInMemoryConfigStore(SEED);
    const seeded = configStore.get();
    const h = harness(opts.mode);
    if (opts.models) {
      h.session!.availableModels = opts.models.map((modelId) => ({ modelId, name: modelId }));
    }
    const ctx = {
      ...h.ctx,
      localConfig: seeded,
      updateConfig: opts.noUpdate ? undefined : configStore.update,
    } as unknown as SessionlessSlashContext;

    expect(dispatchSlash(ctx, parse(input))).toBe("handled");
    const feedback =
      opts.mode === "none"
        ? h.ctx.showStatusNotice.mock.calls.map(([m]) => m)
        : h.store.appendSystemMessage.mock.calls.map(([, m]) => m);
    if (expected.banner) {
      expect(h.ctx.setBannerError).toHaveBeenLastCalledWith(expect.stringMatching(expected.banner));
      expect(feedback).toEqual([]);
      expect(configStore.get()).toEqual(seeded);
    } else {
      expect(h.ctx.setBannerError).toHaveBeenLastCalledWith(null);
      expect(feedback).toHaveLength(1);
      if (expected.feedback) expect(feedback[0]).toMatch(expected.feedback);
    }
    if (expected.config) expect(configStore.get()).toMatchObject(expected.config);
    const stored = configStore.get().orchestrator;
    if (expected.stored) expect(stored).toMatchObject(expected.stored);
    for (const role of ["planner", "builder"] as const) {
      if (expected.stored && role in expected.stored) expect(stored?.[role]).toEqual(expected.stored[role]);
    }
    expect(h.opened).toEqual([]);
  });
});

describe("formatCompactFeedback", () => {
  const M = 1_048_576;
  it.each([
    [{ used: 244_000, size: M }, { used: 36_000, size: M }, null, /61% → 9%$/],
    [{ used: 300_000, size: M }, { used: 60_000, size: M }, "600K", /50% → 10%$/],
    [null, { used: 36_000, size: M }, null, /context 9%$/],
    [{ used: 244_000, size: 0 }, { used: 36_000, size: M }, null, /context 9%$/],
    [null, null, null, /^Conversation compacted\.$/],
    [{ used: 244_000, size: M }, null, null, /^Conversation compacted\.$/],
    [{ used: 216_000, size: M }, { used: 220_000, size: M }, null, /updates on next turn$/],
    [{ used: 216_000, size: M }, { used: 216_000, size: M }, null, /updates on next turn$/],
    [{ used: 0, size: M }, { used: 14_500, size: M }, null, /updates on next turn$/],
  ] as const)("%j → %j (override %s)", (before, after, override, expected) => {
    const text = formatCompactFeedback(before, after, override ? parseAutoCompactOverride(override) : null);
    expect(text).toMatch(expected);
    if (!expected.source.includes("→")) expect(text).not.toContain("→");
  });
});

describe("formatHelpText", () => {
  it("groups Supergravity → agy → Skills, hides /mode and lists the core shortcut keys", () => {
    const help = formatHelpText([
      { name: "compact", description: "Compact context" },
      { name: "deslop", description: "Remove AI slop" },
    ]);
    const order = ["Supergravity:", "agy:", "Skills:", "Shortcuts:"].map((label) => help.indexOf(label));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    const bullets = formatHelpText([])
      .split("\n")
      .map((line) => line.trimStart())
      .filter((line) => line.startsWith("/"));
    expect(bullets.some((line) => line.startsWith("/permissions-mode"))).toBe(true);
    expect(bullets.some((line) => /^\/mode\b/.test(line))).toBe(false);
    for (const key of ["?", "←", "→", "Shift+Tab", "Ctrl+G", "Ctrl+Enter", "Ctrl+V", "PgUp/PgDn", "Esc"]) {
      expect(help, key).toContain(key);
    }
  });
});

describe("classifyAgentCommand and buildSlashSuggestions", () => {
  const available = [
    { name: "deslop", description: "Remove AI slop" },
    { name: "compact", description: "Compact context" },
    { name: "swarm", description: "Run swarm" },
    { name: "future-unknown-cmd", description: "Unknown advertised command" },
    { name: "help", description: "Agent help (deduplicated by the local one)" },
  ];
  const names = (query: string, cmds = available) => buildSlashSuggestions(query, cmds).map((s) => s.name);

  it("classifies, groups, dedupes, fuzzy-matches, hoists exact names and hides /mode", () => {
    expect(["compact", "swarm", "deslop", "future-unknown-cmd"].map(classifyAgentCommand)).toEqual([
      "agy",
      "agy",
      "skills",
      "skills",
    ]);

    const groups = buildSlashSuggestions("", available).map((s) => s.group);
    expect(groups.indexOf("agy")).toBeGreaterThan(0);
    expect(groups.lastIndexOf("supergravity")).toBeLessThan(groups.indexOf("agy"));
    expect(groups.indexOf("skills")).toBeGreaterThan(groups.lastIndexOf("agy"));
    const all = buildSlashSuggestions("", available);
    expect(all.find((s) => s.name === "future-unknown-cmd")?.group).toBe("skills");
    expect(all.filter((s) => s.name === "help").map((s) => s.group)).toEqual(["supergravity"]);

    expect(names("cmp")[0]).toBe("compact");
    expect(names("help")[0]).toBe("help");
    expect(names("res", [])).toContain("restart");

    expect(names("mo", [])).toContain("model");
    expect(names("mo", [])).not.toContain("mode");
    expect(names("mode", [{ name: "mode", description: "agy mode" }])).not.toContain("mode");
    expect(names("perm", [])).toEqual(["permissions-mode"]);
  });
});

describe("/clear session lifecycle", () => {
  function makeSessionStoreCtx(opts?: {
    session?: SessionState | null;
    newSessionDefaults?: NewSessionDefaults | null;
    createImpl?: (cwd: string) => Promise<string>;
  }) {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const catalog = {
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
      ],
      availableThoughtLevels: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    };
    const oldSession =
      opts?.session === undefined
        ? createSessionState(sid("s-1"), absPath("/proj"), {
            ...catalog,
            modelId: "claude-opus-5-5",
            modeId: "plan",
            thoughtLevel: "high",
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
          (async (cwd: AbsolutePath) => {
            seq += 1;
            const id = sid(`s-${seq}`);
            store.upsertSession(
              createSessionState(id, cwd, {
                ...catalog,
                modelId: "gemini-4-neon",
                modeId: "default",
                thoughtLevel: "medium",
              }),
            );
            return id;
          }),
      ),
      setModel: vi.fn(async (sessionId: SessionId, modelId: string) => {
        store.applyConfig(sessionId, { modelId });
      }),
      setConfigOption: vi.fn(async (sessionId: SessionId, configId: string, value: string) => {
        if (configId === "mode") store.applyConfig(sessionId, { modeId: value });
        if (configId === "thought_level") store.applyConfig(sessionId, { thoughtLevel: value });
      }),
      closeSession: vi.fn(async () => {}),
    };

    const removedWhileAbsent: boolean[] = [];
    const onRemovePersistedSession = vi.fn((sessionId: SessionId) => {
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

  it("/clear resets current session in place, carries over config & localMeta, and closes/removes old session", async () => {
    const { ctx, store, client, onRemovePersistedSession, removedWhileAbsent } = makeSessionStoreCtx();
    store.setSessionLocalTitle(sid("s-1"), "Auth work");
    store.setSessionLocalColor(sid("s-1"), "cyan");
    store.setSessionAdditionalDirectories(sid("s-1"), [absPath("/extra")]);

    expect(dispatchSlash(ctx as SlashContext, parse("/clear"))).toBe("handled");

    await vi.waitFor(() => expect(store.getActiveSession()?.sessionId).toBe("s-2"));
    await vi.waitFor(() => expect(store.getSession(sid("s-1"))).toBeUndefined());

    expect(client.createSession).toHaveBeenCalledWith("/proj", { role: null });
    expect(client.setModel).toHaveBeenCalledWith("s-2", "claude-opus-5-5");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-2", "thought_level", "high");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-2", "mode", "plan");
    expect(client.closeSession).toHaveBeenCalledWith("s-1");
    expect(onRemovePersistedSession).toHaveBeenCalledTimes(1);
    expect(onRemovePersistedSession).toHaveBeenCalledWith("s-1");
    expect(removedWhileAbsent).toEqual([true]);

    const next = store.getSession(sid("s-2"));
    expect(next?.cwd).toBe("/proj");
    expect(next?.modelId).toBe("claude-opus-5-5");
    expect(next?.modeId).toBe("plan");
    expect(next?.thoughtLevel).toBe("high");
    expect(next?.additionalDirectories).toEqual(["/extra"]);
    expect(store.getSessionLocalMeta(sid("s-2"))).toMatchObject({
      title: "Auth work",
      color: "cyan",
      additionalDirectories: ["/extra"],
    });
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["s-2"]);
  });

  it("/clear reports every setting the replacement session refused in one banner", async () => {
    const { ctx, store, client } = makeSessionStoreCtx();
    client.setModel.mockRejectedValue(new Error("model down"));
    client.setConfigOption.mockRejectedValue(new Error("mode down"));

    expect(dispatchSlash(ctx as SlashContext, parse("/clear"))).toBe("handled");

    await vi.waitFor(() =>
      expect(ctx.setBannerError).toHaveBeenCalledWith(expect.stringMatching(/model down · .*mode down/)),
    );
    expect(store.getActiveSession()?.sessionId).toBe("s-2");
  });

  it("/clear leaves old session intact and active without closing it when createSession rejects", async () => {
    const { ctx, store, client, onRemovePersistedSession } = makeSessionStoreCtx({
      createImpl: async () => {
        throw new Error("spawn failed");
      },
    });
    store.setSessionLocalTitle(sid("s-1"), "Keep me");
    store.beginTurn(sid("s-1"), "hello");
    store.completeTurn(sid("s-1"), "end_turn");

    expect(dispatchSlash(ctx as SlashContext, parse("/clear"))).toBe("handled");

    await vi.waitFor(() => expect(ctx.setBannerError).toHaveBeenCalledWith(expect.stringContaining("spawn failed")));
    expect(client.closeSession).not.toHaveBeenCalled();
    expect(onRemovePersistedSession).not.toHaveBeenCalled();
    expect(store.getActiveSession()?.sessionId).toBe("s-1");
    expect(store.getSession(sid("s-1"))?.entries).toHaveLength(1);
    expect(store.getSessionLocalMeta(sid("s-1"))?.title).toBe("Keep me");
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

describe("formatHelpText content", () => {
  it("formatHelpText strips terminal controls from agy commands", () => {
    const help = formatHelpText([{ name: "evil", description: "do \u001b[31mred\u0007" }]);
    expect(help).toContain("do red");
    expect(help).not.toContain("\u001b");
  });

  it("formatHelpText lists every shortcut, and every catalog id is in exactly one group", () => {
    const help = formatHelpText([]);
    const grouped = SHORTCUT_GROUPS.flatMap((group) => group.ids);
    expect([...grouped].sort()).toEqual(Object.keys(SHORTCUTS).sort());
    for (const id of grouped) {
      expect(help).toContain(`${SHORTCUTS[id].keys} — ${SHORTCUTS[id].action}`);
    }
    const ids = buildHelpItems([]).map((item) => item.id);
    for (const id of grouped) expect(ids).toContain(id);
    for (const cmd of LOCAL_SLASH_COMMANDS.filter((c) => !c.aliasOf)) expect(ids).toContain(`/${cmd.name}`);
  });

  it("buildHelpItems lists shortcuts before commands", () => {
    const sections = buildHelpItems([{ name: "compact", description: "Compact context" }]).map((item) => item.section);
    expect(sections.indexOf("Editing")).toBe(0);
    expect(sections.lastIndexOf("Changes (/diff)")).toBeLessThan(sections.indexOf("Supergravity"));
    expect(sections.indexOf("Supergravity")).toBeLessThan(sections.indexOf("agy"));
  });

  it.each<[string, readonly string[], readonly string[]]>([
    ["queue", ["recallQueued", "resumeQueue", "submitOrQueue", "forceSend"], []],
    ["send now", ["forceSend"], ["recallQueued"]],
    ["ctrl+o", ["expandTranscript"], ["forceSend"]],
    ["hunk", ["diffHunk"], ["viewCalls"]],
    ["DESLOP", ["/deslop"], ["forceSend"]],
    ["agents view", ["agentsNavigate", "agentsOpen", "agentsCancel", "agentsClose", "agentsBack"], ["/diff"]],
    ["zzz", [], ["forceSend", "/help"]],
  ])("filters help for %j", (query, finds, misses) => {
    const ids = filterHelpItems(buildHelpItems([{ name: "deslop", description: "Remove AI slop" }]), query).map(
      (item) => item.id,
    );
    for (const id of finds) expect(ids).toContain(id);
    for (const id of misses) expect(ids).not.toContain(id);
    if (finds.length === 0) expect(ids).toEqual([]);
  });

  it("names agy commands as data, cleaned of controls and hidden marks", () => {
    const items = buildHelpItems([{ name: "evil", description: "do \u001b[31mred\u202e" }]);
    expect(items.find((item) => item.id === "/evil")?.text).toBe("/evil — do red\\u202e");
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

  it("rejects malformed advertised command names with whitespace, slashes, or empty tokens", () => {
    const malformed = [
      { name: "new ", description: "spoofed new" },
      { name: "clear ", description: "spoofed clear" },
      { name: "restart ", description: "spoofed restart" },
      { name: " clear", description: "leading space" },
      { name: "clear\targ", description: "tab arg" },
      { name: "etc/hosts", description: "slash path" },
      { name: "", description: "empty" },
      { name: "valid-skill", description: "Real skill" },
    ];
    expect(
      buildSlashSuggestions("", malformed)
        .filter((s) => s.group !== "supergravity")
        .map((s) => s.name),
    ).toEqual(["valid-skill"]);
    expect(buildSkillSuggestions("", malformed).map((s) => s.name)).toEqual(["valid-skill"]);
    expect(
      buildHelpItems(malformed)
        .filter((item) => item.command?.source === "advertised")
        .map((item) => item.command!.name),
    ).toEqual(["valid-skill"]);
    expect(isAdvertisedCommand("clear ", malformed)).toBe(false);
    expect(isAdvertisedCommand("etc/hosts", malformed)).toBe(false);
    expect(isAdvertisedCommand("valid-skill", malformed)).toBe(true);
  });
});

describe("slash argument and subcommand completion", () => {
  it.each<[string, number | undefined, readonly string[], boolean]>([
    ["/config ", undefined, ["get", "set"], true],
    ["/config s", undefined, ["set"], false],
    ["/config get ", undefined, Object.keys(CONFIG_KEY_ALIASES), false],
    ["/config set subag", undefined, ["subagents.maxParallel"], false],
    ["/config set theme ", undefined, ["auto", "dark", "light"], false],
    ["/config set colorblind ", undefined, ["true", "false", "on", "off"], false],
    ["/config set fileCheckpoints ", undefined, ["true", "false", "on", "off"], false],
    ["/config set orchestrator.enabled ", undefined, ["true", "false", "on", "off"], false],
    [
      "/config set orchestrator.planner.effort ",
      undefined,
      ["low", "medium", "high", "xhigh", "default", "unset", "none"],
      false,
    ],
    ["/config set orchestrator.builder.model ", undefined, ["default", "unset", "none"], false],
    ["/config set orchestrator.planner.model ne", undefined, ["none"], true],
    ["/config set orchestrator.builder.model de", undefined, ["default"], true],
    ["/config set orchestrator.maxParallel ", undefined, [], false],
    ["/config set subagents.maxParallel ", undefined, [], false],
    ["/config set orchestrator.builderIdleTtlSeconds ", undefined, [], false],
    ["/config set orchestrator.builder.model gemini-2.5", undefined, [], false],
    ["/quota ", undefined, ["refresh", "on", "off"], true],
    ["/quota r", undefined, ["refresh"], false],
    ["/focus ", undefined, ["detailed", "balanced", "minimal"], true],
    ["/focus m", undefined, ["minimal"], false],
    ["/color ", undefined, ["default", "coral", "teal", "lavender"], true],
    ["/color te", undefined, ["teal"], false],
    ["/remote-control ", undefined, ["start", "status", "stop"], true],
    ["/remote-control st", undefined, ["start", "status", "stop"], false],
    ["/remote-control status", 17, ["start", "status", "stop"], true],
    ["/quota off", 8, ["on", "off"], true],
    ["/config set theme dark", 19, ["dark"], true],
    ["/config set theme d", undefined, ["dark"], false],
    ["/config g theme", 9, ["get"], false],
    ["/config set th dark", 14, ["theme"], false],
  ])("completes %j (cursor %s)", (value, cursor, expectedValues, allowSubmitAsTyped) => {
    const active = getActiveSlashArg(value, cursor ?? value.length);
    if (expectedValues.length === 0) {
      expect(active?.candidates ?? []).toEqual([]);
      return;
    }
    expect(active).not.toBeNull();
    const values = active!.candidates.map((c) => c.value);
    for (const v of expectedValues) expect(values).toContain(v);
    expect(active!.allowSubmitAsTyped).toBe(allowSubmitAsTyped);
  });

  it("shares CONFIG_KEY_ALIASES and value completions via config-keys", () => {
    expect(resolveConfigKey("subagents.maxParallel")).toBe("orchestrator.maxParallel");
    expect(getConfigValueCompletions("theme").map((c) => c.value)).toEqual(["auto", "dark", "light"]);
    expect(getConfigValueCompletions("orchestrator.planner.model").map((c) => c.value)).toEqual([
      "default",
      "unset",
      "none",
    ]);
    expect(getConfigValueCompletions("theme").map((c) => c.value)).not.toContain("unset");
    expect(getConfigValueCompletions("orchestrator.maxParallel")).toEqual([]);
  });

  it("respects slashFilter so session-only commands do not complete args in sessionless contexts", () => {
    const sessionlessOnly = (name: string) => isSessionlessSlashCommand(name);
    expect(getActiveSlashArg("/config ", 8, sessionlessOnly)).not.toBeNull();
    expect(getActiveSlashArg("/quota ", 7, sessionlessOnly)).not.toBeNull();
    expect(getActiveSlashArg("/remote-control ", 16, sessionlessOnly)).not.toBeNull();
    expect(getActiveSlashArg("/focus ", 7, sessionlessOnly)).toBeNull();
    expect(getActiveSlashArg("/color ", 7, sessionlessOnly)).toBeNull();
    expect(getActiveSlashArg("/add-dir ", 9, sessionlessOnly)).toBeNull();
  });

  it("preserves surrounding text when completing mid-line tokens and decides Tab vs Enter submission", () => {
    const value = "/config s theme dark";
    const active = getActiveSlashArg(value, 9)!;
    expect(active.candidates[0]?.value).toBe("set");

    const tabResult = applySlashArgCompletion(value, active, active.candidates[0]!, "tab");
    expect(tabResult).toEqual({ value: "/config set theme dark", cursor: 11, shouldSubmit: false });

    const enterResult = applySlashArgCompletion(value, active, active.candidates[0]!, "enter");
    expect(enterResult).toEqual({ value: "/config set theme dark", cursor: 11, shouldSubmit: true });

    const partial = "/config set th";
    const partialActive = getActiveSlashArg(partial, partial.length)!;
    expect(applySlashArgCompletion(partial, partialActive, partialActive.candidates[0]!, "enter")).toEqual({
      value: "/config set theme ",
      cursor: 18,
      shouldSubmit: false,
    });
  });

  it("filters advertised skills for leading $ queries and ignores ordinary dollar text", () => {
    const cmds = [
      { name: "compact", description: "Compact context" },
      { name: "plan", description: "Plan mode" },
      { name: "deslop", description: "Clean up code" },
      { name: "review-pr", description: "Review PR", input: { hint: "number" } },
    ];
    expect(buildSkillSuggestions("", cmds).map((s) => s.name)).toEqual(["deslop", "review-pr"]);
    expect(buildSkillSuggestions("dsl", cmds).map((s) => s.name)).toEqual(["deslop"]);
    expect(buildSkillSuggestions("comp", cmds)).toEqual([]);
    expect(buildSkillSuggestions("zzz", cmds)).toEqual([]);

    expect(parseLeadingSkillQuery("$")).toBe("");
    expect(parseLeadingSkillQuery("$deslop")).toBe("deslop");
    expect(parseLeadingSkillQuery("$review-pr")).toBe("review-pr");
    expect(parseLeadingSkillQuery("$100")).toBeNull();
    expect(parseLeadingSkillQuery("$HOME/bin")).toBeNull();
    expect(parseLeadingSkillQuery("cost $5")).toBeNull();
    expect(parseLeadingSkillQuery("$$")).toBeNull();
    expect(parseLeadingSkillQuery("$deslop extra")).toBeNull();
  });
});
