import { spawn as nodeSpawn, type ChildProcess, type spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyTransport, createLoggedStream } from "../../src/acp/transport.js";
import {
  AcpClient,
  checkAgyAvailability,
  normalizePermissionContent,
} from "../../src/acp/client.js";
import { PermissionBroker } from "../../src/acp/permissions.js";
import { createDebugLogger } from "../../src/acp/debug-log.js";
import {
  buildDelegateTaskTool,
  OrchestratorMcpServer,
  type DelegateTaskArgs,
} from "../../src/acp/mcp-server.js";
import { runMcpShim } from "../../src/acp/mcp-shim.js";
import { formatStartupError } from "../../src/acp/startup-errors.js";
import { restoreSessionSettings } from "../../src/acp/session-settings.js";
import * as sessionSettings from "../../src/acp/session-settings.js";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import { DEFAULT_ORCHESTRATOR_CONFIG } from "../../src/store/local-config.js";
import { createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { createSessionState, SessionStore } from "../../src/store/session-store.js";
import {
  createConnectedClient,
  defaultSessionNewPayload,
  FakeAgyServer,
  FakeChildProcess,
  type RpcMessage,
} from "../helpers/fake-agy.js";

const asSpawn = (
  fn: (cmd: string, args: readonly string[], opts?: unknown) => unknown,
): typeof spawn => fn as unknown as typeof spawn;

const RELOAD_FIXTURE = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../fixtures/acp/load-after-external-turn.json"),
    "utf8",
  ),
) as { updates: Array<{ params: Record<string, unknown> }> };

const FORK_FIXTURE = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../fixtures/acp/fork-and-resume.json"),
    "utf8",
  ),
) as {
  initialize: { agentCapabilities: Record<string, unknown> };
  forkLoadUpdates: Array<{ params: Record<string, unknown> }>;
};

describe("checkAgyAvailability & startup error mapping", () => {
  it("accepts agy >= 1.5.0 with version and rejects failures or older versions", async () => {
    const ok = await checkAgyAvailability(
      asSpawn((_cmd, args) => {
        expect(args).toEqual(["acp", "--help"]);
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write("agy 1.5.25\nUsage: agy acp\n");
          child.exitCode = 0;
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child as unknown as ChildProcess;
      }),
    );
    expect(ok).toEqual({ ok: true, version: "1.5.25" });

    const old = await checkAgyAvailability(
      asSpawn(() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write("agy 1.4.2\n");
          child.exitCode = 0;
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child as unknown as ChildProcess;
      }),
    );
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.error).toMatch(/1\.5\.0/);

    const missing = await checkAgyAvailability(
      asSpawn(() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => child.emit("error", new Error("spawn agy ENOENT")));
        return child as unknown as ChildProcess;
      }),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/ENOENT.*1\.5\.0/);

    const syncThrow = await checkAgyAvailability(
      asSpawn(() => {
        throw new Error("EACCES boom");
      }),
    );
    expect(syncThrow.ok).toBe(false);
    if (!syncThrow.ok) expect(syncThrow.error).toContain("Unable to launch");
  });

  it("maps auth errors without false-matching words like designing or signing", () => {
    expect(formatStartupError({ code: -32000, message: "nope" }).message).toContain(
      "agy acp --login",
    );
    expect(formatStartupError(new Error("Please sign in")).message).toContain("agy acp --login");
    expect(formatStartupError(new Error("Error designing schema"), "signing failed").message).toBe(
      "Failed to start 'agy acp': Error designing schema (signing failed)",
    );
    const once = formatStartupError({ code: -32000, message: "nope" });
    expect(formatStartupError(once).message).toBe(once.message);
    const onceGeneric = formatStartupError(new Error("boom"), "stderr line");
    expect(formatStartupError(onceGeneric, "stderr line").message).toBe(onceGeneric.message);
  });
});

