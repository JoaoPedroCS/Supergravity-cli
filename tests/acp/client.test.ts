import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcpClient,
  checkAgyAvailability,
  normalizePermissionContent,
} from "../../src/acp/client.js";
import { createDebugLogger } from "../../src/acp/debug-log.js";
import { SessionStore } from "../../src/store/session-store.js";
import { createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly killCalls: Array<NodeJS.Signals | number | undefined> = [];
  private buffer = "";
  private readonly handlers = new Set<(msg: RpcMessage) => void>();

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length > 0) {
          const parsed = JSON.parse(line) as RpcMessage;
          for (const handler of this.handlers) {
            handler(parsed);
          }
        }
        idx = this.buffer.indexOf("\n");
      }
    });
  }

  onClientMessage(handler: (msg: RpcMessage) => void): void {
    this.handlers.add(handler);
  }

  sendToClient(msg: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  }

  respond(id: number | string, result: unknown): void {
    this.sendToClient({ id, result });
  }

  respondError(id: number | string, code: number, message: string, data?: unknown): void {
    this.sendToClient({ id, error: { code, message, data } });
  }

  notify(method: string, params: unknown): void {
    this.sendToClient({ method, params });
  }

  requestClient(id: number | string, method: string, params: unknown): void {
    this.sendToClient({ id, method, params });
  }

  crash(code = 1): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }

  /** When true, SIGTERM is ignored, like a hung process. */
  ignoreSigterm = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killCalls.push(signal);
    if (signal === "SIGTERM" && this.ignoreSigterm) {
      return true;
    }
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      setImmediate(() => this.emit("exit", null, this.signalCode));
    }
    return true;
  }
}

function asSpawnFn(fn: (cmd: string, args: readonly string[], opts?: unknown) => unknown): typeof spawn {
  return fn as unknown as typeof spawn;
}

describe("checkAgyAvailability", () => {
  it("returns ok: true when agy acp --help exits with code 0", async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const spawnFn = asSpawnFn((cmd, args) => {
      calls.push({ cmd, args });
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write("Usage: agy acp [flags]\n");
        child.stdout.end();
        child.stderr.end();
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
      return child as unknown as ChildProcess;
    });

    const res = await checkAgyAvailability(spawnFn);
    expect(calls).toEqual([{ cmd: "agy", args: ["acp", "--help"] }]);
    expect(res).toEqual({ ok: true });
  });

  it("returns v1.5.0+ guidance when agy acp --help exits non-zero or binary is missing", async () => {
    const failExitSpawn = asSpawnFn(() => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stderr.write("unknown command 'acp'");
        child.emit("exit", 1, null);
      });
      return child as unknown as ChildProcess;
    });

    const failExit = await checkAgyAvailability(failExitSpawn);
    expect(failExit.ok).toBe(false);
    if (!failExit.ok) {
      expect(failExit.error).toMatch(/1\.5\.0/);
    }

    const missingSpawn = asSpawnFn(() => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
        child.emit("error", err);
      });
      return child as unknown as ChildProcess;
    });

    const missing = await checkAgyAvailability(missingSpawn);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toMatch(/1\.5\.0/);
      expect(missing.error).toMatch(/agy/i);
    }
  });

  it("keeps the original messages for a synchronous spawn throw and an async error event", async () => {
    const throwing = await checkAgyAvailability(
      asSpawnFn(() => {
        throw new Error("EACCES boom");
      }),
    );
    expect(throwing).toEqual({
      ok: false,
      error:
        "Unable to launch Antigravity CLI ('agy'): EACCES boom. Install Antigravity CLI v1.5.0+ so 'agy acp' is available.",
    });

    const asyncErr = await checkAgyAvailability(
      asSpawnFn(() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => child.emit("error", new Error("spawn agy ENOENT")));
        return child as unknown as ChildProcess;
      }),
    );
    expect(asyncErr).toEqual({
      ok: false,
      error:
        "Antigravity CLI ('agy') could not be executed (spawn agy ENOENT). Install Antigravity CLI v1.5.0+ and ensure 'agy' is on your PATH.",
    });
  });

  it("rejects versions below 1.5.0 when reported by --help", async () => {
    const oldVersionSpawn = asSpawnFn(() => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stdout.write("agy 1.4.2\n");
        child.emit("exit", 0, null);
      });
      return child as unknown as ChildProcess;
    });

    const res = await checkAgyAvailability(oldVersionSpawn);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/1\.5\.0/);
    }
  });
});

