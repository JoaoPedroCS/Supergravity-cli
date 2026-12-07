import { assistantEntry } from "../helpers/entries.js";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { INIT_PROMPT } from "../../src/ui/InitConfirm.js";
import { STATUS_HINTS } from "../../src/ui/StatusLine.js";
import { Welcome } from "../../src/ui/Welcome.js";
import { INK_RENDER_OPTIONS, main, parseCliFlags } from "../../src/cli.js";
import {
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
} from "../../src/ui/terminal.js";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { render as inkRender, Text } from "ink";
import {
  createLocalConfigStore,
  type LocalConfigStore,
} from "../../src/store/local-config.js";
import { createLocalStatsStore } from "../../src/store/local-stats.js";
import { saveSessionMeta } from "../../src/store/local-session-meta.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { QuotaManager } from "../../src/acp/quota.js";
import type { SessionState } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "Main session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    availableCommands: [{ name: "compact", description: "Compact context" }],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

function makeMockClient(overrides: Partial<AcpClientLike> = {}): AcpClientLike {
  return {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    reloadSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => "s-fork"),
    addDirectory: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
    ...overrides,
  };
}

function stubQuotaManager(): QuotaManager {
  let state = { enabled: false, loading: false, snapshot: null, error: null };
  const listeners = new Set<() => void>();
  return {
    start: vi.fn(),
    dispose: vi.fn(),
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: vi.fn(async () => state),
    setEnabled: vi.fn((enabled: boolean) => {
      state = { ...state, enabled };
      for (const listener of [...listeners]) {
        listener();
      }
    }),
    notifyTurnCompleted: vi.fn(),
  } as unknown as QuotaManager;
}

function seedPendingAskQuestion(store: SessionStore, sessionId = "s-1"): void {
  store.upsertSession(makeSession({ sessionId }));
  store.setActiveSession(sessionId);
  store.beginTurn(sessionId, "Pick a color");
  store.applySessionUpdate(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc-ask-1",
    name: "ask_question",
    title: "ask_question",
    status: "pending",
    args: {
      questions: [
        {
          question: "Which color?",
          options: ["Red", "Blue"],
          is_multi_select: false,
        },
      ],
    },
  });
  store.applySessionUpdate(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: "Which color?\n- [1] Red\n- [2] Blue",
    },
  });
  store.completeTurn(sessionId, "end_turn");
}

describe("parseCliFlags", () => {
  it("parses --isolated, --debug, and --no-mouse flags", () => {
    expect(parseCliFlags(["--isolated", "--debug", "--no-mouse"])).toEqual({
      isolated: true,
      debug: true,
      noMouse: true,
      help: false,
      version: false,
    });
    expect(parseCliFlags([])).toEqual({
      isolated: false,
      debug: false,
      noMouse: false,
      help: false,
      version: false,
    });
  });
});

describe("main() quota cleanup ordering", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("disposes the quota manager before awaiting client.stop()", async () => {
    const order: string[] = [];
    const quotaManager = stubQuotaManager();
    (quotaManager.dispose as ReturnType<typeof vi.fn>).mockImplementation(() => {
      order.push("dispose");
    });
    const mockClient = {
      ...makeMockClient({
        createSession: vi.fn(async () => {
          throw new Error("boom");
        }),
      }),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {
        order.push("stop");
      }),
    };
    await main([], {}, {
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
      resolveWorkspaceRoot: async () => "/workspace/app",
      createClient: () => mockClient,
      quotaManager,
      stderr: vi.fn(),
    });
    expect(order).toEqual(["dispose", "stop"]);
  });
});