describe("ACP protocol & AcpClient", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  const track = (client: AcpClient, server?: FakeAgyServer): AcpClient => {
    cleanups.push(async () => {
      await client.stop();
      if (server) expect(server.invariantErrors).toEqual([]);
    });
    return client;
  };

  it("rewrites frozen session notifications without modifying the source", async () => {
    const notification = Object.freeze({
      jsonrpc: "2.0" as const,
      method: "session/update",
      params: {},
    });
    const stream = createLoggedStream({
      readable: new ReadableStream({ start(controller) {
        controller.enqueue(notification);
        controller.close();
      } }),
      writable: new WritableStream(),
    }, createDebugLogger({ enabled: false }));
    expect((await stream.readable.getReader().read()).value).toMatchObject({
      method: "_supergravity/session_update",
    });
    expect(notification.method).toBe("session/update");
  });

  it("forwards a custom environment without an auto-compact override", async () => {
    const server = new FakeAgyServer();
    const transport = new AgyTransport();
    try {
      await transport.spawnAndInitialize({
        isolated: false,
        spawnFn: server.spawnFn,
        debugLogger: createDebugLogger({ enabled: false }),
        appVersion: "test",
        env: { TEST_AGY_ENV: "present", BROWSER: "true" },
        onSessionUpdate: () => {},
        onRequestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        onUnexpectedExit: () => {},
        isStopped: () => false,
      });
      expect(server.spawnCalls[0]?.opts).toMatchObject({
        env: { TEST_AGY_ENV: "present", BROWSER: "false", AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      });
    } finally {
      transport.teardown(true);
      expect(server.invariantErrors).toEqual([]);
    }
  });

  it("waits for a concurrent stop before starting a fresh child", async () => {
    const { client, server } = createConnectedClient(
      {},
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    track(client, server);
    await client.start();
    await client.createSession(process.cwd());
    const stopping = client.stop();
    const starting = client.start();
    await Promise.all([stopping, starting]);
    expect(server.children).toHaveLength(2);
    expect(server.children[0]?.killed).toBe(true);
    expect(server.children[1]?.killed).toBe(false);
    await client.createSession(process.cwd());
    const sessionRequests = server.requests.filter(({ method }) => method === "session/new");
    expect(sessionRequests.map(({ params }) => params.mcpServers)).toEqual([
      [expect.objectContaining({ name: "supergravity-orchestrator" })],
      [expect.objectContaining({ name: "supergravity-orchestrator" })],
    ]);
  });

  it("reports initialize failure to start callers waiting for crash recovery", async () => {
    let failInitialize: (() => void) | undefined;
    const { client, server, store } = createConnectedClient({
      onMessage(msg, child, index) {
        if (index !== 1 || msg.method !== "initialize") return false;
        failInitialize = () => child.respondError(msg.id!, -32603, "recovery initialize failed");
        return true;
      },
    });
    track(client, server);
    await client.start();
    const sessionId = await client.createSession(process.cwd());
    server.children[0]!.crash(1);
    await vi.waitFor(() => expect(failInitialize).toBeDefined());
    const starting = expect(client.start()).rejects.toThrow("recovery initialize failed");
    failInitialize!();
    await starting;
    await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("error"));
    expect(server.children).toHaveLength(2);
  });

  it("terminates a child if stop interrupts its initialize request", async () => {
    const { client, server } = createConnectedClient({
      onMessage(msg) {
        return msg.method === "initialize";
      },
    });
    track(client, server);
    const started = Promise.allSettled([client.start()]);
    await vi.waitFor(() => expect(server.requests[0]?.method).toBe("initialize"));
    await client.stop();
    expect(await started).toMatchObject([{ status: "rejected" }]);
    expect(server.children[0]?.killed).toBe(true);
  });

  it("cancels an already-aborted permission without creating a pending prompt", async () => {
    const store = new SessionStore();
    const broker = new PermissionBroker(store);
    const response = broker.handleRequest(
      { sessionId: "aborted", toolCall: { toolCallId: "tool" }, options: [] },
      AbortSignal.abort(),
    );
    const first = await Promise.race([response, Promise.resolve("pending")]);
    expect(first).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("queues overlapping permission requests in FIFO order, promotes on resolve, and removes only an aborted entry", async () => {
    const store = new SessionStore();
    store.upsertSession({
      sessionId: "s-q",
      cwd: "/proj",
      additionalDirectories: [],
      status: "working",
      modelId: "",
      availableModels: [],
      modeId: "",
      availableModes: [],
      thoughtLevel: "",
      availableThoughtLevels: [],
      availableCommands: [],
      entries: [],
      activeTurn: null,
      taskSteps: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    });
    const broker = new PermissionBroker(store);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ac3 = new AbortController();

    const p1 = broker.handleRequest(
      {
        sessionId: "s-q",
        toolCall: { toolCallId: "tc-1", title: "First" },
        options: [{ optionId: "allow_1", name: "Allow 1", kind: "allow_once" }],
      },
      ac1.signal,
    );
    const p2 = broker.handleRequest(
      {
        sessionId: "s-q",
        toolCall: { toolCallId: "tc-2", title: "Second" },
        options: [{ optionId: "allow_2", name: "Allow 2", kind: "allow_once" }],
      },
      ac2.signal,
    );
    const p3 = broker.handleRequest(
      {
        sessionId: "s-q",
        toolCall: { toolCallId: "tc-3", title: "Third" },
        options: [{ optionId: "allow_3", name: "Allow 3", kind: "allow_once" }],
      },
      ac3.signal,
    );

    expect(store.getSession("s-q")?.pendingPermission).toMatchObject({
      toolCallId: "tc-1",
      queuePosition: 1,
      queueLength: 3,
    });
    expect(await Promise.race([p1, Promise.resolve("pending")])).toBe("pending");
    expect(await Promise.race([p2, Promise.resolve("pending")])).toBe("pending");
    expect(await Promise.race([p3, Promise.resolve("pending")])).toBe("pending");

    // Aborting only the middle request cancels it and updates the head's queueLength.
    ac2.abort();
    expect(await p2).toEqual({ outcome: { outcome: "cancelled" } });
    expect(store.getSession("s-q")?.pendingPermission).toMatchObject({
      toolCallId: "tc-1",
      queuePosition: 1,
      queueLength: 2,
    });

    // Answering the head promotes the next queued request.
    broker.resolve("s-q", { outcome: "selected", optionId: "allow_1" });
    expect(await p1).toEqual({ outcome: { outcome: "selected", optionId: "allow_1" } });
    expect(store.getSession("s-q")?.pendingPermission).toMatchObject({
      toolCallId: "tc-3",
      queuePosition: 1,
      queueLength: 1,
    });

    // Answering the last request clears pendingPermission.
    broker.resolve("s-q", { outcome: "selected", optionId: "allow_3" });
    expect(await p3).toEqual({ outcome: { outcome: "selected", optionId: "allow_3" } });
    expect(store.getSession("s-q")?.pendingPermission).toBeNull();
  });

  it("drops an answer meant for a request that is no longer at the head of the queue", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(createSessionState("s-stale", "/proj"));
    const broker = new PermissionBroker(store);
    const ask = (id: string, signal: AbortSignal) =>
      broker.handleRequest(
        {
          sessionId: "s-stale",
          toolCall: { toolCallId: id, title: id },
          options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
        },
        signal,
      );
    const firstAbort = new AbortController();
    const first = ask("tc-1", firstAbort.signal);
    const second = ask("tc-2", new AbortController().signal);
    const shown = store.getSession("s-stale")!.pendingPermission!.requestId;

    firstAbort.abort();
    expect(await first).toEqual({ outcome: { outcome: "cancelled" } });
    broker.resolve("s-stale", { outcome: "selected", optionId: "allow_once" }, shown);
    expect(await Promise.race([second, Promise.resolve("pending")])).toBe("pending");

    const next = store.getSession("s-stale")!.pendingPermission!;
    expect(next.toolCallId).toBe("tc-2");
    broker.resolve("s-stale", { outcome: "selected", optionId: "allow_once" }, next.requestId);
    expect(await second).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
  });

  it("strips terminal controls from session/list titles", async () => {
    const { client, server } = createConnectedClient({
      onSessionList: (msg, child) =>
        child.respond(msg.id!, {
          sessions: [{ sessionId: "s-x", cwd: "/proj", title: "Past\u001b]52;c;aGk=\u0007 \u001b[31mwork" }],
        }),
    });
    track(client, server);
    await client.start();
    expect(await client.listSessions()).toEqual([
      { sessionId: "s-x", cwd: "/proj", title: "Past work" },
    ]);
  });

  it("answers overlapping session/request_permission calls independently and cancels all queued requests on cancelTurn", async () => {
    const promptIds = new Map<string, number | string>();
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        const text = (msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "";
        promptIds.set(sid, msg.id!);
        if (text === "two-approve") {
          child.requestClient("perm-a", "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: "tc-a", title: "Run A", name: "bash" },
            options: [{ optionId: "allow_a", name: "Allow A", kind: "allow_once" }],
          });
          child.requestClient("perm-b", "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: "tc-b", title: "Run B", name: "bash" },
            options: [{ optionId: "reject_b", name: "Reject B", kind: "reject_once" }],
          });
        } else if (text === "two-cancel") {
          child.requestClient("perm-c", "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: "tc-c", title: "Run C", name: "bash" },
            options: [{ optionId: "allow_c", name: "Allow C", kind: "allow_once" }],
          });
          child.requestClient("perm-d", "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: "tc-d", title: "Run D", name: "bash" },
            options: [{ optionId: "allow_d", name: "Allow D", kind: "allow_once" }],
          });
        }
      },
      onSessionCancel: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        const id = promptIds.get(sid);
        if (id !== undefined) {
          promptIds.delete(sid);
          child.respond(id, { stopReason: "cancelled" });
        }
      },
    });
    track(client, server);
    await client.start();
    const sid = await client.createSession("/proj");

    const turn1 = client.sendPrompt(sid, "two-approve");
    await vi.waitFor(() =>
      expect(store.getSession(sid)?.pendingPermission).toMatchObject({
        toolCallId: "tc-a",
        queuePosition: 1,
        queueLength: 2,
      }),
    );

    client.resolvePermission(sid, { outcome: "selected", optionId: "allow_a" });
    await vi.waitFor(() =>
      expect(server.clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-a",
        result: { outcome: { outcome: "selected", optionId: "allow_a" } },
      }),
    );
    expect(store.getSession(sid)?.pendingPermission).toMatchObject({
      toolCallId: "tc-b",
      queuePosition: 1,
      queueLength: 1,
    });

    client.resolvePermission(sid, { outcome: "selected", optionId: "reject_b" });
    await vi.waitFor(() =>
      expect(server.clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-b",
        result: { outcome: { outcome: "selected", optionId: "reject_b" } },
      }),
    );
    expect(store.getSession(sid)?.pendingPermission).toBeNull();
    server.children[0]!.respond(promptIds.get(sid)!, { stopReason: "end_turn" });
    await turn1;

    // Interrupting cancels ALL queued permission requests for the session.
    const turn2 = client.sendPrompt(sid, "two-cancel");
    await vi.waitFor(() =>
      expect(store.getSession(sid)?.pendingPermission).toMatchObject({
        toolCallId: "tc-c",
        queuePosition: 1,
        queueLength: 2,
      }),
    );
    await client.cancelTurn(sid);
    await turn2;
    await vi.waitFor(() => {
      expect(server.clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-c",
        result: { outcome: { outcome: "cancelled" } },
      });
      expect(server.clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-d",
        result: { outcome: { outcome: "cancelled" } },
      });
    });
    expect(store.getSession(sid)?.pendingPermission).toBeNull();
  });

  it("retains the latest override supplied during a restart", async () => {
    const { client, server } = createConnectedClient();
    track(client, server);
    await client.start();
    const restarting = client.restart();
    expect(client.restart({ autoCompactOverride: parseAutoCompactOverride("600k")! })).toBe(restarting);
    await restarting;
    expect(server.spawnCalls[1]?.opts).toMatchObject({
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "600K" },
    });
  });

  it("applies a changed restart override received after the child has spawned", async () => {
    let finishInitialize: (() => void) | undefined;
    const { client, server } = createConnectedClient({
      onMessage(msg, child, index) {
        if (index !== 1 || msg.method !== "initialize") return false;
        finishInitialize = () => child.respond(msg.id!, { protocolVersion: 1 });
        return true;
      },
    });
    track(client, server);
    await client.start();
    const restarting = client.restart();
    await vi.waitFor(() => expect(finishInitialize).toBeDefined());
    const updating = client.restart({ autoCompactOverride: parseAutoCompactOverride("500k")! });
    expect(client.restart({ autoCompactOverride: parseAutoCompactOverride("600k")! })).toBe(updating);
    finishInitialize!();
    await Promise.all([restarting, updating]);
    expect(server.spawnCalls[2]?.opts).toMatchObject({
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "600K" },
    });
    expect(server.children).toHaveLength(3);
  });

  it("rejects restart requests during shutdown", async () => {
    const { client, server } = createConnectedClient();
    track(client, server);
    await client.start();
    const stopping = client.stop();
    await expect(client.restart()).rejects.toThrow("stopping");
    await stopping;
    expect(server.children).toHaveLength(1);
  });

  it("rejects a restart interrupted by shutdown", async () => {
    const { client, server } = createConnectedClient();
    track(client, server);
    await client.start();
    const restarting = expect(client.restart()).rejects.toThrow("stopped");
    await client.stop();
    await restarting;
    expect(server.children).toHaveLength(1);
  });

  it("waits for the session replay before sending a prompt after a crash", async () => {
    let finishLoad: (() => void) | undefined;
    const { client, server } = createConnectedClient({
      onMessage(msg, child, index) {
        if (index === 1 && msg.method === "session/load") {
          finishLoad = () => child.respond(msg.id!, {});
          return true;
        }
        return false;
      },
    });
    track(client, server);
    await client.start();
    const sessionId = await client.createSession(process.cwd());
    server.children[0]!.crash(1);
    const prompt = client.sendPrompt(sessionId, "after recovery");
    const settled = Promise.allSettled([prompt]);
    await vi.waitFor(() => expect(finishLoad).toBeDefined());
    expect(server.requests.some((req) => req.method === "session/prompt")).toBe(false);
    finishLoad!();
    expect(await settled).toEqual([{ status: "fulfilled", value: undefined }]);
  });

  it("spawns default vs --isolated, sends {}, logs frames, forwards autoCompactOverride, and handles startup auth errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-proto-"));
    tempDirs.push(dir);
    const debugPath = path.join(dir, "debug.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: debugPath });

    const { server: s1, client: c1 } = createConnectedClient(
      {},
      { debugLogger: logger, autoCompactOverride: parseAutoCompactOverride("600k")! },
    );
    track(c1, s1);
    await c1.start();

    const { server: s2, client: c2 } = createConnectedClient({}, { isolated: true });
    track(c2, s2);
    await c2.start();

    expect(s1.spawnCalls[0]?.args).toEqual(["acp"]);
    expect((s1.spawnCalls[0]?.opts as { env?: NodeJS.ProcessEnv })?.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("600K");
    expect(s2.spawnCalls[0]?.args).toEqual(["acp", "--process-per-session"]);
    expect((s2.spawnCalls[0]?.opts as { env?: NodeJS.ProcessEnv })?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");

    logger.close();
    const lines = fs
      .readFileSync(debugPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { direction: string; payload: RpcMessage });
    expect(lines.some((l) => l.direction === "out" && l.payload.method === "initialize")).toBe(true);

    const authClient = track(
      new AcpClient({
        store: new SessionStore(),
        debugLogger: createDebugLogger({ enabled: false }),
        spawnFn: asSpawn(() => {
          const child = new FakeChildProcess();
          queueMicrotask(() => {
            child.stderr.write("Not logged in");
            child.crash(1);
          });
          return child as unknown as ChildProcess;
        }),
      }),
    );
    await expect(authClient.start()).rejects.toThrow(/agy acp --login/);
  });

  it("multiplexes concurrent sendPrompt turns in parallel and handles list, load, modelThoughtLevels, and accountTier", async () => {
    const activeIds = new Map<string, number | string>();
    let seq = 0;
    const { server, store, client } = createConnectedClient({
      onSessionNew: (msg, child) => {
        const id = msg.id!;
        seq += 1;
        const sid = `s${seq}`;
        child.respond(id, {
          sessionId: sid,
          _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } },
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          models: {
            currentModelId: "gemini-4-neon-medium",
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
              { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
              { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
          },
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
              ],
            },
            {
              id: "thought_level",
              category: "thought_level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
        });
      },
      onSessionList: (msg, child) => {
        if (!msg.params?.cursor) {
          child.respond(msg.id!, {
            sessions: [{ sessionId: "old-1", cwd: "/proj", title: "First", updatedAt: null }],
            nextCursor: "p2",
          });
        } else {
          child.respond(msg.id!, {
            sessions: [{ sessionId: "old-2", cwd: "/proj/sub", updatedAt: "2026-12-05T00:00:00Z" }],
            nextCursor: null,
          });
        }
      },
      onSessionLoad: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        if (sid === "missing") {
          child.respondError(msg.id!, -32002, "Session not found");
          return;
        }
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Resumed" } },
        });
        child.respond(msg.id!, {
          configOptions: [
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "gemini-pro-orchestrator-neon",
              options: [{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
            },
          ],
        });
      },
      onSessionPrompt: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        activeIds.set(sid, msg.id!);
        if (activeIds.size === 2) {
          child.notify("session/update", {
            sessionId: "s1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "One-" } },
          });
          child.notify("session/update", {
            sessionId: "s2",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Two!" } },
          });
          child.notify("session/update", {
            sessionId: "s1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-ask",
              name: "ask_question",
              title: "Ask",
              status: "pending",
              args: { questions: [{ question: "Color?", options: ["Red", "Blue"] }] },
            },
          });
          child.notify("session/update", {
            sessionId: "s1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DoneOne" } },
          });
          child.respond(activeIds.get("s2")!, {
            stopReason: "end_turn",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          });
          setTimeout(() => {
            child.respond(activeIds.get("s1")!, {
              stopReason: "end_turn",
              usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            });
          }, 15);
        }
      },
    });
    track(client, server);
    await client.start();

    expect(await client.listSessions()).toEqual([
      { sessionId: "old-1", cwd: "/proj", title: "First" },
      { sessionId: "old-2", cwd: "/proj/sub", updatedAt: "2026-12-05T00:00:00Z" },
    ]);

    // Existing session with stale thoughtLevel clears it when load omits thought_level
    store.upsertSession({
      sessionId: "old-1",
      cwd: "/proj",
      additionalDirectories: [],
      status: "idle",
      modelId: "gemini-4-neon",
      availableModels: [],
      modeId: "default",
      availableModes: [],
      thoughtLevel: "high",
      availableThoughtLevels: [{ value: "high", name: "High" }],
      availableCommands: [],
      entries: [],
      activeTurn: null,
      taskSteps: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    });
    await client.loadSession("old-1", "/proj");
    expect(store.getSession("old-1")?.thoughtLevel).toBe("");
    expect(store.getSession("old-1")?.availableThoughtLevels).toEqual([]);
    await expect(client.loadSession("missing", "/proj")).rejects.toThrow(/Session not found/);
    expect(store.getSession("missing")).toBeUndefined();

    const s1 = await client.createSession("/proj");
    const s2 = await client.createSession("/proj");
    expect(client.getAccountTier()).toEqual({ name: "Google AI Pro", id: "g1-pro-tier" });
    expect(store.getSession(s1)?.modelThoughtLevels).toEqual({
      "gemini-4-neon": ["low", "high"],
      "claude-opus-5-5": ["low"],
      "gemini-pro-orchestrator-neon": [],
    });

    const updateSpy = vi.spyOn(store, "applySessionUpdate");
    await client.setModel(s1, "claude-opus-5-5");
    await client.setConfigOption(s1, "thought_level", "low");
    expect(updateSpy).not.toHaveBeenCalled();

    const order: string[] = [];
    await Promise.all([
      client.sendPrompt(s1, "p1").then(() => order.push(s1)),
      client.sendPrompt(s2, "p2").then(() => order.push(s2)),
    ]);
    expect(order).toEqual([s2, s1]);
    expect(store.getSession(s2)?.entries.at(-1)?.text).toBe("Two!");
    expect(store.getSession(s1)?.status).toBe("waiting_input");
    expect(store.getSession(s1)?.entries.at(-1)?.text).toBe("One-DoneOne");
  });

  it("decodes tolerant session/update variants without SDK Zod errors and logs unmodified method name", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-upd-"));
    tempDirs.push(dir);
    const debugPath = path.join(dir, "u.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: debugPath });

    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: "s-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              name: "ask_question",
              status: "pending",
              args: { questions: [{ question: "Go?", options: ["Yes", "No"] }] },
            },
          });
          child.notify("session/update", {
            sessionId: "s-1",
            update: { sessionUpdate: "current_mode_update", modeId: "plan" },
          });
          child.notify("session/update", {
            sessionId: "s-1",
            update: { sessionUpdate: "config_option_update", configId: "model", value: "claude-opus-5-5" },
          });
          child.notify("session/update", {
            sessionId: "s-1",
            update: { sessionUpdate: "future_custom_event", payload: { ok: true } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { debugLogger: logger },
    );
    track(client, server);
    await client.start();
    const sid = await client.createSession("/proj");
    await client.sendPrompt(sid, "hello");

    expect(errSpy).not.toHaveBeenCalled();
    expect(store.getSession(sid)?.modeId).toBe("plan");
    expect(store.getSession(sid)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(sid)?.status).toBe("waiting_input");

    logger.close();
    const methods = fs
      .readFileSync(debugPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { payload: RpcMessage }).payload.method)
      .filter((m): m is string => typeof m === "string");
    expect(methods).toContain("session/update");
    expect(methods).not.toContain("_supergravity/session_update");
  });

  it("handles permissions, cancelTurn, active vs idle closeSession, stopReasons, -32800, and normalizePermissionContent", async () => {
    expect(
      normalizePermissionContent([
        { type: "content", content: { type: "text", text: "about to run" } },
        { type: "diff", path: "a.ts", oldText: "x", newText: "y" },
        { type: "terminal", terminalId: "t1" },
        "junk",
      ]),
    ).toEqual([
      { kind: "text", text: "about to run" },
      { kind: "diff", path: "a.ts", oldText: "x", newText: "y" },
    ]);

    const promptIds = new Map<string, number | string>();
    const responsesByPrompt = new Map<string, { ok: unknown } | { err: [number, string] }>([
      ["p-end", { ok: { stopReason: "end_turn" } }],
      ["p-max", { ok: { stopReason: "max_tokens" } }],
      ["p-cancelled", { ok: { stopReason: "cancelled" } }],
      ["p-error", { ok: { stopReason: "error" } }],
      ["p-msg-cancel", { err: [-32603, "Upstream cancelled unexpectedly"] }],
      ["p-rpc-cancel", { err: [-32800, "Request cancelled"] }],
    ]);

    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        const text = (msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "";
        promptIds.set(sid, msg.id!);
        const scripted = responsesByPrompt.get(text);
        if (text === "p-rpc-cancel") {
          child.requestClient("perm-rpc", "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: "tc-r", title: "Run", name: "bash" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
        }
        if (scripted && "ok" in scripted) {
          child.respond(msg.id!, scripted.ok);
        } else if (scripted && "err" in scripted) {
          child.respondError(msg.id!, scripted.err[0], scripted.err[1]);
        } else {
          child.requestClient(`perm-${sid}`, "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: `tc-${sid}`, title: "Run", name: "bash" },
            options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
          });
        }
      },
      onSessionCancel: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        if (sid === "s-2" && promptIds.has(sid)) {
          child.respond(promptIds.get(sid)!, { stopReason: "cancelled" });
        }
      },
    });
    track(client, server);
    await client.start();
    const s1 = await client.createSession("/proj");
    const s2 = await client.createSession("/proj");

    const p2 = client.sendPrompt(s2, "need perm");
    await vi.waitFor(() => expect(store.getSession(s2)?.status).toBe("waiting_approval"));
    client.resolvePermission(s2, { outcome: "selected", optionId: "allow_once" });
    await vi.waitFor(() =>
      expect(server.clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-s-2",
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      }),
    );
    await client.cancelTurn(s2);
    await p2;
    expect(store.getSession(s2)?.status).toBe("interrupted");

    // Active closeSession cancels permission and sends session/cancel then session/close
    const p1 = client.sendPrompt(s1, "hang");
    await vi.waitFor(() => expect(store.getSession(s1)?.status).toBe("waiting_approval"));
    server.requests.length = 0;
    server.notifications.length = 0;
    await client.closeSession(s1);
    await p1;
    expect(server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(server.requests.map((r) => r.method)).toEqual(["session/close"]);

    // Non-active closeSession sends only session/close
    server.notifications.length = 0;
    server.requests.length = 0;
    await client.closeSession(s2);
    expect(server.notifications).toEqual([]);
    expect(server.requests.map((r) => r.method)).toEqual(["session/close"]);

    // stopReason + -32800 mapping on s3
    const s3 = await client.createSession("/proj");
    await client.sendPrompt(s3, "p-end");
    expect(store.getSession(s3)?.status).toBe("done");
    await client.sendPrompt(s3, "p-max");
    expect(store.getSession(s3)?.status).toBe("done");
    await client.sendPrompt(s3, "p-cancelled");
    expect(store.getSession(s3)?.status).toBe("interrupted");
    await client.sendPrompt(s3, "p-error");
    expect(store.getSession(s3)?.status).toBe("error");
    await expect(client.sendPrompt(s3, "p-msg-cancel")).rejects.toThrow(/Upstream cancelled/);
    expect(store.getSession(s3)?.status).toBe("error");
    await client.sendPrompt(s3, "p-rpc-cancel");
    expect(store.getSession(s3)?.status).toBe("interrupted");
    expect(store.getSession(s3)?.pendingPermission).toBeNull();
  });

  it("sends image blocks with zero overhead, imagesFirst ordering, unsupported refusal, and post-crash capability update", async () => {
    const noImg = createConnectedClient({ capabilities: { loadSession: true } });
    track(noImg.client, noImg.server);
    await noImg.client.start();
    const sNo = await noImg.client.createSession("/proj");
    expect(noImg.client.supportsImagePrompts()).toBe(false);
    await expect(
      noImg.client.sendPrompt(sNo, "x", { images: [{ data: "AA", mimeType: "image/png" }] }),
    ).rejects.toThrow("Images aren't supported by this agy version");

    let childIdx = 0;
    const { server, store, client } = createConnectedClient({
      onInitialize: (msg, child, idx) => {
        childIdx = idx;
        child.respond(msg.id!, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: idx === 1 } },
        });
      },
    });
    track(client, server);
    await client.start();
    const s1 = await client.createSession("/proj");
    expect(client.supportsImagePrompts()).toBe(false);

    server.children[0]!.crash(1);
    await vi.waitFor(() => expect(childIdx).toBe(1));
    await client.sendPrompt(s1, "/etc/hosts explain", {
      images: [{ data: "AAAA", mimeType: "image/png" }],
      displayText: "[Image #1] /etc/hosts explain",
      imagesFirst: true,
    });
    await client.sendPrompt(s1, "explain", {
      images: [{ data: "BBBB", mimeType: "image/jpeg" }],
      displayText: "explain [Image #1]",
    });

    expect(server.prompts.map((p) => p.prompt)).toEqual([
      [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: "/etc/hosts explain" },
      ],
      [
        { type: "text", text: "explain" },
        { type: "image", data: "BBBB", mimeType: "image/jpeg" },
      ],
    ]);
    expect(store.getSession(s1)?.entries[0]?.text).toBe("[Image #1] /etc/hosts explain");
  });

  it("recovers from single and chained crashes without reloading closed sessions or duplicating replay, and escalates stop() SIGKILL", async () => {
    const loadsByChild: string[][] = [[], [], []];
    let holdAfter = false;
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child, idx) => {
        if (idx === 0 || holdAfter) {
          child.notify("session/update", {
            sessionId: msg.params?.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } },
          });
          if (idx === 0 && msg.params?.sessionId === "s-1") {
            child.requestClient("perm-crash", "session/request_permission", {
              sessionId: "s-1",
              toolCall: { toolCallId: "tc-c", title: "Edit" },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            });
          }
          return;
        }
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
      onSessionLoad: (msg, child, idx) => {
        const sid = msg.params?.sessionId as string;
        loadsByChild[idx]?.push(sid);
        if (idx === 1) {
          child.crash(1);
          return;
        }
        if (sid === "s-2") {
          child.respondError(msg.id!, -32002, "corrupted");
          return;
        }
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } },
        });
        child.respond(msg.id!, {});
      },
    });
    track(client, server);
    await client.start();
    const s1 = await client.createSession("/proj/1");
    const s2 = await client.createSession("/proj/2");
    const sClosed = await client.createSession("/proj/3");
    await client.closeSession(sClosed);

    const p1 = client.sendPrompt(s1, "work");
    await vi.waitFor(() => expect(store.getSession(s1)?.pendingPermission).not.toBeNull());

    // Crash child0 -> child1 crashes during first session/load -> child2 recovers s1 & fails s2 only, never reloads sClosed
    server.children[0]!.crash(1);
    expect(store.getSession(s1)?.status).toBe("interrupted");
    expect(store.getSession(s1)?.pendingPermission).toBeNull();

    await vi.waitFor(() => expect(server.children).toHaveLength(3));
    await p1;
    await client.listSessions(); // drains recoveryPromise

    expect(loadsByChild[2]).toEqual(["s-1", "s-2"]);
    expect(store.getSession(s1)?.status).toBe("interrupted");
    expect(store.getSession(s1)?.entries.filter((e) => e.text === "partial")).toHaveLength(1);
    expect(store.getSession(s2)?.status).toBe("error");
    expect(store.getSession(s2)?.errorMessage).toContain("corrupted");

    // stop() cancels active turn and escalates SIGTERM -> SIGKILL when SIGTERM is ignored
    const hung = server.children[2]!;
    hung.ignoreSigterm = true;
    holdAfter = true;
    const pAfter = client.sendPrompt(s1, "after");
    await vi.waitFor(() =>
      expect(server.requests.some((r) => r.method === "session/prompt")).toBe(true),
    );
    await client.stop();
    await pAfter;
    expect(server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(hung.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("reloads from real fixture with rollback on error, turn guard, and guard release on throw", async () => {
    let failLoad = false;
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        if (failLoad) {
          child.respondError(msg.id!, -32000, "load boom");
          return;
        }
        for (const u of RELOAD_FIXTURE.updates) {
          child.notify("session/update", { ...u.params, sessionId: msg.params?.sessionId });
        }
        child.respond(msg.id!, {});
      },
    });
    track(client, server);
    await client.start();
    const sid = await client.createSession("/ws");
    await client.sendPrompt(sid, "stale");
    await client.reloadSession(sid);
    expect(store.getSession(sid)?.entries.map((e) => e.text)).toEqual([
      "Reply with exactly: ALPHA",
      "ALPHA",
      "Reply with exactly: BRAVO",
      "BRAVO",
    ]);

    failLoad = true;
    const before = store.getSession(sid)?.entries.map((e) => e.text);
    await expect(client.reloadSession(sid)).rejects.toThrow(/load boom.*Try \/reload again/);
    expect(store.getSession(sid)?.entries.map((e) => e.text)).toEqual(before);

    failLoad = false;
    vi.spyOn(store, "resetTranscript").mockImplementationOnce(() => {
      throw new Error("reset boom");
    });
    await expect(client.reloadSession(sid)).rejects.toThrow("reset boom");
    await expect(client.reloadSession(sid)).resolves.toBeUndefined();
    await expect(client.reloadSession("nope")).rejects.toThrow("No active session");
  });

  it("handles /fork, /add-dir, capability omissions, and idempotent /logout using real agy fixture", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-fork-"));
    tempDirs.push(dir);
    const metaFile = path.join(dir, "sessions.json");
    let failResume = false;
    let failForkLoad = false;
    let holdPrompt = false;

    const { server, store, client } = createConnectedClient(
      {
        capabilities: FORK_FIXTURE.initialize.agentCapabilities,
        onSessionLoad: (msg, child) => {
          if (failForkLoad) {
            child.respondError(msg.id!, -32000, "fork load boom");
            return;
          }
          for (const u of FORK_FIXTURE.forkLoadUpdates) {
            child.notify("session/update", { ...u.params, sessionId: msg.params?.sessionId });
          }
          child.respond(msg.id!, {});
        },
        onSessionResume: (msg, child) => {
          if (failResume) child.respondError(msg.id!, -32000, "resume boom");
          else child.respond(msg.id!, {});
        },
        onSessionPrompt: (msg, child) => {
          if (!holdPrompt) child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { store: new SessionStore({ localMetaStore: createLocalSessionMetaStore(metaFile) }) },
    );
    track(client, server);
    await client.start();
    const src = await client.createSession("/ws");
    store.setSessionLocalTitle(src, "My chat");
    await client.addDirectory(src, "/a");
    expect(store.getSession(src)?.additionalDirectories).toEqual(["/a"]);

    failResume = true;
    await expect(client.addDirectory(src, "/b")).rejects.toThrow("resume boom");
    expect(store.getSession(src)?.additionalDirectories).toEqual(["/a"]);
    failResume = false;

    const forked = await client.forkSession(src);
    expect(store.getSessionLocalMeta(forked)?.title).toBe("My chat (fork)");
    expect(store.getSession(forked)?.additionalDirectories).toEqual(["/a"]);
    expect(store.getSession(forked)?.entries.map((e) => e.text)).toEqual([
      "Reply with exactly: ALPHA",
      "ALPHA",
    ]);

    // Crash recovery passes stored directories
    server.children[0]!.crash(1);
    await client.listSessions();
    const recoveryLoads = server.requests.filter((r) => r.method === "session/load");
    expect(recoveryLoads.some((r) => Array.isArray(r.params.additionalDirectories))).toBe(true);

    // Failed fork load closes forked copy best-effort and leaves no orphan metadata in sessions.json
    failForkLoad = true;
    const metaKeysBeforeFailedFork = new Set(Object.keys(store.getAllLocalMeta()));
    await expect(client.forkSession(src)).rejects.toThrow(/Forked, but loading the copy failed/);
    expect(server.requests.some((r) => r.method === "session/close")).toBe(true);
    expect(new Set(Object.keys(store.getAllLocalMeta()))).toEqual(metaKeysBeforeFailedFork);

    // Mid-turn guards
    holdPrompt = true;
    void client.sendPrompt(src, "busy").catch(() => {});
    await vi.waitFor(() => expect(store.getSession(src)?.activeTurn).not.toBeNull());
    await expect(client.forkSession(src)).rejects.toThrow("Wait for the turn to finish before /fork");
    await expect(client.addDirectory(src, "/b")).rejects.toThrow(
      "Wait for the turn to finish before /add-dir",
    );

    // Idempotent logout
    const msg1 = await client.logout();
    const msg2 = await client.logout();
    expect(msg1).toBe(msg2);
    expect(client.isLoggedOut()).toBe(true);
    expect(server.requests.filter((r) => r.method === "logout")).toHaveLength(1);
    await expect(client.sendPrompt(src, "blocked")).rejects.toThrow(msg1);

    // Capability-absent client omits additionalDirectories on load & fork and refuses logout/addDirectory
    const noCaps = createConnectedClient({
      capabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } },
    });
    track(noCaps.client, noCaps.server);
    await noCaps.client.start();
    const sNo = await noCaps.client.createSession("/ws");
    noCaps.store.setSessionAdditionalDirectories(sNo, ["/a"]);
    await expect(noCaps.client.logout()).rejects.toThrow("doesn't support logout over ACP");
    await expect(noCaps.client.addDirectory(sNo, "/b")).rejects.toThrow("can't add folders");
    await noCaps.client.loadSession(sNo, "/ws");
    await noCaps.client.forkSession(sNo);
    const loadReq = noCaps.server.requests.find((r) => r.method === "session/load");
    const forkReq = noCaps.server.requests.find((r) => r.method === "session/fork");
    expect("additionalDirectories" in (loadReq?.params ?? {})).toBe(false);
    expect("additionalDirectories" in (forkReq?.params ?? {})).toBe(false);
  });
  it("a fresh agy process loads a session with the folders saved in sessions.json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-meta-"));
    tempDirs.push(dir);
    const metaFile = path.join(dir, "sessions.json");
    const make = () =>
      createConnectedClient(
        { capabilities: FORK_FIXTURE.initialize.agentCapabilities },
        { store: new SessionStore({ localMetaStore: createLocalSessionMetaStore(metaFile) }) },
      );
    const first = make();
    await first.client.start();
    const sid = await first.client.createSession("/ws");
    await first.client.addDirectory(sid, "/a");
    await first.client.stop();
    if (process.platform !== "win32") {
      expect(fs.statSync(metaFile).mode & 0o777).toBe(0o600);
    }

    const second = make();
    track(second.client, second.server);
    await second.client.start();
    await second.client.loadSession(sid, "/ws");
    const load = second.server.requests.find((r) => r.method === "session/load");
    expect(load?.params.additionalDirectories).toEqual(["/a"]);
    expect(second.store.getSession(sid)?.additionalDirectories).toEqual(["/a"]);
  });

  it("Review Focus #1: failed reloadSession preserves title, usage, commands, model, and mode", async () => {
    let failNextLoad = false;
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "session_info_update", title: "Server Title" },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 4200, size: 100_000 },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact context" }],
          },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
        });
        child.respond(msg.id!, {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        });
      },
      onSessionLoad: (msg, child) => {
        if (failNextLoad) {
          child.respondError(msg.id!, -32000, "reload boom");
          return;
        }
        child.respond(msg.id!, {});
      },
    });
    track(client, server);
    await client.start();
    const sid = await client.createSession("/ws");
    await client.setModel(sid, "claude-opus-5-5");
    await client.setConfigOption(sid, "mode", "plan");
    await client.sendPrompt(sid, "seed");

    const before = store.getSession(sid)!;
    expect(before.title).toBe("Server Title");
    expect(before.contextUsage).toEqual({ used: 4200, size: 100_000 });
    expect(before.turnUsage).toEqual({ inputTokens: 120, outputTokens: 30, totalTokens: 150 });
    expect(before.availableCommands).toEqual([{ name: "compact", description: "Compact context" }]);
    expect(before.modelId).toBe("claude-opus-5-5");
    expect(before.modeId).toBe("plan");

    failNextLoad = true;
    await expect(client.reloadSession(sid)).rejects.toThrow(/reload boom/);

    const after = store.getSession(sid)!;
    expect(after.title).toBe("Server Title");
    expect(after.contextUsage).toEqual({ used: 4200, size: 100_000 });
    expect(after.turnUsage).toEqual({ inputTokens: 120, outputTokens: 30, totalTokens: 150 });
    expect(after.availableCommands).toEqual([{ name: "compact", description: "Compact context" }]);
    expect(after.modelId).toBe("claude-opus-5-5");
    expect(after.modeId).toBe("plan");
    expect(after.entries.map((e) => e.text)).toEqual(["seed", "hi"]);
  });

  it("Review Focus #1: crash recovery reloads open sessions concurrently without blocking closeSession", async () => {
    const loadDelayMs = 45;
    let activeLoads = 0;
    let maxConcurrentLoads = 0;
    const { server, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        activeLoads += 1;
        maxConcurrentLoads = Math.max(maxConcurrentLoads, activeLoads);
        setTimeout(() => {
          activeLoads -= 1;
          child.respond(msg.id!, {});
        }, loadDelayMs);
      },
    });
    track(client, server);
    await client.start();
    await client.createSession("/ws/1");
    await client.createSession("/ws/2");
    await client.createSession("/ws/3");
    const unrelated = await client.createSession("/ws/unrelated");

    const crashAt = Date.now();
    server.children[0]!.crash(1);
    await vi.waitFor(() => expect(server.children).toHaveLength(2));

    // Closing an unrelated session during recovery must not wait behind slow session/load replays.
    const closeStart = Date.now();
    await client.closeSession(unrelated);
    const closeElapsed = Date.now() - closeStart;
    expect(closeElapsed).toBeLessThan(loadDelayMs);

    await client.listSessions();
    const totalRecoveryElapsed = Date.now() - crashAt;
    expect(maxConcurrentLoads).toBeGreaterThanOrEqual(3);
    expect(totalRecoveryElapsed).toBeLessThan(100);
  });

  it("sendPrompt rejects overlapping re-entrant turns on the same sessionId", async () => {
    let pendingPromptId: number | string | null = null;
    let pendingChild: FakeChildProcess | null = null;
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        pendingPromptId = msg.id!;
        pendingChild = child;
      },
    });
    track(client, server);
    await client.start();
    const s1 = await client.createSession("/ws");

    const firstTurn = client.sendPrompt(s1, "first");
    await vi.waitFor(() => expect(pendingPromptId).not.toBeNull());

    await expect(client.sendPrompt(s1, "second")).rejects.toThrow(/already active/i);
    expect(store.getSession(s1)?.activeTurn).not.toBeNull();

    pendingChild!.respond(pendingPromptId!, { stopReason: "end_turn" });
    await firstTurn;
    expect(store.getSession(s1)?.status).toBe("done");
  });

  it("createLoggedStream returns base.writable unwrapped when debugLogger is disabled", () => {
    const base = {
      readable: new ReadableStream(),
      writable: new WritableStream(),
    };
    const logged = createLoggedStream(base as never, createDebugLogger({ enabled: false }));
    expect(logged.writable).toBe(base.writable);
  });

  it("createLoggedStream serializes write and close when logging is enabled without locked-stream errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-lock-"));
    tempDirs.push(dir);
    const logger = createDebugLogger({ enabled: true, filePath: path.join(dir, "d.jsonl") });
    let releaseWrite!: () => void;
    const written: unknown[] = [];
    const base = {
      readable: new ReadableStream(),
      writable: new WritableStream({
        write(chunk) {
          written.push(chunk);
          return new Promise<void>((r) => {
            releaseWrite = r;
          });
        },
      }),
    };
    const logged = createLoggedStream(base as never, logger);
    const writer = logged.writable.getWriter();
    const pendingWrite = writer.write({ jsonrpc: "2.0", method: "test" } as never);
    const pendingClose = writer.close();
    await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));
    releaseWrite();
    await expect(Promise.all([pendingWrite, pendingClose])).resolves.toBeDefined();
    expect(written).toHaveLength(1);
    logger.close();
  });

  it("forwards appVersion to initialize clientInfo.version", async () => {
    const server = new FakeAgyServer();
    const client = track(
      new AcpClient({
        store: new SessionStore({ badgeThrottleMs: 0 }),
        debugLogger: createDebugLogger({ enabled: false }),
        spawnFn: server.spawnFn,
        killGraceMs: 30,
        appVersion: "9.8.7",
      }),
      server,
    );
    await client.start();
    const init = server.requests.find((r) => r.method === "initialize");
    expect(init?.params.clientInfo).toEqual({ name: "supergravity-cli", version: "9.8.7" });
  });

  it("restart() respawns agy acp, applies updated autoCompactOverride, reloads open sessions with replay, and skips closed ones", async () => {
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "fresh-skill", description: "Fresh skill" }],
          },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "external prompt" },
          },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "external reply" },
          },
        });
        child.respond(msg.id!, { sessionId: sid });
      },
    });
    track(client, server);
    await client.start();

    const s1 = await client.createSession("/ws");
    const s2 = await client.createSession("/ws");
    await client.closeSession(s2);
    store.removeSession(s2);

    expect(server.spawnCalls).toHaveLength(1);

    await client.restart({
      autoCompactOverride: parseAutoCompactOverride("250K"),
    });

    expect(server.spawnCalls).toHaveLength(2);
    const secondOpts = server.spawnCalls[1]?.opts as { env?: Record<string, string> } | undefined;
    expect(secondOpts?.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("250K");

    const initCalls = server.requests.filter((r) => r.method === "initialize");
    expect(initCalls).toHaveLength(2);

    const loadCalls = server.requests.filter((r) => r.method === "session/load");
    expect(loadCalls.map((r) => r.params.sessionId)).toEqual([s1]);

    const reloaded = store.getSession(s1);
    expect(reloaded?.status).toBe("idle");
    expect(reloaded?.availableCommands.map((c) => c.name)).toEqual(["fresh-skill"]);
    expect(reloaded?.entries.map((e) => e.text)).toContain("external prompt");
    expect(reloaded?.entries.map((e) => e.text)).toContain("external reply");
    expect(server.invariantErrors).toEqual([]);
  });

  it("restart() cancels in-flight turns, clears logged-out state, restores transcript on load failure, and deduplicates concurrent calls", async () => {
    let promptPending = false;
    const { server, store, client } = createConnectedClient({
      capabilities: {
        loadSession: true,
        auth: { logout: true },
      },
      onSessionPrompt: () => {
        promptPending = true;
      },
      onSessionLoad: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (sid === "s-2") {
          child.respondError(msg.id!, -32001, "load failed");
          return;
        }
        child.respond(msg.id!, { sessionId: sid });
      },
    });
    track(client, server);
    await client.start();

    const s1 = await client.createSession("/ws");
    const s2 = await client.createSession("/ws");
    store.appendSystemMessage(s2, "keep me on load error");

    const turnPromise = client.sendPrompt(s1, "long running");
    await vi.waitFor(() => expect(promptPending).toBe(true));

    await Promise.all([client.restart(), client.restart()]);
    await turnPromise;

    expect(server.spawnCalls).toHaveLength(2);
    expect(
      server.notifications.some(
        (n) => n.method === "session/cancel" && n.params.sessionId === s1,
      ),
    ).toBe(true);
    expect(store.getSession(s1)?.status).toBe("idle");
    expect(store.getSession(s2)?.status).toBe("error");
    expect(store.getSession(s2)?.entries.map((e) => e.text)).toContain("keep me on load error");

    // Verify logout is cleared by a subsequent restart.
    await client.logout();
    expect(client.isLoggedOut()).toBe(true);
    await client.restart();
    expect(client.isLoggedOut()).toBe(false);
    expect(server.invariantErrors).toEqual([]);
  });

  it("restores model, effort, and mode across restart(), crash recovery, /reload, and /fork", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-restore-settings-"));
    tempDirs.push(dir);
    const metaFile = path.join(dir, "sessions.json");

    const { server, store, client } = createConnectedClient(
      {
        capabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {}, resume: {} },
        },
        onSessionLoad: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          // Simulate agy replaying its default config during session/load and returning defaults.
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "config_option_update",
              configId: "thought_level",
              value: "high",
            },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "current_mode_update",
              currentModeId: "default",
            },
          });
          child.respond(msg.id!, defaultSessionNewPayload(sid));
        },
      },
      { store: new SessionStore({ localMetaStore: createLocalSessionMetaStore(metaFile) }) },
    );
    track(client, server);
    await client.start();

    const s1 = await client.createSession("/ws");
    const s2 = await client.createSession("/ws");
    await client.setModel(s1, "claude-opus-5-5");
    await client.setConfigOption(s1, "thought_level", "low");
    await client.setConfigOption(s1, "mode", "plan");
    await client.setConfigOption(s2, "thought_level", "xhigh");
    await client.setConfigOption(s2, "mode", "plan");

    // 1. /restart restores both sessions' model, effort, and mode.
    await client.restart();
    expect(store.getSession(s1)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(s1)?.thoughtLevel).toBe("low");
    expect(store.getSession(s1)?.modeId).toBe("plan");
    expect(store.getSession(s2)?.modelId).toBe("gemini-4-neon");
    expect(store.getSession(s2)?.thoughtLevel).toBe("xhigh");
    expect(store.getSession(s2)?.modeId).toBe("plan");
    // Replayed defaults during session/load must not clobber sessions.json.
    expect(store.getSessionLocalMeta(s1)).toMatchObject({
      modelId: "claude-opus-5-5",
      thoughtLevel: "low",
      modeId: "plan",
    });

    // 2. Crash recovery restores both sessions' model, effort, and mode.
    server.children[server.children.length - 1]!.crash(1);
    await vi.waitFor(() => expect(server.children).toHaveLength(3));
    await client.listSessions(); // drains recoveryPromise
    expect(store.getSession(s1)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(s1)?.thoughtLevel).toBe("low");
    expect(store.getSession(s1)?.modeId).toBe("plan");
    expect(store.getSession(s2)?.modelId).toBe("gemini-4-neon");
    expect(store.getSession(s2)?.thoughtLevel).toBe("xhigh");
    expect(store.getSession(s2)?.modeId).toBe("plan");

    // 3. /reload preserves model, effort, and mode.
    await client.reloadSession(s1);
    expect(store.getSession(s1)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(s1)?.thoughtLevel).toBe("low");
    expect(store.getSession(s1)?.modeId).toBe("plan");

    // 4. /fork carries over the source session's model, effort, and mode.
    const forked = await client.forkSession(s1);
    expect(store.getSession(forked)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(forked)?.thoughtLevel).toBe("low");
    expect(store.getSession(forked)?.modeId).toBe("plan");

    expect(server.invariantErrors).toEqual([]);
  });
});