describe("AcpClient", () => {
  const clientsToStop: AcpClient[] = [];
  const tempFiles: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (clientsToStop.length > 0) {
      const client = clientsToStop.pop()!;
      await client.stop();
    }
    while (tempFiles.length > 0) {
      const file = tempFiles.pop()!;
      fs.rmSync(file, { force: true });
    }
  });

  it("spawns default vs --isolated args, advertises empty clientCapabilities, and logs JSON-RPC frames", async () => {
    const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const receivedInit: RpcMessage[] = [];

    const makeSpawn = () =>
      asSpawnFn((cmd, args) => {
        spawnCalls.push({ cmd, args });
        const child = new FakeChildProcess();
        child.onClientMessage((msg) => {
          if (msg.method === "initialize" && msg.id != null) {
            receivedInit.push(msg);
            child.respond(msg.id, {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            });
          }
        });
        return child as unknown as ChildProcess;
      });

    const debugPath = path.join(os.tmpdir(), `af-client-dbg-${Date.now()}.jsonl`);
    tempFiles.push(debugPath);
    const debugLogger = createDebugLogger({ enabled: true, filePath: debugPath });

    const defaultClient = new AcpClient({
      store: new SessionStore(),
      debugLogger,
      spawnFn: makeSpawn(),
    });
    clientsToStop.push(defaultClient);
    await defaultClient.start();

    const isolatedClient = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      isolated: true,
      spawnFn: makeSpawn(),
    });
    clientsToStop.push(isolatedClient);
    await isolatedClient.start();

    expect(spawnCalls).toEqual([
      { cmd: "agy", args: ["acp"] },
      { cmd: "agy", args: ["acp", "--process-per-session"] },
    ]);

    expect(receivedInit).toHaveLength(2);
    expect(receivedInit[0]?.params?.clientCapabilities).toEqual({});
    expect(receivedInit[0]?.params?.clientCapabilities).not.toHaveProperty("fs");
    expect(receivedInit[0]?.params?.clientCapabilities).not.toHaveProperty("terminal");

    debugLogger.close();
    const lines = fs
      .readFileSync(debugPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { direction: string; payload: RpcMessage });
    expect(lines.some((l) => l.direction === "out" && l.payload.method === "initialize")).toBe(true);
    expect(lines.some((l) => l.direction === "in" && l.payload.id === receivedInit[0]?.id)).toBe(true);
  });

  it("forwards valid autoCompactOverride as AGY_CLI_AUTO_COMPACT_OVERRIDE and omits env when unset", async () => {
    const recordedOpts: Array<{ stdio?: unknown; env?: NodeJS.ProcessEnv } | undefined> = [];
    const makeSpawn = () =>
      asSpawnFn((_cmd, _args, opts) => {
        recordedOpts.push(opts as { stdio?: unknown; env?: NodeJS.ProcessEnv } | undefined);
        const child = new FakeChildProcess();
        child.onClientMessage((msg) => {
          if (msg.method === "initialize" && msg.id != null) {
            child.respond(msg.id, {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            });
          }
        });
        return child as unknown as ChildProcess;
      });

    const withOverride = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      autoCompactOverride: parseAutoCompactOverride("600k")!,
      spawnFn: makeSpawn(),
    });
    clientsToStop.push(withOverride);
    await withOverride.start();

    const withoutOverride = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: makeSpawn(),
    });
    clientsToStop.push(withoutOverride);
    await withoutOverride.start();

    expect(recordedOpts[0]?.env?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("600K");
    expect(recordedOpts[1]).toEqual({ stdio: ["pipe", "pipe", "pipe"] });
    expect(recordedOpts[1]?.env).toBeUndefined();
  });

  it("maps unauthenticated initialize/auth errors and startup auth stderr to an actionable agy acp --login message", async () => {
    const rpcAuthSpawn = asSpawnFn(() => {
      const child = new FakeChildProcess();
      child.onClientMessage((msg) => {
        if (msg.method === "initialize" && msg.id != null) {
          child.respondError(msg.id, -32000, "Authentication required");
        }
      });
      return child as unknown as ChildProcess;
    });

    const client1 = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: rpcAuthSpawn,
    });
    clientsToStop.push(client1);
    await expect(client1.start()).rejects.toThrow(/agy acp --login/);

    const stderrAuthSpawn = asSpawnFn(() => {
      const child = new FakeChildProcess();
      queueMicrotask(() => {
        child.stderr.write("Not logged in. Please run agy acp --login");
        child.exitCode = 1;
        child.emit("exit", 1, null);
      });
      return child as unknown as ChildProcess;
    });

    const client2 = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: stderrAuthSpawn,
    });
    clientsToStop.push(client2);
    await expect(client2.start()).rejects.toThrow(/agy acp --login/);
  });

  it("multiplexes concurrent sendPrompt calls in parallel without blocking each other and handles session metadata, list, and load", async () => {
    const child = new FakeChildProcess();
    const activePromptIds = new Map<string, number | string>();
    let sessionSeq = 0;

    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
        return;
      }
      if (msg.method === "session/new" && msg.id != null) {
        sessionSeq += 1;
        const sessionId = `s${sessionSeq}`;
        child.respond(msg.id, {
          sessionId,
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "plan", name: "Plan" },
            ],
          },
          models: {
            currentModelId: "gemini-2.5-pro",
            availableModels: [
              { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
              { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
            ],
          },
          configOptions: [
            {
              id: "thought_level",
              category: "thought_level",
              name: "Thought Level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ],
        });
        return;
      }
      if (msg.method === "session/list" && msg.id != null) {
        if (!msg.params?.cursor) {
          child.respond(msg.id, {
            sessions: [{ sessionId: "old-1", cwd: "/proj", title: "First", updatedAt: null }],
            nextCursor: "page-2",
          });
        } else {
          child.respond(msg.id, {
            sessions: [{ sessionId: "old-2", cwd: "/proj/sub", title: null, updatedAt: "2026-12-05T00:00:00Z" }],
            nextCursor: null,
          });
        }
        return;
      }
      if (msg.method === "session/load" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        if (sid === "missing") {
          child.respondError(msg.id, -32002, "Session not found");
          return;
        }
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Resumed history" },
          },
        });
        child.respond(msg.id, {
          modes: {
            currentModeId: "plan",
            availableModes: [{ id: "plan", name: "Plan" }],
          },
        });
        return;
      }
      if (msg.method === "session/set_model" && msg.id != null) {
        child.respond(msg.id, {});
        return;
      }
      if (msg.method === "session/set_config_option" && msg.id != null) {
        child.respond(msg.id, {
          configOptions: [
            {
              id: "thought_level",
              category: "thought_level",
              name: "Thought Level",
              type: "select",
              currentValue: msg.params?.value,
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
              ],
            },
          ],
        });
        return;
      }
      if (msg.method === "session/prompt" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        activePromptIds.set(sid, msg.id);
        if (activePromptIds.size === 2) {
          // Both prompts arrived concurrently before either resolved.
          child.notify("session/update", {
            sessionId: "s1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "One-" },
            },
          });
          child.notify("session/update", {
            sessionId: "s2",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Two!" },
            },
          });
          child.notify("session/update", {
            sessionId: "s1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-ask",
              name: "ask_question",
              title: "Ask question",
              status: "pending",
              args: {
                questions: [{ question: "Color?", options: ["Red", "Blue"] }],
              },
            },
          });
          child.notify("session/update", {
            sessionId: "s1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "DoneOne" },
            },
          });

          const id2 = activePromptIds.get("s2")!;
          const id1 = activePromptIds.get("s1")!;
          child.respond(id2, {
            stopReason: "end_turn",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          });
          setTimeout(() => {
            child.respond(id1, {
              stopReason: "end_turn",
              usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            });
          }, 15);
        }
      }
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
    });
    clientsToStop.push(client);
    await client.start();

    const listed = await client.listSessions();
    expect(listed).toEqual([
      { sessionId: "old-1", cwd: "/proj", title: "First" },
      { sessionId: "old-2", cwd: "/proj/sub", updatedAt: "2026-12-05T00:00:00Z" },
    ]);

    await client.loadSession("old-1", "/proj");
    expect(store.getSession("old-1")?.status).toBe("idle");
    expect(store.getSession("old-1")?.modeId).toBe("plan");
    expect(store.getSession("old-1")?.entries.map((e) => e.text)).toEqual(["Resumed history"]);

    await expect(client.loadSession("missing", "/proj")).rejects.toThrow(/Session not found/);
    expect(store.getSession("missing")).toBeUndefined();

    const s1 = await client.createSession("/proj");
    const s2 = await client.createSession("/proj");
    expect([s1, s2]).toEqual(["s1", "s2"]);

    await client.setModel("s1", "gemini-2.5-flash");
    await client.setConfigOption("s1", "thought_level", "high");
    expect(store.getSession("s1")?.modelId).toBe("gemini-2.5-flash");
    expect(store.getSession("s1")?.thoughtLevel).toBe("high");

    const order: string[] = [];
    const p1 = client.sendPrompt("s1", "prompt 1").then(() => {
      order.push("s1");
    });
    const p2 = client.sendPrompt("s2", "prompt 2").then(() => {
      order.push("s2");
    });

    await Promise.all([p1, p2]);
    expect(order).toEqual(["s2", "s1"]);

    const state1 = store.getSession("s1")!;
    const state2 = store.getSession("s2")!;
    expect(state2.status).toBe("done");
    expect(state2.entries.at(-1)?.text).toBe("Two!");
    expect(state2.turnUsage?.totalTokens).toBe(15);

    expect(state1.status).toBe("waiting_input");
    expect(state1.entries.at(-1)?.text).toBe("One-DoneOne");
    expect(state1.entries.at(-1)?.toolCalls[0]?.questions).toEqual([
      { question: "Color?", options: ["Red", "Blue"] },
    ]);
  });

  it("resolves permissions, cancels turns, and sends session/cancel before session/close on active closeSession", async () => {
    const child = new FakeChildProcess();
    const sentMethods: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const clientResponses: RpcMessage[] = [];
    const promptRequestIds = new Map<string, number | string>();
    let permSeq = 0;

    child.onClientMessage((msg) => {
      if (msg.method) {
        sentMethods.push({ method: msg.method, params: msg.params });
      } else if (msg.id != null) {
        clientResponses.push(msg);
      }

      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        const id = msg.id === 1 ? "s1" : "s2";
        child.respond(msg.id, { sessionId: id });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        promptRequestIds.set(sid, msg.id);
        permSeq += 1;
        child.requestClient(`perm-${permSeq}`, "session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: `tc-${permSeq}`, title: "Run command", name: "bash" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
          ],
        });
      } else if (msg.method === "session/cancel") {
        const sid = msg.params?.sessionId as string;
        if (sid === "s2") {
          const promptId = promptRequestIds.get("s2");
          if (promptId != null) {
            child.respond(promptId, { stopReason: "cancelled" });
          }
        }
      } else if (msg.method === "session/close" && msg.id != null) {
        child.respond(msg.id, {});
      }
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
    });
    clientsToStop.push(client);
    await client.start();

    await client.createSession("/proj");
    await client.createSession("/proj");

    // 1. Explicit resolvePermission("selected") + cancelTurn
    const p2 = client.sendPrompt("s2", "run test");
    await vi.waitFor(() => {
      expect(store.getSession("s2")?.status).toBe("waiting_approval");
    });
    client.resolvePermission("s2", { outcome: "selected", optionId: "allow_once" });
    expect(store.getSession("s2")?.pendingPermission).toBeNull();
    expect(store.getSession("s2")?.status).toBe("thinking");
    await vi.waitFor(() => {
      expect(clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-1",
        result: { outcome: { outcome: "selected", optionId: "allow_once" } },
      });
    });

    await client.cancelTurn("s2");
    await p2;
    expect(store.getSession("s2")?.status).toBe("interrupted");

    // 2. closeSession on active s1 with pending permission -> cancels permission, sends session/cancel then session/close
    const p1 = client.sendPrompt("s1", "run rm");
    await vi.waitFor(() => {
      expect(store.getSession("s1")?.status).toBe("waiting_approval");
    });

    sentMethods.length = 0;
    await client.closeSession("s1");
    await p1;

    expect(clientResponses).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-2",
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(sentMethods.map((m) => m.method)).toEqual([
      "session/cancel",
      "session/close",
    ]);

    // 3. closeSession on non-active s2 -> sends session/close without session/cancel
    sentMethods.length = 0;
    await client.closeSession("s2");
    expect(sentMethods.map((m) => m.method)).toEqual(["session/close"]);
  });

  it("recovers from unexpected child exit: marks in-flight interrupted, clears permissions, respawns, initializes, reloads sessions, and marks only failed session/load as error", async () => {
    const child1 = new FakeChildProcess();
    const child2 = new FakeChildProcess();
    let spawnCount = 0;
    const child2Methods: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let sessionSeq = 0;

    child1.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child1.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        sessionSeq += 1;
        child1.respond(msg.id, { sessionId: `s${sessionSeq}` });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        if (sid === "s1") {
          child1.notify("session/update", {
            sessionId: "s1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "partial work" },
            },
          });
          child1.requestClient("perm-crash", "session/request_permission", {
            sessionId: "s1",
            toolCall: { toolCallId: "tc-c", title: "Edit file" },
            options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
          });
        }
      }
    });

    child2.onClientMessage((msg) => {
      if (msg.method) {
        child2Methods.push({ method: msg.method, params: msg.params });
      }
      if (msg.method === "initialize" && msg.id != null) {
        child2.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/load" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        if (sid === "s2") {
          child2.respondError(msg.id, -32002, "Session s2 corrupted");
        } else {
          child2.respond(msg.id, {
            modes: {
              currentModeId: "default",
              availableModes: [{ id: "default", name: "Default" }],
            },
          });
        }
      } else if (msg.method === "session/prompt" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        child2.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Recovered!" },
          },
        });
        child2.respond(msg.id, { stopReason: "end_turn" });
      }
    });

    const spawnFn = asSpawnFn(() => {
      spawnCount += 1;
      return (spawnCount === 1 ? child1 : child2) as unknown as ChildProcess;
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn,
    });
    clientsToStop.push(client);
    await client.start();

    await client.createSession("/proj/one");
    await client.createSession("/proj/two");
    await client.createSession("/proj/three");

    const p1 = client.sendPrompt("s1", "do work");
    const p3 = client.sendPrompt("s3", "thinking work");
    await vi.waitFor(() => {
      expect(store.getSession("s1")?.pendingPermission).not.toBeNull();
      expect(store.getSession("s3")?.status).toBe("thinking");
    });
    expect(store.getSession("s2")?.status).toBe("idle");

    // Simulate unexpected crash of child1
    child1.crash(1);

    // Immediately upon crash, in-flight sessions are interrupted and pending permissions are cleared.
    expect(store.getSession("s1")?.status).toBe("interrupted");
    expect(store.getSession("s1")?.pendingPermission).toBeNull();
    expect(store.getSession("s3")?.status).toBe("interrupted");
    expect(store.getSession("s2")?.status).toBe("idle");

    await vi.waitFor(() => {
      expect(spawnCount).toBe(2);
      expect(store.getSession("s2")?.status).toBe("error");
    });

    await Promise.all([p1, p3]);

    const s1 = store.getSession("s1")!;
    expect(s1.status).toBe("interrupted");
    expect(s1.pendingPermission).toBeNull();
    expect(s1.entries.some((e) => e.role === "system")).toBe(true);

    const s2 = store.getSession("s2")!;
    expect(s2.status).toBe("error");
    expect(s2.errorMessage).toContain("Session s2 corrupted");

    const s3 = store.getSession("s3")!;
    expect(s3.status).toBe("interrupted");

    expect(child2Methods[0]?.method).toBe("initialize");
    expect(child2Methods[0]?.params?.clientCapabilities).toEqual({});
    expect(child2Methods.slice(1).map((m) => [m.method, m.params?.sessionId])).toEqual([
      ["session/load", "s1"],
      ["session/load", "s2"],
      ["session/load", "s3"],
    ]);

    // Recovered sessions continue working seamlessly on the respawned child.
    await client.sendPrompt("s1", "continue");
    expect(store.getSession("s1")?.status).toBe("done");
    expect(store.getSession("s1")?.entries.at(-1)?.text).toBe("Recovered!");

    // Intentional stop terminates child2 without triggering another respawn.
    await client.stop();
    expect(child2.killed).toBe(true);
    expect(spawnCount).toBe(2);
  });

  it("stop() cancels in-flight turns, sends SIGTERM, and falls back to SIGKILL", async () => {
    const child = new FakeChildProcess();
    child.ignoreSigterm = true;
    const methodsSeen: Array<[string, unknown]> = [];
    child.onClientMessage((msg) => {
      if (msg.method) {
        methodsSeen.push([msg.method, msg.params?.sessionId]);
      }
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        child.respond(msg.id, { sessionId: "s1" });
      }
      // session/prompt is left unanswered: the turn stays in flight.
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
      killGraceMs: 30,
    });
    await client.start();
    await client.createSession("/proj");
    const prompt = client.sendPrompt("s1", "long task");
    await vi.waitFor(() => {
      expect(methodsSeen.some(([m]) => m === "session/prompt")).toBe(true);
    });

    const started = Date.now();
    await client.stop();
    await prompt;

    expect(methodsSeen).toContainEqual(["session/cancel", "s1"]);
    expect(child.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  it("stop() does not SIGKILL a child that exits after SIGTERM", async () => {
    const child = new FakeChildProcess();
    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      }
    });
    const client = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
      killGraceMs: 5000,
    });
    await client.start();
    await client.stop();
    expect(child.killCalls).toEqual(["SIGTERM"]);
  });

  it("never reloads a closed session during crash recovery", async () => {
    const child1 = new FakeChildProcess();
    const child2 = new FakeChildProcess();
    let spawnCount = 0;
    let sessionSeq = 0;
    const child2Methods: Array<[string, unknown]> = [];

    child1.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child1.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        sessionSeq += 1;
        child1.respond(msg.id, { sessionId: `s${sessionSeq}` });
      } else if (msg.method === "session/close" && msg.id != null) {
        child1.respond(msg.id, {});
      }
    });
    child2.onClientMessage((msg) => {
      if (msg.method) {
        child2Methods.push([msg.method, msg.params?.sessionId]);
      }
      if (msg.method === "initialize" && msg.id != null) {
        child2.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/load" && msg.id != null) {
        child2.respond(msg.id, {});
      }
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => {
        spawnCount += 1;
        return (spawnCount === 1 ? child1 : child2) as unknown as ChildProcess;
      }),
    });
    clientsToStop.push(client);
    await client.start();
    await client.createSession("/proj/one");
    await client.createSession("/proj/two");

    // Close s1 but keep it in the store (e.g. removal not yet applied).
    await client.closeSession("s1");
    child1.crash(1);

    await vi.waitFor(() => {
      expect(child2Methods.some(([m]) => m === "session/load")).toBe(true);
    });
    expect(child2Methods.filter(([m]) => m === "session/load")).toEqual([
      ["session/load", "s2"],
    ]);
  });

  it("crash mid-turn interrupts the session with one system notice and does not duplicate replayed chunks on reload", async () => {
    const child1 = new FakeChildProcess();
    const child2 = new FakeChildProcess();
    let spawnCount = 0;

    child1.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child1.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        child1.respond(msg.id, { sessionId: "s1" });
      } else if (msg.method === "session/prompt") {
        child1.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial work" },
          },
        });
      }
    });
    child2.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child2.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/load" && msg.id != null) {
        child2.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "partial work" },
          },
        });
        child2.respond(msg.id, {});
      }
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => {
        spawnCount += 1;
        return (spawnCount === 1 ? child1 : child2) as unknown as ChildProcess;
      }),
    });
    clientsToStop.push(client);
    await client.start();
    await client.createSession("/proj");
    const p = client.sendPrompt("s1", "do work");
    await vi.waitFor(() => {
      expect(store.getSession("s1")?.activeTurn?.text).toBe("partial work");
    });

    child1.crash(1);
    expect(store.getSession("s1")?.status).toBe("interrupted");
    await vi.waitFor(() => expect(spawnCount).toBe(2));
    await p;
    await new Promise((resolve) => setTimeout(resolve, 50));

    const s1 = store.getSession("s1")!;
    expect(s1.status).toBe("interrupted");
    expect(s1.entries.filter((e) => e.role === "system")).toHaveLength(1);
    expect(s1.entries.filter((e) => e.text === "partial work")).toHaveLength(1);
    expect(s1.activeTurn).toBeNull();
  });

  it("setModel and setConfigOption never synthesize applySessionUpdate payloads", async () => {
    const child = new FakeChildProcess();
    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        child.respond(msg.id, { sessionId: "s1" });
      } else if (msg.method === "session/set_model" && msg.id != null) {
        child.respond(msg.id, {});
      } else if (msg.method === "session/set_config_option" && msg.id != null) {
        if (msg.params?.configId === "thought_level") {
          child.respond(msg.id, {});
        } else {
          child.respond(msg.id, {
            configOptions: [
              { id: "mode", type: "select", currentValue: "plan", options: [{ value: "plan", name: "Plan" }] },
            ],
          });
        }
      }
    });
    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
    });
    clientsToStop.push(client);
    await client.start();
    await client.createSession("/proj");
    const spy = vi.spyOn(store, "applySessionUpdate");

    await client.setModel("s1", "m-x");
    await client.setConfigOption("s1", "thought_level", "low");
    await client.setConfigOption("s1", "mode", "plan");

    expect(spy).not.toHaveBeenCalled();
    const s = store.getSession("s1")!;
    expect(s.modelId).toBe("m-x");
    expect(s.thoughtLevel).toBe("low");
    expect(s.modeId).toBe("plan");
  });

  it("delivers session/update variants tolerated by SessionStore without SDK Zod validation drops or stderr noise", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const child = new FakeChildProcess();

    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        child.respond(msg.id, { sessionId: "s1" });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        // 1. tool_call missing `title` (explicitly supported by SessionStore fallback)
        child.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-notitle",
            name: "ask_question",
            status: "pending",
            args: {
              questions: [{ question: "Next step?", options: ["Continue", "Stop"] }],
            },
          },
        });
        // 2. current_mode_update with `modeId` instead of `currentModeId`
        child.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "current_mode_update",
            modeId: "plan",
          },
        });
        // 3. config_option_update with `configId`/`value` instead of `configOptions` array
        child.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "config_option_update",
            configId: "model",
            value: "gemini-2.5-flash",
          },
        });
        // 4. unrecognized future sessionUpdate variant
        child.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "future_custom_event",
            payload: { ok: true },
          },
        });
        child.respond(msg.id, { stopReason: "end_turn" });
      }
    });

    const debugPath = path.join(os.tmpdir(), `af-client-update-dbg-${Date.now()}.jsonl`);
    tempFiles.push(debugPath);
    const debugLogger = createDebugLogger({ enabled: true, filePath: debugPath });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger,
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
    });
    clientsToStop.push(client);
    await client.start();

    await client.createSession("/proj");
    await client.sendPrompt("s1", "hello");

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    const session = store.getSession("s1")!;
    expect(session.modeId).toBe("plan");
    expect(session.modelId).toBe("gemini-2.5-flash");
    expect(session.status).toBe("waiting_input");
    expect(session.entries.at(-1)?.toolCalls[0]).toMatchObject({
      toolCallId: "tc-notitle",
      name: "ask_question",
      title: "ask_question",
      status: "pending",
      questions: [{ question: "Next step?", options: ["Continue", "Stop"] }],
    });

    // Debug log must still record the unmodified "session/update" wire method name.
    debugLogger.close();
    const loggedMethods = fs
      .readFileSync(debugPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { payload: RpcMessage }).payload.method)
      .filter((m): m is string => typeof m === "string");
    expect(loggedMethods).toContain("session/update");
    expect(loggedMethods).not.toContain("_supergravity/session_update");
  });

  it("handles a secondary crash mid-session/load recovery without falsely marking surviving sessions as error", async () => {
    const child1 = new FakeChildProcess();
    const child2 = new FakeChildProcess();
    const child3 = new FakeChildProcess();
    let spawnCount = 0;
    let sessionSeq = 0;
    const child3Loads: string[] = [];

    child1.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child1.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        sessionSeq += 1;
        child1.respond(msg.id, { sessionId: `s${sessionSeq}` });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        child1.notify("session/update", {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "working..." },
          },
        });
      }
    });

    child2.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child2.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/load" && msg.id != null) {
        // Crash child2 right in the middle of the first session/load!
        child2.crash(1);
      }
    });

    child3.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child3.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/load" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        child3Loads.push(sid);
        child3.respond(msg.id, {
          modes: {
            currentModeId: "default",
            availableModes: [{ id: "default", name: "Default" }],
          },
        });
      } else if (msg.method === "session/list" && msg.id != null) {
        child3.respond(msg.id, { sessions: [] });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        const sid = msg.params?.sessionId as string;
        child3.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Resumed after 2 crashes" },
          },
        });
        child3.respond(msg.id, { stopReason: "end_turn" });
      }
    });

    const children = [child1, child2, child3];
    const spawnFn = asSpawnFn(() => {
      const next = children[spawnCount];
      spawnCount += 1;
      return next as unknown as ChildProcess;
    });

    const store = new SessionStore();
    const setErrorSpy = vi.spyOn(store, "setSessionError");
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn,
    });
    clientsToStop.push(client);
    await client.start();

    await client.createSession("/proj/one");
    await client.createSession("/proj/two");
    await client.createSession("/proj/three");

    const p1 = client.sendPrompt("s1", "start");
    await vi.waitFor(() => {
      expect(store.getSession("s1")?.status).toBe("thinking");
    });

    // Crash child1 -> recovery1 spawns child2 -> child2 crashes during s1 session/load -> recovery2 spawns child3.
    child1.crash(1);

    await vi.waitFor(() => {
      expect(spawnCount).toBe(3);
      expect(child3Loads).toEqual(["s1", "s2", "s3"]);
    });
    await p1;

    // Wait for the full chained recoveryPromise to finish via listSessions() before asserting post-recovery states.
    await client.listSessions();

    expect(setErrorSpy).not.toHaveBeenCalled();
    expect(store.getSession("s1")?.status).toBe("interrupted");
    expect(store.getSession("s2")?.status).toBe("idle");
    expect(store.getSession("s2")?.errorMessage).toBeUndefined();
    expect(store.getSession("s3")?.status).toBe("idle");
    expect(store.getSession("s3")?.errorMessage).toBeUndefined();

    await client.sendPrompt("s1", "continue");
    expect(store.getSession("s1")?.status).toBe("done");
    expect(store.getSession("s1")?.entries.at(-1)?.text).toBe("Resumed after 2 crashes");
  });

  it("maps all ACP stopReason variants and JSON-RPC error codes accurately in sendPrompt", async () => {
    const child = new FakeChildProcess();
    const clientResponses: RpcMessage[] = [];
    const responsesByPrompt = new Map<string, { ok: unknown } | { error: { code: number; message: string } }>([
      ["p-end", { ok: { stopReason: "end_turn" } }],
      ["p-max-tokens", { ok: { stopReason: "max_tokens" } }],
      ["p-max-req", { ok: { stopReason: "max_turn_requests" } }],
      ["p-refusal", { ok: { stopReason: "refusal" } }],
      ["p-missing", { ok: {} }],
      ["p-null-res", { ok: null }],
      ["p-cancelled", { ok: { stopReason: "cancelled" } }],
      ["p-stop-error", { ok: { stopReason: "error" } }],
      ["p-msg-cancel", { error: { code: -32603, message: "Upstream cancelled request unexpectedly" } }],
      ["p-rpc-cancel", { error: { code: -32800, message: "Request cancelled" } }],
    ]);

    child.onClientMessage((msg) => {
      if (!msg.method && msg.id != null) {
        clientResponses.push(msg);
      }
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        child.respond(msg.id, { sessionId: "s1" });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        const blocks = msg.params?.prompt as Array<{ text?: string }> | undefined;
        const promptText = blocks?.[0]?.text ?? "";
        if (promptText === "p-rpc-cancel") {
          child.requestClient("perm-rpc-cancel", "session/request_permission", {
            sessionId: "s1",
            toolCall: { toolCallId: "tc-rpc", title: "Run", name: "bash" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
        }
        const outcome = responsesByPrompt.get(promptText);
        if (outcome && "ok" in outcome) {
          child.respond(msg.id, outcome.ok);
        } else if (outcome && "error" in outcome) {
          child.respondError(msg.id, outcome.error.code, outcome.error.message);
        }
      }
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
    });
    clientsToStop.push(client);
    await client.start();
    await client.createSession("/proj");

    const expectedOk: Array<[string, string]> = [
      ["p-end", "done"],
      ["p-max-tokens", "done"],
      ["p-max-req", "done"],
      ["p-refusal", "done"],
      ["p-missing", "done"],
      ["p-null-res", "done"],
      ["p-cancelled", "interrupted"],
      ["p-stop-error", "error"],
    ];

    for (const [promptText, expectedStatus] of expectedOk) {
      await client.sendPrompt("s1", promptText);
      expect(store.getSession("s1")?.status).toBe(expectedStatus);
    }

    // A non--32800 JSON-RPC error mentioning "cancelled" must map to error, never interrupted.
    await expect(client.sendPrompt("s1", "p-msg-cancel")).rejects.toThrow(/Upstream cancelled/);
    expect(store.getSession("s1")?.status).toBe("error");

    // A -32800 JSON-RPC cancellation must resolve cleanly as interrupted and settle pending permission.
    await client.sendPrompt("s1", "p-rpc-cancel");
    expect(store.getSession("s1")?.status).toBe("interrupted");
    expect(store.getSession("s1")?.pendingPermission).toBeNull();
    await vi.waitFor(() => {
      expect(clientResponses).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-rpc-cancel",
        result: { outcome: { outcome: "cancelled" } },
      });
    });
  });
});