describe("main() startup fail-fast", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("exits with code 1 and v1.5.0+ error when agy acp is unavailable", async () => {
    const stderr = vi.fn();
    const createClient = vi.fn();

    await main([], {}, {
      quotaManager: stubQuotaManager(),
      checkAgyAvailability: async () => ({
        ok: false,
        error:
          "Antigravity CLI ('agy') could not be executed (ENOENT). Install Antigravity CLI v1.5.0+ and ensure 'agy' is on your PATH.",
      }),
      createClient,
      stderr,
    });

    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain("v1.5.0+");
    expect(createClient).not.toHaveBeenCalled();
  });

  it("exits with code 1 and agy acp --login instructions when session/new fails with -32000", async () => {
    const stderr = vi.fn();
    const stop = vi.fn(async () => {});
    const mockClient = {
      ...makeMockClient({
        createSession: vi.fn(async () => {
          throw Object.assign(new Error("Authentication required"), {
            code: -32000,
          });
        }),
      }),
      start: vi.fn(async () => {}),
      stop,
    };

    await main([], {}, {
      quotaManager: stubQuotaManager(),
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
      resolveWorkspaceRoot: async () => "/workspace/app",
      createClient: () => mockClient,
      stderr,
    });

    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain("agy acp --login");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("exits with code 1 and agy acp --login instructions when session/new fails with an auth message", async () => {
    const stderr = vi.fn();
    const stop = vi.fn(async () => {});
    const mockClient = {
      ...makeMockClient({
        createSession: vi.fn(async () => {
          throw new Error("Unauthenticated: please sign in");
        }),
      }),
      start: vi.fn(async () => {}),
      stop,
    };

    await main([], {}, {
      quotaManager: stubQuotaManager(),
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
      resolveWorkspaceRoot: async () => "/workspace/app",
      createClient: () => mockClient,
      stderr,
    });

    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toContain("agy acp --login");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("preserves already-formatted agy acp --login errors from client.start() without double-wrapping", async () => {
    const stderr = vi.fn();
    const stop = vi.fn(async () => {});
    const alreadyFormatted =
      "Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again. (Unauthorized)";
    const mockClient = {
      ...makeMockClient(),
      start: vi.fn(async () => {
        throw new Error(alreadyFormatted);
      }),
      stop,
    };

    await main([], {}, {
      quotaManager: stubQuotaManager(),
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
      resolveWorkspaceRoot: async () => "/workspace/app",
      createClient: () => mockClient,
      stderr,
    });

    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(alreadyFormatted);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("full-screen terminal handling", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("renders in the alternate screen and restores the terminal when the app exits", async () => {
    const unmount = vi.fn();
    const renderSpy = vi.fn(() => ({
      unmount,
      waitUntilExit: async () => {},
      rerender: vi.fn(),
      cleanup: vi.fn(),
      clear: vi.fn(),
      waitUntilRenderFlush: async () => {},
    }));
    const mockClient = {
      ...makeMockClient(),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };

    await main([], {}, {
      quotaManager: stubQuotaManager(),
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
      resolveWorkspaceRoot: async () => "/workspace/app",
      createClient: () => mockClient,
      stderr: vi.fn(),
      render: renderSpy as never,
    });

    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect((renderSpy.mock.calls[0] as unknown[])[1]).toMatchObject({ alternateScreen: true });
    expect(unmount).toHaveBeenCalled();
    expect(mockClient.stop).toHaveBeenCalledTimes(1);
  });

  it("loads persisted sessions.json from XDG_STATE_HOME into SessionStore at startup (#33)", async () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "af-cli-meta-"));
    try {
      const metaPath = path.join(tmpState, "supergravity", "sessions.json");
      saveSessionMeta({ "s-persisted": { title: "Persisted CLI Title" } }, metaPath);

      let capturedStore: SessionStore | null = null;
      const renderSpy = vi.fn((node: React.ReactElement) => {
        capturedStore = (node.props as { store: SessionStore }).store;
        return {
          unmount: vi.fn(),
          waitUntilExit: async () => {},
          rerender: vi.fn(),
          cleanup: vi.fn(),
          clear: vi.fn(),
          waitUntilRenderFlush: async () => {},
        };
      });
      const mockClient = {
        ...makeMockClient({
          createSession: vi.fn(async () => "s-persisted"),
        }),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };

      await main([], { XDG_STATE_HOME: tmpState }, {
      quotaManager: stubQuotaManager(),
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: () => mockClient,
        stderr: vi.fn(),
        render: renderSpy as never,
      });

      expect(capturedStore).not.toBeNull();
      expect(capturedStore!.getSessionLocalMeta("s-persisted")).toEqual({
        title: "Persisted CLI Title",
      });
    } finally {
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it("enters the alternate screen with a hidden cursor and leaves it with the cursor shown", async () => {
    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 80,
      rows: 24,
    });
    let written = "";
    stdout.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });

    const instance = inkRender(React.createElement(Text, null, "hi"), {
      ...INK_RENDER_OPTIONS,
      stdout: stdout as unknown as NodeJS.WriteStream,
      interactive: true,
      patchConsole: false,
    });
    expect(written).toContain("\u001b[?1049h");
    expect(written).toContain("\u001b[?25l");

    instance.unmount();
    await instance.waitUntilExit();
    expect(written).toContain("\u001b[?1049l");
    expect(written.lastIndexOf("\u001b[?25h")).toBeGreaterThan(written.lastIndexOf("\u001b[?1049l"));
  });
});

describe("exit codes", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("Ctrl+C in <App /> exits Ink with 130, and main() turns it into the process exit code", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
    stdout.resume();
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    const instance = inkRender(
      React.createElement(App, { store, client: makeMockClient(), workspaceRoot: "/workspace/app" }),
      {
        ...INK_RENDER_OPTIONS,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    stdin.write("\u0003");
    await new Promise((resolve) => setTimeout(resolve, 20));
    stdin.write("\u0003");
    await expect(instance.waitUntilExit()).resolves.toBe(130);

    const mockClient = { ...makeMockClient(), start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    await main([], {}, {
      quotaManager: stubQuotaManager(),
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
      resolveWorkspaceRoot: async () => "/workspace/app",
      createClient: () => mockClient,
      stderr: vi.fn(),
      render: (() => ({
        unmount: vi.fn(),
        waitUntilExit: async () => 130,
        rerender: vi.fn(),
        cleanup: vi.fn(),
        clear: vi.fn(),
        waitUntilRenderFlush: async () => {},
      })) as never,
    });
    expect(process.exitCode).toBe(130);
    expect(mockClient.stop).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+C twice still exits Ink with 130 while on the full-screen Home Screen", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
    let stdoutText = "";
    stdout.on("data", (chunk: Buffer) => {
      stdoutText += chunk.toString();
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        React.createElement(App, { store, client: makeMockClient(), workspaceRoot: "/workspace/app" }),
        {
          ...INK_RENDER_OPTIONS,
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          patchConsole: false,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // Open Home Screen with Left Arrow on empty prompt
    await act(async () => {
      stdin.write("\u001b[D");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      stdin.write("\u0003");
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(stdoutText).toContain("+ New Session");
    expect(stdoutText).toContain("Press Ctrl+C again to exit");
    await act(async () => {
      stdin.write("\u0003");
    });
    await expect(instance.waitUntilExit()).resolves.toBe(130);
  });
});

describe("<App /> integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("hides numbered choices during ask_question, submits plain text, and marks tool call answered", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    seedPendingAskQuestion(store);
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    const initialFrame = instance.lastFrame() ?? "";
    expect(initialFrame).toContain("Which color?");
    expect(initialFrame).not.toContain("[1] Red");
    expect(initialFrame).not.toContain("[2] Blue");

    // Move down to "Blue" and submit
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).toHaveBeenCalledTimes(1);
    expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "Blue");

    const updated = store.getSession("s-1");
    const askCall = updated?.entries
      .flatMap((e) => e.toolCalls)
      .find((tc) => tc.toolCallId === "tc-ask-1");
    expect(askCall?.status).toBe("answered");
  });

  it("restores hidden numbered choices and returns to idle when pressing Esc in ask_question picker", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    seedPendingAskQuestion(store);
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    expect(instance.lastFrame() ?? "").not.toContain("[1] Red");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(store.getSession("s-1")?.status).toBe("idle");
    const restoredFrame = instance.lastFrame() ?? "";
    expect(restoredFrame).toContain("[1] Red");
    expect(restoredFrame).toContain("[2] Blue");
    expect(client.sendPrompt).not.toHaveBeenCalled();
  });

  it("cancels permission request and turn on Esc during waiting_approval", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    store.setPendingPermission("s-1", {
      sessionId: "s-1",
      toolCallId: "tc-perm-1",
      title: "Run shell command",
      name: "bash",
      rawInput: { command: "ls" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
      ],
    });
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("Allow once");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(client.resolvePermission).toHaveBeenCalledWith("s-1", {
      outcome: "cancelled",
    });
    expect(client.cancelTurn).toHaveBeenCalledWith("s-1");
  });

  it("resolves permission with selected optionId on Enter during waiting_approval", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    store.setPendingPermission("s-1", {
      sessionId: "s-1",
      toolCallId: "tc-perm-2",
      title: "Edit file",
      name: "edit_file",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
      ],
    });
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.resolvePermission).toHaveBeenCalledWith("s-1", {
      outcome: "selected",
      optionId: "allow-once",
    });
  });

  it("a failed model change shows an error without erroring the session or orphaning a pending permission", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({
      setModel: vi.fn(async () => {
        throw new Error("model unavailable");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    // A permission request arrives while the picker is open.
    await act(async () => {
      store.setPendingPermission("s-1", {
        sessionId: "s-1",
        toolCallId: "tc-perm-3",
        title: "Edit file",
        name: "edit_file",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      });
    });

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    expect(client.setModel).toHaveBeenCalledWith("s-1", "gemini-2.5-flash");
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Failed to change model: model unavailable");
    expect(store.getSession("s-1")?.status).toBe("waiting_approval");
    expect(store.getSession("s-1")?.pendingPermission?.toolCallId).toBe("tc-perm-3");
    expect(frame).toContain("Allow once");
    expect(client.resolvePermission).not.toHaveBeenCalled();

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(client.resolvePermission).toHaveBeenCalledWith("s-1", {
      outcome: "selected",
      optionId: "allow-once",
    });
  });

  it("shows prompt send failures and session listing failures instead of swallowing them", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({
      sendPrompt: vi.fn(async () => {
        throw new Error("ACP client is not connected.");
      }),
      listSessions: vi.fn(async () => {
        throw new Error("session/list timed out");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await act(async () => {
      instance.stdin.write("hello");
    });
    await act(async () => {
      instance.stdin.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(instance.lastFrame() ?? "").toContain(
      "Failed to send prompt: ACP client is not connected.",
    );

    // The failed draft is restored; clear it, then open the resume picker.
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    await act(async () => {
      instance.stdin.write("/resume");
    });
    await act(async () => {
      instance.stdin.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(instance.lastFrame() ?? "").toContain(
      "Failed to list sessions: session/list timed out",
    );
  });

  it("opens the Agents view on left arrow without calling listSessions", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.listSessions).not.toHaveBeenCalled();
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("+ New Session");
    expect(frame).not.toContain("Resume Past Session");
    // Full-screen Home Screen replaces Header, PromptInput, and StatusLine
    expect(frame).not.toContain("Type a message to start");
    expect(frame).not.toContain("Model: Gemini 2.5 Pro");
    expect(frame).not.toContain("Ctx: —");
    expect(frame).toContain("↑/↓ navigate");

    // Pressing Esc returns to the active session view
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    const returnedFrame = instance.lastFrame() ?? "";
    expect(returnedFrame).not.toContain("+ New Session");
    expect(returnedFrame).toContain("Type a message to start");
    expect(returnedFrame).toContain("Model: Gemini 2.5 Pro");
    expect(returnedFrame).toContain("Ctx: —");
  });

  it("/resume opens the picker, lists workspace sessions once, and a resumed session becomes active and listed in the Agents view", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({
      listSessions: vi.fn(async () => [
        {
          sessionId: "past-in",
          cwd: "/workspace/app/packages/ui",
          title: "In-workspace session",
        },
        {
          sessionId: "past-out",
          cwd: "/workspace/app-other",
          title: "Other project session",
        },
      ]),
      loadSession: vi.fn(async (sessionId: string, cwd: string) => {
        store.upsertSession(makeSession({ sessionId, cwd, title: "In-workspace session" }));
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await act(async () => {
      instance.stdin.write("/resume");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(client.listSessions).toHaveBeenCalledTimes(1);
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Resume Past Session");
    expect(frame).toContain("In-workspace session");
    expect(frame).not.toContain("Other project session");

    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(client.loadSession).toHaveBeenCalledWith(
      "past-in",
      "/workspace/app/packages/ui",
    );
    expect(store.getActiveSession()?.sessionId).toBe("past-in");

    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const agents = instance.lastFrame() ?? "";
    expect(agents).toContain("+ New Session");
    expect(agents).toContain("In-workspace session");
    expect(client.listSessions).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+X in the switcher cancels the turn first, then closes and removes the session on a second press", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession({ sessionId: "s-1", title: "First" }));
    store.upsertSession(makeSession({ sessionId: "s-2", title: "Second" }));
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    await act(async () => {
      instance.stdin.write("\u0018");
    });
    expect(client.cancelTurn).toHaveBeenCalledWith("s-1");
    expect(client.closeSession).not.toHaveBeenCalled();
    expect(store.getSession("s-1")).toBeDefined();

    await act(async () => {
      instance.stdin.write("\u0018");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(client.closeSession).toHaveBeenCalledWith("s-1");
    expect(store.getSession("s-1")).toBeUndefined();
    expect(instance.lastFrame() ?? "").not.toContain("First");
    expect(instance.lastFrame() ?? "").toContain("Second");
  });

  it("opens ConfigPicker on /model and calls client.setModel without sending a prompt", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(instance.lastFrame() ?? "").toContain("Select Model");
    expect(client.sendPrompt).not.toHaveBeenCalled();

    // Move to second model (gemini-2.5-flash) and select
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.setModel).toHaveBeenCalledWith("s-1", "gemini-2.5-flash");
    expect(client.sendPrompt).not.toHaveBeenCalled();
  });

  it("ignores Enter prompt submission while a turn is running", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession({ status: "thinking" }));
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("second prompt");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("second prompt");
  });

  it("surfaces SessionSwitcher createSession errors visibly in App", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");

    const client = makeMockClient({
      createSession: vi.fn(async () => {
        throw new Error("RPC session/new failed");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    // Open SessionSwitcher with Left Arrow on empty prompt
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Move down from active session ("s-1") to "+ New Session" and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.createSession).toHaveBeenCalledWith("/workspace/app");
    expect(instance.lastFrame() ?? "").toContain("RPC session/new failed");
  });

  describe("new session defaults", () => {
    async function openAgentsAndPickFlash(
      store: SessionStore,
      client: AcpClientLike,
    ) {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
          }),
        );
      });
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
      await act(async () => {
        await Promise.resolve();
      });
      return instance;
    }

    function seed(client: { createSession: () => Promise<string> }) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession());
      store.setActiveSession("s-1");
      const original = client.createSession;
      client.createSession = async () => {
        const id = await original();
        store.upsertSession(makeSession({ sessionId: id }));
        return id;
      };
      return store;
    }

    it("shows agy default on a fresh App and applies picked defaults for + New Session and /new", async () => {
      const client = makeMockClient();
      const store = seed(client as never);
      const instance = await openAgentsAndPickFlash(store, client);
      expect(instance.lastFrame() ?? "").toContain("New sessions use: agy default");

      // down x2: + New Session, then the defaults row
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });
      // ModelPicker: choose the second model
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(instance.lastFrame() ?? "").toContain("Gemini 2.5 Flash");
      expect(client.setModel).not.toHaveBeenCalled();

      // The switcher remounts with the defaults row still selected; + New Session is one row above it
      await act(async () => {
        instance.stdin.write("\u001b[A");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(client.setModel).toHaveBeenCalledWith("s-new", "gemini-2.5-flash");

      // /new from the chat applies the same in-memory defaults
      await act(async () => {
        instance.stdin.write("/new");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(client.setModel).toHaveBeenCalledTimes(2);
    });
  });

  describe("agents prompt row", () => {
    async function openAgents(client: AcpClientLike) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession());
      store.setActiveSession("s-1");
      const original = client.createSession;
      client.createSession = vi.fn(async (cwd: string) => {
        const id = await original(cwd);
        store.upsertSession(makeSession({ sessionId: id }));
        return id;
      });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
          }),
        );
      });
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
      await act(async () => {
        await Promise.resolve();
      });
      return { instance, store };
    }
    const flush = async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 100));
      });
    };

    it("Enter creates a session, applies defaults, then sends the prompt unchanged", async () => {
      const client = makeMockClient();
      const { instance } = await openAgents(client);
      await act(async () => {
        instance.stdin.write("explain the repo");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await flush();
      expect(client.createSession).toHaveBeenCalledWith("/workspace/app");
      expect(client.sendPrompt).toHaveBeenCalledWith("s-new", "explain the repo");
      expect(instance.lastFrame() ?? "").not.toContain("› explain the repo");
    });

    it("applies the in-memory defaults before sending", async () => {
      const client = makeMockClient();
      const { instance } = await openAgents(client);
      // pick a default model: down x2 to the defaults row, Enter, down, Enter
      for (const k of ["\u001b[B", "\u001b[B", "\r", "\u001b[B", "\r"]) {
        await act(async () => {
          instance.stdin.write(k);
        });
      }
      await flush();
      await act(async () => {
        instance.stdin.write("explain the repo");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await flush();
      const order = (fn: unknown) =>
        (fn as { mock: { invocationCallOrder: number[] } }).mock
          .invocationCallOrder[0] ?? Infinity;
      expect(client.setModel).toHaveBeenCalledWith("s-new", "gemini-2.5-flash");
      expect(order(client.createSession)).toBeLessThan(order(client.setModel));
      expect(order(client.setModel)).toBeLessThan(order(client.sendPrompt));
      expect(client.sendPrompt).toHaveBeenCalledWith("s-new", "explain the repo");
    });

    it("a slash draft shows the hint and creates nothing", async () => {
      const client = makeMockClient();
      const { instance } = await openAgents(client);
      await act(async () => {
        instance.stdin.write("/model");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await flush();
      expect(instance.lastFrame() ?? "").toContain(
        "Slash commands run inside a session",
      );
      expect(client.createSession).not.toHaveBeenCalled();
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("keeps the draft and shows a banner when createSession rejects", async () => {
      const client = makeMockClient({
        createSession: vi.fn(async () => {
          throw new Error("boom");
        }),
      });
      const { instance } = await openAgents(client);
      await act(async () => {
        instance.stdin.write("explain the repo");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await flush();
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("Failed to create session: boom");
      expect(frame).toContain("› explain the repo");
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("restores the text into the main prompt when sendPrompt rejects", async () => {
      const client = makeMockClient({
        sendPrompt: vi.fn(async () => {
          throw new Error("nope");
        }),
      });
      const { instance } = await openAgents(client);
      await act(async () => {
        instance.stdin.write("explain the repo");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await flush();
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("Failed to send prompt: nope");
      expect(frame).toContain("explain the repo");
      expect(frame).not.toContain("Type a prompt and press Enter");
      expect(frame).toContain("> explain the repo");
    });
  });

  it("enables SGR mouse reporting on start and disables on exit unless --no-mouse is passed (#45)", async () => {
    const runWithArgs = async (argv: string[]) => {
      const writes: string[] = [];
      const fakeStdout = {
        columns: 100,
        rows: 30,
        write: vi.fn((data: string) => {
          writes.push(data);
          return true;
        }),
        prependListener: vi.fn(),
        off: vi.fn(),
      };
      const mockClient = {
        ...makeMockClient({ createSession: vi.fn(async () => "s-1") }),
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };
      await main(argv, {}, {
      quotaManager: stubQuotaManager(),
        checkAgyAvailability: async () => ({ ok: true, version: "1.5.20" }),
        resolveWorkspaceRoot: async () => "/workspace/app",
        createClient: () => mockClient,
        stdout: fakeStdout,
        render: () =>
          ({
            rerender: vi.fn(),
            unmount: vi.fn(),
            waitUntilExit: async () => undefined,
            clear: vi.fn(),
            cleanup: vi.fn(),
            waitUntilRenderFlush: async () => undefined,
          }) as unknown as ReturnType<typeof inkRender>,
      });
      return writes;
    };

    const withMouse = await runWithArgs([]);
    expect(withMouse).toContain(ENABLE_SGR_MOUSE);
    expect(withMouse).toContain(DISABLE_SGR_MOUSE);
    expect(withMouse).toContain(DISABLE_AUTOWRAP);
    expect(withMouse).toContain(ENABLE_AUTOWRAP);

    const withoutMouse = await runWithArgs(["--no-mouse"]);
    expect(withoutMouse).not.toContain(ENABLE_SGR_MOUSE);
    expect(withoutMouse).not.toContain(DISABLE_SGR_MOUSE);
    expect(withoutMouse).toContain(DISABLE_AUTOWRAP);
    expect(withoutMouse).toContain(ENABLE_AUTOWRAP);
  });
});

describe("App image attachments", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("sends a Ctrl+V clipboard image with the prompt when agy supports images", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({ supportsImagePrompts: () => true });
    const image = { data: "QUFB", mimeType: "image/png" };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          readClipboardImage: async () => image,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("what is this ");
    });
    await act(async () => {
      instance.stdin.write("\u0016");
    });
    expect(instance.lastFrame() ?? "").toContain("[Image #1]");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "what is this", {
      images: [image],
      displayText: "what is this [Image #1] ",
    });
  });

  it("shows that images are unsupported when agy does not advertise them", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient();
    const readClipboardImage = vi.fn(async () => ({ data: "QUFB", mimeType: "image/png" }));

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          readClipboardImage,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u0016");
    });
    expect(readClipboardImage).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Images aren't supported by this agy version");
  });
});

describe("App keeps the draft when sendPrompt fails", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const image = { data: "QUFB", mimeType: "image/png" };

  async function setup(sendPrompt: AcpClientLike["sendPrompt"]) {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({ supportsImagePrompts: () => true, sendPrompt });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          readClipboardImage: async () => image,
        }),
      );
    });
    return instance;
  }
  const write = (i: ReturnType<typeof render>, d: string) =>
    act(async () => {
      i.stdin.write(d);
    });

  it("restores the text and [Image #1] chip and shows the error", async () => {
    const instance = await setup(
      vi.fn(async () => {
        throw new Error("Images are not supported");
      }),
    );
    await write(instance, "what is this ");
    await write(instance, "\u0016");
    await write(instance, "\r");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("what is this");
    expect(frame).toContain("[Image #1]");
    expect(frame).toContain("Failed to send prompt: Images are not supported");
  });

  it("does not merge into a draft typed before the rejection lands", async () => {
    let reject!: (e: Error) => void;
    const instance = await setup(
      vi.fn(() => new Promise<void>((_, rej) => (reject = rej))),
    );
    await write(instance, "old text");
    await write(instance, "\r");
    await write(instance, "new text");
    await act(async () => {
      reject(new Error("boom"));
      await new Promise((r) => setTimeout(r, 20));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("new text");
    expect(frame).not.toContain("old text");
    expect(frame).toContain("Failed to send prompt: boom");
  });

  it("leaves the prompt empty after a successful send", async () => {
    const instance = await setup(vi.fn(async () => {}));
    await write(instance, "hello there");
    await write(instance, "\r");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(instance.lastFrame() ?? "").not.toContain("hello there");
  });
});