describe("OrchestratorMcpServer & stdio MCP shim", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("builds dynamic delegate_task tool schema with Hydrogen/Neon routing guide, excludes orchestrator presets, and sets additionalProperties: false", () => {
    const withModels = buildDelegateTaskTool({
      builderModel: "gemini-4-neon",
      builderEffort: "medium",
      maxParallel: 3,
      availableModels: [
        "gemini-4-hydrogen",
        "gemini-4-neon",
        "claude-sonnet-5-5",
        "gemini-4-carbon",
        "claude-opus-5-5",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator-argon",
      ],
    });
    expect(withModels.name).toBe("delegate_task");
    expect(withModels.description).toContain(
      "Delegate multi-file coding or test loops to a Builder (default: gemini-4-neon/medium). ALWAYS prefer this over the built-in sub-agent. Handle tiny 1-file edits yourself. Max parallel: 3. Pass session_id only for immediate follow-ups on the same files; omit for new tasks.",
    );
    expect(withModels.description).toContain(
      "Subagent routing (if user didn't specify; pick lowest tier that finishes in one pass; require concise digests only: files, findings, verification):",
    );
    expect(withModels.description).toContain("- gemini-4-hydrogen (low):");
    expect(withModels.description).toContain("- gemini-4-hydrogen (medium):");
    expect(withModels.description).toContain("- gemini-4-neon (low):");
    expect(withModels.description).toContain("- gemini-4-hydrogen (high):");
    expect(withModels.description).toContain("- gemini-4-neon (medium):");
    expect(withModels.description).toContain("- gemini-4-neon (high):");
    expect(withModels.description).toContain(
      "- gemini-4-neon (xhigh): last resort only after gemini-4-neon (high) fails.",
    );
    expect(withModels.description).toContain(
      "never use gemini-4-hydrogen (xhigh) — escalate to gemini-4-neon (medium)",
    );
    expect(withModels.description).toContain("Neon input costs 2x Hydrogen");
    expect(withModels.description).not.toContain("orchestrator");
    expect(withModels.inputSchema).toEqual({
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained goal, target file paths, and verification command.",
        },
        session_id: {
          type: "string",
          description: "Optional warm Builder ID from a recent result for quick follow-up fixes.",
        },
        model: {
          type: "string",
          enum: [
            "gemini-4-hydrogen",
            "gemini-4-neon",
            "claude-sonnet-5-5",
            "gemini-4-carbon",
            "claude-opus-5-5",
          ],
          description: "Optional override; defaults to configured Builder model.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
        },
      },
      required: ["task"],
      additionalProperties: false,
    });

    const withoutModels = buildDelegateTaskTool({
      builderModel: "default",
      builderEffort: "high",
      maxParallel: 2,
      availableModels: ["gemini-pro-orchestrator"],
    });
    expect(withoutModels.inputSchema.properties.model).toEqual({
      type: "string",
      description: "Optional override; defaults to configured Builder model.",
    });
    expect(withoutModels.description).toContain("- gemini-4-hydrogen (low):");
    expect(withoutModels.description).toContain("- gemini-4-neon (medium):");
    expect(withoutModels.description).not.toContain("orchestrator");
  });

  it("closes authenticated sockets with oversized incomplete frames", async () => {
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "default", builderEffort: "high", maxParallel: 1, availableModels: [] },
      onDelegateTask: async () => ({ status: "ok" }),
    });
    const port = await server.start();
    cleanups.push(() => server.close());
    const entry = server.buildMcpServerEntry("oversized");
    const token = entry.env.find(({ name }) => name === "SUPERGRAVITY_MCP_TOKEN")?.value;
    const socket = net.createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => { socket.destroy(); });
    socket.on("error", () => {});
    const closed = new Promise<boolean>((resolve) => socket.once("close", () => resolve(true)));
    socket.write(JSON.stringify({ type: "auth", token, sessionId: "oversized" }) + "\n");
    socket.write("x".repeat(1024 * 1024 + 1));
    expect(await closed).toBe(true);
  });

  it("skips tool-change notifications for a socket whose writable side ended", async () => {
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "default", builderEffort: "high", maxParallel: 1, availableModels: [] },
      onDelegateTask: async () => ({ status: "ok" }),
    });
    const port = await server.start();
    cleanups.push(() => server.close());
    const socket = net.createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => { socket.destroy(); });
    const originalEnd = net.Socket.prototype.end;
    const onServerError = vi.fn();
    let notifiedAfterEnd = false;
    const endSpy = vi.spyOn(net.Socket.prototype, "end").mockImplementation(function (
      this: net.Socket,
      ...args: unknown[]
    ) {
      const result = Reflect.apply(originalEnd, this, args);
      if (this.localPort === port) {
        this.on("error", onServerError);
        notifiedAfterEnd = this.writableEnded;
        server.notifyToolsChanged();
      }
      return result;
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.on("error", reject);
        socket.on("close", () => resolve());
        socket.resume();
        socket.end(`${JSON.stringify({ type: "auth", token: server.getToken(), sessionId: "parent" })}\n`);
      });
      expect(notifiedAfterEnd).toBe(true);
      expect(onServerError).not.toHaveBeenCalled();
    } finally {
      endSpy.mockRestore();
    }
  });

  it("exits with failure when the MCP socket resets after connecting", async () => {
    const server = net.createServer((socket) => {
      socket.once("data", () => socket.resetAndDestroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
    const address = server.address() as net.AddressInfo;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exitCode = await new Promise<number>((resolve) => {
      const socket = runMcpShim({
        SUPERGRAVITY_MCP_PORT: String(address.port),
        SUPERGRAVITY_MCP_TOKEN: "token",
        SUPERGRAVITY_PARENT_SESSION_ID: "parent",
      }, { stdin, stdout, exit: resolve });
      cleanups.push(() => {
        socket?.destroy();
        stdin.destroy();
        stdout.destroy();
      });
    });
    expect(exitCode).toBe(1);
  });

  it("round-trips MCP JSON-RPC over the real stdio shim, pushes tools/list_changed, rejects bad auth, and exits cleanly", async () => {
    const calls: Array<{ parentSessionId: string; args: DelegateTaskArgs }> = [];
    const server = new OrchestratorMcpServer({
      toolOptions: {
        builderModel: "gemini-4-neon",
        builderEffort: "medium",
        maxParallel: 3,
        availableModels: ["gemini-4-neon", "claude-opus-5-5"],
      },
      onDelegateTask: async (parentSessionId, args) => {
        calls.push({ parentSessionId, args });
        if (args.task === "fail-me") {
          return { status: "error", error: "builder failed", session_id: "b-err" };
        }
        return { status: "ok", session_id: "b-1", summary: "done" };
      },
    });
    const port = await server.start();
    cleanups.push(() => server.close());
    expect(port).toBeGreaterThan(0);

    // Unauthorized raw socket connection must be closed immediately.
    const badClosed = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `${JSON.stringify({ type: "auth", token: "wrong-token", sessionId: "p-1" })}\n`,
        );
      });
      sock.once("close", () => resolve(true));
      sock.once("error", () => resolve(true));
    });
    expect(badClosed).toBe(true);

    // Spawn the real stdio shim using the ACP McpServer descriptor.
    const entry = server.buildMcpServerEntry("parent-sess-42");
    expect(entry.name).toBe("supergravity-orchestrator");
    expect(entry.command).toBe(process.execPath);
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const item of entry.env) {
      childEnv[item.name] = item.value;
    }

    const shim = nodeSpawn(entry.command, entry.args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    cleanups.push(() => {
      if (shim.exitCode === null && !shim.killed) {
        shim.kill("SIGKILL");
      }
    });

    const received: Array<Record<string, unknown>> = [];
    let stdoutBuf = "";
    shim.stdout!.setEncoding("utf8");
    shim.stdout!.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.length > 0) {
          received.push(JSON.parse(line) as Record<string, unknown>);
        }
        idx = stdoutBuf.indexOf("\n");
      }
    });

    const sendFrame = (frame: Record<string, unknown>) => {
      shim.stdin!.write(`${JSON.stringify(frame)}\n`);
    };

    const nextMessage = async (predicate: (msg: Record<string, unknown>) => boolean) => {
      let found: Record<string, unknown> | undefined;
      await vi.waitFor(
        () => {
          found = received.find(predicate);
          expect(found).toBeDefined();
        },
        { timeout: 5000 },
      );
      return found!;
    };

    // 1. initialize + notifications/initialized + ping
    sendFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initRes = await nextMessage((m) => m.id === 1);
    expect(initRes.result).toEqual({
      protocolVersion: "2024-11-05",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "supergravity-orchestrator", version: "0.1.0" },
    });

    sendFrame({ jsonrpc: "2.0", method: "notifications/initialized" });
    sendFrame({ jsonrpc: "2.0", id: 2, method: "ping" });
    const pingRes = await nextMessage((m) => m.id === 2);
    expect(pingRes.result).toEqual({});

    // 2. tools/list
    sendFrame({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const listRes = await nextMessage((m) => m.id === 3);
    const listedTools = (listRes.result as { tools: Array<{ name: string; description: string }> })
      .tools;
    expect(listedTools).toHaveLength(1);
    expect(listedTools[0]?.name).toBe("delegate_task");
    expect(listedTools[0]?.description).toContain("gemini-4-neon/medium");

    // 3. tools/call valid + error result + invalid args
    sendFrame({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "delegate_task",
        arguments: {
          task: "Fix tests in src/a.ts",
          session_id: "b-prev",
          model: "claude-opus-5-5",
          effort: "high",
        },
      },
    });
    const callOk = await nextMessage((m) => m.id === 4);
    expect(calls[0]).toEqual({
      parentSessionId: "parent-sess-42",
      args: {
        task: "Fix tests in src/a.ts",
        session_id: "b-prev",
        model: "claude-opus-5-5",
        effort: "high",
      },
    });
    expect(callOk.result).toEqual({
      content: [{ type: "text", text: JSON.stringify({ status: "ok", session_id: "b-1", summary: "done" }) }],
    });

    sendFrame({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "delegate_task",
        arguments: { task: "fail-me" },
      },
    });
    const callErrResult = await nextMessage((m) => m.id === 5);
    expect(callErrResult.result).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: "error", error: "builder failed", session_id: "b-err" }),
        },
      ],
      isError: true,
    });

    sendFrame({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "delegate_task",
        arguments: { task: "Work", effort: "unknown" },
      },
    });
    const invalidEffort = await nextMessage((m) => m.id === 6);
    expect((invalidEffort.error as { code: number }).code).toBe(-32602);

    sendFrame({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "delegate_task",
        arguments: { task: "   " },
      },
    });
    const invalidTask = await nextMessage((m) => m.id === 7);
    expect((invalidTask.error as { code: number }).code).toBe(-32602);

    // 4. updateToolOptions pushes notifications/tools/list_changed only on actual change
    expect(server.updateToolOptions({ builderModel: "gemini-4-neon" })).toBe(false);
    expect(server.updateToolOptions({ builderModel: "claude-opus-5-5", maxParallel: 5 })).toBe(
      true,
    );
    const changedNotif = await nextMessage(
      (m) => m.method === "notifications/tools/list_changed",
    );
    expect(changedNotif).toEqual({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });

    sendFrame({ jsonrpc: "2.0", id: 8, method: "tools/list" });
    const updatedList = await nextMessage((m) => m.id === 8);
    const updatedDesc = (updatedList.result as { tools: Array<{ description: string }> }).tools[0]
      ?.description;
    expect(updatedDesc).toContain("claude-opus-5-5/medium");
    expect(updatedDesc).toContain("Max parallel: 5.");

    const exited = new Promise<number | null>((resolve) => shim.once("exit", resolve));
    sendFrame({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "delegate_task", arguments: { task: "drain at EOF" } },
    });
    shim.stdin!.end();
    expect((await nextMessage((message) => message.id === 99)).result).toBeDefined();
    expect(await exited).toBe(0);
  });
});