describe("normalizePermissionContent", () => {
  it("keeps text blocks and diffs from toolCall.content and drops unsupported items", () => {
    expect(
      normalizePermissionContent([
        { type: "content", content: { type: "text", text: "about to run" } },
        { type: "diff", path: "a.ts", oldText: "x", newText: "y" },
        { type: "diff", path: "new.ts", newText: "z" },
        { type: "terminal", terminalId: "t1" },
        "junk",
      ]),
    ).toEqual([
      { kind: "text", text: "about to run" },
      { kind: "diff", path: "a.ts", oldText: "x", newText: "y" },
      { kind: "diff", path: "new.ts", oldText: null, newText: "z" },
    ]);
    expect(normalizePermissionContent(undefined)).toEqual([]);
  });
});

describe("AcpClient image prompts", () => {
  async function startClient(agentCapabilities: Record<string, unknown> | undefined) {
    const child = new FakeChildProcess();
    const prompts: unknown[] = [];
    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1, ...(agentCapabilities ? { agentCapabilities } : {}) });
      } else if (msg.method === "session/new" && msg.id != null) {
        child.respond(msg.id, { sessionId: "s1" });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        prompts.push(msg.params?.prompt);
        child.respond(msg.id, { stopReason: "end_turn" });
      }
    });
    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
      killGraceMs: 30,
    });
    await client.start();
    await client.createSession("/proj");
    return { client, store, prompts };
  }

  it("reports image support only when agy advertises promptCapabilities.image", async () => {
    const withImages = await startClient({ promptCapabilities: { image: true } });
    expect(withImages.client.supportsImagePrompts()).toBe(true);
    await withImages.client.stop();

    const without = await startClient({ loadSession: true });
    expect(without.client.supportsImagePrompts()).toBe(false);
    await without.client.stop();
  });

  it("sends attached images as ACP image content blocks after the text, without wrapper text", async () => {
    const { client, store, prompts } = await startClient({ promptCapabilities: { image: true } });
    await client.sendPrompt("s1", "what is this?", {
      images: [{ data: "AAAA", mimeType: "image/png" }],
      displayText: "what is this? [Image #1]",
    });
    expect(prompts).toEqual([
      [
        { type: "text", text: "what is this?" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    ]);
    // The transcript shows the chip the user saw in the input.
    expect(store.getSession("s1")?.entries[0]?.text).toBe("what is this? [Image #1]");

    await client.sendPrompt("s1", "", { images: [{ data: "BBBB", mimeType: "image/jpeg" }] });
    expect(prompts[1]).toEqual([{ type: "image", data: "BBBB", mimeType: "image/jpeg" }]);
    await client.stop();
  });

  it("checks image support after crash recovery, using the respawned agy capabilities", async () => {
    const prompts: unknown[] = [];
    const makeChild = (image: boolean) => {
      const child = new FakeChildProcess();
      child.onClientMessage((msg) => {
        if (msg.method === "initialize" && msg.id != null) {
          child.respond(msg.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, promptCapabilities: { image } },
          });
        } else if (msg.method === "session/new" && msg.id != null) {
          child.respond(msg.id, { sessionId: "s1" });
        } else if (msg.method === "session/load" && msg.id != null) {
          child.respond(msg.id, {});
        } else if (msg.method === "session/prompt" && msg.id != null) {
          prompts.push(msg.params?.prompt);
          child.respond(msg.id, { stopReason: "end_turn" });
        }
      });
      return child;
    };
    const child1 = makeChild(false);
    const child2 = makeChild(true);
    let spawnCount = 0;
    const client = new AcpClient({
      store: new SessionStore(),
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => {
        spawnCount += 1;
        return (spawnCount === 1 ? child1 : child2) as unknown as ChildProcess;
      }),
      killGraceMs: 30,
    });
    await client.start();
    await client.createSession("/proj");
    expect(client.supportsImagePrompts()).toBe(false);

    child1.crash(1);
    await client.sendPrompt("s1", "", { images: [{ data: "AAAA", mimeType: "image/png" }] });
    expect(prompts).toEqual([[{ type: "image", data: "AAAA", mimeType: "image/png" }]]);
    await client.stop();
  });

  it("orders image blocks before the text only when the user led with the image", async () => {
    const { client, prompts } = await startClient({ promptCapabilities: { image: true } });
    const images = [{ data: "AAAA", mimeType: "image/png" }];
    await client.sendPrompt("s1", "/etc/hosts explain", { images, imagesFirst: true });
    await client.sendPrompt("s1", "explain", { images });
    expect(prompts).toEqual([
      [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: "/etc/hosts explain" },
      ],
      [
        { type: "text", text: "explain" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    ]);
    await client.stop();
  });

  it("refuses to send images when agy does not support them", async () => {
    const { client, prompts } = await startClient(undefined);
    await expect(
      client.sendPrompt("s1", "x", { images: [{ data: "AAAA", mimeType: "image/png" }] }),
    ).rejects.toThrow("Images aren't supported by this agy version");
    expect(prompts).toEqual([]);
    await client.stop();
  });
});