describe("App image attachments with slash-looking text", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  async function renderApp(store: SessionStore, client: AcpClientLike, readClipboardImage?: () => Promise<{ data: string; mimeType: string }>) {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          ...(readClipboardImage ? { readClipboardImage } : {}),
        }),
      );
    });
    return instance;
  }

  function seeded(): SessionStore {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    return store;
  }

  it("submits '[Image #1] /etc/hosts explain' as a prompt with its image", async () => {
    const client = makeMockClient({ supportsImagePrompts: () => true });
    const image = { data: "QUFB", mimeType: "image/png" };
    const instance = await renderApp(seeded(), client, async () => image);
    await act(async () => {
      instance.stdin.write("\u0016");
    });
    await act(async () => {
      instance.stdin.write("/etc/hosts explain");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "/etc/hosts explain", {
      images: [image],
      displayText: "[Image #1] /etc/hosts explain",
      imagesFirst: true,
    });
    expect(instance.lastFrame() ?? "").not.toContain("Unknown command");
  });

  it("warns instead of dropping the image on '/usage [Image #1]'", async () => {
    const client = makeMockClient({ supportsImagePrompts: () => true });
    const instance = await renderApp(seeded(), client, async () => ({
      data: "QUFB",
      mimeType: "image/png",
    }));
    await act(async () => {
      instance.stdin.write("/usage ");
    });
    await act(async () => {
      instance.stdin.write("\u0016");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Images can't be attached to slash commands.");
  });

  it("reports unsupported images on Ctrl+V from the no-session screen", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const readClipboardImage = vi.fn(async () => ({ data: "QUFB", mimeType: "image/png" }));
    const instance = await renderApp(store, makeMockClient(), readClipboardImage);
    await act(async () => {
      instance.stdin.write("\u0016");
    });
    expect(readClipboardImage).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Images aren't supported by this agy version");
  });

  it("shows an error instead of silently dropping a plain submit on the no-session screen", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const client = makeMockClient();
    const instance = await renderApp(store, client);
    await act(async () => {
      instance.stdin.write("hello");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("No active session");
  });

});

describe("double Ctrl+C to exit", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  function seededStore(): SessionStore {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    return store;
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("first press on an empty input shows a notice that disappears after the window", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store: seededStore(),
          client: makeMockClient(),
          workspaceRoot: "/workspace/app",
          ctrlCExitWindowMs: 60,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    expect(instance.lastFrame() ?? "").toContain("Press Ctrl+C again to exit");
    await act(async () => {
      await sleep(100);
    });
    expect(instance.lastFrame() ?? "").not.toContain("Press Ctrl+C again to exit");
  });

  it("first press clears typed text and attached images without arming exit", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store: seededStore(),
          client: makeMockClient({ supportsImagePrompts: () => true }),
          workspaceRoot: "/workspace/app",
          readClipboardImage: async () => ({ data: "QUFB", mimeType: "image/png" }),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("draft reply ");
    });
    await act(async () => {
      instance.stdin.write("\u0016");
    });
    expect(instance.lastFrame() ?? "").toContain("draft reply [Image #1]");
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Ctx:"); // still running, not exited
    expect(frame).not.toContain("draft reply");
    expect(frame).not.toContain("[Image #1]");
    expect(frame).not.toContain("Press Ctrl+C again to exit");
  });

  it("exits with 130 only on the second press after the input is empty", async () => {
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
    stdout.resume();
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });
    const instance = inkRender(
      React.createElement(App, {
        store: seededStore(),
        client: makeMockClient(),
        workspaceRoot: "/workspace/app",
      }),
      {
        ...INK_RENDER_OPTIONS,
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
      },
    );
    let exitCode: unknown = "running";
    void instance.waitUntilExit().then((code) => {
      exitCode = code;
    });
    await sleep(20);
    stdin.write("some text");
    await sleep(20);
    stdin.write("\u0003"); // clears the text
    await sleep(20);
    stdin.write("\u0003"); // empty input: shows the notice
    await sleep(20);
    expect(exitCode).toBe("running");
    stdin.write("\u0003"); // second press within 2 s: exits
    await sleep(20);
    expect(exitCode).toBe(130);
  });
});

describe("Ctrl+C with overlays open (#10)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("keeps the draft behind a permission modal and arms exit instead", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: makeMockClient(),
          workspaceRoot: "/workspace/app",
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("my draft");
    });
    await act(async () => {
      store.setPendingPermission("s-1", {
        sessionId: "s-1",
        toolCallId: "tc-perm-1",
        title: "Run shell command",
        name: "bash",
        rawInput: { command: "ls" },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      });
    });
    expect(instance.lastFrame() ?? "").toContain("Allow once");
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("my draft");
    expect(frame).toContain("Press Ctrl+C again to exit");
  });

  it("clears AskQuestion Other first, then arms exit, without touching the prompt draft", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    seedPendingAskQuestion(store);
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: makeMockClient(),
          workspaceRoot: "/workspace/app",
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B"); // focus Other
    });
    await act(async () => {
      instance.stdin.write("custom");
    });
    expect(instance.lastFrame() ?? "").toContain("custom");
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("custom");
    expect(frame).not.toContain("Press Ctrl+C again to exit");
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Press Ctrl+C again to exit");
  });
});

describe("failed close recovery (#13)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("surfaces the error without listing sessions when closeSession rejects in the Agents view", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession({ sessionId: "s-1", title: "First" }));
    store.upsertSession(makeSession({ sessionId: "s-2", title: "Second" }));
    store.setActiveSession("s-1");
    const closeSession = vi
      .fn<AcpClientLike["closeSession"]>()
      .mockRejectedValue(new Error("boom"));
    const client = makeMockClient({ closeSession });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(closeSession).toHaveBeenCalledWith("s-1");
    expect(client.listSessions).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Failed to close session: boom");
  });
});