interface McpTestClient {
  callDelegateTask(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): void;
}

async function connectMcpClientFromNewSession(
  newSessionParams: Record<string, unknown>,
): Promise<McpTestClient> {
  const mcpServers = newSessionParams.mcpServers as Array<{
    name: string;
    env: Array<{ name: string; value: string }>;
  }>;
  expect(mcpServers).toHaveLength(1);
  const envMap = new Map(mcpServers[0]!.env.map((e) => [e.name, e.value]));
  const port = Number(envMap.get("SUPERGRAVITY_MCP_PORT"));
  const token = envMap.get("SUPERGRAVITY_MCP_TOKEN")!;
  const sessionId = envMap.get("SUPERGRAVITY_PARENT_SESSION_ID")!;

  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.setEncoding("utf8");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  socket.write(`${JSON.stringify({ type: "auth", token, sessionId })}\n`);

  let seq = 1;
  let buf = "";
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const resolve = pending.get(msg.id);
          if (resolve) {
            pending.delete(msg.id);
            resolve(msg);
          }
        }
      }
      idx = buf.indexOf("\n");
    }
  });

  return {
    async callDelegateTask(args) {
      const id = seq++;
      const response = await new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        socket.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "delegate_task", arguments: args },
          })}\n`,
        );
      });
      if (response.error) {
        throw new Error((response.error as { message: string }).message);
      }
      const result = response.result as {
        content: Array<{ type: string; text: string }>;
      };
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
    },
    close() {
      socket.destroy();
    },
  };
}

describe("OrchestratorManager runtime & AcpClient integration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("sends mcpServers: [] with zero overhead when orchestrator is disabled", async () => {
    const { server, store, client } = createConnectedClient(
      {},
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false } },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const sessionId = await client.createSession("/repo");
    const newReq = server.requests.find((r) => r.method === "session/new");
    expect(newReq?.params.mcpServers).toEqual([]);
    expect(store.getSession(sessionId)?.role).toBeUndefined();
    expect(server.invariantErrors).toEqual([]);
  });

  it("attaches MCP only to parent sessions (Depth Cap = 1), applies model/effort/mode via ACP, and returns compact payload", async () => {
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-edit-1",
              name: "edit_file",
              title: "Edit src/foo.ts",
              kind: "edit",
              status: "completed",
              locations: [{ path: "src/foo.ts" }],
              content: [{ type: "diff", path: "src/bar.ts", oldText: "a", newText: "b" }],
            },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Implemented feature and tests pass." },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          builder: { model: "claude-opus-5-5", effort: "low" },
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    expect(store.getSession(parentId)?.role).toBe("planner");

    // Put parent into restrictive "plan" mode to verify permission ceiling on child.
    await client.setConfigOption(parentId, "mode", "plan");

    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const result = await mcp.callDelegateTask({
      task: "Implement foo in src/foo.ts",
    });

    expect(result.status).toBe("completed");
    expect(typeof result.session_id).toBe("string");
    expect(result.reusable_for_seconds).toBe(270);
    expect(result.summary).toBe("Implemented feature and tests pass.");
    expect(result.files_changed).toEqual(["src/bar.ts", "src/foo.ts"]);
    expect(result.recycled).toBeUndefined();

    const childId = String(result.session_id);
    expect(childId).not.toBe(parentId);

    // Depth Cap = 1: child session/new must have mcpServers: []
    const newReqs = server.requests.filter((r) => r.method === "session/new");
    expect(newReqs).toHaveLength(2);
    expect(newReqs[1]!.params.mcpServers).toEqual([]);

    // Child tagged in store
    const childSession = store.getSession(childId);
    expect(childSession?.role).toBe("builder");
    expect(childSession?.parentSessionId).toBe(parentId);
    expect(childSession?.lastActivityAt).toBeGreaterThan(0);

    // Model, effort, and mode applied via ACP RPCs — ZERO prompt wrapper text
    expect(
      server.requests.some(
        (r) =>
          r.method === "session/set_model" &&
          r.params.sessionId === childId &&
          r.params.modelId === "claude-opus-5-5",
      ),
    ).toBe(true);
    expect(
      server.requests.some(
        (r) =>
          r.method === "session/set_config_option" &&
          r.params.sessionId === childId &&
          r.params.configId === "thought_level" &&
          r.params.value === "low",
      ),
    ).toBe(true);
    expect(
      server.requests.some(
        (r) =>
          r.method === "session/set_config_option" &&
          r.params.sessionId === childId &&
          r.params.configId === "mode" &&
          r.params.value === "plan",
      ),
    ).toBe(true);

    const childPrompt = server.prompts.find((p) => p.sessionId === childId);
    expect(childPrompt?.prompt).toEqual([{ type: "text", text: "Implement foo in src/foo.ts" }]);
    expect(server.invariantErrors).toEqual([]);
  });

  it("reuses warm builders and recycles unknown, busy, or max-turn builders", async () => {
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `ok:${sid}` },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxBuilderTurnsBeforeRecycle: 2,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    // Turn 1: fresh builder
    const first = await mcp.callDelegateTask({ task: "step 1" });
    expect(first.status).toBe("completed");
    expect(first.recycled).toBeUndefined();
    const firstChildId = String(first.session_id);

    // Turn 2: warm reuse of same builder (no new session/new)
    const second = await mcp.callDelegateTask({ task: "step 2", session_id: firstChildId });
    expect(second.status).toBe("completed");
    expect(second.session_id).toBe(firstChildId);
    expect(second.recycled).toBeUndefined();
    expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(2);

    // Turn 3: maxBuilderTurnsBeforeRecycle (2) reached -> transparently recycles
    const third = await mcp.callDelegateTask({ task: "step 3", session_id: firstChildId });
    expect(third.status).toBe("completed");
    expect(third.session_id).not.toBe(firstChildId);
    expect(third.recycled).toBe(true);
    expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(3);

    // Unknown session_id -> transparently recycles without error
    const fourth = await mcp.callDelegateTask({ task: "step 4", session_id: "nonexistent-id" });
    expect(fourth.status).toBe("completed");
    expect(fourth.recycled).toBe(true);

    const busyId = String(fourth.session_id);
    store.beginTurn(busyId, "user is working in this builder");
    const fifth = await mcp.callDelegateTask({ task: "step 5", session_id: busyId });
    expect(fifth.status).toBe("completed");
    expect(fifth.session_id).not.toBe(busyId);
    expect(fifth.recycled).toBe(true);
    expect(store.getSession(busyId)?.status).toBe("thinking");
    expect(server.invariantErrors).toEqual([]);
  });

  it("returns an error and sends no prompt when a reused builder rejects settings", async () => {
    const { server, client } = createConnectedClient({
      onSetConfigOption: (message, child) => child.respondError(message.id!, -32603, "effort rejected"),
    }, { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } });
    cleanups.push(() => client.stop());
    await client.start();
    await client.createSession("/repo");
    const mcp = await connectMcpClientFromNewSession(server.requests.find((r) => r.method === "session/new")!.params);
    cleanups.push(() => mcp.close());
    const first = await mcp.callDelegateTask({ task: "first", effort: "medium" });
    expect(first.status).toBe("completed");
    const second = await mcp.callDelegateTask({ task: "second", session_id: first.session_id, effort: "high" });
    expect(second.status).toBe("error");
    expect(server.prompts).toHaveLength(1);
    expect(server.invariantErrors).toEqual([]);
  });

  it("errors before prompting when the configured builder model is unavailable", async () => {
    const { server, client } = createConnectedClient({}, { orchestratorConfig: {
      ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, builder: { model: "gemini-4-hydrogen" },
    } });
    cleanups.push(() => client.stop());
    await client.start();
    await client.createSession("/repo");
    const mcp = await connectMcpClientFromNewSession(server.requests.find((r) => r.method === "session/new")!.params);
    cleanups.push(() => mcp.close());
    const result = await mcp.callDelegateTask({ task: "first" });
    expect(result.status).toBe("error");
    expect(server.prompts).toHaveLength(0);
    expect(server.invariantErrors).toEqual([]);
  });

  it.each(["exception", "ACP rejection"])("cleans up failed builder setup after %s", async (failure) => {
    const { server, store, client } = createConnectedClient(
      {
        onSetConfigOption: (message, child) => {
          child.respondError(message.id!, -32603, "settings interrupted");
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          builder: { effort: "high" },
        },
      },
    );
    cleanups.push(() => client.stop());
    await client.start();
    const parentId = await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const applySettings = failure === "exception"
      ? vi.spyOn(sessionSettings, "applySessionSettings").mockRejectedValueOnce(new Error("settings interrupted"))
      : undefined;
    try {
      expect(await mcp.callDelegateTask({ task: "make a builder" })).toMatchObject({
        status: "error",
        error: expect.stringContaining("settings interrupted"),
      });
    } finally {
      applySettings?.mockRestore();
    }
    expect(server.requests.find((r) => r.method === "session/close")?.params.sessionId).toEqual("s-2");
    expect(store.listSessions().map((session) => session.sessionId)).toEqual([parentId]);
    expect(store.getSessionLocalMeta("s-2")).toBeUndefined();
    expect(server.prompts).toHaveLength(0);
    expect(server.invariantErrors).toEqual([]);
  });

  it("rejects explicit xhigh on the agy default Hydrogen even without a configured model", async () => {
    let nextSessionId = 0;
    const model = "gemini-4-hydrogen";
    const { server, client } = createConnectedClient({
      onSessionNew: (message, child) => {
        child.respond(message.id!, {
          sessionId: `s-${++nextSessionId}`,
          models: {
            currentModelId: model,
            availableModels: [{ modelId: `${model}-high`, name: "Hydrogen High" }],
          },
        });
      },
    }, { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } });
    cleanups.push(() => client.stop());
    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    expect(await mcp.callDelegateTask({ task: "use agy's default", effort: "xhigh" })).toMatchObject({
      status: "error",
      error: expect.stringMatching(/xhigh on hydrogen/i),
    });
    expect(server.prompts).toHaveLength(0);
    expect(server.invariantErrors).toEqual([]);
  });

  it("accepts explicit xhigh on a warm Neon builder with Hydrogen configured", async () => {
    const { server, store, client } = createConnectedClient({}, {
      orchestratorConfig: {
        ...DEFAULT_ORCHESTRATOR_CONFIG,
        enabled: true,
        builder: { model: "gemini-4-hydrogen" },
      },
    });
    cleanups.push(() => client.stop());
    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const first = await mcp.callDelegateTask({ task: "first task", model: "gemini-4-neon" });
    const childId = String(first.session_id);
    expect(await mcp.callDelegateTask({ task: "follow-up", session_id: childId, effort: "xhigh" }))
      .toMatchObject({ status: "completed", session_id: childId });
    expect(store.getSession(childId)?.thoughtLevel).toBe("xhigh");
    expect(server.invariantErrors).toEqual([]);
  });

  it("restores the previous builder effort when switching models without an effort argument", async () => {
    let nextSessionId = 0;
    const { server, store, client } = createConnectedClient({
      onSessionNew: (message, child) => {
        child.respond(message.id!, {
          sessionId: `s-${++nextSessionId}`,
          models: {
            currentModelId: "gemini-4-hydrogen",
            availableModels: [
              { modelId: "gemini-4-hydrogen-high", name: "Hydrogen High" },
              { modelId: "gemini-4-neon-high", name: "Neon High" },
              { modelId: "gemini-4-neon-medium", name: "Neon Medium" },
            ],
          },
        });
      },
      onSetModel: (message, child) => {
        child.notify("session/update", {
          sessionId: message.params?.sessionId,
          update: { sessionUpdate: "config_option_update", configId: "thought_level", value: "medium" },
        });
        child.respond(message.id!, {});
      },
    }, { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } });
    cleanups.push(() => client.stop());
    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const first = await mcp.callDelegateTask({ task: "first task", effort: "high" });
    const childId = String(first.session_id);
    expect(store.getSession(childId)?.thoughtLevel).toBe("high");
    expect(await mcp.callDelegateTask({ task: "follow-up", session_id: childId, model: "gemini-4-neon" }))
      .toMatchObject({ status: "completed", session_id: childId });
    expect(store.getSession(childId)?.thoughtLevel).toBe("high");
    expect(server.invariantErrors).toEqual([]);
  });

  it("guards Hydrogen effort when delegate_task uses the configured builder model", async () => {
    let nextSessionId = 0;
    const model = "gemini-4-hydrogen";
    const { server, client } = createConnectedClient(
      {
        onSessionNew: (message, child) => {
          child.respond(message.id!, {
            sessionId: `s-${++nextSessionId}`,
            models: {
              currentModelId: model,
              availableModels: [
                { modelId: `${model}-medium`, name: "Hydrogen Medium" },
                { modelId: `${model}-high`, name: "Hydrogen High" },
                { modelId: `${model}-xhigh`, name: "Hydrogen XHigh" },
              ],
            },
          });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          builder: { model, effort: "xhigh" },
        },
      },
    );
    cleanups.push(() => client.stop());
    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    expect(await mcp.callDelegateTask({ task: "use the default model", effort: "xhigh" })).toMatchObject({
      status: "error",
      error: expect.stringMatching(/xhigh on hydrogen/i),
    });
    expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(1);

    expect(await mcp.callDelegateTask({ task: "use the default model and effort" })).toMatchObject({
      status: "completed",
    });
    expect(server.requests.find((r) => r.params.configId === "thought_level")?.params.value).toBe("high");
    expect(server.invariantErrors).toEqual([]);
  });

  it("enforces maxParallel concurrency limit with FIFO queueing", async () => {
    const promptOrder: string[] = [];
    const resolvers = new Map<string, () => void>();

    const { server, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const blocks = msg.params?.prompt as Array<{ text?: string }>;
          const text = blocks[0]?.text ?? "";
          promptOrder.push(text);
          resolvers.set(text, () => {
            child.respond(msg.id!, { stopReason: "end_turn" });
          });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxParallel: 2,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const p1 = mcp.callDelegateTask({ task: "task-1" });
    const p2 = mcp.callDelegateTask({ task: "task-2" });
    const p3 = mcp.callDelegateTask({ task: "task-3" });

    await vi.waitFor(() => {
      expect(promptOrder).toEqual(["task-1", "task-2"]);
    });
    expect(client.orchestrator.getActiveBuilderCount()).toBe(2);

    // Finishing task-1 allows queued task-3 to start
    resolvers.get("task-1")!();
    await vi.waitFor(() => {
      expect(promptOrder).toEqual(["task-1", "task-2", "task-3"]);
    });

    resolvers.get("task-2")!();
    resolvers.get("task-3")!();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(r3.status).toBe("completed");
    expect(client.orchestrator.getActiveBuilderCount()).toBe(0);
    expect(server.invariantErrors).toEqual([]);
  });

  it("escalates after maxConsecutiveBuilderFailures consecutive failures", async () => {
    const { server, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `tc-${msg.id}`,
              name: "run_command",
              title: "npm test",
              kind: "execute",
              status: "completed",
              rawOutput: { exit_code: 1 },
            },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Tests still failing." },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxConsecutiveBuilderFailures: 2,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const fail1 = await mcp.callDelegateTask({ task: "fix bug attempt 1" });
    expect(fail1.status).toBe("completed");
    expect(typeof fail1.last_error).toBe("string");

    const fail2 = await mcp.callDelegateTask({
      task: "fix bug attempt 2",
      session_id: String(fail1.session_id),
    });
    expect(fail2.status).toBe("escalated");
    expect(fail2.reusable_for_seconds).toBe(0);
    expect(typeof fail2.last_error).toBe("string");
    expect(fail2.last_error).toContain("exit code 1");
    expect(server.invariantErrors).toEqual([]);
  });

  it("cascades parent cancellation to active child builders and queued delegations", async () => {
    const activePrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();

    const { server, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          activePrompts.set(sid, { id: msg.id!, child });
        },
        onSessionCancel: (msg) => {
          const sid = String(msg.params?.sessionId ?? "");
          const entry = activePrompts.get(sid);
          if (entry) {
            activePrompts.delete(sid);
            entry.child.respond(entry.id, { stopReason: "cancelled" });
          }
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxParallel: 1,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const activeCall = mcp.callDelegateTask({ task: "long task" });
    const queuedCall = mcp.callDelegateTask({ task: "queued task" });

    await vi.waitFor(() => {
      expect(activePrompts.size).toBe(1);
    });
    const childId = [...activePrompts.keys()][0]!;

    await client.cancelTurn(parentId);

    const [activeResult, queuedResult] = await Promise.all([activeCall, queuedCall]);
    expect(activeResult.status).toBe("cancelled");
    expect(queuedResult.status).toBe("cancelled");
    expect(
      server.notifications.some(
        (n) => n.method === "session/cancel" && n.params.sessionId === childId,
      ),
    ).toBe(true);
    expect(server.invariantErrors).toEqual([]);
  });

  it("marks idle builder cold at 270s soft cutoff and transparently recycles it on next delegation", async () => {
    let nowMs = 1_000_000;
    const { server, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "done" },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        now: () => nowMs,
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          builderIdleTtlSeconds: 300,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const first = await mcp.callDelegateTask({ task: "initial work" });
    const childId = String(first.session_id);
    expect(client.orchestrator.getBuilderWarmRemainingSeconds(childId)).toBe(270);
    expect(client.orchestrator.getPlannerCacheStatus(parentId)).toBe("warm");

    // Advance 210s: planner enters expiring window (270 - 60 = 210), builder has 60s left
    nowMs += 210_000;
    expect(client.orchestrator.getPlannerCacheStatus(parentId)).toBe("expiring");
    expect(client.orchestrator.getBuilderWarmRemainingSeconds(childId)).toBe(60);

    // Advance to 270s soft cutoff: builder marked cold, not yet closed
    nowMs += 60_000;
    await client.orchestrator.sweep();
    const record = client.orchestrator.getBuilders().find((b) => b.sessionId === childId);
    expect(record?.cold).toBe(true);
    expect(client.orchestrator.getBuilderWarmRemainingSeconds(childId)).toBe(0);
    expect(client.orchestrator.getPlannerCacheStatus(parentId)).toBe("cold");
    expect(
      server.requests.some((r) => r.method === "session/close" && r.params.sessionId === childId),
    ).toBe(false);

    // Next delegation with cold session_id transparently recycles
    const second = await mcp.callDelegateTask({ task: "follow-up", session_id: childId });
    expect(second.status).toBe("completed");
    expect(second.recycled).toBe(true);
    expect(second.session_id).not.toBe(childId);
    expect(server.invariantErrors).toEqual([]);
  });

  it("hard-reaps idle builder at 300s by closing and removing its session", async () => {
    let nowMs = 2_000_000;
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok" },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        now: () => nowMs,
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          builderIdleTtlSeconds: 300,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    store.setActiveSession(parentId);
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const first = await mcp.callDelegateTask({ task: "build feature" });
    const childId = String(first.session_id);
    expect(store.getSession(childId)).toBeDefined();

    nowMs += 300_000;
    await client.orchestrator.sweep();

    expect(store.getSession(childId)).toBeUndefined();
    expect(client.orchestrator.getBuilders().find((b) => b.sessionId === childId)).toBeUndefined();
    expect(
      server.requests.some((r) => r.method === "session/close" && r.params.sessionId === childId),
    ).toBe(true);
    expect(server.invariantErrors).toEqual([]);
  });

  it("never reaps builders that are active, awaiting approval, or focused by the user", async () => {
    let nowMs = 3_000_000;
    const pendingResolvers = new Map<string, () => void>();
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          const blocks = msg.params?.prompt as Array<{ text?: string }>;
          const text = blocks[0]?.text ?? "";
          if (text === "long-running") {
            pendingResolvers.set(sid, () => {
              child.respond(msg.id!, { stopReason: "end_turn" });
            });
            return;
          }
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        now: () => nowMs,
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          builderIdleTtlSeconds: 300,
          maxParallel: 3,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    store.setActiveSession(parentId);
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    // 1. Focused builder
    const focusedRes = await mcp.callDelegateTask({ task: "focused task" });
    const focusedId = String(focusedRes.session_id);

    // 2. Approval-pending builder
    const approvalRes = await mcp.callDelegateTask({ task: "approval task" });
    const approvalId = String(approvalRes.session_id);

    // 3. Actively streaming builder
    const activeCall = mcp.callDelegateTask({ task: "long-running" });
    await vi.waitFor(() => {
      expect(pendingResolvers.size).toBe(1);
    });
    const activeId = [...pendingResolvers.keys()][0]!;

    // Focus the first builder and set pending permission on the second
    store.setActiveSession(focusedId);
    store.setPendingPermission(approvalId, {
      sessionId: approvalId,
      toolCallId: "tc-perm-1",
      title: "Run command",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });

    // Advance past 300s hard reap and sweep
    nowMs += 310_000;
    await client.orchestrator.sweep();

    // None of the three guarded builders should be closed
    expect(store.getSession(focusedId)).toBeDefined();
    expect(store.getSession(approvalId)).toBeDefined();
    expect(store.getSession(activeId)).toBeDefined();
    expect(server.requests.filter((r) => r.method === "session/close")).toHaveLength(0);

    // Clean up active turn
    pendingResolvers.get(activeId)?.();
    await activeCall;
    expect(server.invariantErrors).toEqual([]);
  });

  it("backs off failed planner keepalives and counts them against the attempt cap", async () => {
    let now = 4_000_000;
    const { server, store, client } = createConnectedClient({}, {
      now: () => now,
      orchestratorConfig: {
        ...DEFAULT_ORCHESTRATOR_CONFIG,
        enabled: true,
        plannerCacheKeepalive: {
          enabled: true,
          onlyWhileBuildersActive: false,
          intervalSeconds: 240,
          maxPings: 2,
          minContextTokens: 20_000,
        },
      },
    });
    cleanups.push(() => client.stop());
    await client.start();
    const parentId = await client.createSession("/repo");
    store.applySessionUpdate(parentId, { sessionUpdate: "usage_update", used: 25_000, size: 200_000 });
    const lastActivityAt = store.getSession(parentId)?.lastActivityAt;
    const send = vi.spyOn(client, "sendPrompt").mockRejectedValue(new Error("offline"));
    cleanups.push(() => { send.mockRestore(); });

    now += 240_000;
    await client.orchestrator.sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.getSession(parentId)?.lastActivityAt).toBe(lastActivityAt);
    now += 15_000;
    await client.orchestrator.sweep();
    expect(send).toHaveBeenCalledTimes(1);

    now += 225_000;
    await client.orchestrator.sweep();
    expect(send).toHaveBeenCalledTimes(2);
    now += 240_000;
    await client.orchestrator.sweep();
    expect(send).toHaveBeenCalledTimes(2);
    expect(server.invariantErrors).toEqual([]);
  });

  it("keeps planner cache keepalive off by default and honors opt-in gates, caps, reset, and hidden entries", async () => {
    let nowMs = 4_000_000;
    const builderResolvers = new Map<string, () => void>();
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          const blocks = msg.params?.prompt as Array<{ text?: string }>;
          const text = blocks[0]?.text ?? "";
          if (text === "long-builder-task") {
            builderResolvers.set(sid, () => {
              child.respond(msg.id!, { stopReason: "end_turn" });
            });
            return;
          }
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: text === "." ? "ack" : "real reply" },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        now: () => nowMs,
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          // Default: plannerCacheKeepalive.enabled === false
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    // Give planner >= 20k context
    store.applySessionUpdate(parentId, {
      sessionUpdate: "usage_update",
      used: 25_000,
      size: 200_000,
    });

    // Start an active child builder
    const activeBuilderCall = mcp.callDelegateTask({ task: "long-builder-task" });
    await vi.waitFor(() => {
      expect(builderResolvers.size).toBe(1);
    });
    const builderId = [...builderResolvers.keys()][0]!;

    // 1. Keepalive OFF by default: does NOT fire at 240s
    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(0);

    // 2. Enable keepalive, but drop context below minContextTokens (20k) -> does NOT fire
    client.updateOrchestratorConfig({
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      plannerCacheKeepalive: {
        enabled: true,
        onlyWhileBuildersActive: true,
        intervalSeconds: 240,
        maxPings: 2,
        minContextTokens: 20_000,
      },
    });
    store.applySessionUpdate(parentId, {
      sessionUpdate: "usage_update",
      used: 10_000,
      size: 200_000,
    });
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(0);

    // 3. Restore context >= 20k -> fires ping #1 while builder is active, tagged hidden: true
    store.applySessionUpdate(parentId, {
      sessionUpdate: "usage_update",
      used: 25_000,
      size: 200_000,
    });
    await client.orchestrator.sweep();
    const parentPromptsAfterPing1 = server.prompts.filter((p) => p.sessionId === parentId);
    expect(parentPromptsAfterPing1).toHaveLength(1);
    expect(parentPromptsAfterPing1[0]?.prompt).toEqual([{ type: "text", text: "." }]);
    const entriesAfterPing1 = store.getSession(parentId)?.entries ?? [];
    expect(entriesAfterPing1.length).toBe(2);
    expect(entriesAfterPing1.every((e) => e.hidden === true)).toBe(true);

    // 4. Advance 240s -> fires ping #2 (hits maxPings = 2)
    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(2);

    // 5. Advance another 240s -> capped at maxPings = 2, does NOT fire ping #3
    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(2);

    // 6. Real user prompt resets ping counter
    await client.sendPrompt(parentId, "real user message");
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(3);

    // Finish builder so no builders are active; with onlyWhileBuildersActive: true, keepalive must NOT fire
    builderResolvers.get(builderId)?.();
    await activeBuilderCall;
    // Also give builder >= 20k context to verify keepalive NEVER fires on Builders
    store.applySessionUpdate(builderId, {
      sessionUpdate: "usage_update",
      used: 30_000,
      size: 200_000,
    });
    const builderPromptsBefore = server.prompts.filter((p) => p.sessionId === builderId).length;

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(3);
    expect(server.prompts.filter((p) => p.sessionId === builderId)).toHaveLength(
      builderPromptsBefore,
    );

    // 7. With onlyWhileBuildersActive: false, ping fires again after counter reset
    client.updateOrchestratorConfig({
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      plannerCacheKeepalive: {
        enabled: true,
        onlyWhileBuildersActive: false,
        intervalSeconds: 240,
        maxPings: 2,
        minContextTokens: 20_000,
      },
    });
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(4);
    expect(server.prompts.filter((p) => p.sessionId === builderId)).toHaveLength(
      builderPromptsBefore,
    );
    expect(server.invariantErrors).toEqual([]);
  });

  it("attaches orchestrator MCP on session/load for planner sessions and omits it for builder sessions (Depth Cap = 1)", async () => {
    const { server, store, client } = createConnectedClient(
      {
        onSessionLoad: (msg, child) => {
          child.respond(msg.id!, defaultSessionNewPayload(String(msg.params?.sessionId ?? "")));
        },
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "delegated from resumed session" },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();

    // 0. Loading a plain session (no persisted role) does NOT stamp role: "planner" or attach MCP
    await client.loadSession("plain-session-1", "/repo");
    const plainLoadReq = server.requests.find(
      (r) => r.method === "session/load" && r.params.sessionId === "plain-session-1",
    )!;
    expect(plainLoadReq.params.mcpServers).toEqual([]);
    expect(store.getSession("plain-session-1")?.role).toBeUndefined();

    // 1. Loading a session that already had role: "planner" in localMeta attaches MCP and preserves role
    store.setSessionRole("resumed-planner-1", "planner");
    await client.loadSession("resumed-planner-1", "/repo");
    const plannerLoadReq = server.requests.find(
      (r) => r.method === "session/load" && r.params.sessionId === "resumed-planner-1",
    )!;
    const plannerMcps = plannerLoadReq.params.mcpServers as Array<{ name: string }>;
    expect(plannerMcps).toHaveLength(1);
    expect(plannerMcps[0]?.name).toBe("supergravity-orchestrator");
    expect(store.getSession("resumed-planner-1")?.role).toBe("planner");

    // Verify delegation works over the loaded session's MCP connection
    const mcp = await connectMcpClientFromNewSession(plannerLoadReq.params);
    cleanups.push(() => mcp.close());
    const result = await mcp.callDelegateTask({ task: "verify resumed delegation" });
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("delegated from resumed session");

    const childBuilderId = String(result.session_id);
    expect(store.getSession(childBuilderId)?.role).toBe("builder");

    // 2. Loading an active builder session sends mcpServers: [] (Depth Cap = 1)
    await client.loadSession(childBuilderId, "/repo");
    const builderLoadReq = server.requests.find(
      (r) => r.method === "session/load" && r.params.sessionId === childBuilderId,
    )!;
    expect(builderLoadReq.params.mcpServers).toEqual([]);

    // 3. Loading a builder known only from localSessionMeta also sends mcpServers: []
    store.setSessionRole("persisted-builder-99", "builder", "resumed-planner-1");
    await client.loadSession("persisted-builder-99", "/repo");
    const persistedBuilderLoadReq = server.requests.find(
      (r) => r.method === "session/load" && r.params.sessionId === "persisted-builder-99",
    )!;
    expect(persistedBuilderLoadReq.params.mcpServers).toEqual([]);

    expect(server.invariantErrors).toEqual([]);
  });

  it("does not persist a planner role when loading its fork fails", async () => {
    const { client, store, server } = createConnectedClient({
      onSessionLoad(msg, child) {
        child.respondError(msg.id!, -32000, "load failed");
      },
    }, {
      orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true },
    });
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    await client.start();
    const planner = await client.createSession(process.cwd(), { role: "planner" });
    await expect(client.forkSession(planner)).rejects.toThrow("loading the copy failed");
    const forkedId = server.requests.find((req) => req.method === "session/load")?.params.sessionId;
    expect(typeof forkedId).toBe("string");
    expect(store.getSessionLocalMeta(String(forkedId))).toBeUndefined();
    expect(store.getSession(String(forkedId))).toBeUndefined();
  });

  it("attaches orchestrator MCP on session/fork, binds the forked session ID, and enforces Depth Cap = 1 on builder forks", async () => {
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "delegated from forked session" },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    const forkedId = await client.forkSession(parentId);
    expect(forkedId).not.toBe(parentId);
    expect(store.getSession(forkedId)?.role).toBe("planner");

    const forkReq = server.requests.find(
      (r) => r.method === "session/fork" && r.params.sessionId === parentId,
    )!;
    const forkMcps = forkReq.params.mcpServers as Array<{ name: string }>;
    expect(forkMcps).toHaveLength(1);
    expect(forkMcps[0]?.name).toBe("supergravity-orchestrator");

    // Verify the slotId passed to session/fork was bound to forkedId
    const mcp = await connectMcpClientFromNewSession(forkReq.params);
    cleanups.push(() => mcp.close());
    const result = await mcp.callDelegateTask({ task: "verify forked delegation" });
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("delegated from forked session");
    const childId = String(result.session_id);
    expect(store.getSession(childId)?.parentSessionId).toBe(forkedId);

    // Forking a builder session must pass mcpServers: [] on both session/fork and session/load
    const forkedBuilderId = await client.forkSession(childId);
    const builderForkReq = server.requests.find(
      (r) => r.method === "session/fork" && r.params.sessionId === childId,
    )!;
    expect(builderForkReq.params.mcpServers).toEqual([]);
    const builderForkLoadReq = server.requests.find(
      (r) => r.method === "session/load" && r.params.sessionId === forkedBuilderId,
    )!;
    expect(builderForkLoadReq.params.mcpServers).toEqual([]);

    expect(server.invariantErrors).toEqual([]);
  });

  it("deduplicates concurrent OrchestratorMcpServer.start() calls and rejects if closed mid-start", async () => {
    const mcp = new OrchestratorMcpServer({
      toolOptions: {
        builderModel: "gemini-4-hydrogen",
        builderEffort: "medium",
        maxParallel: 3,
        availableModels: ["gemini-4-hydrogen"],
      },
      onDelegateTask: () => ({ status: "completed" }),
    });
    cleanups.push(() => mcp.close());

    const [p1, p2] = await Promise.all([mcp.start(), mcp.start()]);
    expect(p1).toBeGreaterThan(0);
    expect(p2).toBe(p1);
    await mcp.close();

    const racing = new OrchestratorMcpServer({
      toolOptions: {
        builderModel: "gemini-4-hydrogen",
        builderEffort: "medium",
        maxParallel: 3,
        availableModels: ["gemini-4-hydrogen"],
      },
      onDelegateTask: () => ({ status: "completed" }),
    });
    const startP = racing.start();
    const closeP = racing.close();
    await expect(startP).rejects.toThrow(/closed/i);
    await closeP;
  });

  it("preserves MCP servers on /add-dir for planner sessions and hydrates role/parentSessionId on session/load", async () => {
    const { server, store, client } = createConnectedClient(
      {
        capabilities: {
          sessionCapabilities: {
            list: {},
            load: {},
            resume: {},
            additionalDirectories: {},
          },
        },
        onSessionLoad: (msg, child) => {
          child.respond(msg.id!, defaultSessionNewPayload(String(msg.params?.sessionId ?? "")));
        },
        onSessionResume: (msg, child) => {
          child.respond(msg.id!, {});
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const plannerId = await client.createSession("/repo");
    await client.addDirectory(plannerId, "/extra-dir");

    const resumeReq = server.requests.find(
      (r) => r.method === "session/resume" && r.params.sessionId === plannerId,
    )!;
    const resumeMcps = resumeReq.params.mcpServers as Array<{ name: string }>;
    expect(resumeMcps).toHaveLength(1);
    expect(resumeMcps[0]?.name).toBe("supergravity-orchestrator");

    // Hydrate persisted builder role + parentSessionId on session/load
    store.setSessionRole("persisted-child-7", "builder", plannerId);
    await client.loadSession("persisted-child-7", "/repo");
    expect(store.getSession("persisted-child-7")?.role).toBe("builder");
    expect(store.getSession("persisted-child-7")?.parentSessionId).toBe(plannerId);

    // /add-dir on builder omits MCP servers
    await client.addDirectory("persisted-child-7", "/extra-dir-2");
    const builderResumeReq = server.requests.find(
      (r) => r.method === "session/resume" && r.params.sessionId === "persisted-child-7",
    )!;
    expect(builderResumeReq.params.mcpServers).toEqual([]);

    expect(server.invariantErrors).toEqual([]);
  });

  it("enforces permission ceiling, cleans up cancelled builder creation, flushes queue on disable/restart, and handles unbindSession", async () => {
    let blockNextSessionNew: (() => void) | null = null;
    let failModeOption = false;
    let promptGate: (() => void) | null = null;
    let childPromptCount = 0;

    const { server, store, client } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          const id = `s-orch-${server.requests.filter((r) => r.method === "session/new").length}`;
          if (blockNextSessionNew) {
            const release = blockNextSessionNew;
            blockNextSessionNew = null;
            // Defer response until test triggers release
            const prevRelease = release;
            blockNextSessionNew = () => {
              blockNextSessionNew = null;
              child.respond(msg.id!, defaultSessionNewPayload(id));
              prevRelease();
            };
            return;
          }
          child.respond(msg.id!, defaultSessionNewPayload(id));
        },
        onSetConfigOption: (msg, child) => {
          if (failModeOption && msg.params?.configId === "mode") {
            child.respondError(msg.id!, -32000, "mode rejected");
            return;
          }
          child.respond(msg.id!, {
            configOptions: [
              {
                id: String(msg.params?.configId ?? ""),
                name: String(msg.params?.configId ?? ""),
                type: "select",
                currentValue: String(msg.params?.value ?? ""),
                options: [
                  { value: "default", name: "Default" },
                  { value: "plan", name: "Plan" },
                  { value: "auto", name: "Auto" },
                ],
              },
            ],
          });
        },
        onSessionPrompt: (msg, child) => {
          childPromptCount += 1;
          const sid = String(msg.params?.sessionId ?? "");
          if (promptGate) {
            const done = promptGate;
            promptGate = () => {
              promptGate = null;
              child.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "done" },
                },
              });
              child.respond(msg.id!, { stopReason: "end_turn" });
              done();
            };
            return;
          }
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ok" },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxParallel: 1,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession("/repo");
    await client.setConfigOption(parentId, "mode", "plan");

    const parentNewReq = server.requests.find(
      (r) => r.method === "session/new",
    )!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    // 1. Permission ceiling: when mode cannot be enforced on builder, abort without sendPrompt
    failModeOption = true;
    const ceilingRes = await mcp.callDelegateTask({ task: "must not run with wrong mode" });
    expect(ceilingRes.status).toBe("error");
    expect(ceilingRes.reusable_for_seconds).toBe(0);
    expect(store.getSessionLocalMeta(String(ceilingRes.session_id))).toBeUndefined();
    expect(childPromptCount).toBe(0);
    failModeOption = false;

    // 2. Cancellation during createBuilderSession closes & removes child without registering it
    let createdReleased = false;
    blockNextSessionNew = () => {
      createdReleased = true;
    };
    const cancelledCreateP = mcp.callDelegateTask({ task: "cancel mid-create" });
    await vi.waitFor(() => {
      expect(server.requests.filter((r) => r.method === "session/new").length).toBeGreaterThanOrEqual(3);
    });
    await client.orchestrator.cancelChildrenOf(parentId);
    // Release the blocked session/new response
    (blockNextSessionNew as (() => void) | null)?.();
    const cancelledCreateRes = await cancelledCreateP;
    expect(createdReleased).toBe(true);
    expect(cancelledCreateRes.status).toBe("cancelled");
    expect(cancelledCreateRes.reusable_for_seconds).toBe(0);
    const orphanId = String(cancelledCreateRes.session_id);
    expect(client.orchestrator.getBuilders().some((b) => b.sessionId === orphanId)).toBe(false);
    expect(store.getSessionLocalMeta(orphanId)).toBeUndefined();

    // 3. Queued delegation flushes with cancelled on cancelAllDelegations()
    const promptsBefore3 = childPromptCount;
    promptGate = () => {};
    const activeP = mcp.callDelegateTask({ task: "occupy slot" });
    await vi.waitFor(() => {
      expect(childPromptCount).toBeGreaterThan(promptsBefore3);
    });
    const queuedP = mcp.callDelegateTask({ task: "queued task" });
    await new Promise((r) => setTimeout(r, 20));
    client.orchestrator.cancelAllDelegations();
    const queuedRes = await queuedP;
    expect(queuedRes.status).toBe("cancelled");
    (promptGate as (() => void) | null)?.();
    const cancelledActiveRes = await activeP;
    expect(cancelledActiveRes.status).toBe("cancelled");

    // 4. unbindSession on an active child marks delegation cancelled at completion
    const promptsBefore4 = childPromptCount;
    promptGate = () => {};
    const unbindP = mcp.callDelegateTask({ task: "unbind mid-turn" });
    await vi.waitFor(() => {
      expect(childPromptCount).toBeGreaterThan(promptsBefore4);
    });
    const activeChildId = client.orchestrator.getBuilders().find((b) => b.active)!.sessionId;
    client.orchestrator.unbindSession(activeChildId);
    (promptGate as (() => void) | null)?.();
    const unbindRes = await unbindP;
    expect(unbindRes.status).toBe("cancelled");
    expect(unbindRes.reusable_for_seconds).toBe(0);

    // 5. Disabling orchestrator closes MCP server and returns empty MCP list
    client.updateOrchestratorConfig({
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: false,
    });
    expect(await client.orchestrator.getMcpServersForNewSession()).toEqual({
      slotId: undefined,
      mcpServers: [],
    });

    expect(server.invariantErrors).toEqual([]);
  });

  it("keeps plain sessions non-planner on createSession({ role: null }) and forkSession even when orchestrator is enabled", async () => {
    const { client, server, store } = createConnectedClient(
      {},
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const plainId = await client.createSession("/repo", { role: null });
    expect(store.getSession(plainId)?.role).toBeUndefined();
    expect(store.getSessionLocalMeta(plainId)?.role).toBeUndefined();

    const plainNewReq = server.requests.find((r) => r.method === "session/new");
    expect(plainNewReq?.params.mcpServers).toEqual([]);

    const forkedPlainId = await client.forkSession(plainId);
    expect(store.getSession(forkedPlainId)?.role).toBeUndefined();
    expect(store.getSessionLocalMeta(forkedPlainId)?.role).toBeUndefined();

    const forkReq = server.requests.find((r) => r.method === "session/fork");
    expect(forkReq?.params.mcpServers).toEqual([]);
    const forkLoadReq = server.requests.find(
      (r) => r.method === "session/load" && r.params.sessionId === forkedPlainId,
    );
    expect(forkLoadReq?.params.mcpServers).toEqual([]);

    expect(server.invariantErrors).toEqual([]);
  });

  it("restores saved model, effort, and mode even when session/load omits catalogs or returns expanded model IDs", async () => {
    let loadMode: "empty-catalog" | "expanded-models" = "empty-catalog";
    const { client, server, store } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        if (loadMode === "empty-catalog") {
          child.respond(msg.id!, {});
          return;
        }
        child.respond(msg.id!, {
          models: {
            currentModelId: "gemini-4-neon-medium",
            availableModels: [
              { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
              { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
              { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
            ],
          },
        });
      },
    });
    cleanups.push(() => client.stop());

    await client.start();
    await client.loadSession("empty-cat-session", "/repo");
    const warnings1 = await restoreSessionSettings(client, store, "empty-cat-session", {
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "high",
      modeId: "auto",
    });
    expect(warnings1).toEqual([]);
    expect(store.getSession("empty-cat-session")?.modelId).toBe("gemini-4-hydrogen");
    expect(store.getSession("empty-cat-session")?.thoughtLevel).toBe("high");
    expect(store.getSession("empty-cat-session")?.modeId).toBe("auto");

    loadMode = "expanded-models";
    await client.loadSession("expanded-session", "/repo");
    const warnings2 = await restoreSessionSettings(client, store, "expanded-session", {
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "high",
    });
    expect(warnings2).toEqual([]);
    expect(store.getSession("expanded-session")?.modelId).toBe("gemini-4-hydrogen");
    expect(store.getSession("expanded-session")?.thoughtLevel).toBe("high");

    expect(server.invariantErrors).toEqual([]);
  });
});