describe("AcpClient modelThoughtLevels", () => {
  it("populates modelThoughtLevels on session/new from models.availableModels and configOptions[id='model']", async () => {
    const child = new FakeChildProcess();
    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1 });
      } else if (msg.method === "session/new" && msg.id != null) {
        child.respond(msg.id, {
          sessionId: "s-effort-map",
          models: {
            currentModelId: "gemini-4-neon-medium",
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
              { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
              { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
              { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
              { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
          },
          configOptions: [
            {
              id: "model",
              category: "model",
              name: "Model",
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
              name: "Thought Level",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
                { value: "xhigh", name: "XHigh" },
              ],
            },
          ],
        });
      }
    });

    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
      killGraceMs: 30,
    });
    await client.start();
    try {
      const sid = await client.createSession("/proj");
      const session = store.getSession(sid)!;
      expect(session.modelId).toBe("gemini-4-neon");
      expect(session.availableModels.map((m) => m.modelId)).toEqual([
        "gemini-4-neon",
        "claude-opus-5-5",
        "gemini-pro-orchestrator-neon",
      ]);
      expect(session.modelThoughtLevels).toEqual({
        "gemini-4-neon": ["low", "high", "xhigh"],
        "claude-opus-5-5": ["low", "medium"],
        "gemini-pro-orchestrator-neon": [],
      });
    } finally {
      await client.stop();
    }
  });

  it("clears thoughtLevel and availableThoughtLevels when session/load returns configOptions with model but no thought_level", async () => {
    const child = new FakeChildProcess();
    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        child.respond(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      } else if (msg.method === "session/load" && msg.id != null) {
        child.respond(msg.id, {
          configOptions: [
            {
              id: "model",
              category: "model",
              name: "Model",
              type: "select",
              currentValue: "gemini-pro-orchestrator-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
              ],
            },
          ],
        });
      }
    });

    const store = new SessionStore();
    store.upsertSession({
      sessionId: "s-existing",
      cwd: "/proj",
      status: "idle",
      modelId: "gemini-4-neon",
      availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
      modeId: "default",
      availableModes: [{ id: "default", name: "Default" }],
      thoughtLevel: "high",
      availableThoughtLevels: [{ value: "high", name: "High" }],
      availableCommands: [],
      entries: [],
      activeTurn: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    });

    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => child as unknown as ChildProcess),
      killGraceMs: 30,
    });
    await client.start();
    try {
      await client.loadSession("s-existing", "/proj");
      const loaded = store.getSession("s-existing")!;
      expect(loaded.modelId).toBe("gemini-pro-orchestrator-neon");
      expect(loaded.thoughtLevel).toBe("");
      expect(loaded.availableThoughtLevels).toEqual([]);
    } finally {
      await client.stop();
    }
  });
});