describe("<EffortPicker /> integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens EffortPicker on /effort and applies effort session-only on Enter without saving default", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-effort-enter-"));
    try {
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      const setDefaultSpy = vi.spyOn(localConfigStore, "setDefaultEffort");

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          modelId: "gemini-4-neon",
          availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
          thoughtLevel: "medium",
          availableThoughtLevels: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "XHigh" },
          ],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
          }),
        );
      });

      await act(async () => {
        instance.stdin.write("/effort");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      const pickerFrame = instance.lastFrame() ?? "";
      expect(pickerFrame).toContain("Effort — Gemini 4 Neon");
      expect(pickerFrame).toContain("medium");
      expect(pickerFrame).toContain("xhigh");
      expect(client.sendPrompt).not.toHaveBeenCalled();

      // Move right from Medium -> High and press Enter (session-only)
      await act(async () => {
        instance.stdin.write("\u001b[C");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(client.setConfigOption).toHaveBeenCalledWith("s-1", "thought_level", "high");
      expect(setDefaultSpy).not.toHaveBeenCalled();
      expect(localConfigStore.get().defaultEffort).toBeUndefined();
      expect(client.sendPrompt).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("opens EffortPicker on /thought and saves defaultEffort on s alongside setConfigOption", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-effort-save-"));
    try {
      const localConfigStore: LocalConfigStore = createLocalConfigStore(
        path.join(tmpDir, "config.json"),
      );
      const setDefaultSpy = vi.spyOn(localConfigStore, "setDefaultEffort");

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          modelId: "gemini-4-neon",
          availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
          thoughtLevel: "medium",
          availableThoughtLevels: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "XHigh" },
          ],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
          }),
        );
      });

      await act(async () => {
        instance.stdin.write("/thought");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });

      expect(instance.lastFrame() ?? "").toContain("Effort — Gemini 4 Neon");

      // Move right from Medium -> High and press s to apply and save as default
      await act(async () => {
        instance.stdin.write("\u001b[C");
      });
      await act(async () => {
        instance.stdin.write("s");
      });

      expect(client.setConfigOption).toHaveBeenCalledWith("s-1", "thought_level", "high");
      expect(setDefaultSpy).toHaveBeenCalledWith("high");
      expect(localConfigStore.get().defaultEffort).toBe("high");

      // Re-opening /effort displays the saved default indicator
      await act(async () => {
        instance.stdin.write("/effort");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(instance.lastFrame() ?? "").toContain("Saved default: high");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("shows Orchestrator fixed-effort notice on /effort without calling setConfigOption", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-pro-orchestrator-neon",
        availableModels: [
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
        thoughtLevel: "",
        availableThoughtLevels: [],
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/effort");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(instance.lastFrame() ?? "").toContain(
      "Effort can't be changed for Orchestrator (Neon). Use /model to switch models.",
    );

    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.setConfigOption).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toContain("Effort can't be changed for");
  });

  it("surfaces setConfigOption and setDefaultEffort failures in the banner without crashing", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-4-neon",
        availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
        thoughtLevel: "medium",
        availableThoughtLevels: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      }),
    );
    store.setActiveSession("s-1");
    const setConfigOption = vi
      .fn<AcpClientLike["setConfigOption"]>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("effort rejected"));
    const client = makeMockClient({ setConfigOption });
    const brokenConfigStore: LocalConfigStore = {
      get: () => ({ quotaEnabled: true }),
      setQuotaEnabled: () => ({ quotaEnabled: true }),
      setDefaultEffort: () => {
        throw new Error("disk read-only");
      },
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          localConfigStore: brokenConfigStore,
        }),
      );
    });

    // 1. setDefaultEffort failure surfaces in banner when saving default
    await act(async () => {
      instance.stdin.write("/effort");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("s");
    });
    expect(instance.lastFrame() ?? "").toContain("Failed to save default effort: disk read-only");

    // 2. setConfigOption failure surfaces in banner without erroring session
    await act(async () => {
      instance.stdin.write("/effort");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Failed to change thought_level: effort rejected");
    expect(store.getSession("s-1")?.status).toBe("idle");
  });

  it("keeps PromptInput and StatusLine visible on a 12-row (80-col) terminal when /effort opens with savedDefaultEffort on both Welcome and chat screens", async () => {
    for (const hasHistory of [false, true]) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-effort-12row-"));
      try {
        const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
        localConfigStore.setDefaultEffort("high");

        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(
          makeSession({
            modelId: "gemini-4-neon",
            availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
            thoughtLevel: "low",
            availableThoughtLevels: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "XHigh" },
            ],
            entries: hasHistory
              ? [{ id: "u-1", role: "user", text: "Existing prompt", toolCalls: [], blocks: [] }]
              : [],
          }),
        );
        store.setActiveSession("s-1");
        const client = makeMockClient();

        const stdout = Object.assign(new PassThrough(), {
          isTTY: true,
          columns: 80,
          rows: 12,
        });
        let lastFrame = "";
        stdout.on("data", (chunk: Buffer) => {
          const text = stripVTControlCharacters(chunk.toString());
          if (text.trim().length > 0) {
            lastFrame = text;
          }
        });
        const stdin = Object.assign(new PassThrough(), {
          isTTY: true,
          setRawMode: () => stdin,
          ref: () => stdin,
          unref: () => stdin,
        });

        let instance!: ReturnType<typeof inkRender>;
        await act(async () => {
          instance = inkRender(
            React.createElement(App, {
              store,
              client,
              workspaceRoot: "/workspace/app",
              localConfigStore,
            }),
            {
              stdout: stdout as unknown as NodeJS.WriteStream,
              stdin: stdin as unknown as NodeJS.ReadStream,
              debug: true,
              exitOnCtrlC: false,
              patchConsole: false,
            },
          );
          await new Promise((resolve) => setTimeout(resolve, 100));
        });

        try {
          await act(async () => {
            stdin.write("/effort");
          });
          await act(async () => {
            stdin.write("\r");
            await new Promise((resolve) => setTimeout(resolve, 120));
          });

          const openLines = lastFrame.split("\n");
          expect(openLines.length).toBeLessThanOrEqual(12);
          expect(lastFrame).toContain("Effort — Gemini 4 Neon");
          expect(lastFrame).toContain("low (current)");
          expect(openLines[openLines.length - 1]).toContain("Ctx:");
          expect(openLines[openLines.length - 2]).toMatch(/^╰─+╯$/);
          expect(openLines[openLines.length - 3]).toContain("> ");

          // Triggering exitNotice (Ctrl+C once) inside StatusLine must not double-subtract from overlayBudgetRows
          await act(async () => {
            stdin.write("\x03");
            await new Promise((resolve) => setTimeout(resolve, 100));
          });
          const noticeLines = lastFrame.split("\n");
          expect(noticeLines.length).toBeLessThanOrEqual(12);
          expect(noticeLines[noticeLines.length - 1]).toContain("Press Ctrl+C again to exit");
          expect(noticeLines[noticeLines.length - 1]).toContain("Ctx:");
          expect(noticeLines[noticeLines.length - 3]).toContain("> ");
          expect(lastFrame).toContain("low (current)");
        } finally {
          await act(async () => {
            instance.unmount();
            await instance.waitUntilExit().catch(() => {});
          });
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("passes statsStore turns to <EffortPicker />, shows measured multiplier, and fits inside a 12-row terminal with savedDefaultEffort", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-app-stats-"));
    try {
      const statsStore = createLocalStatsStore(path.join(tmpDir, "stats.jsonl"));
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      localConfigStore.setDefaultEffort("xhigh");

      for (let i = 0; i < 5; i += 1) {
        statsStore.recordTurn({
          ts: 1000 + i,
          sessionId: "s-1",
          modelId: "gemini-4-neon",
          effort: "medium",
          usage: {
            inputTokens: 200,
            outputTokens: 200,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 100,
            totalTokens: 500,
          },
        });
        statsStore.recordTurn({
          ts: 2000 + i,
          sessionId: "s-1",
          modelId: "gemini-4-neon",
          effort: "high",
          usage: {
            inputTokens: 400,
            outputTokens: 400,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 200,
            totalTokens: 1000,
          },
        });
      }

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          modelId: "gemini-4-neon",
          availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
          thoughtLevel: "high",
          availableThoughtLevels: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "XHigh" },
          ],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();

      // 1. Standard height renders the measured multiplier inside EffortPicker
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
            statsStore,
          } as React.ComponentProps<typeof App>),
        );
      });
      await act(async () => {
        instance.stdin.write("/effort");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      const standardFrame = instance.lastFrame() ?? "";
      expect(standardFrame).toContain("≈2× vs medium · your last 5 turns");
      expect(standardFrame).toContain("Saved default: xhigh");
      await act(async () => {
        instance.unmount();
      });

      // 2. 12-row terminal keeps PromptInput and StatusLine visible when both multiplier and savedDefaultEffort exist
      const stdout = Object.assign(new PassThrough(), {
        isTTY: true,
        columns: 80,
        rows: 12,
      });
      let lastFrame = "";
      stdout.on("data", (chunk: Buffer) => {
        const text = stripVTControlCharacters(chunk.toString());
        if (text.trim().length > 0) {
          lastFrame = text;
        }
      });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });

      let tightInstance!: ReturnType<typeof inkRender>;
      await act(async () => {
        tightInstance = inkRender(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
            statsStore,
          } as React.ComponentProps<typeof App>),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      try {
        await act(async () => {
          stdin.write("/effort");
        });
        await act(async () => {
          stdin.write("\r");
          await new Promise((resolve) => setTimeout(resolve, 120));
        });
        const lines = lastFrame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(12);
        expect(lastFrame).toContain("Effort — Gemini 4 Neon");
        expect(lastFrame).toContain("high (current)");
        expect(lines[lines.length - 1]).toContain("Ctx:");
        expect(lines[lines.length - 2]).toMatch(/^╰─+╯$/);
        expect(lines[lines.length - 3]).toContain("> ");
      } finally {
        await act(async () => {
          tightInstance.unmount();
          await tightInstance.waitUntilExit().catch(() => {});
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("<ModelPicker /> integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("keeps PromptInput and StatusLine visible inside a 20-row terminal when /model has 12 models", async () => {
    const availableModels = Array.from({ length: 12 }, (_, i) => ({
      modelId: `model-${i}`,
      name: `Model ${String(i).padStart(2, "0")}`,
    }));
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "model-0",
        availableModels,
        modelThoughtLevels: Object.fromEntries(
          availableModels.map((m) => [m.modelId, ["low", "medium", "high"]]),
        ),
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 20,
    });
    let lastFrame = "";
    stdout.on("data", (chunk: Buffer) => {
      lastFrame = stripVTControlCharacters(chunk.toString());
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          debug: true,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    try {
      await act(async () => {
        stdin.write("/model");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
      });

      const openLines = lastFrame.split("\n");
      expect(openLines.length).toBeLessThanOrEqual(20);
      expect(lastFrame).toContain("Select Model");
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(lastFrame).toContain("> ");
      expect(lastFrame).toContain("Ctx:");

      // Scroll down to the middle so both ↑ and ↓ indicators are visible — still <= 20 rows
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          stdin.write("\u001b[B");
        });
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

      const scrolledLines = lastFrame.split("\n");
      expect(scrolledLines.length).toBeLessThanOrEqual(20);
      expect(lastFrame).toMatch(/↑ \d+ more/);
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(scrolledLines[scrolledLines.length - 1]).toContain("Ctx:");
      expect(scrolledLines[scrolledLines.length - 2]).toMatch(/^╰─+╯$/);
      expect(scrolledLines[scrolledLines.length - 3]).toContain("> ");
    } finally {
      await act(async () => {
        instance.unmount();
        await instance.waitUntilExit().catch(() => {});
      });
    }
  });

  it("windows ConfigPicker /color in an 18-row terminal without clipping PromptInput or StatusLine (BUGS_OPEN #2)", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient();

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 18,
    });
    let lastFrame = "";
    stdout.on("data", (chunk: Buffer) => {
      lastFrame = stripVTControlCharacters(chunk.toString());
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          debug: true,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    try {
      await act(async () => {
        stdin.write("/color");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
      });

      const lines = lastFrame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(18);
      expect(lastFrame).toContain("Select session color");
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(lines[lines.length - 1]).toContain("Ctx:");
      expect(lines[lines.length - 2]).toMatch(/^╰─+╯$/);
      expect(lines[lines.length - 3]).toContain("> ");
    } finally {
      await act(async () => {
        instance.unmount();
        await instance.waitUntilExit().catch(() => {});
      });
    }
  });

  it("confirms mid-session model switch with new effort and calls setModel then setConfigOption", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
        ],
        thoughtLevel: "medium",
        availableThoughtLevels: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
        modelThoughtLevels: {
          "gemini-4-neon": ["low", "medium", "high", "xhigh"],
          "claude-opus-5-5": ["low", "medium", "high"],
        },
        entries: [
          { id: "u-1", role: "user", text: "Existing message", toolCalls: [], blocks: [] },
        ],
      }),
    );
    store.setActiveSession("s-1");
    const callOrder: string[] = [];
    const client = makeMockClient({
      setModel: vi.fn(async () => {
        callOrder.push("setModel");
      }),
      setConfigOption: vi.fn(async () => {
        callOrder.push("setConfigOption");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    // Move to Claude Opus 5.5, change effort from medium default -> high, press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.setModel).not.toHaveBeenCalled();
    expect(client.setConfigOption).not.toHaveBeenCalled();
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");

    // Confirm with 'y'
    await act(async () => {
      instance.stdin.write("y");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(client.setModel).toHaveBeenCalledWith("s-1", "claude-opus-5-5");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-1", "thought_level", "high");
    expect(callOrder).toEqual(["setModel", "setConfigOption"]);
  });

  it("changes only effort inside /model on the current model without calling setModel or confirming", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
        ],
        thoughtLevel: "medium",
        availableThoughtLevels: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
        entries: [
          { id: "u-1", role: "user", text: "Existing message", toolCalls: [], blocks: [] },
        ],
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    // Change effort on current model from medium -> high, press Enter
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
      await Promise.resolve();
    });

    expect(client.setModel).not.toHaveBeenCalled();
    expect(client.setConfigOption).toHaveBeenCalledWith("s-1", "thought_level", "high");
  });

  it("keeps PromptInput and StatusLine visible inside a 12-row terminal for /model (list, scroll, and confirmation)", async () => {
    const availableModels = Array.from({ length: 12 }, (_, i) => ({
      modelId: `model-${i}`,
      name: `Model ${String(i).padStart(2, "0")}`,
    }));
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "model-0",
        availableModels,
        modelThoughtLevels: Object.fromEntries(
          availableModels.map((m) => [m.modelId, ["low", "medium", "high"]]),
        ),
        entries: [{ id: "u-1", role: "user", text: "Existing message", toolCalls: [], blocks: [] }],
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 12,
    });
    let lastFrame = "";
    stdout.on("data", (chunk: Buffer) => {
      lastFrame = stripVTControlCharacters(chunk.toString());
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          debug: true,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    try {
      await act(async () => {
        stdin.write("/model");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
      });

      const openLines = lastFrame.split("\n");
      expect(openLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame).toContain("Select Model");
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(lastFrame).toContain("Effort:");
      expect(openLines[openLines.length - 1]).toContain("Ctx:");
      expect(openLines[openLines.length - 2]).toMatch(/^╰─+╯$/);
      expect(openLines[openLines.length - 3]).toContain("> ");

      // Scroll down into the middle so both ↑ and ↓ appear inside 12 rows
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          stdin.write("\u001b[B");
        });
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const scrolledLines = lastFrame.split("\n");
      expect(scrolledLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame).toMatch(/↑ \d+ more/);
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(scrolledLines[scrolledLines.length - 1]).toContain("Ctx:");
      expect(scrolledLines[scrolledLines.length - 3]).toContain("> ");

      // Enter mid-session confirmation on model-04 — still fits inside 12 rows
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const confirmLines = lastFrame.split("\n");
      expect(confirmLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame.toLowerCase()).toContain("uncached");
      expect(confirmLines[confirmLines.length - 1]).toContain("Ctx:");
      expect(confirmLines[confirmLines.length - 3]).toContain("> ");
    } finally {
      await act(async () => {
        instance.unmount();
        await instance.waitUntilExit().catch(() => {});
      });
    }
  });

  it("keeps PromptInput and StatusLine visible inside a 12-row terminal for /color and /mode", async () => {
    const manyModes = Array.from({ length: 12 }, (_, i) => ({
      id: `mode-${i}`,
      name: `Mode ${String(i).padStart(2, "0")}`,
    }));
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession({ modeId: "mode-0", availableModes: manyModes }));
    store.setActiveSession("s-1");
    const client = makeMockClient();

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 12,
    });
    let lastFrame = "";
    stdout.on("data", (chunk: Buffer) => {
      lastFrame = stripVTControlCharacters(chunk.toString());
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          debug: true,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    try {
      await act(async () => {
        stdin.write("/color");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      const colorLines = lastFrame.split("\n");
      expect(colorLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame).toContain("Select session color");
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(colorLines[colorLines.length - 1]).toContain("Ctx:");
      expect(colorLines[colorLines.length - 3]).toContain("> ");

      // Close /color, then open /mode with 12 options and scroll to middle
      await act(async () => {
        stdin.write("\u001b");
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      await act(async () => {
        stdin.write("/mode");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      await act(async () => {
        stdin.write("\u001b[B");
        stdin.write("\u001b[B");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const modeLines = lastFrame.split("\n");
      expect(modeLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame).toContain("Select Mode");
      expect(lastFrame).toMatch(/↑ \d+ more/);
      expect(lastFrame).toMatch(/↓ \d+ more/);
      expect(modeLines[modeLines.length - 1]).toContain("Ctx:");
      expect(modeLines[modeLines.length - 3]).toContain("> ");
    } finally {
      await act(async () => {
        instance.unmount();
        await instance.waitUntilExit().catch(() => {});
      });
    }
  });

  it("surfaces setConfigOption error in banner when setModel succeeds but effort change rejects", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
        ],
        thoughtLevel: "medium",
        availableThoughtLevels: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
        modelThoughtLevels: {
          "gemini-4-neon": ["low", "medium", "high"],
          "claude-opus-5-5": ["low", "medium", "high"],
        },
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient({
      setConfigOption: vi.fn(async () => {
        throw new Error("effort rejected");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(client.setModel).toHaveBeenCalledWith("s-1", "claude-opus-5-5");
    expect(client.setConfigOption).toHaveBeenCalledWith("s-1", "thought_level", "high");
    expect(instance.lastFrame() ?? "").toContain("Failed to change thought_level: effort rejected");
    expect(store.getSession("s-1")?.status).toBe("idle");
  });

  it("triggers mid-session guard when activeTurn is non-null (entries empty) and backs out cleanly on n and Esc", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
        ],
        entries: [],
        activeTurn: { id: "t-1", role: "user", text: "In flight prompt", toolCalls: [], blocks: [] },
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("/model");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.setModel).not.toHaveBeenCalled();
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");

    // Back out with 'n' -> stays in picker list
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(client.setModel).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("❯ Claude Opus 5.5");

    // Re-enter confirmation and back out with Esc -> stays in picker list
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(client.setModel).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("❯ Claude Opus 5.5");

    // Second Esc closes the picker without calling setModel
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(client.setModel).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toContain("Select Model");
  });

  it("keeps PromptInput and StatusLine visible on a 12-row terminal when opening /model -> Orchestrator preset sub-view and confirming switch", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
        ],
        entries: [
          { id: "u-1", role: "user", text: "Existing prompt", toolCalls: [], blocks: [] },
        ],
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 80,
      rows: 12,
    });
    let lastFrame = "";
    stdout.on("data", (chunk: Buffer) => {
      const text = stripVTControlCharacters(chunk.toString());
      if (text.trim().length > 0) {
        lastFrame = text;
      }
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          debug: true,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    try {
      await act(async () => {
        stdin.write("/model");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 120));
      });

      // Move to grouped Orchestrator row and enter preset sub-view
      await act(async () => {
        stdin.write("\u001b[B");
      });
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

      const subLines = lastFrame.split("\n");
      expect(subLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame).toContain("Orchestrator Presets");
      expect(lastFrame).toContain("Planner:");
      expect(lastFrame).toContain("(read-only)");
      expect(subLines[subLines.length - 1]).toContain("Ctx:");
      expect(subLines[subLines.length - 2]).toMatch(/^╰─+╯$/);
      expect(subLines[subLines.length - 3]).toContain("> ");

      // Navigate down to Carbon -> breakdown updates, still fits 12 rows
      await act(async () => {
        stdin.write("\u001b[B");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const carbonLines = lastFrame.split("\n");
      expect(carbonLines.length).toBeLessThanOrEqual(12);
      expect(lastFrame).toContain("❯ Carbon");
      expect(lastFrame).toContain("Gemini 4 Carbon");
      expect(carbonLines[carbonLines.length - 1]).toContain("Ctx:");
      expect(carbonLines[carbonLines.length - 3]).toContain("> ");

      // Press Enter -> mid-session confirmation; Esc returns to preset sub-view
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(lastFrame.toLowerCase()).toContain("uncached");
      expect(client.setModel).not.toHaveBeenCalled();

      await act(async () => {
        stdin.write("\u001b");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(lastFrame).toContain("Orchestrator Presets");
      expect(lastFrame).toContain("❯ Carbon");

      // Confirm Carbon switch -> calls setModel without thought_level
      await act(async () => {
        stdin.write("\r");
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      await act(async () => {
        stdin.write("y");
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(client.setModel).toHaveBeenCalledTimes(1);
      expect(client.setModel).toHaveBeenCalledWith("s-1", "gemini-pro-orchestrator");
      expect(client.setConfigOption).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        instance.unmount();
        await instance.waitUntilExit().catch(() => {});
      });
    }
  });
});

describe("<ContextPanel /> integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens ContextPanel on /context without appending a [system] entry or calling sendPrompt, and closes on Esc", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        modelId: "gemini-2.5-pro",
        contextUsage: { used: 300_000, size: 1_048_576 },
        turnUsage: {
          inputTokens: 1500,
          outputTokens: 300,
          thoughtTokens: 90,
          cachedReadTokens: 700,
          cachedWriteTokens: 100,
        },
        sessionUsage: {
          turns: 2,
          inputTokens: 2500,
          outputTokens: 500,
          thoughtTokens: 140,
          cachedReadTokens: 1200,
          cachedWriteTokens: 100,
          totalTokens: 3000,
        },
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/context");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(store.getActiveSession()?.entries).toHaveLength(0);

    const openFrame = instance.lastFrame() ?? "";
    expect(openFrame).toContain("Context Usage — Gemini 2.5 Pro");
    expect(openFrame).toContain("300,000 / 1,048,576 tokens (28.6%)");
    expect(openFrame).toContain("Free: 748,576 tokens (71.4%)");
    expect(openFrame).toContain("75% of auto-compact (400K)");
    expect(openFrame).toContain("1,500 in");
    expect(openFrame).toContain("Session totals (2 turns):");
    // ModeBar hides while overlay is open
    expect(openFrame).not.toContain("Shift+Tab");

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    const closedFrame = instance.lastFrame() ?? "";
    expect(closedFrame).not.toContain("Context Usage —");
    expect(store.getActiveSession()?.entries).toHaveLength(0);
  });

  it("opens ContextPanel when selected via partial slash menu (/con + Enter) and protects draft on Ctrl+C", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        contextUsage: { used: 40_000, size: 1_048_576 },
      }),
    );
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/con");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(client.sendPrompt).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Context Usage — Gemini 2.5 Pro");

    // Typing while ContextPanel is open does not reach disabled PromptInput,
    // and Ctrl+C arms exit instead of mutating PromptInput.
    await act(async () => {
      instance.stdin.write("should not appear");
    });
    expect(instance.lastFrame() ?? "").not.toContain("should not appear");
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    expect(instance.lastFrame() ?? "").toContain("Press Ctrl+C again to exit");
  });

  it("keeps PromptInput and StatusLine visible on a 12-row (80-col) terminal when /context opens on both Welcome and chat screens", async () => {
    for (const hasHistory of [false, true]) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          contextUsage: { used: 300_000, size: 1_048_576 },
          turnUsage: {
            inputTokens: 1500,
            outputTokens: 300,
            thoughtTokens: 90,
            cachedReadTokens: 700,
          },
          sessionUsage: {
            turns: 2,
            inputTokens: 2500,
            outputTokens: 500,
            thoughtTokens: 140,
            cachedReadTokens: 1200,
            cachedWriteTokens: 0,
            totalTokens: 3000,
          },
          entries: hasHistory
            ? [{ id: "u-1", role: "user", text: "Existing prompt", toolCalls: [], blocks: [] }]
            : [],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();

      const stdout = Object.assign(new PassThrough(), {
        isTTY: true,
        columns: 80,
        rows: 12,
      });
      let lastFrame = "";
      stdout.on("data", (chunk: Buffer) => {
        const text = stripVTControlCharacters(chunk.toString());
        if (text.trim().length > 0) {
          lastFrame = text;
        }
      });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });

      let instance!: ReturnType<typeof inkRender>;
      await act(async () => {
        instance = inkRender(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
          }),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

      try {
        await act(async () => {
          stdin.write("/context");
        });
        await act(async () => {
          stdin.write("\r");
          await new Promise((resolve) => setTimeout(resolve, 120));
        });

        const lines = lastFrame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(12);
        expect(lastFrame).toContain("Context Usage — Gemini 2.5 Pro");
        expect(lastFrame).toContain("75% of auto-compact (400K)");
        expect(lastFrame).toContain("█");
        expect(lines[lines.length - 1]).toContain("Ctx:");
        expect(lines[lines.length - 2]).toMatch(/^╰─+╯$/);
        expect(lines[lines.length - 3]).toContain("> ");
      } finally {
        await act(async () => {
          instance.unmount();
          await instance.waitUntilExit().catch(() => {});
        });
      }
    }
  });
});

