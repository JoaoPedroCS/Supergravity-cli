import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCliStartupError, main, parseCliFlags } from "../src/cli.js";
import { saveLocalConfig } from "../src/store/local-config.js";
import { loadLocalStats, type LocalStatsStore } from "../src/store/local-stats.js";
import type { SessionStore } from "../src/store/session-store.js";
import type { AppProps } from "../src/ui/App.js";

const pkg = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

function makeStdout() {
  const chunks: string[] = [];
  return {
    chunks,
    stream: {
      write: (c: string) => {
        chunks.push(String(c));
        return true;
      },
      columns: 80,
      rows: 24,
      prependListener: () => ({}) as never,
      off: () => ({}) as never,
    } as never,
  };
}

describe("cli flags", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-"));
    process.exitCode = undefined;
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it("parses help and version flags", () => {
    expect(parseCliFlags(["--help"]).help).toBe(true);
    expect(parseCliFlags(["-h"]).help).toBe(true);
    expect(parseCliFlags(["--version"]).version).toBe(true);
    expect(parseCliFlags(["-v"]).version).toBe(true);
    expect(parseCliFlags([]).help).toBe(false);
    expect(parseCliFlags([]).version).toBe(false);
  });

  it("prints help without checking agy", async () => {
    const out = makeStdout();
    const check = vi.fn();
    await main(["--help"], {}, { stdout: out.stream, checkAgyAvailability: check });
    const text = out.chunks.join("");
    for (const s of ["sgy", "--isolated", "--debug", "--no-mouse", "--help", "--version"]) {
      expect(text).toContain(s);
    }
    expect(check).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("prints version without checking agy", async () => {
    const out = makeStdout();
    const check = vi.fn();
    await main(["-v"], {}, { stdout: out.stream, checkAgyAvailability: check });
    expect(out.chunks.join("")).toContain(`sgy ${pkg.version}`);
    expect(check).not.toHaveBeenCalled();
  });

  it("logs the migration conflict warning and leaves both dirs intact", async () => {
    fs.mkdirSync(path.join(tmpDir, "anti-friction"));
    fs.mkdirSync(path.join(tmpDir, "supergravity"));
    const errors: string[] = [];
    const client = {
      start: async () => {
        throw new Error("stop here");
      },
      stop: async () => {},
    };
    await main(
      [],
      { XDG_STATE_HOME: tmpDir, SUPERGRAVITY_DEBUG: "1" },
      {
        checkAgyAvailability: async () => ({ ok: true }) as never,
        resolveWorkspaceRoot: async () => "/tmp",
        createClient: () => client as never,
        stderr: (m) => errors.push(m),
        stdout: makeStdout().stream,
      },
    );
    const logPath = errors.join("\n").match(/Supergravity debug log: (.+)/)?.[1];
    expect(logPath).toBeTruthy();
    expect(fs.readFileSync(logPath!, "utf8")).toContain("state_migration_warning");
    expect(fs.existsSync(path.join(tmpDir, "anti-friction"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "supergravity"))).toBe(true);
  });

  it("starts the quota probe before client.start resolves and checks agy and workspace in parallel", async () => {
    const events: string[] = [];
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((r) => (releaseCheck = r));
    let releaseClient!: () => void;
    const clientGate = new Promise<void>((r) => (releaseClient = r));
    const client = {
      start: async () => {
        events.push("client.start");
        await clientGate;
        events.push("client.started");
        throw new Error("stop here");
      },
      stop: async () => {},
    };
    const quota = {
      start: () => events.push("quota.start"),
      dispose: () => {},
      getState: () => ({}),
      subscribe: () => () => {},
    };
    const done = main(
      [],
      { XDG_STATE_HOME: tmpDir },
      {
        checkAgyAvailability: async () => {
          events.push("check");
          await checkGate;
          return { ok: true } as never;
        },
        resolveWorkspaceRoot: async () => {
          events.push("resolve");
          return "/tmp";
        },
        createClient: () => client as never,
        quotaManager: quota as never,
        stderr: () => {},
        stdout: makeStdout().stream,
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    // Both started before the (still pending) availability check finished.
    expect(events).toEqual(["check", "resolve"]);
    releaseCheck();
    await new Promise((r) => setTimeout(r, 20));
    // quota.start ran while client.start is still pending.
    expect(events).toEqual(["check", "resolve", "quota.start", "client.start"]);
    releaseClient();
    await done;
  });

  it("applies saved defaultEffort on startup when supported by initial session, and passes localConfigStore to App", async () => {
    saveLocalConfig(
      { quotaEnabled: true, stickyHeader: true, defaultEffort: "high" },
      path.join(tmpDir, "supergravity", "config.json"),
    );

    const setConfigOption = vi.fn(async () => {});
    let capturedProps: AppProps | null = null;
    const renderSpy = vi.fn((node: React.ReactElement) => {
      capturedProps = node.props as AppProps;
      return {
        unmount: vi.fn(),
        waitUntilExit: async () => {},
        rerender: vi.fn(),
        cleanup: vi.fn(),
        clear: vi.fn(),
        waitUntilRenderFlush: async () => {},
      };
    });

    await main(
      [],
      { XDG_STATE_HOME: tmpDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: ({ store }: { store: SessionStore }) =>
          ({
            start: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
            createSession: vi.fn(async (cwd: string) => {
              store.upsertSession({
                sessionId: "s-init",
                cwd,
                status: "idle",
                modelId: "gemini-4-neon",
                availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                modeId: "default",
                availableModes: [{ id: "default", name: "Default" }],
                thoughtLevel: "medium",
                availableThoughtLevels: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "XHigh" },
                ],
                availableCommands: [],
                entries: [],
                activeTurn: null,
                pendingPermission: null,
                turnUsage: null,
                contextUsage: null,
              });
              return "s-init";
            }),
            listSessions: vi.fn(async () => []),
            loadSession: vi.fn(async () => {}),
            sendPrompt: vi.fn(async () => {}),
            cancelTurn: vi.fn(async () => {}),
            closeSession: vi.fn(async () => {}),
            setModel: vi.fn(async () => {}),
            setConfigOption,
            resolvePermission: vi.fn(),
          }) as never,
        quotaManager: {
          start: vi.fn(),
          dispose: vi.fn(),
          getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as never,
        stderr: vi.fn(),
        stdout: makeStdout().stream,
        render: renderSpy as never,
      },
    );

    expect(setConfigOption).toHaveBeenCalledTimes(1);
    expect(setConfigOption).toHaveBeenCalledWith("s-init", "thought_level", "high");
    expect(capturedProps).not.toBeNull();
    expect(capturedProps!.localConfigStore?.get().defaultEffort).toBe("high");
    expect(capturedProps!.appVersion).toBe(pkg.version);
    expect(capturedProps!.agyVersion).toBe("1.5.25");
    expect(process.exitCode).toBeUndefined();
  });

  it("skips saved defaultEffort on startup cleanly when unsupported by initial session", async () => {
    saveLocalConfig(
      { quotaEnabled: true, stickyHeader: true, defaultEffort: "xhigh" },
      path.join(tmpDir, "supergravity", "config.json"),
    );

    const setConfigOption = vi.fn(async () => {});
    const renderSpy = vi.fn(() => ({
      unmount: vi.fn(),
      waitUntilExit: async () => {},
      rerender: vi.fn(),
      cleanup: vi.fn(),
      clear: vi.fn(),
      waitUntilRenderFlush: async () => {},
    }));

    await main(
      [],
      { XDG_STATE_HOME: tmpDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: ({ store }: { store: SessionStore }) =>
          ({
            start: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
            createSession: vi.fn(async (cwd: string) => {
              store.upsertSession({
                sessionId: "s-opus",
                cwd,
                status: "idle",
                modelId: "claude-opus-5-5",
                availableModels: [{ modelId: "claude-opus-5-5", name: "Claude Opus 5.5" }],
                modeId: "default",
                availableModes: [{ id: "default", name: "Default" }],
                thoughtLevel: "medium",
                availableThoughtLevels: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
                availableCommands: [],
                entries: [],
                activeTurn: null,
                pendingPermission: null,
                turnUsage: null,
                contextUsage: null,
              });
              return "s-opus";
            }),
            listSessions: vi.fn(async () => []),
            loadSession: vi.fn(async () => {}),
            sendPrompt: vi.fn(async () => {}),
            cancelTurn: vi.fn(async () => {}),
            closeSession: vi.fn(async () => {}),
            setModel: vi.fn(async () => {}),
            setConfigOption,
            resolvePermission: vi.fn(),
          }) as never,
        quotaManager: {
          start: vi.fn(),
          dispose: vi.fn(),
          getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as never,
        stderr: vi.fn(),
        stdout: makeStdout().stream,
        render: renderSpy as never,
      },
    );

    expect(setConfigOption).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it("skips redundant setConfigOption when defaultEffort already matches initial session and survives setConfigOption failure", async () => {
    saveLocalConfig(
      { quotaEnabled: true, stickyHeader: true, defaultEffort: "high" },
      path.join(tmpDir, "supergravity", "config.json"),
    );

    const setConfigOption = vi.fn(async () => {
      throw new Error("RPC failed");
    });
    const renderSpy = vi.fn(() => ({
      unmount: vi.fn(),
      waitUntilExit: async () => {},
      rerender: vi.fn(),
      cleanup: vi.fn(),
      clear: vi.fn(),
      waitUntilRenderFlush: async () => {},
    }));

    const runWithInitialThought = async (thoughtLevel: string) =>
      main(
        [],
        { XDG_STATE_HOME: tmpDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => "/workspace/app",
          createClient: ({ store }: { store: SessionStore }) =>
            ({
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
              createSession: vi.fn(async (cwd: string) => {
                store.upsertSession({
                  sessionId: "s-init",
                  cwd,
                  status: "idle",
                  modelId: "gemini-4-neon",
                  availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                  modeId: "default",
                  availableModes: [{ id: "default", name: "Default" }],
                  thoughtLevel,
                  availableThoughtLevels: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
                  availableCommands: [],
                  entries: [],
                  activeTurn: null,
                  pendingPermission: null,
                  turnUsage: null,
                  contextUsage: null,
                });
                return "s-init";
              }),
              listSessions: vi.fn(async () => []),
              loadSession: vi.fn(async () => {}),
              sendPrompt: vi.fn(async () => {}),
              cancelTurn: vi.fn(async () => {}),
              closeSession: vi.fn(async () => {}),
              setModel: vi.fn(async () => {}),
              setConfigOption,
              resolvePermission: vi.fn(),
            }) as never,
          quotaManager: {
            start: vi.fn(),
            dispose: vi.fn(),
            getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
            subscribe: () => () => {},
          } as never,
          stderr: vi.fn(),
          stdout: makeStdout().stream,
          render: renderSpy as never,
        },
      );

    // Already matching -> skips redundant call
    await runWithInitialThought("high");
    expect(setConfigOption).not.toHaveBeenCalled();
    expect(renderSpy).toHaveBeenCalledTimes(1);

    // Mismatching & setConfigOption rejects -> startup still succeeds cleanly
    await runWithInitialThought("medium");
    expect(setConfigOption).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it("forwards saved autoCompactOverride from localConfigStore to createClient and omits when unset", async () => {
    saveLocalConfig(
      { quotaEnabled: true, stickyHeader: true, autoCompactOverride: "600K" },
      path.join(tmpDir, "supergravity", "config.json"),
    );

    const capturedOptions: Array<Record<string, unknown>> = [];
    const capturedApps: AppProps[] = [];
    const renderSpy = vi.fn((node: { props: unknown }) => {
      capturedApps.push(node.props as AppProps);
      return {
        unmount: vi.fn(),
        waitUntilExit: async () => {},
        rerender: vi.fn(),
        cleanup: vi.fn(),
        clear: vi.fn(),
        waitUntilRenderFlush: async () => {},
      };
    });

    const runOnce = async (stateDir: string) =>
      main(
        [],
        { XDG_STATE_HOME: stateDir },
        {
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
          resolveWorkspaceRoot: async () => "/workspace/app",
          createClient: (options) => {
            capturedOptions.push(options as unknown as Record<string, unknown>);
            return {
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
              createSession: vi.fn(async () => "s-init"),
              listSessions: vi.fn(async () => []),
              loadSession: vi.fn(async () => {}),
              sendPrompt: vi.fn(async () => {}),
              cancelTurn: vi.fn(async () => {}),
              closeSession: vi.fn(async () => {}),
              setModel: vi.fn(async () => {}),
              setConfigOption: vi.fn(async () => {}),
              resolvePermission: vi.fn(),
            } as never;
          },
          quotaManager: {
            start: vi.fn(),
            dispose: vi.fn(),
            getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
            subscribe: () => () => {},
          } as never,
          stderr: vi.fn(),
          stdout: makeStdout().stream,
          render: renderSpy as never,
        },
      );

    await runOnce(tmpDir);
    const parsed = { kind: "tokens", tokens: 600_000, normalized: "600K" };
    expect(capturedOptions[0]?.autoCompactOverride).toEqual(parsed);
    expect(capturedApps[0]?.launchAutoCompact).toEqual(parsed);

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-empty-"));
    try {
      await runOnce(emptyDir);
      expect(capturedOptions[1]).not.toHaveProperty("autoCompactOverride");
      expect(capturedApps[1]?.launchAutoCompact).toBeNull();
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("wires LocalStatsStore into SessionStore.onTurnCompleted and <App /> and survives stats write errors", async () => {
    let capturedStore: SessionStore | null = null;
    let capturedProps: (AppProps & { statsStore?: LocalStatsStore }) | null = null;
    const renderSpy = vi.fn((node: React.ReactElement) => {
      capturedProps = node.props as AppProps & { statsStore?: LocalStatsStore };
      return {
        unmount: vi.fn(),
        waitUntilExit: async () => {},
        rerender: vi.fn(),
        cleanup: vi.fn(),
        clear: vi.fn(),
        waitUntilRenderFlush: async () => {},
      };
    });

    await main(
      [],
      { XDG_STATE_HOME: tmpDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: ({ store }: { store: SessionStore }) => {
          capturedStore = store;
          return {
            start: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
            createSession: vi.fn(async (cwd: string) => {
              store.upsertSession({
                sessionId: "s-stats",
                cwd,
                status: "idle",
                modelId: "gemini-4-neon",
                availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                modeId: "default",
                availableModes: [{ id: "default", name: "Default" }],
                thoughtLevel: "high",
                availableThoughtLevels: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
                availableCommands: [],
                entries: [],
                activeTurn: null,
                pendingPermission: null,
                turnUsage: null,
                contextUsage: null,
              });
              return "s-stats";
            }),
            listSessions: vi.fn(async () => []),
            loadSession: vi.fn(async () => {}),
            sendPrompt: vi.fn(async () => {}),
            cancelTurn: vi.fn(async () => {}),
            closeSession: vi.fn(async () => {}),
            setModel: vi.fn(async () => {}),
            setConfigOption: vi.fn(async () => {}),
            resolvePermission: vi.fn(),
          } as never;
        },
        quotaManager: {
          start: vi.fn(),
          dispose: vi.fn(),
          getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as never,
        stderr: vi.fn(),
        stdout: makeStdout().stream,
        render: renderSpy as never,
      },
    );

    expect(capturedStore).not.toBeNull();
    expect(capturedProps?.statsStore).toBeDefined();

    capturedStore!.beginTurn("s-stats", "hello");
    capturedStore!.completeTurn("s-stats", "end_turn", {
      inputTokens: 100,
      outputTokens: 200,
      thoughtTokens: 50,
    });

    const statsPath = path.join(tmpDir, "supergravity", "stats.jsonl");
    const onDisk = loadLocalStats(statsPath);
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]).toMatchObject({
      sessionId: "s-stats",
      modelId: "gemini-4-neon",
      effort: "high",
      totalTokens: 350,
    });
    expect(capturedProps!.statsStore!.getTurns()).toHaveLength(1);

    // Injecting a throwing statsStore must never crash completeTurn
    let throwingSessionStore: SessionStore | null = null;
    const throwingStatsStore: LocalStatsStore = {
      getTurns: () => [],
      recordTurn: () => {
        throw new Error("read-only fs");
      },
      subscribe: () => () => {},
    };
    await main(
      [],
      { XDG_STATE_HOME: tmpDir },
      {
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: ({ store }: { store: SessionStore }) => {
          throwingSessionStore = store;
          return {
            start: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
            createSession: vi.fn(async (cwd: string) => {
              store.upsertSession({
                sessionId: "s-fail",
                cwd,
                status: "idle",
                modelId: "gemini-4-neon",
                availableModels: [],
                modeId: "default",
                availableModes: [],
                thoughtLevel: "medium",
                availableThoughtLevels: [],
                availableCommands: [],
                entries: [],
                activeTurn: null,
                pendingPermission: null,
                turnUsage: null,
                contextUsage: null,
              });
              return "s-fail";
            }),
            listSessions: vi.fn(async () => []),
            loadSession: vi.fn(async () => {}),
            sendPrompt: vi.fn(async () => {}),
            cancelTurn: vi.fn(async () => {}),
            closeSession: vi.fn(async () => {}),
            setModel: vi.fn(async () => {}),
            setConfigOption: vi.fn(async () => {}),
            resolvePermission: vi.fn(),
          } as never;
        },
        quotaManager: {
          start: vi.fn(),
          dispose: vi.fn(),
          getState: () => ({ enabled: true, loading: false, snapshot: null, error: null }),
          subscribe: () => () => {},
        } as never,
        statsStore: throwingStatsStore,
        stderr: vi.fn(),
        stdout: makeStdout().stream,
        render: renderSpy as never,
      },
    );
    throwingSessionStore!.beginTurn("s-fail", "hello");
    expect(() =>
      throwingSessionStore!.completeTurn("s-fail", "end_turn", {
        inputTokens: 10,
        outputTokens: 20,
      }),
    ).not.toThrow();
    expect(throwingSessionStore!.getSession("s-fail")?.status).toBe("done");
  });
});

describe("formatCliStartupError", () => {
  it("adds login instructions for -32000 and auth text, and passes other errors through", () => {
    expect(formatCliStartupError({ code: -32000, message: "nope" })).toBe(
      "Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again. (nope)",
    );
    expect(formatCliStartupError(new Error("Not logged in"))).toContain("agy acp --login");
    expect(formatCliStartupError(new Error("Run agy acp --login first"))).toBe(
      "Run agy acp --login first",
    );
    expect(formatCliStartupError(new Error("disk full"))).toBe("disk full");
  });
});