describe("AcpClient.reloadSession", () => {
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "../fixtures/acp/load-after-external-turn.json"),
      "utf8",
    ),
  ) as { updates: Array<{ params: Record<string, unknown> }> };

  function setup(opts: { holdPrompt?: boolean; failLoadAfter?: number } = {}) {
    const children: FakeChildProcess[] = [];
    const loads: string[] = [];
    const wire = (child: FakeChildProcess) => {
      child.onClientMessage((msg) => {
        if (msg.id == null) return;
        if (msg.method === "initialize") {
          child.respond(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
        } else if (msg.method === "session/new") {
          child.respond(msg.id, { sessionId: "sess-ext" });
        } else if (msg.method === "session/load") {
          loads.push(msg.params?.sessionId as string);
          if (opts.failLoadAfter !== undefined && loads.length > opts.failLoadAfter) {
            child.respondError(msg.id, -32000, "load boom");
            return;
          }
          for (const u of fixture.updates) child.notify("session/update", u.params);
          child.respond(msg.id, {});
        } else if (msg.method === "session/prompt" && !opts.holdPrompt) {
          child.respond(msg.id, { stopReason: "end_turn" });
        }
      });
    };
    const store = new SessionStore();
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => {
        const child = new FakeChildProcess();
        wire(child);
        children.push(child);
        return child as unknown as ChildProcess;
      }),
      killGraceMs: 30,
    });
    return { store, client, children, loads };
  }

  const texts = (store: SessionStore) =>
    store.getSession("sess-ext")?.entries.map((e) => e.text);

  it("replays the fixture into a cleared transcript with no duplicates", async () => {
    const { store, client } = setup();
    await client.start();
    await client.createSession("/ws");
    await client.sendPrompt("sess-ext", "stale local turn");
    await client.reloadSession("sess-ext");
    expect(texts(store)).toEqual([
      "Reply with exactly: ALPHA",
      "ALPHA",
      "Reply with exactly: BRAVO",
      "BRAVO",
    ]);
    await client.reloadSession("sess-ext");
    expect(texts(store)).toHaveLength(4);
    expect(store.getSession("sess-ext")?.status).toBe("idle");
    await client.stop();
  });

  it("rejects during a turn and leaves the transcript unchanged", async () => {
    const { store, client, loads } = setup({ holdPrompt: true });
    await client.start();
    await client.createSession("/ws");
    void client.sendPrompt("sess-ext", "long task").catch(() => {});
    await vi.waitFor(() => expect(store.getSession("sess-ext")?.activeTurn).not.toBeNull());
    const before = store.getSession("sess-ext")?.entries;
    await expect(client.reloadSession("sess-ext")).rejects.toThrow(
      "Wait for the turn to finish before /reload",
    );
    expect(store.getSession("sess-ext")?.entries).toBe(before);
    expect(store.getSession("sess-ext")?.activeTurn).not.toBeNull();
    expect(loads).toEqual([]);
    await client.stop();
  });

  it("waits for crash recovery, then reloads exactly once", async () => {
    const { store, client, children, loads } = setup();
    await client.start();
    await client.createSession("/ws");
    children[0]!.crash(1);
    await client.reloadSession("sess-ext");
    // One suppressed recovery load plus the single explicit reload.
    expect(loads).toEqual(["sess-ext", "sess-ext"]);
    expect(texts(store)).toHaveLength(4);
    await client.stop();
  });

  it("tells the user to retry when the reload's session/load fails", async () => {
    const { client } = setup({ failLoadAfter: 0 });
    await client.start();
    await client.createSession("/ws");
    await expect(client.reloadSession("sess-ext")).rejects.toThrow(/load boom.*Try \/reload again/);
    await client.stop();
  });

  it("restores the transcript when the reload's session/load fails", async () => {
    const { store, client } = setup({ failLoadAfter: 0 });
    await client.start();
    await client.createSession("/ws");
    await client.sendPrompt("sess-ext", "keep me");
    const before = texts(store);
    expect(before?.length).toBeGreaterThan(0);
    await expect(client.reloadSession("sess-ext")).rejects.toThrow(/Try \/reload again/);
    expect(texts(store)).toEqual(before);
    await client.stop();
  });

  it("rejects a second /reload while one is in flight", async () => {
    const { client } = setup();
    await client.start();
    await client.createSession("/ws");
    const first = client.reloadSession("sess-ext");
    await expect(client.reloadSession("sess-ext")).rejects.toThrow("A reload is already running");
    await first;
    await client.stop();
  });

  it("rejects for an unknown session", async () => {
    const { client } = setup();
    await client.start();
    await expect(client.reloadSession("nope")).rejects.toThrow("No active session");
    await client.stop();
  });

  it("releases the reload guard if store.resetTranscript throws", async () => {
    const { store, client } = setup();
    await client.start();
    await client.createSession("/ws");
    vi.spyOn(store, "resetTranscript").mockImplementationOnce(() => {
      throw new Error("reset boom");
    });
    await expect(client.reloadSession("sess-ext")).rejects.toThrow("reset boom");
    await expect(client.reloadSession("sess-ext")).resolves.toBeUndefined();
    await client.stop();
  });
});