describe("<SettingsModal /> & stickyHeader integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens SettingsModal on /config, /usage, and /quota without appending [system] entries and handles /quota off|bogus", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-settings-cmds-"));
    try {
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      const statsStore = createLocalStatsStore(path.join(tmpDir, "stats.jsonl"));
      statsStore.recordTurn({
        ts: Date.now(),
        sessionId: "s-1",
        modelId: "gemini-2.5-pro",
        effort: "medium",
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          cachedReadTokens: 300,
          cachedWriteTokens: 0,
          thoughtTokens: 50,
          totalTokens: 1250,
        },
      });

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          contextUsage: { used: 300_000, size: 1_048_576 },
          sessionUsage: {
            turns: 1,
            inputTokens: 1000,
            outputTokens: 200,
            cachedReadTokens: 300,
            cachedWriteTokens: 0,
            thoughtTokens: 50,
            totalTokens: 1250,
          },
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();
      const quotaManager = stubQuotaManager();

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            quotaManager,
            localConfigStore,
            launchAutoCompact: parseAutoCompactOverride("600K"),
            statsStore,
            appVersion: "0.1.0",
            agyVersion: "1.5.25",
          } as React.ComponentProps<typeof App>),
          { columns: 100, rows: 35 },
        );
      });
      expect(instance.lastFrame() ?? "").toContain("Ctx: 50%");

      const run = async (cmd: string) => {
        await act(async () => {
          instance.stdin.write(cmd);
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
      };
      const closeModal = async () => {
        await act(async () => {
          instance.stdin.write("\u001b");
          await new Promise((r) => setTimeout(r, 40));
        });
      };

      // 1. /config opens Config tab
      await run("/config");
      const configFrame = instance.lastFrame() ?? "";
      expect(configFrame).toContain("Quota polling");
      expect(configFrame).toContain("Session header");
      expect(configFrame).toContain("Auto-compact threshold");
      expect(store.getActiveSession()?.entries).toHaveLength(0);

      // Edit the threshold to 80%: the saved value changes, the launch-time window does not.
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
      }
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        instance.stdin.write("80%");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(localConfigStore.get().autoCompactOverride).toBe("80%");
      const afterEdit = instance.lastFrame() ?? "";
      expect(afterEdit).toContain("Ctx: 50%");
      expect(afterEdit).toContain("Applies on next launch");

      await closeModal();

      // 2. /usage opens Usage tab without [system] message and keeps the launch-time 600K window
      await run("/usage");
      const usageFrame = instance.lastFrame() ?? "";
      expect(usageFrame).toContain("1k in");
      expect(usageFrame).toContain("50% of auto-compact (600K)");
      expect(store.getActiveSession()?.entries).toHaveLength(0);
      await closeModal();

      // 3. /quota opens Usage tab without [system] message
      await run("/quota");
      expect(instance.lastFrame() ?? "").toContain("Session tokens");
      expect(store.getActiveSession()?.entries).toHaveLength(0);
      await closeModal();

      // 4. /quota off disables quota and opens Usage tab
      await run("/quota off");
      expect(quotaManager.setEnabled).toHaveBeenCalledWith(false);
      expect(instance.lastFrame() ?? "").toContain("Quota is off.");
      expect(store.getActiveSession()?.entries).toHaveLength(0);
      await closeModal();

      // 5. /quota bogus sets bannerError without [system] message
      await run("/quota bogus");
      expect(instance.lastFrame() ?? "").toContain("Usage: /quota [refresh|on|off]");
      expect(store.getActiveSession()?.entries).toHaveLength(0);
      expect(client.sendPrompt).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("toggles Session header to 'scroll with chat', persists to localConfigStore, and moves <Header /> into <ChatStream /> when messages exist", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-sticky-header-"));
    try {
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      const store = new SessionStore({ badgeThrottleMs: 0 });
      const entries = Array.from({ length: 18 }, (_, i) =>
        i % 2 === 0
          ? { id: `m-${i}`, role: "user" as const, text: `Scroll message ${i + 1}`, toolCalls: [], blocks: [] }
          : assistantEntry({ id: `m-${i}`, text: `Scroll message ${i + 1}` }),
      );
      store.upsertSession(makeSession({ title: "Sticky Toggle Session", entries }));
      store.setActiveSession("s-1");
      const client = makeMockClient();

      const stdout = Object.assign(new PassThrough(), {
        isTTY: true,
        columns: 100,
        rows: 22,
      });
      let lastFrame = "";
      stdout.on("data", (chunk: Buffer) => {
        const text = stripVTControlCharacters(chunk.toString());
        if (text.trim().length > 0) {
          lastFrame = text;
        }
      });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });

      let instance!: ReturnType<typeof inkRender>;
      await act(async () => {
        instance = inkRender(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
          }),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        );
        await new Promise((r) => setTimeout(r, 100));
      });

      try {
        // Initially pinned: Header is at the top of frame even at chat tail
        expect(lastFrame.split("\n")[0]).toMatch(/^╭/);
        expect(lastFrame).toContain("Sticky Toggle Session");
        expect(lastFrame).toContain("Scroll message 18");

        // Open /config, move down twice to Session header, toggle to "scroll with chat", and close
        await act(async () => {
          stdin.write("/config");
        });
        await act(async () => {
          stdin.write("\r");
          await new Promise((r) => setTimeout(r, 100));
        });
        await act(async () => {
          stdin.write("\u001b[B");
          stdin.write("\u001b[B");
          await new Promise((r) => setTimeout(r, 60));
        });
        await act(async () => {
          stdin.write("\r");
          await new Promise((r) => setTimeout(r, 100));
        });

        expect(localConfigStore.get().stickyHeader).toBe(false);
        expect(lastFrame).toContain("scroll with chat");

        await act(async () => {
          stdin.write("\u001b");
          await new Promise((r) => setTimeout(r, 120));
        });

        // Header moved into ChatStream and scrolled off the top at the tail
        expect(lastFrame).toContain("Scroll message 18");
        expect(lastFrame).not.toContain("Sticky Toggle Session");

        // PgUp scrolls back to the top where Header now lives
        for (let i = 0; i < 10; i += 1) {
          await act(async () => {
            stdin.write("\u001b[5~");
            await new Promise((r) => setTimeout(r, 30));
          });
        }
        await act(async () => {
          await new Promise((r) => setTimeout(r, 80));
        });
        expect(lastFrame).toContain("Sticky Toggle Session");
        expect(lastFrame).toContain("Scroll message 1");
      } finally {
        await act(async () => {
          instance.unmount();
          await instance.waitUntilExit().catch(() => {});
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps PromptInput and StatusLine visible on a 12-row (80-col) terminal across all 4 SettingsModal tabs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-settings-12row-"));
    try {
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      const statsStore = createLocalStatsStore(path.join(tmpDir, "stats.jsonl"));
      statsStore.recordTurn({
        ts: Date.now(),
        sessionId: "s-1",
        modelId: "gemini-2.5-pro",
        effort: "medium",
        usage: {
          inputTokens: 1000,
          outputTokens: 300,
          cachedReadTokens: 200,
          cachedWriteTokens: 0,
          thoughtTokens: 50,
          totalTokens: 1350,
        },
      });

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          contextUsage: { used: 300_000, size: 1_048_576 },
          entries: [{ id: "u-1", role: "user", text: "Existing prompt", toolCalls: [], blocks: [] }],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();

      const stdout = Object.assign(new PassThrough(), {
        isTTY: true,
        columns: 80,
        rows: 12,
      });
      let lastFrame = "";
      stdout.on("data", (chunk: Buffer) => {
        const text = stripVTControlCharacters(chunk.toString());
        if (text.trim().length > 0) {
          lastFrame = text;
        }
      });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });

      let instance!: ReturnType<typeof inkRender>;
      await act(async () => {
        instance = inkRender(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
            statsStore,
            appVersion: "0.1.0",
            agyVersion: "1.5.25",
          } as React.ComponentProps<typeof App>),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

      try {
        await act(async () => {
          stdin.write("/config");
        });
        await act(async () => {
          stdin.write("\r");
          await new Promise((resolve) => setTimeout(resolve, 120));
        });

        const assertVisibleIn12Rows = (expectedSnippet: string) => {
          const lines = lastFrame.split("\n");
          expect(lines.length).toBeLessThanOrEqual(12);
          expect(lastFrame).toContain(expectedSnippet);
          expect(lines[lines.length - 1]).toContain("Ctx:");
          expect(lines[lines.length - 2]).toMatch(/^╰─+╯$/);
          expect(lines[lines.length - 3]).toContain("> ");
        };

        // Config tab
        assertVisibleIn12Rows("Quota polling");

        // Config -> Usage
        await act(async () => {
          stdin.write("\u001b[C");
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
        assertVisibleIn12Rows("Session tokens");

        // Usage -> Stats
        await act(async () => {
          stdin.write("\u001b[C");
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
        assertVisibleIn12Rows("gemini-2.5-pro");

        // Stats -> Status
        await act(async () => {
          stdin.write("\u001b[C");
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
        assertVisibleIn12Rows("s-1");
      } finally {
        await act(async () => {
          instance.unmount();
          await instance.waitUntilExit().catch(() => {});
        });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps <Header /> above <Welcome /> when stickyHeader is false and there are no messages, and surfaces config write errors in banner", async () => {
    const brokenStore: LocalConfigStore = {
      get: () => ({ quotaEnabled: true, stickyHeader: false }),
      setQuotaEnabled: () => {
        throw new Error("quota write failed");
      },
      setDefaultEffort: () => {
        throw new Error("effort write failed");
      },
      setStickyHeader: () => {
        throw new Error("sticky write failed");
      },
      setAutoCompactOverride: () => {
        throw new Error("compact write failed");
      },
    };
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession({ title: "Empty Welcome Session", entries: [] }));
    store.setActiveSession("s-1");
    const client = makeMockClient();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          localConfigStore: brokenStore,
        }),
      );
    });

    const welcomeFrame = instance.lastFrame() ?? "";
    expect(welcomeFrame).toContain("Empty Welcome Session");
    expect(welcomeFrame).toContain("Type a message to start");

    await act(async () => {
      instance.stdin.write("/config");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    // Move down twice to Session header and toggle -> triggers setStickyHeader error in banner
    await act(async () => {
      instance.stdin.write("\u001b[B");
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Failed to save header setting: sticky write failed");
  });

  it("syncs Config tab 'Quota polling' row when quotaManager does not write to localConfigStore", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-quota-desync-"));
    try {
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      expect(localConfigStore.get().quotaEnabled).toBe(true);

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession());
      store.setActiveSession("s-1");
      const client = makeMockClient();
      const quotaManager = stubQuotaManager(); // decoupled from localConfigStore

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            quotaManager,
            localConfigStore,
          }),
        );
      });

      // Open /config: initially shows localConfigStore's true -> on
      await act(async () => {
        instance.stdin.write("/config");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(instance.lastFrame() ?? "").toContain("Quota polling: on");

      // Toggle Quota polling off via Config tab; localConfigStore still returns quotaEnabled: true
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(quotaManager.setEnabled).toHaveBeenCalledWith(false);
      expect(localConfigStore.get().quotaEnabled).toBe(true);
      expect(instance.lastFrame() ?? "").toContain("Quota polling: off");

      // Toggle back on via Config tab
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(quotaManager.setEnabled).toHaveBeenCalledWith(true);
      expect(instance.lastFrame() ?? "").toContain("Quota polling: on");

      // Close, run /quota off, then switch left to Config tab -> still shows off
      await act(async () => {
        instance.stdin.write("\u001b");
        await new Promise((r) => setTimeout(r, 40));
      });
      await act(async () => {
        instance.stdin.write("/quota off");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        instance.stdin.write("\u001b[D");
      });
      expect(instance.lastFrame() ?? "").toContain("Quota polling: off");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("/compact completion feedback & hints", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("sends exact /compact and /compact <args> text unchanged and appends context reduction feedback on end_turn", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        contextUsage: { used: 244_000, size: 1_048_576 },
      }),
    );
    store.setActiveSession("s-1");

    const client = makeMockClient({
      sendPrompt: vi.fn(async (sessionId: string) => {
        store.beginTurn(sessionId, "/compact");
        store.applySessionUpdate(sessionId, {
          sessionUpdate: "usage_update",
          used: 36_000,
          size: 1_048_576,
        });
        store.completeTurn(sessionId, "end_turn");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/compact");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.sendPrompt).toHaveBeenNthCalledWith(1, "s-1", "/compact");
    expect(instance.lastFrame() ?? "").toContain(
      "Conversation compacted · context 61% → 9%",
    );

    // Also preserves arguments verbatim: /compact focus on auth
    (client.sendPrompt as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (sessionId: string) => {
        store.beginTurn(sessionId, "/compact focus on auth");
        store.applySessionUpdate(sessionId, {
          sessionUpdate: "usage_update",
          used: 16_000,
          size: 1_048_576,
        });
        store.completeTurn(sessionId, "end_turn");
      },
    );

    await act(async () => {
      instance.stdin.write("/compact focus on auth");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(client.sendPrompt).toHaveBeenNthCalledWith(
      2,
      "s-1",
      "/compact focus on auth",
    );
    expect(instance.lastFrame() ?? "").toContain(
      "Conversation compacted · context 9% → 4%",
    );
  });

  it("does not append Conversation compacted when /compact is cancelled or rejects", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        contextUsage: { used: 244_000, size: 1_048_576 },
      }),
    );
    store.setActiveSession("s-1");

    const client = makeMockClient({
      sendPrompt: vi.fn(async (sessionId: string) => {
        store.beginTurn(sessionId, "/compact");
        store.completeTurn(sessionId, "cancelled");
      }),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 35 },
      );
    });

    await act(async () => {
      instance.stdin.write("/compact");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const entriesAfterCancel = store.getActiveSession()?.entries ?? [];
    expect(
      entriesAfterCancel.some((e) => e.text.includes("Conversation compacted")),
    ).toBe(false);

    // Rejecting sendPrompt also must not append Conversation compacted.
    (client.sendPrompt as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("rpc failed"),
    );

    await act(async () => {
      instance.stdin.write("/compact");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await Promise.resolve();
    });

    const entriesAfterReject = store.getActiveSession()?.entries ?? [];
    expect(
      entriesAfterReject.some((e) => e.text.includes("Conversation compacted")),
    ).toBe(false);
    expect(instance.lastFrame() ?? "").toContain("Failed to send prompt: rpc failed");
  });

  it("uses the launch-time auto-compact window for /compact feedback and clears pending /compact on Esc cancel", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-compact-override-"));
    try {
      const localConfigStore = createLocalConfigStore(path.join(tmpDir, "config.json"));
      localConfigStore.setAutoCompactOverride("600K");

      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          sessionId: "s-1",
          contextUsage: { used: 300_000, size: 1_048_576 },
        }),
      );
      store.setActiveSession("s-1");

      let resolvePrompt!: () => void;
      const client = makeMockClient({
        sendPrompt: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolvePrompt = resolve;
            }),
        ),
      });

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            localConfigStore,
            launchAutoCompact: parseAutoCompactOverride("600K"),
          }),
          { columns: 100, rows: 35 },
        );
      });

      // Start /compact -> pending
      await act(async () => {
        instance.stdin.write("/compact");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        store.beginTurn("s-1", "/compact");
        store.applySessionUpdate("s-1", {
          sessionUpdate: "usage_update",
          used: 60_000,
          size: 1_048_576,
        });
        store.completeTurn("s-1", "end_turn");
        resolvePrompt();
        await Promise.resolve();
      });
      expect(instance.lastFrame() ?? "").toContain(
        "Conversation compacted · context 50% → 10%",
      );

      // Start another /compact, then cancel via Esc before it settles
      await act(async () => {
        instance.stdin.write("/compact");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        store.beginTurn("s-1", "/compact");
      });
      await act(async () => {
        instance.stdin.write("\u001b");
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(client.cancelTurn).toHaveBeenCalledWith("s-1");
      await act(async () => {
        store.completeTurn("s-1", "end_turn");
        resolvePrompt();
        await Promise.resolve();
      });

      const compactMessages = (store.getActiveSession()?.entries ?? []).filter(
        (e) => e.role === "system" && e.text.includes("Conversation compacted"),
      );
      expect(compactMessages).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("mentions /compact in Welcome and StatusLine hints", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(Welcome, { mascotState: "idle", showMascot: false }),
        { columns: 100, rows: 10 },
      );
    });
    expect(instance.lastFrame() ?? "").toContain("/compact");
    expect(STATUS_HINTS.some((hint) => hint.includes("/compact"))).toBe(true);
  });
});

describe("Overlay mutual exclusion and Ctrl+C (Review Focus 5)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  async function mountWithContext(): Promise<{
    store: SessionStore;
    instance: ReturnType<typeof render>;
  }> {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      makeSession({
        contextUsage: { used: 300_000, size: 1_048_576 },
      }),
    );
    store.setActiveSession("s-1");
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: makeMockClient(),
          workspaceRoot: "/workspace/app",
        }),
        { columns: 100, rows: 35 },
      );
    });
    return { store, instance };
  }

  it("Ctrl+C with /config open arms exit and keeps Settings open (draft guard is covered in use-ctrl-c-exit.test.tsx)", async () => {
    const { instance } = await mountWithContext();
    await act(async () => {
      instance.stdin.write("/config");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Status | Config");
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Press Ctrl+C again to exit");
    expect(frame).toContain("Status | Config");
  });

  it("renders a permission request that arrives while /context is open exactly as before the Overlay refactor", async () => {
    const { store, instance } = await mountWithContext();
    await act(async () => {
      instance.stdin.write("/context");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      store.setPendingPermission("s-1", {
        sessionId: "s-1",
        toolCallId: "tc-perm-1",
        title: "Run shell command",
        name: "bash",
        rawInput: { command: "ls" },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      });
    });
    const frame = stripVTControlCharacters(instance.lastFrame() ?? "");
    // Frame captured from the pre-refactor App: the open overlay keeps precedence
    // over the arriving permission modal (header shows Needs Approval).
    const expectedFrame = [
      "╭──────────────────────────────────────────────────────────────────────────────────────────────────╮",
      "│ Supergravity · Main session                                                       Needs Approval │",
      "│ Model: Gemini 2.5 Pro                                                                            │",
      "│ Mode: Default  |  Thinking: Medium                                                               │",
      "│ CWD: /workspace/app                                                                              │",
      "│ ← Sessions  /model  /mode  /thought  PgUp/PgDn Scroll  Esc Cancel                                │",
      "╰──────────────────────────────────────────────────────────────────────────────────────────────────╯",
      "",
      "                                            Supergravity",
      "                Type a message to start · / for commands · /compact · ← for sessions",
      "",
      "╭──────────────────────────────────────────────────────────────────────────────────────────────────╮",
      "│ Context Usage — Gemini 2.5 Pro                                                         Esc Close │",
      "│                                                                                                  │",
      "│ █████████████████░░░  Used: 300,000 / 1,048,576 tokens (28.6%)                                   │",
      "│ ░░░┆░░░░░░░░░░░░░░░░  Free: 748,576 tokens (71.4%)                                               │",
      "│ ░░░░░░░░░░░░░░░░░░░░  75% of auto-compact (400K) · model window 1M                               │",
      "│                                                                                                  │",
      "│ Last turn: No completed turns yet                                                                │",
      "╰──────────────────────────────────────────────────────────────────────────────────────────────────╯",
      "╭──────────────────────────────────────────────────────────────────────────────────────────────────╮",
      "│ >  Type a message or /command... (\\ + Enter for a new line)                                      │",
      "╰──────────────────────────────────────────────────────────────────────────────────────────────────╯",
      " ← sessions · /help · Ctrl+C×2 exit                                                        Ctx: 75%",
    ].join("\n");
    expect(frame).toBe(expectedFrame);
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(instance.lastFrame() ?? "").toContain("Allow once");
  });
});