describe("AcpClient fork and addDirectory", () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../fixtures/acp/fork-and-resume.json"), "utf8"),
  ) as {
    initialize: { agentCapabilities: unknown };
    forkLoadUpdates: Array<{ params: Record<string, unknown> }>;
  };

  function setup(
    opts: {
      caps?: Record<string, unknown>;
      failResume?: boolean;
      failForkLoad?: boolean;
      failClose?: boolean;
      metaFile?: string;
      holdPrompt?: boolean;
    } = {},
  ) {
    const children: FakeChildProcess[] = [];
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const caps = opts.caps ?? fixture.initialize.agentCapabilities;
    const wire = (child: FakeChildProcess) => {
      child.onClientMessage((msg) => {
        if (msg.id == null || !msg.method) return;
        requests.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.method === "initialize") {
          child.respond(msg.id, { protocolVersion: 1, agentInfo: { name: "agy", version: "1.5.25" }, agentCapabilities: caps });
        } else if (msg.method === "session/new") {
          child.respond(msg.id, { sessionId: "src", _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } } });
        } else if (msg.method === "logout") {
          child.respond(msg.id, {});
        } else if (msg.method === "session/prompt") {
          if (!opts.holdPrompt) child.respond(msg.id, { stopReason: "end_turn" });
        } else if (msg.method === "session/fork") {
          child.respond(msg.id, { sessionId: "forked" });
        } else if (msg.method === "session/load") {
          const sid = msg.params?.sessionId as string;
          if (sid === "forked") {
            if (opts.failForkLoad) {
              child.respondError(msg.id, -32000, "fork load boom");
              return;
            }
            for (const u of fixture.forkLoadUpdates) {
              child.notify("session/update", { ...u.params, sessionId: "forked" });
            }
          }
          child.respond(msg.id, {});
        } else if (msg.method === "session/close") {
          if (opts.failClose) child.respondError(msg.id, -32000, "close boom");
          else child.respond(msg.id, {});
        } else if (msg.method === "session/resume") {
          if (opts.failResume) child.respondError(msg.id, -32000, "resume boom");
          else child.respond(msg.id, {});
        }
      });
    };
    const metaFile = opts.metaFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fork-")), "sessions.json");
    const store = new SessionStore({ localMetaStore: createLocalSessionMetaStore(metaFile) });
    const client = new AcpClient({
      store,
      debugLogger: createDebugLogger({ enabled: false }),
      spawnFn: asSpawnFn(() => {
        const child = new FakeChildProcess();
        wire(child);
        children.push(child);
        return child as unknown as ChildProcess;
      }),
      killGraceMs: 30,
    });
    return { store, client, children, requests, metaFile };
  }

  it("records the plan tier from session/new and announces it through the store", async () => {
    const { store, client } = setup();
    await client.start();
    expect(client.getAccountTier()).toBeNull();
    expect(store.getAgentInfo()?.version).toBe("1.5.25");
    const listener = vi.fn();
    store.subscribeActive(listener);
    await client.createSession("/ws");
    expect(client.getAccountTier()).toEqual({ name: "Google AI Pro", id: "g1-pro-tier" });
    expect(listener).toHaveBeenCalled();
  });

  it("logout sends the ACP logout request once, marks every session error and blocks prompts", async () => {
    const { store, client, requests } = setup();
    await client.start();
    await client.createSession("/ws");
    const message = await client.logout();
    expect(message).toBe("Logged out of agy. Run agy to log in again, then restart sgy.");
    expect(requests.filter((r) => r.method === "logout")).toEqual([{ method: "logout", params: {} }]);
    expect(store.getSession("src")?.status).toBe("error");
    expect(store.getSession("src")?.errorMessage).toBe(message);
    expect(client.isLoggedOut()).toBe(true);
    expect(await client.logout()).toBe(message);
    expect(requests.filter((r) => r.method === "logout")).toHaveLength(1);
    await expect(client.sendPrompt("src", "hi")).rejects.toThrow(message);
    expect(requests.some((r) => r.method === "session/prompt")).toBe(false);
  });

  it("refuses logout without sending a request when agy does not advertise auth.logout", async () => {
    const { client, requests } = setup({ caps: { sessionCapabilities: {} } });
    await client.start();
    await expect(client.logout()).rejects.toThrow("This agy version doesn't support logout over ACP");
    expect(requests.some((r) => r.method === "logout")).toBe(false);
  });

  it("forks into a new titled session, applies the replay and leaves the source alone", async () => {
    const { store, client, requests } = setup();
    await client.start();
    await client.createSession("/ws");
    store.setSessionLocalTitle("src", "My chat");
    const before = store.getSession("src");
    const newId = await client.forkSession("src");
    expect(newId).toBe("forked");
    const fork = requests.find((r) => r.method === "session/fork");
    expect(fork?.params).toEqual({ sessionId: "src", cwd: "/ws", mcpServers: [], additionalDirectories: [] });
    expect(store.getSessionLocalMeta("forked")?.title).toBe("My chat (fork)");
    expect(store.getSession("forked")?.entries.map((e) => e.text)).toEqual([
      "Reply with exactly: ALPHA",
      "ALPHA",
    ]);
    expect(store.getSession("src")).toBe(before);
    expect(requests.some((r) => r.method === "session/close")).toBe(false);
    await client.stop();
  });

  it("refuses to fork when agy does not advertise the capability", async () => {
    const { client, requests } = setup({ caps: { sessionCapabilities: { resume: {} } } });
    await client.start();
    await client.createSession("/ws");
    await expect(client.forkSession("src")).rejects.toThrow("This agy version can't fork sessions");
    expect(requests.some((r) => r.method === "session/fork")).toBe(false);
    await client.stop();
  });

  it("addDirectory resumes with the full list and persists it at 0600", async () => {
    const { store, client, requests, metaFile } = setup();
    await client.start();
    await client.createSession("/ws");
    await client.addDirectory("src", "/a");
    await client.addDirectory("src", "/b");
    const resumes = requests.filter((r) => r.method === "session/resume");
    expect(resumes.map((r) => r.params)).toEqual([
      { sessionId: "src", cwd: "/ws", mcpServers: [], additionalDirectories: ["/a"] },
      { sessionId: "src", cwd: "/ws", mcpServers: [], additionalDirectories: ["/a", "/b"] },
    ]);
    expect(store.getSession("src")?.additionalDirectories).toEqual(["/a", "/b"]);
    const saved = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    expect(saved.src.additionalDirectories).toEqual(["/a", "/b"]);
    expect(fs.statSync(metaFile).mode & 0o777).toBe(0o600);
    await client.stop();
  });

  it("addDirectory leaves state unchanged when resume is rejected", async () => {
    const { store, client, metaFile } = setup({ failResume: true });
    await client.start();
    await client.createSession("/ws");
    await expect(client.addDirectory("src", "/a")).rejects.toThrow("resume boom");
    expect(store.getSession("src")?.additionalDirectories).toEqual([]);
    expect(fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, "utf8")).src : undefined).toBeUndefined();
    await client.stop();
  });

  it("addDirectory is refused without resume and additionalDirectories capabilities", async () => {
    const { client, requests } = setup({ caps: { sessionCapabilities: { resume: {} } } });
    await client.start();
    await client.createSession("/ws");
    await expect(client.addDirectory("src", "/a")).rejects.toThrow(
      "This agy version can't add folders to a session",
    );
    expect(requests.some((r) => r.method === "session/resume")).toBe(false);
    await client.stop();
  });

  it("crash recovery and later loads pass the stored directories", async () => {
    const { client, children, requests } = setup();
    await client.start();
    await client.createSession("/ws");
    await client.addDirectory("src", "/a");
    children[0]!.crash(1);
    await client.loadSession("src", "/ws");
    const loads = requests.filter((r) => r.method === "session/load");
    expect(loads.length).toBeGreaterThanOrEqual(2);
    for (const load of loads) {
      expect(load.params.additionalDirectories).toEqual(["/a"]);
    }
    await client.stop();
  });

  it("omits additionalDirectories from session/load unless agy advertised it", async () => {
    const { client, requests } = setup({ caps: { loadSession: true, sessionCapabilities: { resume: {} } } });
    await client.start();
    await client.createSession("/ws");
    await client.loadSession("src", "/ws");
    const load = requests.find((r) => r.method === "session/load");
    expect(load).toBeDefined();
    expect("additionalDirectories" in load!.params).toBe(false);
    await client.stop();
  });

  it("a fresh process loads a session using directories saved in sessions.json", async () => {
    const first = setup();
    await first.client.start();
    await first.client.createSession("/ws");
    await first.client.addDirectory("src", "/a");
    await first.client.stop();
    const second = setup({ metaFile: first.metaFile });
    await second.client.start();
    await second.client.loadSession("src", "/ws");
    const load = second.requests.find((r) => r.method === "session/load");
    expect(load?.params.additionalDirectories).toEqual(["/a"]);
    expect(second.store.getSession("src")?.additionalDirectories).toEqual(["/a"]);
    await second.client.stop();
  });

  it("fork sends the source's directories and persists them for the new id", async () => {
    const { store, client, requests, metaFile } = setup();
    await client.start();
    await client.createSession("/ws");
    await client.addDirectory("src", "/a");
    await client.forkSession("src");
    const fork = requests.find((r) => r.method === "session/fork");
    expect(fork?.params.additionalDirectories).toEqual(["/a"]);
    expect(store.getSession("forked")?.additionalDirectories).toEqual(["/a"]);
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).forked.additionalDirectories).toEqual(["/a"]);
    await client.stop();
  });

  it("fork and addDirectory are rejected while a turn is in flight", async () => {
    const { store, client, requests } = setup({ holdPrompt: true });
    await client.start();
    await client.createSession("/ws");
    void client.sendPrompt("src", "long").catch(() => {});
    await vi.waitFor(() => expect(store.getSession("src")?.activeTurn).not.toBeNull());
    await expect(client.forkSession("src")).rejects.toThrow("Wait for the turn to finish before /fork");
    await expect(client.addDirectory("src", "/a")).rejects.toThrow(
      "Wait for the turn to finish before /add-dir",
    );
    expect(requests.some((r) => r.method === "session/fork" || r.method === "session/resume")).toBe(false);
    await client.stop();
  });

  it("closes the forked session best-effort when loadApply fails after session/fork", async () => {
    const { client, requests } = setup({ failForkLoad: true, failClose: true });
    await client.start();
    await client.createSession("/ws");
    await expect(client.forkSession("src")).rejects.toThrow(/Forked, but loading the copy failed:.*fork load boom/);
    expect(requests.filter((r) => r.method === "session/close").map((r) => r.params)).toEqual([
      { sessionId: "forked" },
    ]);
    await client.stop();
  });

  it("omits additionalDirectories from load and fork and rejects addDirectory when capability is absent", async () => {
    const { store, client, requests } = setup({
      caps: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } },
    });
    await client.start();
    await client.createSession("/ws");
    store.setSessionAdditionalDirectories("src", ["/a"]);
    await expect(client.addDirectory("src", "/b")).rejects.toThrow(
      "This agy version can't add folders to a session",
    );
    await client.loadSession("src", "/ws");
    await client.forkSession("src");
    const load = requests.find((r) => r.method === "session/load" && r.params.sessionId === "src");
    const fork = requests.find((r) => r.method === "session/fork");
    expect(load).toBeDefined();
    expect("additionalDirectories" in load!.params).toBe(false);
    expect(fork).toBeDefined();
    expect("additionalDirectories" in fork!.params).toBe(false);
    await client.stop();
  });
});