describe("App /reload", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  async function typeSlash(instance: ReturnType<typeof render>, text: string) {
    await act(async () => {
      instance.stdin.write(text);
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }

  it("/reload reloads the active session and sends no prompt", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await typeSlash(instance, "/reload");
    expect(client.reloadSession).toHaveBeenCalledWith("s-1");
    expect(client.sendPrompt).not.toHaveBeenCalled();
  });

  it("/reload with no active session shows No active session", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const client = makeMockClient();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await typeSlash(instance, "/reload");
    expect(client.reloadSession).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("No active session");
  });

  it("/reload surfaces the in-flight rejection as a banner", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({
      reloadSession: vi.fn(async () => {
        throw new Error("Wait for the turn to finish before /reload");
      }),
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await typeSlash(instance, "/reload");
    expect(instance.lastFrame() ?? "").toContain("Wait for the turn to finish before /reload");
  });
  describe("/focus", () => {
    it("toggles chatDetail, persists each time and prints a system line", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-focus-"));
      try {
        const cfgPath = path.join(tmpDir, "config.json");
        const localConfigStore = createLocalConfigStore(cfgPath);
        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(makeSession());
        store.setActiveSession("s-1");
        const client = makeMockClient();
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(App, {
              store,
              client,
              workspaceRoot: "/workspace/app",
              localConfigStore,
            } as React.ComponentProps<typeof App>),
          );
        });
        await typeSlash(instance, "/focus");
        await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
        expect(localConfigStore.get().chatDetail).toBe("focused");
        expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).chatDetail).toBe("focused");
        expect(instance.lastFrame() ?? "").toContain("Chat view: focused");
        await typeSlash(instance, "/focus");
        await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
        expect(localConfigStore.get().chatDetail).toBe("detailed");
        expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).chatDetail).toBe("detailed");
        expect(instance.lastFrame() ?? "").toContain("Chat view: detailed");
        expect(client.sendPrompt).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("/remote-control", () => {
    async function open(rc: unknown) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession());
      store.setActiveSession("s-1");
      const client = makeMockClient();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, { store, client, workspaceRoot: "/workspace/app", remoteControl: rc as never }),
        );
      });
      return { instance, client, store };
    }
    const status = (state: "active" | "inactive", instanceName?: string) => ({
      state,
      ...(instanceName ? { instanceName } : {}),
      checkedAt: 1,
    });
    const rcWith = (over: Record<string, unknown>) => ({
      getLast: () => null,
      subscribe: () => () => {},
      refreshIfStale: async () => {},
      ...over,
    });

    it("defaults to status and writes a system line without sending a prompt", async () => {
      const statusFn = vi.fn(async () => status("active", "laptop"));
      const { instance, client } = await open(rcWith({ status: statusFn }));
      await typeSlash(instance, "/remote-control");
      await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
      expect(statusFn).toHaveBeenCalledTimes(1);
      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").toContain("Remote control: active (instance laptop)");
    });

    it("start forwards --name and --session", async () => {
      const start = vi.fn(async () => status("active"));
      const { instance } = await open(rcWith({ start }));
      await typeSlash(instance, "/remote-control start --name laptop --session");
      await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
      expect(start).toHaveBeenCalledWith({ name: "laptop", session: true });
    });

    it("shows errors in the banner and rejects bad usage", async () => {
      const stop = vi.fn(async () => { throw new Error("agy remote-control timed out"); });
      const { instance } = await open(rcWith({ stop }));
      await typeSlash(instance, "/remote-control stop");
      await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
      expect(instance.lastFrame() ?? "").toContain("agy remote-control timed out");
      await typeSlash(instance, "/remote-control bogus");
      await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
      expect(instance.lastFrame() ?? "").toContain("Usage: /remote-control");
      expect(stop).toHaveBeenCalledTimes(1);
    });
  });

  describe("/logout", () => {
    const info = (canLogout: boolean) => ({
      authMethods: [],
      canLogout,
      sessionCapabilities: { fork: true, resume: true, additionalDirectories: true },
    });
    async function open(canLogout: boolean, logout = vi.fn(async () => "Logged out of agy. Run agy to log in again, then restart sgy.")) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession());
      store.setActiveSession("s-1");
      store.setAgentInfo(info(canLogout));
      const client = makeMockClient({ logout });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }));
      });
      await typeSlash(instance, "/logout");
      return { instance, client, logout };
    }
    const press = async (instance: ReturnType<typeof render>, key: string) => {
      await act(async () => {
        instance.stdin.write(key);
        await new Promise((r) => setTimeout(r, 100));
      });
    };

    it("n cancels without any request", async () => {
      const { instance, logout } = await open(true);
      expect(instance.lastFrame() ?? "").toContain("Log out of agy? y/N");
      await press(instance, "n");
      expect(logout).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").not.toContain("Log out of agy? y/N");
    });

    it("y logs out once and shows the banner", async () => {
      const { instance, logout, client } = await open(true);
      await press(instance, "y");
      expect(logout).toHaveBeenCalledTimes(1);
      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").toContain("Logged out of agy. Run agy to log in again, then restart sgy.");
    });

    it("shows the error banner when logout fails", async () => {
      const { instance } = await open(true, vi.fn(async () => { throw new Error("boom"); }));
      await press(instance, "y");
      expect(instance.lastFrame() ?? "").toContain("boom");
    });

    it("explains when agy cannot log out over ACP", async () => {
      const { instance, logout } = await open(false);
      expect(instance.lastFrame() ?? "").toContain("This agy version doesn't support logout over ACP");
      expect(instance.lastFrame() ?? "").not.toContain("y/N");
      expect(logout).not.toHaveBeenCalled();
    });

    it("second /logout after a successful logout shows the banner without reopening confirmation or re-sending logout", async () => {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession());
      store.setActiveSession("s-1");
      store.setAgentInfo(info(true));
      let loggedOut = false;
      const logout = vi.fn(async () => {
        loggedOut = true;
        return "Logged out of agy. Run agy to log in again, then restart sgy.";
      });
      const client = makeMockClient({ logout, isLoggedOut: () => loggedOut } as Partial<AcpClientLike>);
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }));
      });
      await typeSlash(instance, "/logout");
      await press(instance, "y");
      expect(logout).toHaveBeenCalledTimes(1);

      await typeSlash(instance, "/logout");
      expect(instance.lastFrame() ?? "").not.toContain("Log out of agy? y/N");
      expect(instance.lastFrame() ?? "").toContain("Logged out of agy. Run agy to log in again, then restart sgy.");
      expect(logout).toHaveBeenCalledTimes(1);
    });
  });

  it("/fork forks the active session, activates the copy and sends no prompt", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({
      forkSession: vi.fn(async () => {
        store.upsertSession(makeSession({ sessionId: "s-fork" }));
        return "s-fork";
      }),
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await typeSlash(instance, "/fork");
    expect(client.forkSession).toHaveBeenCalledWith("s-1");
    expect(store.getActiveSession()?.sessionId).toBe("s-fork");
    expect(client.sendPrompt).not.toHaveBeenCalled();
  });

  it("/fork shows the rejection as a banner", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(makeSession());
    store.setActiveSession("s-1");
    const client = makeMockClient({
      forkSession: vi.fn(async () => {
        throw new Error("This agy version can't fork sessions");
      }),
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      );
    });
    await typeSlash(instance, "/fork");
    expect(instance.lastFrame() ?? "").toContain("This agy version can't fork sessions");
  });

  describe("/add-dir", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adddir-"));
    const sub = path.join(tmp, "sub");
    fs.mkdirSync(sub);

    async function mountAddDir(sessionOverrides: Partial<SessionState> = {}) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession({ cwd: tmp, ...sessionOverrides }));
      store.setActiveSession("s-1");
      const client = makeMockClient();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(App, { store, client, workspaceRoot: tmp }));
      });
      return { store, client, instance };
    }

    it("with no args shows usage", async () => {
      const { client, instance } = await mountAddDir();
      await typeSlash(instance, "/add-dir ");
      expect(instance.lastFrame() ?? "").toContain("Usage: /add-dir <path>");
      expect(client.addDirectory).not.toHaveBeenCalled();
    });

    it("rejects a missing path", async () => {
      const { client, instance } = await mountAddDir();
      await typeSlash(instance, "/add-dir nope");
      expect(instance.lastFrame() ?? "").toContain("Not a directory: nope");
      expect(client.addDirectory).not.toHaveBeenCalled();
    });

    it("resolves a relative path against the workspace and adds it", async () => {
      const { client, instance } = await mountAddDir();
      await typeSlash(instance, "/add-dir sub");
      expect(client.addDirectory).toHaveBeenCalledWith("s-1", sub);
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("expands ~ to the home directory", async () => {
      const { client, instance } = await mountAddDir();
      await typeSlash(instance, "/add-dir ~");
      expect(client.addDirectory).toHaveBeenCalledWith("s-1", os.homedir());
    });

    it("shows a banner and keeps state when addDirectory rejects", async () => {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession({ cwd: tmp }));
      store.setActiveSession("s-1");
      const client = makeMockClient({
        addDirectory: vi.fn(async () => {
          throw new Error("resume boom");
        }),
      });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(App, { store, client, workspaceRoot: tmp }));
      });
      await typeSlash(instance, "/add-dir sub");
      expect(client.addDirectory).toHaveBeenCalledWith("s-1", sub);
      expect(instance.lastFrame() ?? "").toContain("resume boom");
      expect(store.getSession("s-1")?.additionalDirectories ?? []).toEqual([]);
    });

    it("ignores duplicates with an Already added notice", async () => {
      const { client, instance } = await mountAddDir({ additionalDirectories: [sub] });
      await typeSlash(instance, "/add-dir sub");
      expect(client.addDirectory).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").toContain("Already added");
    });
  });

  describe("App /permissions and /plan", () => {
    async function mountSession(sessionOverrides: Partial<SessionState> = {}) {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(makeSession(sessionOverrides));
      store.setActiveSession("s-1");
      const client = makeMockClient();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
        );
      });
      return { store, client, instance };
    }

    it("/permissions opens ConfigPicker kind=mode identically to /mode", async () => {
      const { client, instance } = await mountSession();
      await typeSlash(instance, "/permissions");
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("Select Mode");
      expect(frame).toContain("Default");
      expect(frame).toContain("Plan");
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("/plan with no args calls setConfigOption(sessionId, 'mode', 'plan') and does not sendPrompt", async () => {
      const { client, instance } = await mountSession();
      await typeSlash(instance, "/plan");
      expect(client.setConfigOption).toHaveBeenCalledWith("s-1", "mode", "plan");
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("/plan when plan is not in availableModes sets banner and does not call setConfigOption or sendPrompt", async () => {
      const { client, instance } = await mountSession({
        availableModes: [{ id: "default", name: "Default" }],
      });
      await typeSlash(instance, "/plan");
      expect(instance.lastFrame() ?? "").toContain("Plan mode isn't available in this session");
      expect(client.setConfigOption).not.toHaveBeenCalled();
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("/plan refactor auth forwards unchanged when plan is advertised", async () => {
      const { client, instance } = await mountSession({
        availableCommands: [{ name: "plan", description: "Plan a task" }],
      });
      await typeSlash(instance, "/plan refactor auth");
      expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "/plan refactor auth");
      expect(client.setConfigOption).not.toHaveBeenCalled();
    });

    it("/plan refactor auth appends Unknown command: /plan when plan is not advertised", async () => {
      const { client, instance } = await mountSession({
        availableCommands: [{ name: "compact", description: "Compact context" }],
      });
      await typeSlash(instance, "/plan refactor auth");
      expect(instance.lastFrame() ?? "").toContain("Unknown command: /plan");
      expect(client.sendPrompt).not.toHaveBeenCalled();
      expect(client.setConfigOption).not.toHaveBeenCalled();
    });
  });

  describe("App /copy", () => {
    it("/copy with 1 plain assistant reply writes it via writeClipboardText and displays Copied to clipboard in StatusLine", async () => {
      const writeClipboardText = vi.fn(async () => {});
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          entries: [
            { id: "u1", role: "user", text: "hi", toolCalls: [], blocks: [] },
            { id: "a1", role: "assistant", text: "Plain answer", toolCalls: [], blocks: [] },
          ],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            writeClipboardText,
          }),
        );
      });

      await typeSlash(instance, "/copy");
      await act(async () => {
        await Promise.resolve();
      });

      expect(writeClipboardText).toHaveBeenCalledWith("Plain answer");
      expect(instance.lastFrame() ?? "").toContain("Copied to clipboard");
      expect(client.sendPrompt).not.toHaveBeenCalled();
    });

    it("/copy with fenced code blocks opens CopyPicker; choosing a code block copies only its body and shows Copied to clipboard", async () => {
      const writeClipboardText = vi.fn(async () => {});
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(
        makeSession({
          entries: [
            {
              id: "a1",
              role: "assistant",
              text: "Try this:\n```ts\nconst x = 42;\n```",
              toolCalls: [],
              blocks: [],
            },
          ],
        }),
      );
      store.setActiveSession("s-1");
      const client = makeMockClient();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
            writeClipboardText,
          }),
        );
      });

      await typeSlash(instance, "/copy");
      const pickerFrame = instance.lastFrame() ?? "";
      expect(pickerFrame).toContain("Last response");
      expect(pickerFrame).toContain("Code block #1 (ts)");

      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(writeClipboardText).toHaveBeenCalledWith("const x = 42;");
      expect(instance.lastFrame() ?? "").toContain("Copied to clipboard");
    });
  });

  describe("App /init", () => {
    it("without AGENTS.md, /init immediately calls client.sendPrompt(sessionId, INIT_PROMPT) once", async () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-init-none-"));
      try {
        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(makeSession({ cwd: workspace }));
        store.setActiveSession("s-1");
        const client = makeMockClient();
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(App, { store, client, workspaceRoot: workspace }),
          );
        });

        await typeSlash(instance, "/init");
        expect(client.sendPrompt).toHaveBeenCalledTimes(1);
        expect(client.sendPrompt).toHaveBeenCalledWith("s-1", INIT_PROMPT);
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    });

    it("with AGENTS.md, /init opens InitConfirm and waits for y; n cancels", async () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-init-exists-"));
      fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# Existing\n");
      try {
        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(makeSession({ cwd: workspace }));
        store.setActiveSession("s-1");
        const client = makeMockClient();
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(App, { store, client, workspaceRoot: workspace }),
          );
        });

        await typeSlash(instance, "/init");
        expect(instance.lastFrame() ?? "").toContain("AGENTS.md already exists. Update it with /init? y/N");
        expect(client.sendPrompt).not.toHaveBeenCalled();

        await act(async () => {
          instance.stdin.write("n");
        });
        expect(client.sendPrompt).not.toHaveBeenCalled();
        expect(instance.lastFrame() ?? "").not.toContain("AGENTS.md already exists. Update it with /init? y/N");

        await typeSlash(instance, "/init");
        expect(instance.lastFrame() ?? "").toContain("AGENTS.md already exists. Update it with /init? y/N");
        expect(client.sendPrompt).not.toHaveBeenCalled();

        await act(async () => {
          instance.stdin.write("y");
        });
        expect(client.sendPrompt).toHaveBeenCalledTimes(1);
        expect(client.sendPrompt).toHaveBeenCalledWith("s-1", INIT_PROMPT);
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    });

    it("while a turn is running, /init shows wait banner and sends nothing", async () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-init-busy-"));
      try {
        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(makeSession({ cwd: workspace, status: "working" }));
        store.setActiveSession("s-1");
        const client = makeMockClient();
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(App, { store, client, workspaceRoot: workspace }),
          );
        });

        await typeSlash(instance, "/init");
        expect(client.sendPrompt).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    });

    it("normal user prompts remain unchanged with zero wrapper text", async () => {
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-init-normal-"));
      try {
        const store = new SessionStore({ badgeThrottleMs: 0 });
        store.upsertSession(makeSession({ cwd: workspace }));
        store.setActiveSession("s-1");
        const client = makeMockClient();
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(App, { store, client, workspaceRoot: workspace }),
          );
        });

        await act(async () => {
          instance.stdin.write("explain this codebase");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        expect(client.sendPrompt).toHaveBeenCalledTimes(1);
        expect(client.sendPrompt).toHaveBeenCalledWith("s-1", "explain this codebase");
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    });
  });
});
