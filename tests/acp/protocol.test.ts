import { runAgyProbe } from "../../scripts/probe-agy.js";
import { compareAgyBaseline } from "../../scripts/lib/agy-baseline.js";
import { createAsyncLock } from "../../scripts/lib/async-pool.js";
import {
  buildLiveDriverOptions,
  createTerminalPermissionSupervisor,
  LIVE_PERMISSION_DECISION_TIMEOUT_MS,
  LIVE_WAIT_TIMEOUT_MS,
  resolveSharedPermissionTimeouts,
} from "../../scripts/lib/live-session.js";
import { runFileWriteChecks } from "../../scripts/lib/probe-workspace.js";
import {
  classifyEvalSession,
  isReadOnlyFileRequest,
  REQUIRED_ORCHESTRATOR_TOOLS,
  resolveEvalCasePermissionPolicy,
  resolveEvalLifecyclePermissionPolicy,
  runOrchestratorEval,
  summarizeBridgeDiscovery,
  toolCallTargetsExactFile,
  type CaseEvidence,
} from "../../scripts/eval-orchestrator.js";
import { scoreRun, STEP5_CASE_IDS } from "../../scripts/lib/delegation-score.js";
import { absPath, builderSid, plannerSid, sid, slotId, wsRoot } from "../helpers/ids.js";
import { asPlannerSessionId, requireTaskId } from "../../src/domain/ids.js";
import {
  createCheckpointService,
  type CheckpointCaptureOutcome,
  type CheckpointService,
} from "../../src/git/checkpoints.js";
import { execFileSync, spawn as nodeSpawn, type ChildProcess, type spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createSessionDriver,
  SessionDriver,
  SessionDriverError,
  type DriverPermissionDecision,
  type DriverPermissionProposal,
  type SessionDriverOptions,
} from "../../scripts/lib/session-driver.js";
import {
  mapDriverEventToHeadless,
  parseNdjsonEvents,
  type HeadlessEvent,
  type HeadlessResultEvent,
} from "../../scripts/lib/headless-events.js";
import { syncSessionSnapshot, type DriverEvent, type SessionCursor } from "../../scripts/lib/session-driver-types.js";
import { parseToolCall } from "../../src/store/tool-call-model.js";
import { createBoundedStderrWriter, createHeadlessRedactor } from "../../scripts/lib/headless-redaction.js";
import { runHeadless } from "../../scripts/headless-runner.js";
import type { QuotaManager } from "../../src/acp/quota.js";
import { createLoggedStream, teardownChildAndConnection } from "../../src/acp/transport.js";
import { formatAgyTooOldError, validateAgyVersion } from "../../src/acp/agy-command.js";
import {
  AcpClient,
  checkAgyAvailability,
  normalizePermissionContent,
  type AcpClientOptions,
} from "../../src/acp/client.js";
import { CheckoutCache } from "../../src/store/checkout-cache.js";
import { PermissionBroker } from "../../src/acp/permissions.js";
import { createDebugLogger } from "../../src/acp/debug-log.js";
import {
  buildDelegateTaskTool,
  OrchestratorMcpServer,
  type DelegateTaskArgs,
  type DelegateTaskResult,
} from "../../src/acp/mcp-server.js";
import { createOrchestratorObserver } from "../../src/acp/orchestrator-observer.js";
import { BackgroundTaskRegistry, DEFAULT_ORCHESTRATOR_TASK_LIMITS } from "../../src/acp/orchestrator-tasks.js";
import { runMcpShim } from "../../src/acp/mcp-shim.js";
import { formatStartupError } from "../../src/acp/startup-errors.js";
import { formatCliStartupError } from "../../src/cli.js";
import { restoreSessionSettings } from "../../src/acp/session-settings.js";
import { createSessionWithDefaults, newSessionDefaultsFromConfig } from "../../src/ui/new-session.js";
import { runGit } from "../../src/git/git-command.js";
import * as sessionSettings from "../../src/acp/session-settings.js";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import {
  createInMemoryConfigStore,
  DEFAULT_ORCHESTRATOR_CONFIG,
  type OrchestratorConfig,
} from "../../src/store/local-config.js";
import { createLocalSessionMetaStore } from "../../src/store/local-session-meta.js";
import { SessionStore } from "../../src/store/session-store.js";
import { createSessionState } from "../../src/store/session-transitions.js";
import {
  createConnectedClient,
  defaultSessionNewPayload,
  FakeAgyServer,
  FakeChildProcess,
  type FakeAgyHandlers,
  type RpcMessage,
} from "../helpers/fake-agy.js";
import { hasCommand, isPosix, withPlatform } from "../helpers/env.js";
import { modelRunOptions } from "../helpers/model-runs.js";
import {
  assertModelMatchesReal,
  asyncOrchestratorCommands,
  createOrchestratorModelHarness,
  drainAndVerifyShutdown,
  releaseHeldBuilderPrompt,
  releaseHeldCreate,
  runAdvanceTimeCommand,
  runCloseParentCommand,
  runDelegateCommand,
  runRealPlannerPromptCommand,
  runRestartCommand,
  runTaskCancelCommand,
  runTaskStatusCommand,
  runUpdateConfigCommand,
} from "../helpers/orchestrator-model.js";

vi.mock(import("node:child_process"), { spy: true });

const asSpawn = (fn: (cmd: string, args: readonly string[], opts?: unknown) => unknown): typeof spawn =>
  fn as unknown as typeof spawn;

const RELOAD_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../fixtures/acp/load-after-external-turn.json"), "utf8"),
) as { updates: Array<{ params: Record<string, unknown> }> };

const FORK_FIXTURE = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../fixtures/acp/fork-and-resume.json"), "utf8"),
) as {
  initialize: { agentCapabilities: Record<string, unknown> };
  forkLoadUpdates: Array<{ params: Record<string, unknown> }>;
};

const ORCHESTRATOR_MCP = [expect.objectContaining({ name: "supergravity-orchestrator" })];

const permissionRequest = (extraOptions: unknown[] = []) =>
  ({
    sessionId: "s",
    toolCall: { toolCallId: "t" },
    options: [{ optionId: "a", name: "A", kind: "allow_once" }, ...extraOptions],
  }) as never;

const queuedPermission = (toolCallId: string) =>
  ({
    sessionId: "s",
    toolCall: { toolCallId, title: toolCallId },
    options: [{ optionId: `allow_${toolCallId}`, name: "Allow", kind: "allow_once" }],
  }) as never;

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
    if (!old.ok) {
      expect(old.error).toMatch(/1\.5\.0/);
      expect(validateAgyVersion("1.4.2")).toEqual({ kind: "too_old", version: "1.4.2", error: old.error });
    }
    expect(validateAgyVersion("v1.5.25")).toEqual({ kind: "supported", version: "1.5.25" });
    expect(validateAgyVersion("1.5.25-rc.1")).toEqual({ kind: "supported", version: "1.5.25-rc.1" });
    expect(validateAgyVersion("1.5.25+build.7")).toEqual({ kind: "supported", version: "1.5.25+build.7" });
    expect(validateAgyVersion("1.5.25oops")).toEqual({ kind: "unknown" });
    expect(validateAgyVersion("1.5.25.4")).toEqual({ kind: "unknown" });
    expect(validateAgyVersion("1.4.0\u001b[31m")).toEqual({ kind: "unknown" });
    expect(validateAgyVersion("\u001b[31m1.4.0\u001b[0m")).toEqual({ kind: "unknown" });
    expect(validateAgyVersion(undefined)).toEqual({ kind: "unknown" });
    expect(validateAgyVersion("")).toEqual({ kind: "unknown" });
    expect(validateAgyVersion("dev-build")).toEqual({ kind: "unknown" });
    expect(formatAgyTooOldError("1.4.0\u001b[31m")).not.toContain("\u001b");

    const ansiOldHelp = await checkAgyAvailability(
      asSpawn(() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stdout.write("agy \u001b[31m1.4.0\u001b[0m\n");
          child.exitCode = 0;
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child as unknown as ChildProcess;
      }),
    );
    expect(ansiOldHelp.ok).toBe(false);
    if (!ansiOldHelp.ok) {
      expect(ansiOldHelp.error).toContain("v1.4.0");
      expect(ansiOldHelp.error).not.toContain("\u001b");
    }

    const ansiErrHelp = await checkAgyAvailability(
      asSpawn(() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stderr.write("\u001b[31mbad flag\u001b[0m\n");
          child.exitCode = 1;
          child.emit("exit", 1, null);
          child.emit("close", 1, null);
        });
        return child as unknown as ChildProcess;
      }),
    );
    expect(ansiErrHelp.ok).toBe(false);
    if (!ansiErrHelp.ok) {
      expect(ansiErrHelp.error).toContain("bad flag");
      expect(ansiErrHelp.error).not.toContain("\u001b");
    }

    const missing = await checkAgyAvailability(
      asSpawn(() => {
        const child = new FakeChildProcess();
        queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" })));
        return child as unknown as ChildProcess;
      }),
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/not found on PATH[\s\S]*1\.5\.0/);

    const syncThrow = await checkAgyAvailability(
      asSpawn(() => {
        throw new Error("EACCES boom");
      }),
    );
    expect(syncThrow.ok).toBe(false);
    if (!syncThrow.ok) expect(syncThrow.error).toContain("could not be started");
  });

  const authOnce = formatStartupError({ code: -32000, message: "nope" });
  const genericOnce = formatStartupError(new Error("boom"), "stderr line");
  it.each<[string, () => string, unknown]>([
    [
      "code -32000 is auth",
      () => formatStartupError({ code: -32000, message: "nope" }).message,
      expect.stringContaining("agy acp --login"),
    ],
    [
      "'sign in' text is auth",
      () => formatStartupError(new Error("Please sign in")).message,
      expect.stringContaining("agy acp --login"),
    ],
    [
      "'designing' and 'signing' are not auth",
      () => formatStartupError(new Error("Error designing schema"), "signing failed").message,
      "Failed to start 'agy acp': Error designing schema (signing failed)",
    ],
    ["an auth message is not wrapped twice", () => formatStartupError(authOnce).message, authOnce.message],
    [
      "a startup message is not wrapped twice",
      () => formatStartupError(genericOnce, "stderr line").message,
      genericOnce.message,
    ],
    [
      "CLI keeps text that already says agy acp --login",
      () => formatCliStartupError(new Error("run agy acp --login first")),
      "run agy acp --login first",
    ],
    ["CLI formats an auth error", () => formatCliStartupError({ code: -32000, message: "nope" }), authOnce.message],
    ["CLI leaves an unrelated error as is", () => formatCliStartupError(new Error("boom")), "boom"],
  ])("maps startup errors: %s", (_name, run, expected) => {
    expect(run()).toEqual(expected);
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
    const stream = createLoggedStream(
      {
        readable: new ReadableStream({
          start(controller) {
            controller.enqueue(notification);
            controller.close();
          },
        }),
        writable: new WritableStream(),
      },
      createDebugLogger({ enabled: false }),
    );
    expect((await stream.readable.getReader().read()).value).toMatchObject({
      method: "_supergravity/session_update",
    });
    expect(notification.method).toBe("session/update");
  });

  it.each<
    [
      string,
      Partial<AcpClientOptions> & { debug?: boolean; processEnv?: Record<string, string> },
      {
        args: string[];
        env: Record<string, string | undefined>;
        version?: string;
      },
    ]
  >([
    [
      "default",
      {},
      {
        args: ["acp"],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false", AGY_CLI_AUTO_COMPACT_OVERRIDE: undefined },
      },
    ],
    [
      "--isolated",
      { isolated: true },
      { args: ["acp", "--process-per-session"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
    ],
    [
      "auto-compact override",
      { autoCompactOverride: parseAutoCompactOverride("600k")! },
      { args: ["acp"], env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "600K" } },
    ],
    [
      "custom environment",
      { processEnv: { TEST_AGY_ENV: "present", BROWSER: "true" } },
      {
        args: ["acp"],
        env: {
          TEST_AGY_ENV: "present",
          BROWSER: "false",
          AGY_CLI_DISABLE_AUTO_UPDATE: "true",
          AGY_CLI_AUTO_COMPACT_OVERRIDE: undefined,
        },
      },
    ],
    ["app version and debug log", { appVersion: "9.8.7", debug: true }, { args: ["acp"], env: {}, version: "9.8.7" }],
  ])("spawns agy acp and initializes with {}: %s", async (_name, row, expected) => {
    const { debug, processEnv, ...options } = row;
    for (const [key, value] of Object.entries(processEnv ?? {})) vi.stubEnv(key, value);
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-proto-"));
    tempDirs.push(dir);
    const debugPath = path.join(dir, "debug.jsonl");
    const debugLogger = createDebugLogger(debug ? { enabled: true, filePath: debugPath } : { enabled: false });
    onTestFinished(() => debugLogger.close());
    const server = new FakeAgyServer();
    const client = track(
      new AcpClient({
        store: new SessionStore(),
        debugLogger,
        spawnFn: server.spawnFn,
        killGraceMs: 30,
        ...options,
      }),
      server,
    );
    await client.start();

    const spawnEnv = (server.spawnCalls[0]?.opts as { env: NodeJS.ProcessEnv }).env;
    expect(server.spawnCalls[0]?.args).toEqual(expected.args);
    for (const [key, value] of Object.entries(expected.env)) expect(spawnEnv[key]).toBe(value);
    expect(server.requests.find((r) => r.method === "initialize")?.params).toMatchObject({
      clientCapabilities: {},
      clientInfo: { name: "supergravity-cli", ...(expected.version ? { version: expected.version } : {}) },
    });
    if (debug) {
      debugLogger.close();
      const lines = fs
        .readFileSync(debugPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { direction: string; payload: RpcMessage });
      expect(lines).toContainEqual(
        expect.objectContaining({ direction: "out", payload: expect.objectContaining({ method: "initialize" }) }),
      );
      expect(lines).toContainEqual(expect.objectContaining({ direction: "in" }));
    }
  });

  it.each<[string, () => ChildProcess, RegExp]>([
    [
      "auth text on stderr before initialize",
      () => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stderr.write("Not logged in");
          child.crash(1);
        });
        return child as unknown as ChildProcess;
      },
      /agy acp --login/,
    ],
    [
      "auth text on stderr before exit and immediate close during initialize",
      () => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stderr.write("\u001b[31mNot logged in\u001b[0m");
          child.crash(1);
          child.emit("close", 1, null);
        });
        return child as unknown as ChildProcess;
      },
      /agy acp --login/,
    ],
    [
      "other stderr before exit and immediate close strips terminal controls",
      () => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stderr.write("\u001b[31msegfault\u001b[0m\u001b]0;title\u0007");
          child.crash(1);
          child.emit("close", 1, null);
        });
        return child as unknown as ChildProcess;
      },
      /^Failed to start 'agy acp': agy acp exited with code 1 \(segfault\)$/,
    ],
    [
      "other stderr before initialize",
      () => {
        const child = new FakeChildProcess();
        queueMicrotask(() => {
          child.stderr.write("segfault in agy");
          child.crash(1);
        });
        return child as unknown as ChildProcess;
      },
      /segfault in agy/,
    ],
    [
      "spawn throws",
      () => {
        throw new Error("spawn EACCES");
      },
      /spawn EACCES/,
    ],
  ])("rejects start() when %s", async (_name, spawnChild, expected) => {
    const client = track(
      new AcpClient({
        store: new SessionStore(),
        debugLogger: createDebugLogger({ enabled: false }),
        spawnFn: asSpawn(spawnChild),
      }),
    );
    await expect(client.start()).rejects.toThrow(expected);
  });

  it("drains >128 KiB post-init stderr, logs bounded scrubbed unexpected-exit tails, and releases listeners on close or teardown", {
    timeout: 5_000,
  }, async () => {
    const logged: Array<{ direction: string; payload: unknown }> = [];
    const debugLogger = {
      filePath: "memory://debug.jsonl",
      log(direction: string, payload: unknown) {
        logged.push({ direction, payload });
      },
      redact() {},
      close() {},
    };
    let bridgeSecret = "";
    const { client, server } = createConnectedClient(
      {
        onSessionNew(msg, child) {
          const mcpServers = (msg.params?.mcpServers ?? []) as Array<{
            env?: Array<{ name?: string; value?: string }>;
          }>;
          const token = mcpServers.flatMap((s) => s.env ?? []).find((e) => e.name === "SUPERGRAVITY_MCP_TOKEN")?.value;
          if (token) bridgeSecret = token;
          child.respond(msg.id!, defaultSessionNewPayload("stderr-s1"));
        },
        onSessionPrompt(msg, child) {
          const chunk = Buffer.alloc(8192, "z");
          let remaining = 160 * 1024;
          const pump = (): void => {
            while (remaining > 0) {
              const size = Math.min(chunk.length, remaining);
              remaining -= size;
              if (!child.stderr.write(chunk.subarray(0, size))) {
                child.stderr.once("drain", pump);
                return;
              }
            }
            child.notify("session/update", {
              sessionId: msg.params?.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "drained" } },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
          };
          pump();
        },
      },
      {
        debugLogger,
        orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true },
      },
    );
    track(client);
    await client.start();

    const sessionId = await client.createSession(wsRoot("/workspace"));
    expect(bridgeSecret.length).toBeGreaterThanOrEqual(16);
    await client.sendPrompt(sessionId, "trigger post-init stderr");

    const firstChild = server.children[0]!;
    expect(firstChild.stderr.listenerCount("data")).toBe(1);

    firstChild.stderr.write(
      `${"A".repeat(4000)}\u001b[31mcrash token=${bridgeSecret.slice(0, 16)}\u001b[0m${bridgeSecret.slice(16)}\u001b]0;title\u0007 tail-marker\n`,
    );
    firstChild.crash(1);
    firstChild.stderr.write("post-exit-tail\n");
    firstChild.emit("close", 1, null);

    expect(firstChild.stderr.listenerCount("data")).toBe(0);
    const unexpectedLogs = logged.filter(
      (entry) =>
        entry.direction === "app" &&
        typeof entry.payload === "object" &&
        entry.payload !== null &&
        (entry.payload as { event?: unknown }).event === "agy_unexpected_exit_stderr",
    );
    expect(unexpectedLogs).toHaveLength(1);
    const stderrDiag = (unexpectedLogs[0]!.payload as { stderr: string }).stderr;
    expect(stderrDiag.length).toBeLessThanOrEqual(4096);
    expect(stderrDiag).toContain("tail-marker");
    expect(stderrDiag).toContain("post-exit-tail");
    expect(stderrDiag).toContain("[redacted]");
    expect(stderrDiag).not.toContain(bridgeSecret);
    expect(stderrDiag).not.toContain("\u001b");

    await vi.waitFor(() => expect(server.children.length).toBe(2));
    const recoveredChild = server.children[1]!;
    await vi.waitFor(() => expect(recoveredChild.stderr.listenerCount("data")).toBe(1));

    const logsBeforeRestart = logged.length;
    recoveredChild.stderr.write("replaced child noise\n");
    await client.restart();
    recoveredChild.emit("close", 1, null);
    expect(recoveredChild.stderr.listenerCount("data")).toBe(0);

    await vi.waitFor(() => expect(server.children.length).toBe(3));
    const thirdChild = server.children[2]!;
    expect(thirdChild.stderr.listenerCount("data")).toBe(1);
    thirdChild.stderr.write("shutdown noise\n");
    await client.stop();
    thirdChild.emit("close", 0, null);
    expect(thirdChild.stderr.listenerCount("data")).toBe(0);
    expect(
      logged
        .slice(logsBeforeRestart)
        .filter(
          (entry) =>
            entry.direction === "app" &&
            typeof entry.payload === "object" &&
            entry.payload !== null &&
            (entry.payload as { event?: unknown }).event === "agy_unexpected_exit_stderr",
        ),
    ).toHaveLength(0);
    expect(server.invariantErrors).toEqual([]);
  });

  type Held = Array<(ok: boolean) => void>;
  const holdInitialize = (childIndex: number, held: Held): FakeAgyHandlers => ({
    onMessage(msg, child, index) {
      if (index !== childIndex || msg.method !== "initialize") return false;
      held.push((ok) =>
        ok
          ? child.respond(msg.id!, { protocolVersion: 1 })
          : child.respondError(msg.id!, -32603, "recovery initialize failed"),
      );
      return true;
    },
  });

  it.each<
    [
      string,
      {
        handlers?: (held: Held) => FakeAgyHandlers;
        orchestrator?: boolean;
        run: (ctx: ReturnType<typeof createConnectedClient> & { held: Held }) => Promise<void>;
      },
    ]
  >([
    [
      "start during stop waits, spawns a fresh child and keeps the orchestrator on",
      {
        orchestrator: true,
        run: async ({ client, server }) => {
          await client.start();
          await client.createSession(absPath("/ws"));
          await Promise.all([client.stop(), client.start()]);
          expect(server.children.map((c) => c.killed)).toEqual([true, false]);
          await client.createSession(absPath("/ws"));
          expect(server.requests.filter((r) => r.method === "session/new").map((r) => r.params.mcpServers)).toEqual([
            ORCHESTRATOR_MCP,
            ORCHESTRATOR_MCP,
          ]);
        },
      },
    ],
    [
      "concurrent starts share one spawn and both wait for initialize; a connected start is a no-op",
      {
        handlers: (held) => holdInitialize(0, held),
        run: async ({ client, server, held }) => {
          const order: string[] = [];
          const starts = [client.start().then(() => order.push("a")), client.start().then(() => order.push("b"))];
          await vi.waitFor(() => expect(held).toHaveLength(1));
          order.push("initialized");
          held[0]!(true);
          await Promise.all(starts);
          expect(order).toEqual(["initialized", "a", "b"]);
          await client.start();
          expect(server.children).toHaveLength(1);
          expect(server.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
        },
      },
    ],
    [
      "start during crash recovery resolves once the new child is ready",
      {
        handlers: (held) => holdInitialize(1, held),
        run: async ({ client, server, held }) => {
          await client.start();
          const sid = await client.createSession(absPath("/ws"));
          server.children[0]!.crash(1);
          await vi.waitFor(() => expect(held).toHaveLength(1));
          const starting = client.start();
          held[0]!(true);
          await starting;
          await client.listSessions();
          expect(server.children).toHaveLength(2);
          expect(server.requests.filter((r) => r.method === "session/load").map((r) => r.params.sessionId)).toEqual([
            sid,
          ]);
        },
      },
    ],
    [
      "start during crash recovery receives the initialize failure",
      {
        handlers: (held) => holdInitialize(1, held),
        run: async ({ client, server, store, held }) => {
          await client.start();
          const sid = await client.createSession(absPath("/ws"));
          server.children[0]!.crash(1);
          await vi.waitFor(() => expect(held).toHaveLength(1));
          const starting = expect(client.start()).rejects.toThrow("recovery initialize failed");
          held[0]!(false);
          await starting;
          await vi.waitFor(() => expect(store.getSession(sid)?.status).toBe("error"));
          expect(server.children).toHaveLength(2);
        },
      },
    ],
    [
      "stop during initialize rejects start and kills the child",
      {
        handlers: (held) => holdInitialize(0, held),
        run: async ({ client, server, held }) => {
          const started = Promise.allSettled([client.start()]);
          await vi.waitFor(() => expect(held).toHaveLength(1));
          await client.stop();
          expect(await started).toMatchObject([{ status: "rejected" }]);
          expect(server.children[0]?.killed).toBe(true);
        },
      },
    ],
    [
      "stop during crash recovery ends it without loading sessions",
      {
        handlers: (held) => holdInitialize(1, held),
        run: async ({ client, server, store, held }) => {
          await client.start();
          const sid = await client.createSession(absPath("/ws"));
          server.children[0]!.crash(1);
          await vi.waitFor(() => expect(held).toHaveLength(1));
          await client.stop();
          expect(server.children).toHaveLength(2);
          expect(server.children[1]?.killed).toBe(true);
          expect(server.requests.filter((r) => r.method === "session/load")).toEqual([]);
          expect(store.getSession(sid)?.status).toBe("idle");
          expect(store.getSession(sid)?.errorMessage).toBeUndefined();
        },
      },
    ],
    [
      "concurrent stops share one teardown",
      {
        run: async ({ client, server }) => {
          await client.start();
          const stopping = client.stop();
          expect(client.stop()).toBe(stopping);
          await stopping;
          expect(server.children[0]?.killCalls).toEqual(["SIGTERM"]);
        },
      },
    ],
    [
      "stopSync kills the child at once",
      {
        run: async ({ client, server }) => {
          await client.start();
          client.stopSync();
          expect(server.children[0]?.killCalls).toEqual(["SIGTERM"]);
        },
      },
    ],
    [
      "restart during stop is refused",
      {
        run: async ({ client, server }) => {
          await client.start();
          const stopping = client.stop();
          await expect(client.restart()).rejects.toThrow("stopping");
          await stopping;
          expect(server.children).toHaveLength(1);
        },
      },
    ],
    [
      "restart interrupted by stop rejects",
      {
        run: async ({ client, server }) => {
          await client.start();
          const restarting = expect(client.restart()).rejects.toThrow("stopped");
          await client.stop();
          await restarting;
          expect(server.children).toHaveLength(1);
        },
      },
    ],
  ])("start/stop/restart race: %s", async (_name, row) => {
    const held: Held = [];
    const ctx = createConnectedClient(
      row.handlers?.(held) ?? {},
      row.orchestrator ? { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } } : {},
    );
    track(ctx.client, ctx.server);
    await row.run({ ...ctx, held });
  });

  it.each<[string, (broker: PermissionBroker, store: SessionStore) => Promise<void>]>([
    [
      "an already-aborted request is cancelled without a prompt",
      async (broker, store) => {
        const response = broker.handleRequest(permissionRequest(), AbortSignal.abort());
        expect(await response).toEqual({ outcome: { outcome: "cancelled" } });
        expect(store.getSession(sid("s"))?.pendingPermission).toBeNull();
      },
    ],
    [
      "a request without a session id is cancelled",
      async (broker) => {
        expect(await broker.handleRequest({ toolCall: {} } as never, new AbortController().signal)).toEqual({
          outcome: { outcome: "cancelled" },
        });
      },
    ],
    [
      "invalid options are dropped and an abort while pending clears the prompt",
      async (broker, store) => {
        const ac = new AbortController();
        const response = broker.handleRequest(
          permissionRequest([{ optionId: "b", name: "no kind" }, { bad: 1 }]),
          ac.signal,
        );
        expect(store.getSession(sid("s"))?.pendingPermission).toMatchObject({
          toolCallId: "t",
          options: [{ optionId: "a" }],
        });
        ac.abort();
        expect(await response).toEqual({ outcome: { outcome: "cancelled" } });
        expect(store.getSession(sid("s"))?.pendingPermission).toBeNull();
      },
    ],
    [
      "overlapping requests queue in arrival order: an abort removes only its own entry, an answer promotes the next",
      async (broker, store) => {
        const head = () => store.getSession(sid("s"))?.pendingPermission;
        const aborts = [1, 2, 3].map(() => new AbortController());
        const [p1, p2, p3] = aborts.map((ac, i) => broker.handleRequest(queuedPermission(`tc-${i + 1}`), ac.signal));
        expect(head()).toMatchObject({ toolCallId: "tc-1", queuePosition: 1, queueLength: 3 });
        for (const p of [p1, p2, p3]) expect(await Promise.race([p, Promise.resolve("pending")])).toBe("pending");
        const firstRequestId = head()?.requestId;

        aborts[1]!.abort();
        expect(await p2).toEqual({ outcome: { outcome: "cancelled" } });
        expect(head()).toMatchObject({ toolCallId: "tc-1", queuePosition: 1, queueLength: 2 });

        broker.resolve(sid("s"), { outcome: "selected", optionId: "allow_tc-1" });
        expect(await p1).toEqual({ outcome: { outcome: "selected", optionId: "allow_tc-1" } });
        expect(head()).toMatchObject({ toolCallId: "tc-3", queuePosition: 1, queueLength: 1 });
        expect(head()?.requestId).not.toBe(firstRequestId);

        broker.resolve(sid("s"), { outcome: "selected", optionId: "allow_tc-3" }, firstRequestId);
        expect(await Promise.race([p3, Promise.resolve("pending")])).toBe("pending");
        expect(head()).toMatchObject({ toolCallId: "tc-3" });

        broker.resolve(sid("s"), { outcome: "selected", optionId: "allow_tc-3" });
        expect(await p3).toEqual({ outcome: { outcome: "selected", optionId: "allow_tc-3" } });
        expect(head()).toBeNull();
      },
    ],
  ])("PermissionBroker: %s", async (_name, run) => {
    const store = new SessionStore();
    store.upsertSession(createSessionState(sid("s"), absPath("/ws"), {}));
    await run(new PermissionBroker(store), store);
  });

  const connectWithTwoPermissionsPerTurn = () => {
    let turn = 0;
    const promptIds = new Map<string, number | string>();
    const ctx = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sid = msg.params?.sessionId as string;
        promptIds.set(sid, msg.id!);
        turn += 1;
        for (const name of [`${turn}a`, `${turn}b`]) {
          child.requestClient(`perm-${name}`, "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: `tc-${name}`, title: `Run ${name}`, name: "bash" },
            options: [{ optionId: `allow_${name}`, name: `Allow ${name}`, kind: "allow_once" }],
          });
        }
      },
    });
    track(ctx.client, ctx.server);
    const answer = (id: string) => ctx.server.clientResponses.find((r) => r.id === `perm-${id}`)?.result;
    return { ...ctx, promptIds, answer };
  };

  it("answers overlapping session/request_permission calls one at a time, in arrival order", async () => {
    const { client, server, store, promptIds, answer } = connectWithTwoPermissionsPerTurn();
    await client.start();
    const sid = await client.createSession(absPath("/proj"));
    const turn = client.sendPrompt(sid, "two approvals");
    const head = () => store.getSession(sid)?.pendingPermission;
    await vi.waitFor(() => expect(head()).toMatchObject({ toolCallId: "tc-1a", queuePosition: 1, queueLength: 2 }));

    client.resolvePermission(sid, { outcome: "selected", optionId: "allow_1a" });
    await vi.waitFor(() => expect(answer("1a")).toEqual({ outcome: { outcome: "selected", optionId: "allow_1a" } }));
    expect(answer("1b")).toBeUndefined();
    expect(head()).toMatchObject({ toolCallId: "tc-1b", queuePosition: 1, queueLength: 1 });

    client.resolvePermission(sid, { outcome: "selected", optionId: "allow_1b" });
    await vi.waitFor(() => expect(answer("1b")).toEqual({ outcome: { outcome: "selected", optionId: "allow_1b" } }));
    expect(head()).toBeNull();
    server.children[0]!.respond(promptIds.get(sid)!, { stopReason: "end_turn" });
    await turn;
  });

  it.each<
    [string, (ctx: ReturnType<typeof connectWithTwoPermissionsPerTurn> & { sid: string }) => Promise<unknown>, boolean]
  >([
    ["cancelTurn", ({ client, sid: sessionId }) => client.cancelTurn(sid(sessionId)), true],
    ["closeSession on the busy session", ({ client, sid: sessionId }) => client.closeSession(sid(sessionId)), false],
    [
      "agy ending the turn with stopReason cancelled",
      async ({ server, promptIds, sid }) =>
        server.children[0]!.respond(promptIds.get(sid)!, { stopReason: "cancelled" }),
      false,
    ],
    [
      "agy rejecting the prompt with -32800",
      async ({ server, promptIds, sid }) =>
        server.children[0]!.respondError(promptIds.get(sid)!, -32800, "Request cancelled"),
      false,
    ],
  ])("%s answers every queued permission request with cancelled", async (_name, end, agyOwesTurnEnd) => {
    const ctx = connectWithTwoPermissionsPerTurn();
    await ctx.client.start();
    const sid = await ctx.client.createSession(absPath("/proj"));
    const turn = ctx.client.sendPrompt(sid, "two approvals");
    await vi.waitFor(() =>
      expect(ctx.store.getSession(sid)?.pendingPermission).toMatchObject({ toolCallId: "tc-1a", queueLength: 2 }),
    );
    await end({ ...ctx, sid });
    await vi.waitFor(() => {
      expect(ctx.answer("1a")).toEqual({ outcome: { outcome: "cancelled" } });
      expect(ctx.answer("1b")).toEqual({ outcome: { outcome: "cancelled" } });
    });
    expect(ctx.store.getSession(sid)?.pendingPermission ?? null).toBeNull();
    if (agyOwesTurnEnd) ctx.server.children[0]!.respond(ctx.promptIds.get(sid)!, { stopReason: "cancelled" });
    await turn;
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
    expect(client.restart({ autoCompactOverride: parseAutoCompactOverride("400k")! })).toBe(restarting);
    await vi.waitFor(() => expect(finishInitialize).toBeDefined());
    expect(server.spawnCalls[1]?.opts).toMatchObject({ env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "400K" } });
    const updating = client.restart({ autoCompactOverride: parseAutoCompactOverride("500k")! });
    expect(client.restart({ autoCompactOverride: parseAutoCompactOverride("600k")! })).toBe(updating);
    finishInitialize!();
    await Promise.all([restarting, updating]);
    expect(server.spawnCalls[2]?.opts).toMatchObject({
      env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "600K" },
    });
    expect(server.children).toHaveLength(3);
  });

  it("session lifecycle: permission, cancel, crash mid-turn, held replay, reload, fork, close", async () => {
    const heldLoads: Array<() => void> = [];
    let holdLoads = false;
    const heldPrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();
    const chunk = (child: FakeChildProcess, sessionId: string, text: string) =>
      child.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId);
        const text = (msg.params?.prompt as Array<{ text?: string }>)[0]?.text;
        if (text === "edit") {
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              title: "Edit a.ts",
              kind: "edit",
              status: "pending",
            },
          });
          child.requestClient("perm-1", "session/request_permission", {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-1",
              title: "Edit a.ts",
              content: [
                { type: "diff", path: "/ws/a.ts", oldText: "a", newText: "b" },
                { type: "content", content: { type: "text", text: "why" } },
              ],
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          });
        }
        if (text === "edit" || text === "hold") {
          heldPrompts.set(text, { id: msg.id!, child });
          return;
        }
        chunk(child, sid, `reply to ${text}`);
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
      onSessionCancel: (msg) => {
        const held = heldPrompts.get("hold");
        if (held && msg.params?.sessionId) {
          heldPrompts.delete("hold");
          held.child.respond(held.id, { stopReason: "cancelled" });
        }
      },
      onSessionLoad: (msg, child) => {
        const sid = String(msg.params?.sessionId);
        chunk(child, sid, "replayed");
        const respond = () => child.respond(msg.id!, defaultSessionNewPayload(sid));
        if (holdLoads) heldLoads.push(respond);
        else respond();
      },
    });
    track(client, server);
    await client.start();
    const sid = await client.createSession(absPath("/ws"));
    await client.setModel(sid, "claude-opus-5-5");
    await client.setConfigOption(sid, "thought_level", "low");
    await client.setConfigOption(sid, "mode", "plan");
    const settings = () => {
      const s = store.getSession(sid)!;
      return [s.modelId, s.thoughtLevel, s.modeId];
    };

    const editing = client.sendPrompt(sid, "edit");
    await vi.waitFor(() => expect(store.getSession(sid)?.pendingPermission?.toolCallId).toBe("tc-1"));
    expect(store.getSession(sid)?.pendingPermission?.content).toEqual([
      { kind: "diff", path: "/ws/a.ts", oldText: "a", newText: "b" },
      { kind: "text", text: "why" },
    ]);
    client.resolvePermission(sid, { outcome: "selected", optionId: "allow" });
    await vi.waitFor(() =>
      expect(server.clientResponses).toContainEqual(
        expect.objectContaining({
          id: "perm-1",
          result: { outcome: { outcome: "selected", optionId: "allow" } },
        }),
      ),
    );
    expect(store.getSession(sid)?.pendingPermission).toBeNull();
    const edit = heldPrompts.get("edit")!;
    heldPrompts.delete("edit");
    edit.child.respond(edit.id, { stopReason: "end_turn" });
    await editing;

    const cancelling = client.sendPrompt(sid, "hold");
    await vi.waitFor(() => expect(heldPrompts.has("hold")).toBe(true));
    await client.cancelTurn(sid);
    await cancelling;
    expect(server.notifications).toContainEqual({ method: "session/cancel", params: { sessionId: sid } });

    const closedId = await client.createSession(absPath("/ws"));
    await client.closeSession(closedId);
    const interrupted = client.sendPrompt(sid, "hold");
    await vi.waitFor(() => expect(heldPrompts.has("hold")).toBe(true));
    holdLoads = true;
    heldPrompts.delete("hold");
    server.children[0]!.crash(1);
    expect(store.getSession(sid)?.status).toBe("interrupted");
    await interrupted;
    const afterCrash = client.sendPrompt(sid, "after recovery");
    await vi.waitFor(() => expect(heldLoads).toHaveLength(1));
    expect(server.requests.filter((r) => r.method === "session/load").map((r) => r.params.sessionId)).toEqual([sid]);
    expect(server.prompts.map((p) => p.prompt[0]?.text)).not.toContain("after recovery");
    holdLoads = false;
    heldLoads[0]!();
    await afterCrash;
    expect(server.prompts.at(-1)?.prompt).toEqual([{ type: "text", text: "after recovery" }]);
    expect(settings()).toEqual(["claude-opus-5-5", "low", "plan"]);
    const texts = () => store.getSession(sid)!.entries.map((e) => e.text);
    expect(texts()).not.toContain("replayed");
    expect(texts()).toContain("reply to after recovery");

    await client.reloadSession(sid);
    expect(texts()).toContain("replayed");
    expect(settings()).toEqual(["claude-opus-5-5", "low", "plan"]);
    const forked = await client.forkSession(sid);
    expect(store.getSession(forked)).toMatchObject({ modelId: "claude-opus-5-5", thoughtLevel: "low", modeId: "plan" });
    await client.closeSession(forked);
    expect(server.requests.filter((r) => r.method === "session/close").map((r) => r.params.sessionId)).toEqual([
      closedId,
      forked,
    ]);
    const retitle = (sessionId: string, title: string) =>
      server.children[1]!.notify("session/update", {
        sessionId,
        update: { sessionUpdate: "session_info_update", title },
      });
    const forkedTitle = store.getSession(forked)?.title;
    retitle(forked, "after close");
    retitle(sid, "still open");
    await vi.waitFor(() => expect(store.getSession(sid)?.title).toBe("still open"));
    expect(store.getSession(forked)?.title).toBe(forkedTitle);
    expect(store.getSession(forked)).toBeDefined();
  });

  it.each([
    { row: "fast loop", loadMs: 0 },
    { row: "each replay outlasts the stability window", loadMs: 61_000 },
  ])(
    "stops respawning after the fourth crash of one recovery episode, and /restart recovers ($row)",
    async ({ loadMs }) => {
      let t = 1_000_000;
      let poisoned = true;
      const { client, server, store } = createConnectedClient(
        {
          onSessionLoad: (msg, child) => {
            if (!poisoned) return child.respond(msg.id!, {});
            t += loadMs;
            child.crash(1);
          },
        },
        { now: () => t },
      );
      track(client, server);
      await client.start();
      const sid = await client.createSession(absPath("/ws"));
      server.children[0]!.crash(1);
      await vi.waitFor(() => expect(store.getSession(sid)?.errorMessage).toMatch(/crashed repeatedly.*\/restart/));
      expect(server.children).toHaveLength(4);

      poisoned = false;
      await client.restart();
      expect(server.children).toHaveLength(5);
      await client.sendPrompt(sid, "back");
      expect(server.requests.filter((r) => r.method === "session/prompt")).toHaveLength(1);
    },
  );

  it.each([
    { gapMs: 60_000, children: 6, capped: false },
    { gapMs: 59_999, children: 4, capped: true },
  ])(
    "a crash $gapMs ms after a recovery settled starts a new episode (capped: $capped)",
    async ({ gapMs, children, capped }) => {
      let t = 1_000_000;
      const { client, server, store } = createConnectedClient({}, { now: () => t });
      track(client, server);
      await client.start();
      const sid = await client.createSession(absPath("/ws"));
      for (let crash = 1; crash <= 5; crash += 1) {
        server.children.at(-1)!.crash(1);
        await vi.waitFor(() => {
          expect(server.children.length > crash || store.getSession(sid)?.errorMessage !== undefined).toBe(true);
        });
        if (store.getSession(sid)?.errorMessage) break;
        await client.sendPrompt(sid, `after crash ${crash}`);
        t += gapMs;
      }
      expect(server.children).toHaveLength(children);
      expect(store.getSession(sid)?.errorMessage !== undefined).toBe(capped);
    },
  );

  describe("multiplexed turns, list, load, and session metadata", () => {
    async function startSessionClient(extraHandlers: FakeAgyHandlers = {}) {
      let seq = 0;
      const { server, store, client } = createConnectedClient({
        onSessionNew: (msg, child) => {
          seq += 1;
          child.respond(msg.id!, {
            sessionId: `s${seq}`,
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
              sessions: [{ sessionId: "old-1", cwd: "/proj", title: "Fi\u001b]52;c;aGk=\u0007rst", updatedAt: null }],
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
        ...extraHandlers,
      });
      track(client, server);
      await client.start();
      return { server, store, client };
    }

    it("paginates session/list while stripping terminal escapes from titles", async () => {
      const { client } = await startSessionClient();
      expect(await client.listSessions()).toEqual([
        { sessionId: "old-1", cwd: "/proj", title: "First" },
        { sessionId: "old-2", cwd: "/proj/sub", updatedAt: "2026-12-05T00:00:00Z" },
      ]);
    });

    it("clears stale thoughtLevel when session/load omits thought_level", async () => {
      const { store, client } = await startSessionClient();
      store.upsertSession({
        sessionId: sid("old-1"),
        cwd: absPath("/proj"),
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
      await client.loadSession(sid("old-1"), absPath("/proj"));
      expect(store.getSession(sid("old-1"))?.thoughtLevel).toBe("");
      expect(store.getSession(sid("old-1"))?.availableThoughtLevels).toEqual([]);
    });

    it("rejects session/load for a missing session without storing it", async () => {
      const { store, client } = await startSessionClient();
      await expect(client.loadSession(sid("missing"), absPath("/proj"))).rejects.toThrow(/Session not found/);
      expect(store.getSession(sid("missing"))).toBeUndefined();
    });

    it("parses accountTier with per-model thought levels from session/new", async () => {
      const { store, client } = await startSessionClient();
      const s1 = await client.createSession(absPath("/proj"));
      expect(client.getAccountTier()).toEqual({ name: "Google AI Pro", id: "g1-pro-tier" });
      expect(store.getSession(s1)?.modelThoughtLevels).toEqual({
        "gemini-4-neon": ["low", "high"],
        "claude-opus-5-5": ["low"],
        "gemini-pro-orchestrator-neon": [],
      });
    });

    it("skips applySessionUpdate when setModel or setConfigOption returns no configOptions", async () => {
      const { store, client } = await startSessionClient();
      const s1 = await client.createSession(absPath("/proj"));
      const updateSpy = vi.spyOn(store, "applySessionUpdate");
      await client.setModel(s1, "claude-opus-5-5");
      await client.setConfigOption(s1, "thought_level", "low");
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it("multiplexes concurrent sendPrompt turns in parallel across sessions", async () => {
      const activeIds = new Map<string, number | string>();
      let finishS1: (() => void) | null = null;
      const { store, client } = await startSessionClient({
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
            finishS1 = () =>
              child.respond(activeIds.get("s1")!, {
                stopReason: "end_turn",
                usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
              });
          }
        },
      });
      const s1 = await client.createSession(absPath("/proj"));
      const s2 = await client.createSession(absPath("/proj"));
      const order: string[] = [];
      const p1 = client.sendPrompt(s1, "p1").then(() => order.push(s1));
      const p2 = client.sendPrompt(s2, "p2").then(() => {
        order.push(s2);
        finishS1!();
      });
      await Promise.all([p1, p2]);
      expect(order).toEqual([s2, s1]);
      expect(store.getSession(s2)?.entries.at(-1)?.text).toBe("Two!");
      expect(store.getSession(s1)?.status).toBe("waiting_input");
      expect(store.getSession(s1)?.entries.at(-1)?.text).toBe("One-DoneOne");
    });
  });

  it("decodes tolerant session/update variants without SDK Zod errors and logs unmodified method name", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-upd-"));
    tempDirs.push(dir);
    const debugPath = path.join(dir, "u.jsonl");
    const logger = createDebugLogger({ enabled: true, filePath: debugPath });
    onTestFinished(() => logger.close());

    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          child.notifyMalformed("session/update", {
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
    const sid = await client.createSession(absPath("/proj"));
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
    const s1 = await client.createSession(absPath("/proj"));
    const s2 = await client.createSession(absPath("/proj"));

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

    const p1 = client.sendPrompt(s1, "hang");
    await vi.waitFor(() => expect(store.getSession(s1)?.status).toBe("waiting_approval"));
    server.requests.length = 0;
    server.notifications.length = 0;
    await client.closeSession(s1);
    await p1;
    expect(server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(server.requests.map((r) => r.method)).toEqual(["session/close"]);

    server.notifications.length = 0;
    server.requests.length = 0;
    await client.closeSession(s2);
    expect(server.notifications).toEqual([]);
    expect(server.requests.map((r) => r.method)).toEqual(["session/close"]);

    const s3 = await client.createSession(absPath("/proj"));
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
    const sNo = await noImg.client.createSession(absPath("/proj"));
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
    const s1 = await client.createSession(absPath("/proj"));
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

  it("sends a prompt with terminal escapes to agy byte for byte and shows it clean", async () => {
    const { server, store, client } = createConnectedClient();
    track(client, server);
    await client.start();
    const sid = await client.createSession(absPath("/proj"));
    const raw = "fix \u001b]52;c;cHduZWQ=\u0007this\u001b[2J\n\tnow";
    await client.sendPrompt(sid, raw);
    expect(server.prompts.at(-1)?.prompt).toEqual([{ type: "text", text: raw }]);
    expect(store.getSession(sid)?.entries[0]?.text).toBe("fix this\n\tnow");
    expect(server.invariantErrors).toEqual([]);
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
    const s1 = await client.createSession(absPath("/proj/1"));
    const s2 = await client.createSession(absPath("/proj/2"));
    const sClosed = await client.createSession(absPath("/proj/3"));
    await client.closeSession(sClosed);

    const p1 = client.sendPrompt(s1, "work");
    await vi.waitFor(() => expect(store.getSession(s1)?.pendingPermission).not.toBeNull());

    server.children[0]!.crash(1);
    expect(store.getSession(s1)?.status).toBe("interrupted");
    expect(store.getSession(s1)?.pendingPermission).toBeNull();

    await vi.waitFor(() => expect(server.children).toHaveLength(3));
    await p1;
    await client.listSessions();

    expect(loadsByChild[2]).toEqual(["s-1", "s-2"]);
    expect(store.getSession(s1)?.status).toBe("interrupted");
    expect(store.getSession(s1)?.entries.filter((e) => e.text === "partial")).toHaveLength(1);
    expect(store.getSession(s2)?.status).toBe("error");
    expect(store.getSession(s2)?.errorMessage).toContain("corrupted");

    const hung = server.children[2]!;
    hung.ignoreSigterm = true;
    holdAfter = true;
    const pAfter = client.sendPrompt(s1, "after");
    await vi.waitFor(() => expect(server.requests.some((r) => r.method === "session/prompt")).toBe(true));
    await client.stop();
    await pAfter;
    expect(server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(hung.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("reloads from real fixture with rollback on error, turn guard, and guard release on throw", async () => {
    let failLoad = false;
    let holdPrompt = false;
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        if (holdPrompt) return;
        const sid = msg.params?.sessionId as string;
        for (const update of [
          { sessionUpdate: "session_info_update", title: "Server Title" },
          { sessionUpdate: "usage_update", used: 4200, size: 100_000 },
          {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact context" }],
          },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
        ])
          child.notify("session/update", { sessionId: sid, update });
        child.respond(msg.id!, {
          stopReason: "end_turn",
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
        });
      },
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
    const sid = await client.createSession(absPath("/ws"));
    await client.sendPrompt(sid, "stale");
    await client.reloadSession(sid);
    expect(store.getSession(sid)?.entries.map((e) => e.text)).toEqual([
      "Reply with exactly: ALPHA",
      "ALPHA",
      "Reply with exactly: BRAVO",
      "BRAVO",
    ]);

    await client.setModel(sid, "claude-opus-5-5");
    await client.setConfigOption(sid, "mode", "plan");
    await client.sendPrompt(sid, "seed");
    const kept = (s = store.getSession(sid)!) => ({
      title: s.title,
      contextUsage: s.contextUsage,
      turnUsage: s.turnUsage,
      availableCommands: s.availableCommands,
      modelId: s.modelId,
      modeId: s.modeId,
      entries: s.entries.map((e) => e.text),
    });
    const before = kept();
    expect(before).toMatchObject({
      title: "Server Title",
      contextUsage: { used: 4200, size: 100_000 },
      turnUsage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
      availableCommands: [{ name: "compact", description: "Compact context" }],
      modelId: "claude-opus-5-5",
      modeId: "plan",
    });
    failLoad = true;
    await expect(client.reloadSession(sid)).rejects.toThrow(/load boom.*Try \/reload again/);
    expect(kept()).toEqual(before);

    failLoad = false;
    vi.spyOn(store, "resetTranscript").mockImplementationOnce(() => {
      throw new Error("reset boom");
    });
    await expect(client.reloadSession(sid)).rejects.toThrow("reset boom");
    await expect(client.reloadSession(sid)).resolves.toBeUndefined();
    await expect(client.reloadSession(builderSid("nope"))).rejects.toThrow("No active session");

    holdPrompt = true;
    void client.sendPrompt(sid, "hang").catch(() => {});
    await vi.waitFor(() => expect(store.getSession(sid)?.activeTurn).not.toBeNull());
    await expect(client.reloadSession(sid)).rejects.toThrow(/before \/reload/);
  });

  it.each([
    ["sends it after the replay", false, "sent"],
    ["still sends it when the load fails", true, "sent"],
    ["refuses it when the session is closed meanwhile", false, "closed"],
  ])("a prompt sent during /reload waits for the replay: %s", async (_name, failLoad, outcome) => {
    const held: Array<() => void> = [];
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        held.push(() => {
          if (failLoad) {
            child.respondError(msg.id!, -32000, "load boom");
            return;
          }
          for (const u of RELOAD_FIXTURE.updates) {
            child.notify("session/update", { ...u.params, sessionId: msg.params?.sessionId });
          }
          child.respond(msg.id!, {});
        });
      },
    });
    track(client, server);
    await client.start();
    const sid = await client.createSession(absPath("/ws"));
    await client.sendPrompt(sid, "before");

    const reload = client.reloadSession(sid).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const sent = client.sendPrompt(sid, "typed early").then(
      () => "sent",
      (error: Error) => error.message,
    );
    await client.listSessions();
    expect(server.prompts).toHaveLength(1);
    expect(store.getSession(sid)?.entries).toEqual([]);

    if (outcome === "closed") await client.closeSession(sid);
    held[0]!();
    await reload;
    if (outcome === "closed") {
      expect(await sent).toMatch(/closed/);
      expect(server.prompts).toHaveLength(1);
      return;
    }
    expect(await sent).toBe("sent");
    expect(server.prompts.map((p) => p.prompt)).toEqual([
      [{ type: "text", text: "before" }],
      [{ type: "text", text: "typed early" }],
    ]);
    const users = store
      .getSession(sid)!
      .entries.filter((e) => e.role === "user")
      .map((e) => e.text);
    expect(users).toEqual(
      failLoad ? ["before", "typed early"] : ["Reply with exactly: ALPHA", "Reply with exactly: BRAVO", "typed early"],
    );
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
    const src = await client.createSession(absPath("/ws"));
    store.setSessionLocalTitle(src, "My chat");
    await client.addDirectory(src, absPath("/a"));
    expect(store.getSession(src)?.additionalDirectories).toEqual(["/a"]);

    failResume = true;
    await expect(client.addDirectory(src, absPath("/b"))).rejects.toThrow("resume boom");
    expect(store.getSession(src)?.additionalDirectories).toEqual(["/a"]);
    failResume = false;

    const forked = await client.forkSession(src);
    expect(store.getSessionLocalMeta(forked)?.title).toBe("My chat (fork)");
    expect(store.getSession(forked)?.additionalDirectories).toEqual(["/a"]);
    expect(store.getSession(forked)?.entries.map((e) => e.text)).toEqual(["Reply with exactly: ALPHA", "ALPHA"]);

    server.children[0]!.crash(1);
    await client.listSessions();
    const recoveryLoads = server.requests.filter((r) => r.method === "session/load");
    expect(recoveryLoads.some((r) => Array.isArray(r.params.additionalDirectories))).toBe(true);

    failForkLoad = true;
    const metaKeysBeforeFailedFork = new Set(Object.keys(store.getAllLocalMeta()));
    await expect(client.forkSession(src)).rejects.toThrow(/Forked, but loading the copy failed/);
    expect(server.requests.some((r) => r.method === "session/close")).toBe(true);
    expect(new Set(Object.keys(store.getAllLocalMeta()))).toEqual(metaKeysBeforeFailedFork);

    holdPrompt = true;
    void client.sendPrompt(src, "busy").catch(() => {});
    await vi.waitFor(() => expect(store.getSession(src)?.activeTurn).not.toBeNull());
    await expect(client.forkSession(src)).rejects.toThrow("Wait for the turn to finish before /fork");
    await expect(client.addDirectory(src, absPath("/b"))).rejects.toThrow(
      "Wait for the turn to finish before /add-dir",
    );

    const msg1 = await client.logout();
    const msg2 = await client.logout();
    expect(msg1).toBe(msg2);
    expect(client.isLoggedOut()).toBe(true);
    expect(server.requests.filter((r) => r.method === "logout")).toHaveLength(1);
    await expect(client.sendPrompt(src, "blocked")).rejects.toThrow(msg1);

    const noCaps = createConnectedClient({
      capabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } },
    });
    track(noCaps.client, noCaps.server);
    await noCaps.client.start();
    const sNo = await noCaps.client.createSession(absPath("/ws"));
    noCaps.store.setSessionAdditionalDirectories(sNo, [absPath("/a")]);
    await expect(noCaps.client.logout()).rejects.toThrow("doesn't support logout over ACP");
    await expect(noCaps.client.addDirectory(sNo, absPath("/b"))).rejects.toThrow("can't add folders");
    await noCaps.client.loadSession(sNo, absPath("/ws"));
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
    const sid = await first.client.createSession(absPath("/ws"));
    await first.client.addDirectory(sid, absPath("/a"));
    await first.client.stop();

    const second = make();
    track(second.client, second.server);
    await second.client.start();
    await second.client.loadSession(sid, absPath("/ws"));
    const load = second.server.requests.find((r) => r.method === "session/load");
    expect(load?.params.additionalDirectories).toEqual(["/a"]);
    expect(second.store.getSession(sid)?.additionalDirectories).toEqual(["/a"]);
  });

  it.runIf(isPosix)("saves sessions.json with mode 0600 on POSIX when adding a directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-meta-mode-"));
    tempDirs.push(dir);
    const metaFile = path.join(dir, "sessions.json");
    const { client, server } = createConnectedClient(
      { capabilities: FORK_FIXTURE.initialize.agentCapabilities },
      { store: new SessionStore({ localMetaStore: createLocalSessionMetaStore(metaFile) }) },
    );
    track(client, server);
    await client.start();
    const sid = await client.createSession(absPath("/ws"));
    await client.addDirectory(sid, absPath("/a"));
    await client.stop();
    expect(fs.statSync(metaFile).mode & 0o777).toBe(0o600);
  });

  it("Review Focus #1: crash recovery reloads open sessions concurrently without blocking closeSession", async () => {
    const held: Array<() => void> = [];
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        held.push(() => child.respond(msg.id!, {}));
      },
    });
    track(client, server);
    await client.start();
    const open = [
      await client.createSession(absPath("/ws/1")),
      await client.createSession(absPath("/ws/2")),
      await client.createSession(absPath("/ws/3")),
    ];
    const unrelated = await client.createSession(absPath("/ws/unrelated"));
    server.children[0]!.crash(1);
    await vi.waitFor(() => expect(held).toHaveLength(4));
    expect(server.requests.filter((r) => r.method === "session/load").map((r) => r.params.sessionId)).toEqual([
      ...open,
      unrelated,
    ]);
    await client.closeSession(unrelated);
    expect(server.requests.at(-1)).toMatchObject({ method: "session/close", params: { sessionId: unrelated } });
    for (const release of held) release();
    await client.listSessions();
    for (const sid of open) expect(store.getSession(sid)?.status).toBe("idle");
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
    const s1 = await client.createSession(absPath("/ws"));

    const firstTurn = client.sendPrompt(s1, "first");
    await vi.waitFor(() => expect(pendingPromptId).not.toBeNull());

    await expect(client.sendPrompt(s1, "second")).rejects.toThrow(/already active/i);
    expect(store.getSession(s1)?.activeTurn).not.toBeNull();

    pendingChild!.respond(pendingPromptId!, { stopReason: "end_turn" });
    await firstTurn;
    expect(store.getSession(s1)?.status).toBe("done");
  });

  it.each(["close", "abort"] as const)(
    "createLoggedStream with logging serializes a write and %s on the base stream",
    async (end) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-lock-"));
      tempDirs.push(dir);
      const logger = createDebugLogger({ enabled: true, filePath: path.join(dir, "d.jsonl") });
      onTestFinished(() => logger.close());
      let releaseWrite!: () => void;
      const written: unknown[] = [];
      const ended: string[] = [];
      const base = {
        readable: new ReadableStream(),
        writable: new WritableStream({
          write(chunk) {
            written.push(chunk);
            return new Promise<void>((r) => {
              releaseWrite = r;
            });
          },
          close() {
            ended.push("close");
          },
          abort(reason) {
            ended.push(`abort:${String(reason)}`);
          },
        }),
      };
      const writer = createLoggedStream(base as never, logger).writable.getWriter();
      const write = writer.write({ jsonrpc: "2.0", method: "test" } as never);
      const closing = end === "close" ? writer.close() : undefined;
      await vi.waitFor(() => expect(releaseWrite).toBeTypeOf("function"));
      const ending = closing ?? writer.abort("bye");
      releaseWrite();
      await expect(ending).resolves.toBeUndefined();
      if (end === "close") await expect(write).resolves.toBeUndefined();
      else await write.catch(() => {});
      expect(written).toHaveLength(1);
      expect(ended).toEqual([end === "close" ? "close" : "abort:bye"]);
    },
  );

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

    const s1 = await client.createSession(absPath("/ws"));
    const s2 = await client.createSession(absPath("/ws"));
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
    let failInitialize = false;
    const { server, store, client } = createConnectedClient({
      onMessage: (msg, child) => {
        if (!failInitialize || msg.method !== "initialize") return false;
        child.respondError(msg.id!, -32603, "respawn failed");
        return true;
      },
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

    const s1 = await client.createSession(absPath("/ws"));
    const s2 = await client.createSession(absPath("/ws"));
    store.appendSystemMessage(s2, "keep me on load error");

    const turnPromise = client.sendPrompt(s1, "long running");
    await vi.waitFor(() => expect(promptPending).toBe(true));

    await Promise.all([client.restart(), client.restart()]);
    await turnPromise;

    expect(server.spawnCalls).toHaveLength(2);
    expect(server.notifications.some((n) => n.method === "session/cancel" && n.params.sessionId === s1)).toBe(true);
    expect(store.getSession(s1)?.status).toBe("idle");
    expect(store.getSession(s2)?.status).toBe("error");
    expect(store.getSession(s2)?.entries.map((e) => e.text)).toContain("keep me on load error");

    await client.logout();
    expect(client.isLoggedOut()).toBe(true);
    await client.restart();
    expect(client.isLoggedOut()).toBe(false);

    failInitialize = true;
    await expect(client.restart()).rejects.toThrow("respawn failed");
    expect(store.listSessions().map((s) => [s.status, s.errorMessage])).toEqual([
      ["error", expect.stringContaining("respawn failed")],
      ["error", expect.stringContaining("respawn failed")],
    ]);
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

    const s1 = await client.createSession(absPath("/ws"));
    const s2 = await client.createSession(absPath("/ws"));
    await client.setModel(s1, "claude-opus-5-5");
    await client.setConfigOption(s1, "thought_level", "low");
    await client.setConfigOption(s1, "mode", "plan");
    await client.setConfigOption(s2, "thought_level", "xhigh");
    await client.setConfigOption(s2, "mode", "plan");

    await client.restart();
    expect(store.getSession(s1)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(s1)?.thoughtLevel).toBe("low");
    expect(store.getSession(s1)?.modeId).toBe("plan");
    expect(store.getSession(s2)?.modelId).toBe("gemini-4-neon");
    expect(store.getSession(s2)?.thoughtLevel).toBe("xhigh");
    expect(store.getSession(s2)?.modeId).toBe("plan");
    expect(store.getSessionLocalMeta(s1)).toMatchObject({
      modelId: "claude-opus-5-5",
      thoughtLevel: "low",
      modeId: "plan",
    });

    server.children[server.children.length - 1]!.crash(1);
    await vi.waitFor(() => expect(server.children).toHaveLength(3));
    await client.listSessions();
    expect(store.getSession(s1)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(s1)?.thoughtLevel).toBe("low");
    expect(store.getSession(s1)?.modeId).toBe("plan");
    expect(store.getSession(s2)?.modelId).toBe("gemini-4-neon");
    expect(store.getSession(s2)?.thoughtLevel).toBe("xhigh");
    expect(store.getSession(s2)?.modeId).toBe("plan");

    await client.reloadSession(s1);
    expect(store.getSession(s1)?.modelId).toBe("claude-opus-5-5");
    expect(store.getSession(s1)?.thoughtLevel).toBe("low");
    expect(store.getSession(s1)?.modeId).toBe("plan");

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

  it.each<[string, string[], string[] | undefined, string, string]>([
    [
      "offered models (orchestrator presets excluded)",
      [
        "gemini-4-hydrogen-2",
        "gemini-4-neon-x",
        "claude-opus-5-5",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-neon",
      ],
      ["gemini-4-hydrogen-2", "gemini-4-neon-x", "claude-opus-5-5"],
      "gemini-4-hydrogen-2",
      "gemini-4-neon-x",
    ],
    ["only orchestrator presets", ["gemini-pro-orchestrator"], undefined, "gemini-4-hydrogen", "gemini-4-neon"],
  ])("builds the delegate_task schema from %s", (_name, availableModels, modelEnum, hydrogen, neon) => {
    const tool = buildDelegateTaskTool({
      builderModel: "default",
      builderEffort: "high",
      maxParallel: 2,
      availableModels,
    });
    expect(tool.name).toBe("delegate_task");
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["task"], additionalProperties: false });
    expect(Object.keys(tool.inputSchema.properties)).toEqual(["task", "session_id", "model", "effort", "mode"]);
    expect(tool.inputSchema.properties.model).toEqual({
      type: "string",
      description: expect.any(String),
      ...(modelEnum ? { enum: modelEnum } : {}),
    });
    expect(tool.inputSchema.properties.effort).toMatchObject({ enum: ["low", "medium", "high", "xhigh"] });
    expect(tool.inputSchema.properties.mode).toMatchObject({ enum: ["blocking", "background"] });
    expect(tool.description).toContain('mode: "background"');
    expect(tool.description).toContain("task_status");
    expect(tool.description).toContain("task_cancel");
    expect(tool.description).toContain(`${hydrogen} (low)`);
    expect(tool.description).toContain(`${neon} (xhigh)`);
    expect(tool.description).not.toContain("orchestrator");
    expect(tool.description).toContain("Use delegate_task instead of invoke_subagent to hand work to a Builder.");
    expect(tool.description).toContain(
      "Call invoke_subagent only when the user explicitly asks for a native subagent.",
    );
    expect(tool.description).toContain("Builder routing");
    expect(tool.description).not.toContain("Subagent routing");
    expect(tool.description).not.toMatch(/prefer invoke_subagent/i);
  });

  async function connectRaw(authLine: string | null) {
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "default", builderEffort: "high", maxParallel: 1, availableModels: [] },
      onDelegateTask: async () => {
        throw new Error("handler boom");
      },
    });
    const port = await server.start();
    cleanups.push(() => server.close());
    const socket = net.createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => {
      socket.destroy();
    });
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    const lines: Array<Record<string, unknown>> = [];
    let buf = "";
    socket.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        lines.push(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
        buf = buf.slice(i + 1);
      }
    });
    const token = server.issueToken(slotId("p"));
    server.bindSession(slotId("p"), plannerSid("p"));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(`${authLine ?? JSON.stringify({ type: "auth", token, sessionId: "p" })}\n`);
    return { socket, lines, closed };
  }

  const call = (id: number, params: Record<string, unknown>) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params });
  it.each<[string, string | null, string | null, "closed" | Record<string, unknown>]>([
    ["auth line not JSON", "{", null, "closed"],
    ["auth line of the wrong type", JSON.stringify({ type: "hello" }), null, "closed"],
    ["auth line without a session", JSON.stringify({ type: "auth", token: "x" }), null, "closed"],
    [
      "wrong token of the right length",
      JSON.stringify({ type: "auth", token: "0".repeat(64), sessionId: "p" }),
      null,
      "closed",
    ],
    ["oversized incomplete frame", null, "x".repeat(1024 * 1024 + 1), "closed"],
    ["parse error", null, "{oops\n", { error: { code: -32700 } }],
    [
      "unknown method",
      null,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list" })}\n`,
      { id: 2, error: { code: -32601 } },
    ],
    ["unknown tool", null, `${call(1, { name: "rm" })}\n`, { id: 1, error: { code: -32602 } }],
    [
      "non-object arguments",
      null,
      `${call(3, { name: "delegate_task", arguments: 5 })}\n`,
      { id: 3, error: { code: -32602 } },
    ],
    [
      "unexpected argument",
      null,
      `${call(4, { name: "delegate_task", arguments: { task: "t", cwd: "/" } })}\n`,
      { id: 4, error: { code: -32602 } },
    ],
    [
      "empty model",
      null,
      `${call(5, { name: "delegate_task", arguments: { task: "t", model: "" } })}\n`,
      { id: 5, error: { code: -32602 } },
    ],
    [
      "throwing handler",
      null,
      `${call(6, { name: "delegate_task", arguments: { task: "t" } })}\n`,
      { id: 6, result: { isError: true } },
    ],
  ])("MCP raw frame: %s", async (_name, authLine, frame, expected) => {
    const { socket, lines, closed } = await connectRaw(authLine);
    if (frame !== null) socket.write(frame);
    if (expected === "closed") {
      await closed;
      expect(lines).toEqual([]);
    } else {
      await vi.waitFor(() => expect(lines[0]).toMatchObject(expected));
    }
  });

  it("skips tool-change notifications for a socket whose writable side ended", async () => {
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "default", builderEffort: "high", maxParallel: 1, availableModels: [] },
      onDelegateTask: async () => ({ status: "ok" }),
    });
    const port = await server.start();
    cleanups.push(() => server.close());
    const socket = net.createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => {
      socket.destroy();
    });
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
        const token = server.issueToken(slotId("parent"));
        socket.end(`${JSON.stringify({ type: "auth", token, sessionId: "parent" })}\n`);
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
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const address = server.address() as net.AddressInfo;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exitCode = await new Promise<number>((resolve) => {
      const socket = runMcpShim(
        {
          SUPERGRAVITY_MCP_PORT: String(address.port),
          SUPERGRAVITY_MCP_TOKEN: "token",
          SUPERGRAVITY_PARENT_SESSION_ID: "parent",
        },
        { stdin, stdout, exit: resolve },
      );
      cleanups.push(() => {
        socket?.destroy();
        stdin.destroy();
        stdout.destroy();
      });
    });
    expect(exitCode).toBe(1);
  });

  function spawnShimFor(server: OrchestratorMcpServer, rawSlotId: string) {
    const entry = server.buildMcpServerEntry(slotId(rawSlotId));
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const item of entry.env) {
      childEnv[item.name] = item.value;
    }
    const token = entry.env.find((item) => item.name === "SUPERGRAVITY_MCP_TOKEN")?.value ?? "";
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
    const exited = new Promise<number | null>((resolve) => shim.once("exit", resolve));
    return { entry, token, shim, received, sendFrame, nextMessage, exited };
  }

  it.each([
    ["right token and bound session", "same"],
    ["session A token claiming session B", "wrong-session"],
    ["revoked session A token", "revoked"],
    ["alias bound to real parent", "alias"],
    ["garbage token", "garbage"],
  ] as const)("per-session MCP auth: %s", async (_label, mode) => {
    const calls: Array<{ parentSessionId: string; args: DelegateTaskArgs }> = [];
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "gemini-4-neon", builderEffort: "medium", maxParallel: 2, availableModels: [] },
      onDelegateTask: async (parentSessionId, args) => {
        calls.push({ parentSessionId, args });
        return { status: "ok", session_id: "b-1" };
      },
    });
    const port = await server.start();
    cleanups.push(() => server.close());

    const tokenA = server.issueToken(slotId("slot-a"));
    server.issueToken(slotId("slot-b"));
    if (mode === "same") server.bindSession(slotId("slot-a"), plannerSid("slot-a"));
    if (mode === "alias") server.bindSession(slotId("slot-a"), plannerSid("real-parent-9"));
    if (mode === "revoked") {
      server.bindSession(slotId("slot-a"), plannerSid("real-a"));
      server.unbindSession(sid("real-a"));
    }

    const auth =
      mode === "wrong-session"
        ? { type: "auth", token: tokenA, sessionId: "slot-b" }
        : mode === "garbage"
          ? { type: "auth", token: "wrong-token", sessionId: "slot-a" }
          : { type: "auth", token: tokenA, sessionId: "slot-a" };

    const sock = net.createConnection({ host: "127.0.0.1", port });
    cleanups.push(() => {
      sock.destroy();
    });
    sock.setEncoding("utf8");
    const replies: Array<Record<string, unknown>> = [];
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i !== -1; i = buf.indexOf("\n")) {
        replies.push(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
        buf = buf.slice(i + 1);
      }
    });
    const closed = new Promise<boolean>((resolve) => {
      sock.once("close", () => resolve(true));
      sock.once("error", () => resolve(true));
    });
    sock.write(`${JSON.stringify(auth)}\n`);

    if (mode === "wrong-session" || mode === "revoked" || mode === "garbage") {
      expect(await closed).toBe(true);
      expect(replies).toEqual([]);
      return;
    }

    sock.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delegate_task", arguments: { task: "hi" } } })}\n`,
    );
    await vi.waitFor(() => expect(replies[0]?.id).toBe(1));
    expect(calls[0]?.parentSessionId).toBe(mode === "alias" ? "real-parent-9" : "slot-a");
  });

  it("round-trips initialize, ping, tools/list, and tools/call over the real stdio shim", async () => {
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

    const { entry, sendFrame, nextMessage } = spawnShimFor(server, "parent-sess-42");
    expect(entry.name).toBe("supergravity-orchestrator");
    expect(entry.command).toBe(process.execPath);

    sendFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initRes = await nextMessage((m) => m.id === 1);
    expect(initRes.result).toEqual({
      protocolVersion: "2024-11-05",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "supergravity-orchestrator", version: "0.1.0" },
    });

    sendFrame({ jsonrpc: "2.0", method: "notifications/initialized" });
    sendFrame({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect((await nextMessage((m) => m.id === 2)).result).toEqual({});

    sendFrame({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const listRes = await nextMessage((m) => m.id === 3);
    const listedTools = (listRes.result as { tools: Array<{ name: string; description: string }> }).tools;
    expect(listedTools.map((t) => t.name)).toEqual(["delegate_task", "task_status", "task_cancel"]);
    expect(listedTools[0]?.description).toContain("gemini-4-neon/medium");

    sendFrame({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "delegate_task", arguments: { task: "too early" } },
    });
    expect((await nextMessage((m) => m.id === 30)).error).toMatchObject({ code: -32000 });
    expect(calls).toHaveLength(0);

    server.bindSession(slotId("parent-sess-42"), plannerSid("parent-sess-42"));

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
      params: { name: "delegate_task", arguments: { task: "fail-me" } },
    });
    expect((await nextMessage((m) => m.id === 5)).result).toEqual({
      content: [
        { type: "text", text: JSON.stringify({ status: "error", error: "builder failed", session_id: "b-err" }) },
      ],
      isError: true,
    });

    sendFrame({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "delegate_task", arguments: { task: "Work", effort: "unknown" } },
    });
    expect(((await nextMessage((m) => m.id === 6)).error as { code: number }).code).toBe(-32602);

    sendFrame({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "delegate_task", arguments: { task: "   " } },
    });
    expect(((await nextMessage((m) => m.id === 7)).error as { code: number }).code).toBe(-32602);

    let nextId = 8;
    for (const badId of ["", "   ", "__proto__", "constructor", "bad\0id", "bad\nid"]) {
      const delegateReqId = nextId++;
      sendFrame({
        jsonrpc: "2.0",
        id: delegateReqId,
        method: "tools/call",
        params: { name: "delegate_task", arguments: { task: "Work", session_id: badId } },
      });
      expect(((await nextMessage((m) => m.id === delegateReqId)).error as { code: number }).code).toBe(-32602);

      const statusReqId = nextId++;
      sendFrame({
        jsonrpc: "2.0",
        id: statusReqId,
        method: "tools/call",
        params: { name: "task_status", arguments: { task_id: badId } },
      });
      expect(((await nextMessage((m) => m.id === statusReqId)).error as { code: number }).code).toBe(-32602);
    }
  });

  it("pushes notifications/tools/list_changed on option change and drains in-flight calls at EOF", async () => {
    const server = new OrchestratorMcpServer({
      toolOptions: {
        builderModel: "gemini-4-neon",
        builderEffort: "medium",
        maxParallel: 3,
        availableModels: ["gemini-4-neon", "claude-opus-5-5"],
      },
      onDelegateTask: async () => ({ status: "ok", session_id: "b-1", summary: "done" }),
    });
    await server.start();
    cleanups.push(() => server.close());

    const { shim, sendFrame, nextMessage, exited } = spawnShimFor(server, "slot-live");
    server.bindSession(slotId("slot-live"), plannerSid("parent-live"));
    sendFrame({ jsonrpc: "2.0", id: 1, method: "ping" });
    await nextMessage((m) => m.id === 1);

    expect(server.updateToolOptions({ builderModel: "gemini-4-neon" })).toBe(false);
    expect(server.updateToolOptions({ builderModel: "claude-opus-5-5", maxParallel: 5 })).toBe(true);
    expect(await nextMessage((m) => m.method === "notifications/tools/list_changed")).toEqual({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });

    sendFrame({ jsonrpc: "2.0", id: 8, method: "tools/list" });
    const updatedDesc = ((await nextMessage((m) => m.id === 8)).result as { tools: Array<{ description: string }> })
      .tools[0]?.description;
    expect(updatedDesc).toContain("claude-opus-5-5/medium");
    expect(updatedDesc).toContain("Max parallel: 5.");

    sendFrame({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "delegate_task", arguments: { task: "drain at EOF" } },
    });
    shim.stdin!.end();
    expect((await nextMessage((m) => m.id === 99)).result).toBeDefined();
    expect(await exited).toBe(0);
  });

  it("invalidates connected shims on unbindSession and clearSessionBindings while leaving another live session unaffected", async () => {
    const issuedTokens: string[] = [];
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "gemini-4-neon", builderEffort: "medium", maxParallel: 2, availableModels: [] },
      onDelegateTask: async (parent, args) => ({ status: "ok", summary: `${parent}: ${args.task}` }),
      onTokenIssued: (t) => issuedTokens.push(t),
    });
    await server.start();
    cleanups.push(() => server.close());

    const a = spawnShimFor(server, "slot-a");
    const b = spawnShimFor(server, "slot-b");
    expect(issuedTokens).toEqual([a.token, b.token]);
    expect(a.token).not.toBe(b.token);

    server.bindSession(slotId("slot-a"), plannerSid("real-a"));
    server.bindSession(slotId("slot-b"), plannerSid("real-b"));
    const delegate = async (client: typeof a, id: number, task: string, summary: string) => {
      client.sendFrame({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "delegate_task", arguments: { task } },
      });
      const reply = await client.nextMessage((m) => m.id === id);
      expect(reply.result).toMatchObject({
        content: [{ text: JSON.stringify({ status: "ok", summary }) }],
      });
      return reply;
    };
    await Promise.all([delegate(a, 1, "first", "real-a: first"), delegate(b, 1, "second", "real-b: second")]);

    server.unbindSession(sid("real-a"));
    await a.exited;
    const bReply = await delegate(b, 2, `echo ${a.token} and ${b.token}`, "real-b: echo [redacted] and [redacted]");
    const replyJson = JSON.stringify(bReply);
    expect(replyJson).not.toContain(a.token);
    expect(replyJson).not.toContain(b.token);

    server.clearSessionBindings();
    await b.exited;
  });

  type BridgeRow = {
    errorIds?: Array<string | number | null>;
    frames: Array<Record<string, unknown>>;
    events: Array<Record<string, unknown>>;
  };
  it.each<[string, BridgeRow | "bad-token"]>([
    [
      "initialize, tools/list, an ok call, then EOF",
      {
        frames: [
          {
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              clientInfo: { name: "agy", version: "1" },
              capabilities: { roots: {} },
            },
          },
          { method: "notifications/initialized" },
          { id: "list", method: "tools/list" },
          { id: 3, method: "tools/call", params: { name: "delegate_task", arguments: { task: "go", effort: "low" } } },
        ],
        events: [
          { event: "connect", status: "ok", id: "slot-7", parentSessionId: "slot-7" },
          {
            event: "initialize",
            id: "slot-7",
            parentSessionId: "slot-7",
            protocolVersion: "2025-06-18",
            answeredProtocolVersion: "2024-11-05",
            clientInfo: { name: "agy", version: "1" },
            capabilities: { roots: {} },
          },
          {
            event: "tools/list",
            id: "slot-7",
            parentSessionId: "slot-7",
            toolNames: ["delegate_task", "task_status", "task_cancel"],
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task", "effort"],
            outcome: "ok",
            status: "ok",
            mode: "blocking",
          },
          { event: "disconnect", id: "slot-7", parentSessionId: "slot-7" },
        ],
      },
    ],
    [
      "every tools/call outcome",
      {
        frames: [
          { id: 1, method: "tools/call", params: { name: "invoke_subagent", arguments: { task: "x" } } },
          { id: 2, method: "tools/call", params: { name: "delegate_task", arguments: { task: "x", bogus: 1 } } },
          { id: 3, method: "tools/call", params: { name: "delegate_task", arguments: { task: "fail-me" } } },
          { id: 4, method: "tools/call", params: { name: "delegate_task", arguments: { task: "throw-me" } } },
          { id: 5, method: "tools/call", params: { name: "delegate_task", arguments: { task: "cancel-me" } } },
          { id: 6, method: "tools/call", params: { name: "delegate_task", arguments: { task: "escalate-me" } } },
          {
            id: 7,
            method: "tools/call",
            params: { name: "delegate_task", arguments: { task: "complete-with-error" } },
          },
          { id: 8, method: "tools/call", params: { name: "delegate_task", arguments: { task: "complete-clean" } } },
        ],
        events: [
          { event: "connect", status: "ok", id: "slot-7", parentSessionId: "slot-7" },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "invoke_subagent",
            argumentKeys: ["task"],
            outcome: "unknown-tool",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task", "bogus"],
            outcome: "invalid-arguments",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "error",
            status: "error",
            mode: "blocking",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "handler-threw",
            mode: "blocking",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "cancelled",
            status: "cancelled",
            mode: "blocking",
            childSessionId: "b-1",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "escalated",
            status: "escalated",
            mode: "blocking",
            childSessionId: "b-1",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "completed-with-error",
            status: "completed",
            mode: "blocking",
            childSessionId: "b-1",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "ok",
            status: "completed",
            mode: "blocking",
            childSessionId: "b-1",
          },
          { event: "disconnect", id: "slot-7", parentSessionId: "slot-7" },
        ],
      },
    ],
    [
      "background delegate_task, task_status, and task_cancel correlation",
      {
        frames: [
          {
            id: 1,
            method: "tools/call",
            params: { name: "delegate_task", arguments: { task: "bg-start", mode: "background" } },
          },
          { id: 2, method: "tools/call", params: { name: "task_status", arguments: { task_id: "task-bg-1" } } },
          { id: 3, method: "tools/call", params: { name: "task_cancel", arguments: { task_id: "task-bg-1" } } },
        ],
        events: [
          { event: "connect", status: "ok", id: "slot-7", parentSessionId: "slot-7" },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task", "mode"],
            outcome: "ok",
            status: "running",
            mode: "background",
            taskId: "task-bg-1",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "task_status",
            argumentKeys: ["task_id"],
            outcome: "ok",
            status: "running",
            taskId: "task-bg-1",
            childSessionId: "b-bg-1",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "task_cancel",
            argumentKeys: ["task_id"],
            outcome: "cancelled",
            status: "cancelled",
            taskId: "task-bg-1",
            childSessionId: "b-bg-1",
          },
          { event: "disconnect", id: "slot-7", parentSessionId: "slot-7" },
        ],
      },
    ],
    [
      "a malformed tools/list is not readiness",
      {
        errorIds: [null, 5, 6, 7.5, 8],
        frames: [
          { method: "tools/list" },
          { id: null, method: "tools/list" },
          { jsonrpc: "1.0", id: 5, method: "tools/list" },
          { id: 6, method: "tools/list", params: "invalid" },
          { id: 7.5, method: "tools/list" },
          { id: 8, method: "tools/list", params: { cursor: false } },
          { id: 9, method: "ping" },
        ],
        events: [
          { event: "connect", status: "ok", id: "slot-7", parentSessionId: "slot-7" },
          { event: "disconnect", id: "slot-7", parentSessionId: "slot-7" },
        ],
      },
    ],
    [
      "metadata, tool names and errors echoing the bridge token",
      {
        frames: [
          { id: 1, method: "initialize", params: { clientInfo: { name: "$TOKEN" } } },
          { id: 2, method: "tools/call", params: { name: "$TOKEN", arguments: { $TOKEN: true } } },
          { id: 3, method: "tools/call", params: { name: "delegate_task", arguments: { task: "throw-token" } } },
        ],
        events: [
          { event: "connect", status: "ok", id: "slot-7", parentSessionId: "slot-7" },
          {
            event: "initialize",
            id: "slot-7",
            parentSessionId: "slot-7",
            answeredProtocolVersion: "2024-11-05",
            clientInfo: { name: "[redacted]" },
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "[redacted]",
            argumentKeys: ["[redacted]"],
            outcome: "unknown-tool",
          },
          {
            event: "tools/call",
            id: "slot-7",
            parentSessionId: "slot-7",
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "handler-threw",
            mode: "blocking",
          },
          { event: "disconnect", id: "slot-7", parentSessionId: "slot-7" },
        ],
      },
    ],
    ["a bad token", "bad-token"],
  ])("reports bridge events to the sink, never the token: %s", async (_row, row) => {
    const events: Array<Record<string, unknown>> = [];
    let slotToken = "";
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "gemini-4-neon", builderEffort: "medium", maxParallel: 3, availableModels: [] },
      onDelegateTask: async (_parent, args) => {
        if (args.task === "throw-me") throw new Error("boom");
        if (args.task === "throw-token") throw new Error(slotToken);
        const results: Record<string, DelegateTaskResult> = {
          "fail-me": { status: "error", error: "no" },
          "cancel-me": { status: "cancelled", session_id: "b-1" },
          "escalate-me": { status: "escalated", session_id: "b-1", last_error: "tool failed" },
          "complete-with-error": { status: "completed", session_id: "b-1", last_error: "tool failed" },
          "complete-clean": { status: "completed", session_id: "b-1" },
          "bg-start": { status: "running", task_id: "task-bg-1" },
        };
        return results[args.task] ?? { status: "ok" };
      },
      onTaskStatus: (_parent, args) => ({ status: "running", task_id: args.task_id, session_id: "b-bg-1" }),
      onTaskCancel: (_parent, args) => ({
        status: "cancelled",
        task_id: args.task_id,
        session_id: "b-bg-1",
        cancelled: true,
      }),
      onEvent: (event) => {
        events.push(event as unknown as Record<string, unknown>);
        throw new Error("a throwing sink is ignored");
      },
    });
    const port = await server.start();
    cleanups.push(() => server.close());
    const withoutConnection = () => events.map(({ connection: _connection, ...rest }) => rest);

    if (row === "bad-token") {
      const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(`${JSON.stringify({ type: "auth", token: "wrong", sessionId: "slot-7" })}\n`);
      });
      await vi.waitFor(() =>
        expect(withoutConnection()).toEqual([{ event: "connect", status: "rejected" }, { event: "disconnect" }]),
      );
      return;
    }

    const entry = server.buildMcpServerEntry(slotId("slot-7"));
    slotToken = entry.env.find((item) => item.name === "SUPERGRAVITY_MCP_TOKEN")?.value ?? "";
    server.bindSession(slotId("slot-7"), plannerSid("slot-7"));
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const item of entry.env) env[item.name] = item.value;
    const shim = nodeSpawn(entry.command, entry.args, { env, stdio: ["pipe", "pipe", "pipe"] });
    cleanups.push(() => {
      if (shim.exitCode === null && !shim.killed) shim.kill("SIGKILL");
    });
    let out = "";
    shim.stdout!.setEncoding("utf8");
    shim.stdout!.on("data", (chunk: string) => {
      out += chunk;
    });
    for (const frame of row.frames) {
      const line = JSON.stringify({ jsonrpc: "2.0", ...frame }).replaceAll("$TOKEN", slotToken);
      shim.stdin!.write(`${line}\n`);
    }
    const ids = row.frames.filter((frame) => frame.id !== undefined).map((frame) => frame.id);
    await vi.waitFor(
      () => {
        const answered = out
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { id?: unknown }).id);
        expect(answered).toEqual(expect.arrayContaining(ids));
      },
      { timeout: 5000 },
    );
    shim.stdin!.end();
    expect.soft(out.includes(slotToken)).toBe(false);
    if (row.errorIds) {
      const replies = out
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RpcMessage);
      expect(replies.filter((reply) => reply.error).map((reply) => reply.id)).toEqual(row.errorIds);
    }
    expect(JSON.stringify(events).includes(slotToken)).toBe(false);
    await vi.waitFor(() => expect(events.at(-1)?.event).toBe("disconnect"), { timeout: 5000 });
    expect(withoutConnection()).toEqual(row.events);
    expect(new Set(events.map((event) => event.connection)).size).toBe(1);
  });
});

interface McpTestClient {
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  callDelegateTask(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  callTaskStatus(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  callTaskCancel(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  listTools(): Promise<unknown>;
  waitForDispatch(): Promise<void>;
  close(): void;
}

function mcpEnvironment(newSessionParams: Record<string, unknown>) {
  const mcpServers = newSessionParams.mcpServers as Array<{
    name: string;
    env: Array<{ name: string; value: string }>;
  }>;
  expect(mcpServers).toHaveLength(1);
  return new Map(mcpServers[0]!.env.map((e) => [e.name, e.value]));
}

async function connectMcpClientFromNewSession(newSessionParams: Record<string, unknown>): Promise<McpTestClient> {
  const envMap = mcpEnvironment(newSessionParams);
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
  let closed = false;
  const pending = new Map<number, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  const failAll = () => {
    closed = true;
    for (const [, waiter] of pending) {
      waiter.reject(new Error("MCP bridge socket closed"));
    }
    pending.clear();
  };
  socket.once("close", failAll);
  socket.once("error", failAll);
  socket.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === "number") {
          const waiter = pending.get(msg.id);
          if (waiter) {
            pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      }
      idx = buf.indexOf("\n");
    }
  });

  const request = (method: string, params?: unknown) => {
    if (closed || socket.destroyed) {
      return Promise.reject(new Error("MCP bridge socket closed"));
    }
    const id = seq++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const response = await request("tools/call", { name, arguments: args });
    if (response.error) {
      throw new Error((response.error as { message: string }).message);
    }
    const result = response.result as {
      content: Array<{ type: string; text: string }>;
    };
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  };

  return {
    async listTools() {
      return (await request("tools/list")).result;
    },
    async waitForDispatch() {
      // The bridge dispatches frames in socket order, even while earlier calls await a slot.
      await request("tools/list");
    },
    callTool,
    callDelegateTask(args) {
      return callTool("delegate_task", args);
    },
    callTaskStatus(args) {
      return callTool("task_status", args);
    },
    callTaskCancel(args) {
      return callTool("task_cancel", args);
    },
    close() {
      pending.clear();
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

  const startPlanner = async (
    handlers: FakeAgyHandlers = {},
    config: Partial<OrchestratorConfig> = {},
    now?: () => number,
  ) => {
    const ctx = createConnectedClient(handlers, {
      ...(now ? { now } : {}),
      orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, ...config },
    });
    cleanups.push(async () => {
      await ctx.client.stop();
      expect(ctx.server.invariantErrors).toEqual([]);
    });
    await ctx.client.start();
    const parentId = asPlannerSessionId(await ctx.client.createSession(absPath("/repo")), "planner");
    const mcp = await connectMcpClientFromNewSession(
      ctx.server.requests.find((r) => r.method === "session/new")!.params,
    );
    cleanups.push(() => mcp.close());
    return { ...ctx, parentId, mcp };
  };

  const toolCallsOf = (store: SessionStore, sessionId: string) => {
    const session = store.getSession(sid(sessionId))!;
    return [...session.entries.flatMap((e) => e.toolCalls ?? []), ...(session.activeTurn?.toolCalls ?? [])];
  };
  const NATIVE_SUBAGENT_UPDATES = (
    JSON.parse(fs.readFileSync(path.resolve(__dirname, "../fixtures/acp/subagent-tool-calls.json"), "utf8")) as {
      updates: Array<Record<string, unknown>>;
    }
  ).updates;

  it.each([
    {
      row: "early connect: the shim lists on its slot before session/new answers",
      run: async () => {
        const debugPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-mcp-debug-")), "debug.jsonl");
        const debugLogger = createDebugLogger({ enabled: true, filePath: debugPath });
        const mcps: McpTestClient[] = [];
        const ctx = createConnectedClient(
          {
            onSessionNew: (msg, child) => {
              void connectMcpClientFromNewSession(msg.params!).then(async (mcp) => {
                mcps.push(mcp);
                await mcp.listTools();
                child.respond(msg.id!, defaultSessionNewPayload("p-early"));
              });
            },
          },
          { debugLogger, orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
        );
        cleanups.push(async () => {
          for (const mcp of mcps) mcp.close();
          await ctx.client.stop();
          debugLogger.close();
          expect(ctx.server.invariantErrors).toEqual([]);
        });
        await ctx.client.start();
        const sid = await ctx.client.createSession(absPath("/repo"));
        expect(ctx.store.getSession(sid)?.orchestratorLink).toBe("listed");
        debugLogger.close();
        const lines = fs
          .readFileSync(debugPath, "utf8")
          .trim()
          .split("\n")
          .map(
            (l) =>
              JSON.parse(l) as {
                direction: string;
                payload: Record<string, unknown>;
              },
          );
        expect(lines.filter((l) => l.direction === "mcp").map((l) => l.payload.event)).toEqual(
          expect.arrayContaining(["connect", "tools/list"]),
        );
        const token = (
          ctx.server.requests.find((r) => r.method === "session/new")!.params.mcpServers as Array<{
            env: Array<{ name: string; value: string }>;
          }>
        )[0]!.env.find((e) => e.name === "SUPERGRAVITY_MCP_TOKEN")!.value;
        expect(fs.readFileSync(debugPath, "utf8").includes(token)).toBe(false);
      },
    },
    {
      row: "debug log: a token agy echoes inside an error string is scrubbed",
      run: async () => {
        const debugPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sgy-mcp-echo-")), "debug.jsonl");
        const debugLogger = createDebugLogger({ enabled: true, filePath: debugPath });
        const ctx = createConnectedClient(
          {
            onSessionNew: (msg, child) => {
              child.respondError(msg.id!, -32602, `invalid mcpServers: ${JSON.stringify(msg.params!.mcpServers)}`);
            },
          },
          { debugLogger, orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
        );
        cleanups.push(async () => {
          await ctx.client.stop();
          debugLogger.close();
          expect(ctx.server.invariantErrors).toEqual([]);
        });
        await ctx.client.start();
        const failure = await ctx.client.createSession(absPath("/repo")).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(Error);
        debugLogger.close();
        const token = (
          ctx.server.requests.find((r) => r.method === "session/new")!.params.mcpServers as Array<{
            env: Array<{ name: string; value: string }>;
          }>
        )[0]!.env.find((e) => e.name === "SUPERGRAVITY_MCP_TOKEN")!.value;
        const written = fs.readFileSync(debugPath, "utf8");
        expect(written).toContain("invalid mcpServers");
        expect(written.includes(token)).toBe(false);
        expect(String(failure).includes(token)).toBe(false);
        expect(String(failure)).toContain("invalid mcpServers");
      },
    },
    {
      row: "debug log scrubs both closed Planners' tokens from a later agy error",
      run: async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-mcp-revoked-"));
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        const debugPath = path.join(dir, "debug.jsonl");
        const debugLogger = createDebugLogger({ enabled: true, filePath: debugPath });
        const tokens: string[] = [];
        const ctx = createConnectedClient(
          {
            onSessionNew(msg, child) {
              if (tokens.length === 2) {
                child.respondError(msg.id!, -32602, `revoked echo ${tokens.join(" / ")}`);
                return;
              }
              tokens.push(mcpEnvironment(msg.params!).get("SUPERGRAVITY_MCP_TOKEN")!);
              child.respond(msg.id!, defaultSessionNewPayload(`planner-${tokens.length}`));
            },
          },
          { debugLogger, orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
        );
        cleanups.push(async () => {
          await ctx.client.stop();
          debugLogger.close();
          expect(ctx.server.invariantErrors).toEqual([]);
        });
        await ctx.client.start();
        const a = await ctx.client.createSession(absPath("/repo"));
        const b = await ctx.client.createSession(absPath("/repo"));
        expect(tokens[0]).not.toBe(tokens[1]);
        await ctx.client.closeSession(a);
        await ctx.client.closeSession(b);
        await expect(ctx.client.createSession(absPath("/repo"))).rejects.toThrow("revoked echo");
        debugLogger.close();
        const written = fs.readFileSync(debugPath, "utf8");
        expect(written).toContain("revoked echo [redacted] / [redacted]");
        for (const token of tokens) expect(written.includes(token)).toBe(false);
      },
    },
    {
      row: "with debug off an echoed token cannot reach the transcript",
      run: async () => {
        let token = "";
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        cleanups.push(() => {
          errors.mockRestore();
        });
        const ctx = await startPlanner({
          onSessionPrompt: (msg, child) => {
            child.stdout.write(`invalid: ${token}\n`);
            const colored = `${token.slice(0, 32)}\u001b[31m${token.slice(32)}`;
            child.notify("session/update", {
              sessionId: msg.params!.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `diagnostic: ${token} and ${colored}` },
              },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
          },
        });
        const env = (
          ctx.server.requests.find((r) => r.method === "session/new")!.params.mcpServers as Array<{
            env: Array<{ name: string; value: string }>;
          }>
        )[0]!.env;
        token = env.find((e) => e.name === "SUPERGRAVITY_MCP_TOKEN")!.value;
        await ctx.client.sendPrompt(ctx.parentId, "test");
        const transcript = JSON.stringify(ctx.store.getSession(ctx.parentId)!.entries);
        expect(transcript.includes(token)).toBe(false);
        expect(transcript).toContain("diagnostic: [redacted] and [redacted]");
        expect(JSON.stringify(errors.mock.calls).includes(token)).toBe(false);
      },
    },
    {
      row: "disconnect: a listed Planner falls back to attached",
      run: async () => {
        const ctx = await startPlanner();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("connected"));
        await ctx.mcp.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));
        ctx.mcp.close();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached"));
      },
    },
    {
      row: "failed new: the slot's facts go to no session",
      run: async () => {
        const mcps: McpTestClient[] = [];
        let fail = true;
        const ctx = createConnectedClient(
          {
            onSessionNew: (msg, child) => {
              if (!fail) {
                child.respond(msg.id!, defaultSessionNewPayload("p-second"));
                return;
              }
              void connectMcpClientFromNewSession(msg.params!).then(async (mcp) => {
                mcps.push(mcp);
                await mcp.listTools();
                child.respondError(msg.id!, -32603, "no session for you");
              });
            },
          },
          { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
        );
        cleanups.push(async () => {
          for (const mcp of mcps) mcp.close();
          await ctx.client.stop();
          expect(ctx.server.invariantErrors).toEqual([]);
        });
        await ctx.client.start();
        await expect(ctx.client.createSession(absPath("/repo"))).rejects.toThrow();
        fail = false;
        const sid = await ctx.client.createSession(absPath("/repo"));
        expect(ctx.store.getSession(sid)?.orchestratorLink).toBe("attached");
      },
    },
    {
      row: "failed load: a shim that connected for the session does not attach it",
      run: async () => {
        const mcps: McpTestClient[] = [];
        const ctx = createConnectedClient(
          {
            onSessionLoad: (msg, child) => {
              void connectMcpClientFromNewSession(msg.params!).then(async (mcp) => {
                mcps.push(mcp);
                await mcp.listTools();
                child.respondError(msg.id!, -32603, "cannot load");
              });
            },
          },
          { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
        );
        cleanups.push(async () => {
          for (const mcp of mcps) mcp.close();
          await ctx.client.stop();
          expect(ctx.server.invariantErrors).toEqual([]);
        });
        await ctx.client.start();
        ctx.store.setSessionRole(sid("p-old"), "planner");
        await expect(ctx.client.loadSession(sid("p-old"), absPath("/repo"))).rejects.toThrow();
        expect(ctx.client.orchestrator.getLink(sid("p-old"))).toBeUndefined();
        expect(ctx.store.getSession(sid("p-old"))?.orchestratorLink).toBeUndefined();
      },
    },
    {
      row: "same-ID retry: a load that succeeds after a failed one keeps none of the failed attempt's facts, late connects included",
      run: async () => {
        const mcps: McpTestClient[] = [];
        let attempt = 0;
        const ctx = createConnectedClient(
          {
            onSessionLoad: (msg, child) => {
              attempt += 1;
              if (attempt === 1) {
                void connectMcpClientFromNewSession(msg.params!).then(async (mcp) => {
                  mcps.push(mcp);
                  await mcp.listTools();
                  child.respondError(msg.id!, -32603, "cannot load");
                });
                return;
              }
              child.respond(msg.id!, {});
            },
          },
          { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
        );
        cleanups.push(async () => {
          for (const mcp of mcps) mcp.close();
          await ctx.client.stop();
          expect(ctx.server.invariantErrors).toEqual([]);
        });
        await ctx.client.start();
        ctx.store.setSessionRole(sid("p-old"), "planner");
        await expect(ctx.client.loadSession(sid("p-old"), absPath("/repo"))).rejects.toThrow();
        const late = await connectMcpClientFromNewSession(
          ctx.server.requests.find((r) => r.method === "session/load")!.params,
        );
        mcps.push(late);
        await expect(late.listTools()).rejects.toThrow("socket closed");
        await ctx.client.loadSession(sid("p-old"), absPath("/repo"));
        expect(mcps).toHaveLength(2);
        expect(ctx.client.orchestrator.getLink(sid("p-old"))).toBe("attached");
        const loads = ctx.server.requests.filter((r) => r.method === "session/load");
        const delayed = await connectMcpClientFromNewSession(loads[0]!.params);
        mcps.push(delayed);
        await expect(delayed.listTools()).rejects.toThrow("socket closed");
        expect(ctx.store.getSession(sid("p-old"))?.orchestratorLink).toBe("attached");
        const current = await connectMcpClientFromNewSession(loads[1]!.params);
        mcps.push(current);
        await current.listTools();
        expect(ctx.store.getSession(sid("p-old"))?.orchestratorLink).toBe("listed");
      },
    },
    {
      row: "a failed resume cannot publish readiness from its shim",
      run: async () => {
        const ctx = await startPlanner({
          onSessionResume(msg, child) {
            child.respondError(msg.id!, -32603, "resume failed");
          },
        });
        await ctx.mcp.listTools();
        ctx.mcp.close();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached"));
        await expect(ctx.client.addDirectory(ctx.parentId, absPath("/extra"))).rejects.toThrow();
        const failed = ctx.server.requests.find((r) => r.method === "session/resume")!;
        const delayed = await connectMcpClientFromNewSession(failed.params);
        cleanups.push(() => delayed.close());
        await expect(delayed.listTools()).rejects.toThrow("socket closed");
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached");
      },
    },
    {
      row: "a successful resume attaches a previously unconnected Planner label",
      run: async () => {
        const ctx = await startPlanner();
        const sid = await ctx.client.createSession(absPath("/repo"), { role: null });
        ctx.store.setSessionRole(sid, "planner");
        await ctx.client.addDirectory(sid, absPath("/extra"));
        const resumed = ctx.server.requests.find((r) => r.method === "session/resume")!;
        const current = await connectMcpClientFromNewSession(resumed.params);
        cleanups.push(() => current.close());
        await current.listTools();
        expect(ctx.store.getSession(sid)?.orchestratorLink).toBe("listed");
      },
    },
    {
      row: "restart revokes the connected shim and reattaches the same Planner on a fresh slot",
      run: async () => {
        const ctx = await startPlanner();
        await ctx.mcp.listTools();
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed");
        await ctx.client.restart();
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached");
        await expect(ctx.mcp.listTools()).rejects.toThrow("socket closed");
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached");

        const original = ctx.server.requests.find((r) => r.method === "session/new")!.params;
        const reload = ctx.server.requests.find((r) => r.method === "session/load")!.params;
        for (const key of ["SUPERGRAVITY_PARENT_SESSION_ID", "SUPERGRAVITY_MCP_TOKEN"]) {
          expect(mcpEnvironment(reload).get(key)).not.toBe(mcpEnvironment(original).get(key));
        }
        const current = await connectMcpClientFromNewSession(reload);
        cleanups.push(() => current.close());
        await current.listTools();
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed");
        const stale = await connectMcpClientFromNewSession(original);
        cleanups.push(() => stale.close());
        await expect(stale.listTools()).rejects.toThrow("socket closed");
        const result = await current.callDelegateTask({ task: "after restart" });
        expect(result.status).toBe("completed");
        expect(ctx.client.orchestrator.getBuildersForParent(ctx.parentId)).toMatchObject([
          { sessionId: result.session_id },
        ]);
      },
    },
    {
      row: "reload replaces the live slot, revokes the old shim, and waits for the new slot to connect and list",
      run: async () => {
        const ctx = await startPlanner();
        await ctx.mcp.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));

        const original = ctx.server.requests.find((r) => r.method === "session/new")!.params;
        await ctx.client.reloadSession(ctx.parentId);

        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached");
        await expect(ctx.mcp.listTools()).rejects.toThrow("socket closed");

        const stale = await connectMcpClientFromNewSession(original);
        cleanups.push(() => stale.close());
        await expect(stale.listTools()).rejects.toThrow("socket closed");

        const reload = ctx.server.requests.find((r) => r.method === "session/load")!.params;
        expect(mcpEnvironment(reload).get("SUPERGRAVITY_MCP_PORT")).toBe(
          mcpEnvironment(original).get("SUPERGRAVITY_MCP_PORT"),
        );
        expect(mcpEnvironment(reload).get("SUPERGRAVITY_PARENT_SESSION_ID")).not.toBe(
          mcpEnvironment(original).get("SUPERGRAVITY_PARENT_SESSION_ID"),
        );

        const replacement = await connectMcpClientFromNewSession(reload);
        cleanups.push(() => replacement.close());
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("connected"));
        await replacement.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));
        const res = await replacement.callDelegateTask({ task: "after reload" });
        expect(res.status).toBe("completed");
      },
    },
    {
      row: "reload while disabled sends empty mcpServers, revokes the old slot, and releases the idle bridge",
      run: async () => {
        const ctx = await startPlanner();
        await ctx.mcp.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));
        const port = Number(
          mcpEnvironment(ctx.server.requests.find((r) => r.method === "session/new")!.params).get(
            "SUPERGRAVITY_MCP_PORT",
          ),
        );

        ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false });
        await ctx.client.reloadSession(ctx.parentId);

        const reload = ctx.server.requests.find((r) => r.method === "session/load")!.params;
        expect(reload.mcpServers).toEqual([]);
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBeUndefined();
        await expect(ctx.mcp.listTools()).rejects.toThrow("socket closed");

        await vi.waitFor(async () => {
          await expect(
            new Promise<void>((resolve, reject) => {
              const probe = net.createConnection({ host: "127.0.0.1", port });
              probe.once("connect", () => {
                probe.destroy();
                resolve();
              });
              probe.once("error", reject);
            }),
          ).rejects.toThrow();
        });
      },
    },
    {
      row: "add-dir replaces the live slot and revokes the old shim",
      run: async () => {
        const ctx = await startPlanner();
        await ctx.mcp.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));

        await ctx.client.addDirectory(ctx.parentId, absPath("/extra"));
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached");
        await expect(ctx.mcp.listTools()).rejects.toThrow("socket closed");

        const resumed = ctx.server.requests.find((r) => r.method === "session/resume")!.params;
        const replacement = await connectMcpClientFromNewSession(resumed);
        cleanups.push(() => replacement.close());
        await replacement.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));

        await ctx.client.addDirectory(ctx.parentId, absPath("/extra"));
        expect(ctx.server.requests.filter((r) => r.method === "session/resume")).toHaveLength(1);
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed");
        await expect(replacement.listTools()).resolves.toBeDefined();

        ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false });
        await ctx.client.addDirectory(ctx.parentId, absPath("/extra"));
        expect(ctx.server.requests.filter((r) => r.method === "session/resume")).toHaveLength(1);
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed");
        await expect(replacement.listTools()).resolves.toBeDefined();
      },
    },
    {
      row: "closeSession unbinds the parent MCP bridge before awaiting child close",
      run: async () => {
        let releaseChildClose: (() => void) | null = null;
        let finishBuilderTurn: (() => void) | null = null;
        const ctx = await startPlanner({
          onSessionPrompt: (msg, child) => {
            finishBuilderTurn = () => child.respond(msg.id!, { stopReason: "cancelled" });
          },
          onSessionClose: (msg, child) => {
            if (String(msg.params?.sessionId) !== ctx.parentId) {
              releaseChildClose = () => child.respond(msg.id!, {});
              return;
            }
            child.respond(msg.id!, {});
          },
        });
        await ctx.mcp.listTools();
        await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));

        await ctx.mcp.callDelegateTask({ task: "child work", mode: "background" });
        await vi.waitFor(() => expect(finishBuilderTurn).not.toBeNull());

        const closing = ctx.client.closeSession(ctx.parentId);
        await vi.waitFor(() => expect(releaseChildClose).not.toBeNull());

        await expect(ctx.mcp.listTools()).rejects.toThrow("socket closed");
        expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBeUndefined();

        releaseChildClose!();
        finishBuilderTurn!();
        await closing;
      },
    },
    {
      row: "reloadSession keeps sessionLoads active while resetParentSession is in flight",
      run: async () => {
        const ctx = await startPlanner();
        let finishReset!: () => void;
        const origReset = ctx.client.orchestrator.resetParentSession.bind(ctx.client.orchestrator);
        const resetSpy = vi.spyOn(ctx.client.orchestrator, "resetParentSession").mockImplementationOnce(async (sid) => {
          await new Promise<void>((resolve) => {
            finishReset = resolve;
          });
          await origReset(sid);
        });
        cleanups.push(() => resetSpy.mockRestore());

        const firstReload = ctx.client.reloadSession(ctx.parentId);
        await vi.waitFor(() => expect(finishReset).toBeDefined());
        await expect(ctx.client.reloadSession(ctx.parentId)).rejects.toThrow("A reload is already running");
        finishReset();
        await firstReload;
      },
    },
    {
      row: "a retired bridge cannot disconnect a replacement with the same connection number",
      run: async () => {
        const ctx = await startPlanner();
        const manager = ctx.client.orchestrator;
        const old = manager["mcpServer"]!;
        await ctx.client.closeSession(ctx.parentId);
        ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false });
        ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true });
        const id = await ctx.client.createSession(absPath("/other"));
        const next = await connectMcpClientFromNewSession(
          ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
        );
        cleanups.push(() => next.close());
        await next.listTools();
        expect(ctx.store.getSession(id)?.orchestratorLink).toBe("listed");
        old["emit"]({ event: "disconnect", connection: 1 });
        expect(ctx.store.getSession(id)?.orchestratorLink).toBe("listed");
      },
    },
    {
      row: "cancel or reset between a blocking grant and its continuation prevents Builder creation",
      run: async () => {
        const ctx = await startPlanner({}, { maxParallel: 1 });
        const manager = ctx.client.orchestrator;
        for (const action of ["cancelChildrenOf", "resetParentSession"] as const) {
          const result = manager["handleDelegateTask"](ctx.parentId, { task: "never start" });
          await manager[action](ctx.parentId);
          expect((await result).status).toBe("cancelled");
          expect(ctx.server.requests.filter((r) => r.method === "session/new")).toHaveLength(1);
        }
      },
    },
    {
      row: "background work is cancellable from the first running event",
      run: async () => {
        const ctx = await startPlanner();
        const manager = ctx.client.orchestrator;
        const events: string[] = [];
        const off = manager.onBackgroundTaskEvent((event) => {
          events.push(event.type);
          if (event.type === "running") void manager.cancelChildrenOf(ctx.parentId);
        });
        cleanups.push(off);
        await ctx.mcp.callDelegateTask({ task: "cancel immediately", mode: "background" });
        await vi.waitFor(() => expect(events).toContain("terminal"));
        expect(ctx.server.requests.filter((r) => r.method === "session/new")).toHaveLength(1);
      },
    },
    {
      row: "disposing parents forgets their generations without reviving old work",
      run: async () => {
        const ctx = await startPlanner();
        const registry = ctx.client.orchestrator["tasks"];
        const old = registry.getParentGeneration(ctx.parentId);
        registry.disposeParent(ctx.parentId);
        expect(registry["parentGenerations"].has(ctx.parentId)).toBe(false);
        registry.getParentGeneration(ctx.parentId);
        expect(registry.isCurrentGeneration(ctx.parentId, old.epoch, old.generation)).toBe(false);
      },
    },
  ])("attachment facts through the client: $row", async ({ run }) => {
    await run();
  });

  it.each([
    {
      row: "native invoke_subagent updates next to a delegate_task call",
      run: async () => {
        const ids = { parent: "" };
        const holder: { mcp?: McpTestClient } = {};
        const ctx = await startPlanner({
          onSessionPrompt: (msg, child) => {
            const sid = String(msg.params?.sessionId);
            if (sid !== ids.parent) {
              child.respond(msg.id!, { stopReason: "end_turn" });
              return;
            }
            for (const update of NATIVE_SUBAGENT_UPDATES) {
              child.notify("session/update", { sessionId: sid, update });
            }
            void holder.mcp!.callDelegateTask({ task: "Implement foo" }).then(() => {
              child.respond(msg.id!, { stopReason: "end_turn" });
            });
          },
        });
        ids.parent = ctx.parentId;
        holder.mcp = ctx.mcp;
        await ctx.client.sendPrompt(ctx.parentId, "use a subagent to list the files");

        expect(ctx.server.prompts.find((p) => p.sessionId === ctx.parentId)?.prompt).toEqual([
          { type: "text", text: "use a subagent to list the files" },
        ]);
        expect(ctx.server.notifications.filter((n) => n.method === "session/cancel")).toEqual([]);
        expect(ctx.server.clientResponses).toEqual([]);
        expect(toolCallsOf(ctx.store, ctx.parentId).find((tc) => tc.name === "invoke_subagent")).toMatchObject({
          status: "completed",
          subagent: { role: "Directory Lister" },
        });
        expect(ctx.client.orchestrator.getBuildersForParent(ctx.parentId)).toHaveLength(1);
        expect(ctx.server.invariantErrors).toEqual([]);
      },
    },
    {
      row: "a permission request for invoke_subagent reaches the user unanswered",
      run: async () => {
        const promptId: { current?: number | string } = {};
        const ctx = await startPlanner({
          onSessionPrompt: (msg, child) => {
            const sid = String(msg.params?.sessionId);
            promptId.current = msg.id ?? undefined;
            child.requestClient("perm-sub", "session/request_permission", {
              sessionId: sid,
              toolCall: { toolCallId: "tc-sub", title: "Run invoke_subagent", name: "invoke_subagent" },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            });
          },
        });
        const turn = ctx.client.sendPrompt(ctx.parentId, "use a subagent");
        await vi.waitFor(() =>
          expect(ctx.store.getSession(ctx.parentId)?.pendingPermission).toMatchObject({ toolCallId: "tc-sub" }),
        );
        expect(ctx.server.clientResponses).toEqual([]);
        expect(ctx.server.notifications.filter((n) => n.method === "session/cancel")).toEqual([]);
        ctx.client.resolvePermission(ctx.parentId, { outcome: "selected", optionId: "allow" });
        await vi.waitFor(() =>
          expect(ctx.server.clientResponses.find((r) => r.id === "perm-sub")?.result).toEqual({
            outcome: { outcome: "selected", optionId: "allow" },
          }),
        );
        ctx.server.children[0]!.respond(promptId.current!, { stopReason: "end_turn" });
        await turn;
        expect(ctx.server.invariantErrors).toEqual([]);
      },
    },
  ])("X-020: $row", async ({ run }) => {
    await run();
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
    const parentId = await client.createSession(absPath("/repo"));
    expect(store.getSession(parentId)?.role).toBe("planner");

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

    const newReqs = server.requests.filter((r) => r.method === "session/new");
    expect(newReqs).toHaveLength(2);
    expect(newReqs[1]!.params.mcpServers).toEqual([]);

    const childSession = store.getSession(sid(childId));
    expect(childSession?.role).toBe("builder");
    expect(childSession?.parentSessionId).toBe(parentId);
    expect(childSession?.lastActivityAt).toBeGreaterThan(0);

    expect(
      server.requests.some(
        (r) =>
          r.method === "session/set_model" && r.params.sessionId === childId && r.params.modelId === "claude-opus-5-5",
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
    await client.createSession(absPath("/repo"));
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const first = await mcp.callDelegateTask({ task: "step 1" });
    expect(first.status).toBe("completed");
    expect(first.recycled).toBeUndefined();
    const firstChildId = String(first.session_id);

    const second = await mcp.callDelegateTask({ task: "step 2", session_id: firstChildId });
    expect(second.status).toBe("completed");
    expect(second.session_id).toBe(firstChildId);
    expect(second.recycled).toBeUndefined();
    expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(2);

    const third = await mcp.callDelegateTask({ task: "step 3", session_id: firstChildId });
    expect(third.status).toBe("completed");
    expect(third.session_id).not.toBe(firstChildId);
    expect(third.recycled).toBe(true);
    expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(3);

    const fourth = await mcp.callDelegateTask({ task: "step 4", session_id: "nonexistent-id" });
    expect(fourth.status).toBe("completed");
    expect(fourth.recycled).toBe(true);

    const busyId = String(fourth.session_id);
    store.beginTurn(sid(busyId), "user is working in this builder");
    const fifth = await mcp.callDelegateTask({ task: "step 5", session_id: busyId });
    expect(fifth.status).toBe("completed");
    expect(fifth.session_id).not.toBe(busyId);
    expect(fifth.recycled).toBe(true);
    expect(store.getSession(sid(busyId))?.status).toBe("thinking");
    expect(server.invariantErrors).toEqual([]);
  });

  const rejectSettings: FakeAgyHandlers = {
    onSetConfigOption: (message, child) => child.respondError(message.id!, -32603, "settings interrupted"),
  };

  it.each<
    [
      string,
      {
        handlers?: FakeAgyHandlers;
        builder?: OrchestratorConfig["builder"];
        reuseWarmBuilder?: boolean;
        applyThrows?: boolean;
        error?: string;
        closesNewBuilder?: boolean;
      },
    ]
  >([
    [
      "a warm builder rejects new settings",
      { handlers: rejectSettings, reuseWarmBuilder: true, error: "settings interrupted" },
    ],
    ["the configured builder model is unavailable", { builder: { model: "gemini-4-hydrogen" } }],
    [
      "applying settings throws",
      {
        handlers: rejectSettings,
        builder: { effort: "high" },
        applyThrows: true,
        error: "settings interrupted",
        closesNewBuilder: true,
      },
    ],
    [
      "agy rejects the settings",
      { handlers: rejectSettings, builder: { effort: "high" }, error: "settings interrupted", closesNewBuilder: true },
    ],
  ])("returns an error and sends no prompt when %s", async (_name, row) => {
    const { server, store, mcp, parentId } = await startPlanner(
      row.handlers,
      row.builder ? { builder: row.builder } : {},
    );
    const warm = row.reuseWarmBuilder ? await mcp.callDelegateTask({ task: "first", effort: "medium" }) : undefined;
    if (warm) expect(warm.status).toBe("completed");
    const promptsBefore = server.prompts.length;
    if (row.applyThrows) {
      const spy = vi
        .spyOn(sessionSettings, "applySessionSettings")
        .mockRejectedValueOnce(new Error("settings interrupted"));
      cleanups.push(() => spy.mockRestore());
    }
    const result = await mcp.callDelegateTask({
      task: "delegate",
      ...(warm ? { session_id: warm.session_id, effort: "high" } : {}),
    });
    expect(result).toMatchObject({
      status: "error",
      ...(row.error ? { error: expect.stringContaining(row.error) } : {}),
    });
    expect(server.prompts).toHaveLength(promptsBefore);
    if (row.closesNewBuilder) {
      expect(server.requests.find((r) => r.method === "session/close")?.params.sessionId).toBe("s-2");
      expect(store.listSessions().map((session) => session.sessionId)).toEqual([parentId]);
      expect(store.getSessionLocalMeta(sid("s-2"))).toBeUndefined();
    }
  });

  const offerModels = (current: string, models: string[]): FakeAgyHandlers["onSessionNew"] => {
    let seq = 0;
    return (message, child) =>
      child.respond(message.id!, {
        sessionId: `s-${++seq}`,
        models: { currentModelId: current, availableModels: models.map((modelId) => ({ modelId, name: modelId })) },
      });
  };

  it.each<
    [
      string,
      {
        handlers: FakeAgyHandlers;
        builder?: OrchestratorConfig["builder"];
        steps: Array<{
          args: Record<string, unknown>;
          reuse?: boolean;
          result: Record<string, unknown>;
          effort?: string;
          sessionNews?: number;
        }>;
        firstEffortFrame?: string;
      },
    ]
  >([
    [
      "explicit xhigh on agy's default Hydrogen is refused without a configured model",
      {
        handlers: { onSessionNew: offerModels("gemini-4-hydrogen", ["gemini-4-hydrogen-high"]) },
        steps: [
          {
            args: { task: "t", effort: "xhigh" },
            result: { status: "error", error: expect.stringMatching(/xhigh on hydrogen/i) },
          },
        ],
      },
    ],
    [
      "explicit xhigh on a warm Neon builder is accepted with Hydrogen configured",
      {
        handlers: {},
        builder: { model: "gemini-4-hydrogen" },
        steps: [
          { args: { task: "first", model: "gemini-4-neon" }, result: { status: "completed" } },
          {
            args: { task: "follow-up", effort: "xhigh" },
            reuse: true,
            result: { status: "completed" },
            effort: "xhigh",
          },
        ],
      },
    ],
    [
      "switching models without an effort keeps the previous builder effort",
      {
        handlers: {
          onSessionNew: offerModels("gemini-4-hydrogen", [
            "gemini-4-hydrogen-high",
            "gemini-4-neon-high",
            "gemini-4-neon-medium",
          ]),
          onSetModel: (message, child) => {
            child.notify("session/update", {
              sessionId: message.params?.sessionId,
              update: { sessionUpdate: "config_option_update", configId: "thought_level", value: "medium" },
            });
            child.respond(message.id!, {});
          },
        },
        steps: [
          { args: { task: "first", effort: "high" }, result: { status: "completed" }, effort: "high" },
          {
            args: { task: "follow-up", model: "gemini-4-neon" },
            reuse: true,
            result: { status: "completed" },
            effort: "high",
          },
        ],
      },
    ],
    [
      "the configured Hydrogen builder caps a configured xhigh at high",
      {
        handlers: {
          onSessionNew: offerModels("gemini-4-hydrogen", [
            "gemini-4-hydrogen-medium",
            "gemini-4-hydrogen-high",
            "gemini-4-hydrogen-xhigh",
          ]),
        },
        builder: { model: "gemini-4-hydrogen", effort: "xhigh" },
        steps: [
          {
            args: { task: "t", effort: "xhigh" },
            result: { status: "error", error: expect.stringMatching(/xhigh on hydrogen/i) },
            sessionNews: 1,
          },
          { args: { task: "default model and effort" }, result: { status: "completed" } },
        ],
        firstEffortFrame: "high",
      },
    ],
  ])("Hydrogen effort guard: %s", async (_name, row) => {
    const { server, store, mcp } = await startPlanner(row.handlers, row.builder ? { builder: row.builder } : {});
    let previous: Record<string, unknown> | undefined;
    for (const step of row.steps) {
      const args = step.reuse ? { ...step.args, session_id: previous!.session_id } : step.args;
      const result = await mcp.callDelegateTask(args);
      expect(result).toMatchObject({ ...step.result, ...(step.reuse ? { session_id: previous!.session_id } : {}) });
      if (step.effort) expect(store.getSession(sid(String(result.session_id)))?.thoughtLevel).toBe(step.effort);
      if (step.result.status === "error") expect(server.prompts).toHaveLength(0);
      if (step.sessionNews) {
        expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(step.sessionNews);
      }
      previous = result;
    }
    if (row.firstEffortFrame) {
      expect(server.requests.find((r) => r.params.configId === "thought_level")?.params.value).toBe(
        row.firstEffortFrame,
      );
    }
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
    await client.createSession(absPath("/repo"));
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
    await client.createSession(absPath("/repo"));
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

    const { server, store, client } = createConnectedClient(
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
    const parentId = await client.createSession(absPath("/repo"));
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    const activeCall = mcp.callDelegateTask({ task: "long task" });
    const queuedCall = mcp.callDelegateTask({ task: "queued task" });
    await mcp.waitForDispatch();

    await vi.waitFor(() => {
      expect(activePrompts.size).toBe(1);
    });
    const childId = [...activePrompts.keys()][0]!;

    await client.cancelTurn(parentId);

    const [activeResult, queuedResult] = await Promise.all([activeCall, queuedCall]);
    expect(activeResult.status).toBe("cancelled");
    expect(queuedResult.status).toBe("cancelled");
    expect(server.notifications.some((n) => n.method === "session/cancel" && n.params.sessionId === childId)).toBe(
      true,
    );

    const builders = client.orchestrator.getBuilders().map((b) => b.sessionId);
    expect(builders).toContain(childId);
    await client.closeSession(parentId);
    expect(server.requests.filter((r) => r.method === "session/close").map((r) => r.params.sessionId)).toEqual([
      ...builders,
      parentId,
    ]);
    for (const id of builders) expect(store.getSession(id)).toBeUndefined();
    expect(client.orchestrator.getBuilders()).toEqual([]);
    expect(server.invariantErrors).toEqual([]);
  });

  it("reaper timeline: warm, expiring, cold and recycled at 270 s, reaped at 300 s unless active, awaiting approval or focused", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    let nowMs = 1_000_000;
    const held = new Map<string, () => void>();
    const { server, store, client, mcp, parentId } = await startPlanner(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          const release = () => child.respond(msg.id!, { stopReason: "end_turn" });
          if ((msg.params?.prompt as Array<{ text?: string }>)[0]?.text === "long-running") held.set(sid, release);
          else release();
        },
      },
      { builderIdleTtlSeconds: 300, maxParallel: 3 },
      () => nowMs,
    );
    store.setActiveSession(parentId);
    const builder = (id: string) => client.orchestrator.getBuilders().find((b) => b.sessionId === id);
    const closed = () => server.requests.filter((r) => r.method === "session/close").map((r) => r.params.sessionId);
    const sweepTick = () => vi.advanceTimersByTimeAsync(15_000);

    const idle = String((await mcp.callDelegateTask({ task: "initial work" })).session_id);
    expect(client.orchestrator.getBuilderWarmRemainingSeconds(builderSid(idle))).toBe(270);
    expect(client.orchestrator.getPlannerCacheStatus(parentId)).toBe("warm");

    nowMs += 210_000;
    expect(client.orchestrator.getPlannerCacheStatus(parentId)).toBe("expiring");
    expect(client.orchestrator.getBuilderWarmRemainingSeconds(builderSid(idle))).toBe(60);

    nowMs += 60_000;
    await sweepTick();
    await vi.waitFor(() => expect(builder(idle)?.cold).toBe(true));
    expect(client.orchestrator.getBuilderWarmRemainingSeconds(builderSid(idle))).toBe(0);
    expect(client.orchestrator.getPlannerCacheStatus(parentId)).toBe("cold");
    expect(closed()).toEqual([]);
    const recycled = await mcp.callDelegateTask({ task: "follow-up", session_id: idle });
    expect(recycled).toMatchObject({ status: "completed", recycled: true });
    expect(recycled.session_id).not.toBe(idle);

    const focused = String((await mcp.callDelegateTask({ task: "focused task" })).session_id);
    const approval = String((await mcp.callDelegateTask({ task: "approval task" })).session_id);
    const activeCall = mcp.callDelegateTask({ task: "long-running" });
    await vi.waitFor(() => expect(held.size).toBe(1));
    const active = [...held.keys()][0]!;
    store.setActiveSession(sid(focused));
    store.setPendingPermission(sid(approval), {
      sessionId: sid(approval),
      toolCallId: "tc-perm-1",
      title: "Run command",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });

    nowMs += 310_000;
    await sweepTick();
    const reaped = [idle, String(recycled.session_id)];
    await vi.waitFor(() => expect(reaped.map((id) => store.getSession(sid(id)))).toEqual([undefined, undefined]));
    expect(reaped.map(builder)).toEqual([undefined, undefined]);
    expect([...closed()].sort()).toEqual([...reaped].sort());
    for (const id of [focused, approval, active]) expect(store.getSession(sid(id))).toBeDefined();

    held.get(active)!();
    await activeCall;
  });

  it("backs off failed planner keepalives and counts them against the attempt cap", async () => {
    let now = 4_000_000;
    const { server, store, client } = createConnectedClient(
      {},
      {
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
      },
    );
    cleanups.push(() => client.stop());
    await client.start();
    const parentId = await client.createSession(absPath("/repo"));
    store.applySessionUpdate(parentId, { sessionUpdate: "usage_update", used: 25_000, size: 200_000 });
    const lastActivityAt = store.getSession(parentId)?.lastActivityAt;
    const send = vi.spyOn(client, "sendPrompt").mockRejectedValue(new Error("offline"));
    cleanups.push(() => {
      send.mockRestore();
    });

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
        },
      },
    );
    cleanups.push(() => client.stop());

    await client.start();
    const parentId = await client.createSession(absPath("/repo"));
    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    store.applySessionUpdate(parentId, {
      sessionUpdate: "usage_update",
      used: 25_000,
      size: 200_000,
    });

    const activeBuilderCall = mcp.callDelegateTask({ task: "long-builder-task" });
    await vi.waitFor(() => {
      expect(builderResolvers.size).toBe(1);
    });
    const builderId = [...builderResolvers.keys()][0]!;

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(0);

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

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(2);

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(2);

    await client.sendPrompt(parentId, "real user message");
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(3);

    builderResolvers.get(builderId)?.();
    await activeBuilderCall;
    store.applySessionUpdate(sid(builderId), {
      sessionUpdate: "usage_update",
      used: 30_000,
      size: 200_000,
    });
    const builderPromptsBefore = server.prompts.filter((p) => p.sessionId === builderId).length;

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(3);
    expect(server.prompts.filter((p) => p.sessionId === builderId)).toHaveLength(builderPromptsBefore);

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
    expect(server.prompts.filter((p) => p.sessionId === builderId)).toHaveLength(builderPromptsBefore);
    expect(server.invariantErrors).toEqual([]);
  });

  async function plannerWithBuilder() {
    const held = new Map<string, (result: { stopReason?: string; error?: string }) => void>();
    const ctx = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const text = (msg.params?.prompt as Array<{ text?: string }>)[0]?.text ?? "";
          held.set(text === "long-builder-task" ? "builder" : text, ({ stopReason, error }) => {
            if (error) child.respondError(msg.id!, -32603, error);
            else child.respond(msg.id!, { stopReason });
          });
        },
      },
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    cleanups.push(() => ctx.client.stop());
    await ctx.client.start();
    const parentId = asPlannerSessionId(await ctx.client.createSession(absPath("/repo")), "planner");
    const mcp = await connectMcpClientFromNewSession(
      ctx.server.requests.find((r) => r.method === "session/new")!.params,
    );
    cleanups.push(() => mcp.close());
    const builderCall = mcp.callDelegateTask({ task: "long-builder-task" });
    await vi.waitFor(() => expect(held.has("builder")).toBe(true));
    const builderId = ctx.server.prompts.find((p) => p.sessionId !== parentId)!.sessionId;
    const cancels = () =>
      ctx.server.notifications.filter((n) => n.method === "session/cancel").map((n) => n.params.sessionId);
    const answer = async (key: string, result: { stopReason?: string; error?: string }) => {
      await vi.waitFor(() => expect(held.has(key)).toBe(true));
      const respond = held.get(key)!;
      held.delete(key);
      respond(result);
    };
    const finishBuilder = async () => {
      await answer("builder", { stopReason: "end_turn" });
      await builderCall;
    };
    return { ...ctx, parentId, builderId, cancels, answer, finishBuilder };
  }

  it.each<[string, "end_turn" | "cancelled" | "refusal-error" | "rejected"]>([
    ["is cancelled by Esc", "cancelled"],
    ["ends in an error stop", "refusal-error"],
    ["is rejected by agy", "rejected"],
  ])("a hidden Planner ping that %s returns quietly to done and leaves the Builder working", async (_name, ending) => {
    const { server, store, client, parentId, builderId, cancels, answer, finishBuilder } = await plannerWithBuilder();
    const ping = client.sendPrompt(parentId, ".", { internalKeepalive: true });
    await vi.waitFor(() => expect(store.getSession(parentId)?.activeTurn?.hidden).toBe(true));
    if (ending === "cancelled") {
      await client.cancelTurn(parentId);
      expect(cancels()).toEqual([parentId]);
      await answer(".", { stopReason: "cancelled" });
    } else if (ending === "refusal-error") {
      await answer(".", { stopReason: "error" });
    } else {
      await answer(".", { error: "ping refused" });
    }
    await ping.catch(() => {});
    const planner = store.getSession(parentId)!;
    expect(planner.status).toBe("done");
    expect(planner.errorMessage).toBeUndefined();
    expect(planner.entries.filter((e) => !e.hidden)).toEqual([]);
    expect(cancels()).not.toContain(builderId);
    expect(store.getSession(sid(builderId))?.status).not.toBe("interrupted");
    await finishBuilder();
    expect(server.invariantErrors).toEqual([]);
  });

  it("a real prompt pre-empts a held Planner ping with one cancel, then sends once, and the Builder keeps running", async () => {
    const completedTurns: Array<{ sessionId: string; totalTokens?: number }> = [];
    const held = new Map<
      string,
      (result: { stopReason?: string; error?: string; chunk?: string; usage?: Record<string, number> }) => void
    >();
    const store = new SessionStore({
      badgeThrottleMs: 0,
      onTurnCompleted: (event) => {
        completedTurns.push({ sessionId: event.sessionId, totalTokens: event.usage.totalTokens });
      },
    });
    const ctx = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          const text = (msg.params?.prompt as Array<{ text?: string }>)[0]?.text ?? "";
          held.set(text === "long-builder-task" ? "builder" : text, ({ stopReason, error, chunk, usage }) => {
            if (chunk) {
              child.notify("session/update", {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
              });
            }
            if (error) child.respondError(msg.id!, -32603, error);
            else child.respond(msg.id!, { stopReason, ...(usage ? { usage } : {}) });
          });
        },
      },
      { store, orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    cleanups.push(() => ctx.client.stop());
    await ctx.client.start();
    const parentId = asPlannerSessionId(await ctx.client.createSession(absPath("/repo")), "planner");
    const mcp = await connectMcpClientFromNewSession(
      ctx.server.requests.find((r) => r.method === "session/new")!.params,
    );
    cleanups.push(() => mcp.close());
    const builderCall = mcp.callDelegateTask({ task: "long-builder-task" });
    await vi.waitFor(() => expect(held.has("builder")).toBe(true));
    const builderId = ctx.server.prompts.find((p) => p.sessionId !== parentId)!.sessionId;
    const cancels = () =>
      ctx.server.notifications.filter((n) => n.method === "session/cancel").map((n) => n.params.sessionId);
    const answer = async (
      key: string,
      result: { stopReason?: string; error?: string; chunk?: string; usage?: Record<string, number> },
    ) => {
      await vi.waitFor(() => expect(held.has(key)).toBe(true));
      const respond = held.get(key)!;
      held.delete(key);
      respond(result);
    };

    const userMessage = "  real work\nwith exact spacing  ";
    const ping = ctx.client.sendPrompt(parentId, ".", { internalKeepalive: true });
    ping.catch(() => {});
    await vi.waitFor(() => expect(store.getSession(parentId)?.activeTurn?.hidden).toBe(true));
    const real = ctx.client.sendPrompt(parentId, userMessage);
    await vi.waitFor(() => expect(cancels()).toEqual([parentId]));
    expect(ctx.server.prompts.filter((p) => p.sessionId === parentId)).toHaveLength(1);
    await answer(".", {
      stopReason: "cancelled",
      chunk: "hidden-ping-ack",
      usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
    });
    await expect(ping).rejects.toThrow(/pre-empted/);
    await answer(userMessage, {
      stopReason: "end_turn",
      chunk: "visible reply",
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    });
    await real;

    expect(ctx.server.prompts.filter((p) => p.sessionId === parentId).map((p) => p.prompt)).toEqual([
      [{ type: "text", text: "." }],
      [{ type: "text", text: userMessage }],
    ]);
    expect(cancels()).toEqual([parentId]);
    expect(store.getSession(sid(builderId))?.status).not.toBe("interrupted");
    const visibleEntries = store.getSession(parentId)!.entries.filter((e) => !e.hidden);
    expect(visibleEntries.map((e) => [e.role, e.text])).toEqual([
      ["user", userMessage],
      ["assistant", "visible reply"],
    ]);
    expect(completedTurns).toEqual([{ sessionId: parentId, totalTokens: 30 }]);

    await answer("builder", { stopReason: "end_turn" });
    await expect(builderCall).resolves.toMatchObject({ status: "completed" });
    expect(ctx.server.invariantErrors).toEqual([]);
  });

  it("distinguishes cache activity from real prompt activity on wire-failed and hidden keepalive turns", async () => {
    let nowMs = 5_000_000;
    let pingMode: "reject" | "error-stop" | "ok" = "reject";
    const { server, store, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const text = (msg.params?.prompt as Array<{ text?: string }>)[0]?.text ?? "";
          if (text === ".") {
            if (pingMode === "reject") {
              child.respondError(msg.id!, -32603, "keepalive refused");
              return;
            }
            if (pingMode === "error-stop") {
              child.respond(msg.id!, { stopReason: "error" });
              return;
            }
          }
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        now: () => nowMs,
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
      },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });

    await client.start();
    const parentId = await client.createSession(absPath("/repo"));
    store.applySessionUpdate(parentId, { sessionUpdate: "usage_update", used: 25_000, size: 200_000 });
    const initialActivity = store.getSession(parentId)?.lastActivityAt;
    const parentPings = () =>
      server.prompts.filter((p) => p.sessionId === parentId && p.prompt[0]?.text === ".").length;

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(1);
    expect(store.getSession(parentId)?.lastActivityAt).toBe(initialActivity);

    nowMs += 15_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(1);

    pingMode = "ok";
    nowMs += 10_000;
    await client.sendPrompt(parentId, ".", { internalKeepalive: true });
    expect(parentPings()).toBe(2);
    expect(store.getSession(parentId)?.lastActivityAt).toBe(nowMs);

    nowMs += 215_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(2);

    nowMs += 25_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(3);

    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(3);

    await client.sendPrompt(parentId, ".", { internalKeepalive: true });
    expect(parentPings()).toBe(4);
    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(4);

    await client.sendPrompt(parentId, "real prompt resets budget");
    const afterRealActivity = store.getSession(parentId)?.lastActivityAt;
    pingMode = "error-stop";
    nowMs += 240_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(5);
    expect(store.getSession(parentId)?.lastActivityAt).toBe(afterRealActivity);
    nowMs += 15_000;
    await client.orchestrator.sweep();
    expect(parentPings()).toBe(5);
  });

  it("a visible Planner cancellation still stops its Builders", async () => {
    const { server, store, client, parentId, builderId, cancels, answer } = await plannerWithBuilder();
    const turn = client.sendPrompt(parentId, "visible");
    await vi.waitFor(() => expect(store.getSession(parentId)?.activeTurn).not.toBeNull());
    await client.cancelTurn(parentId);
    expect(cancels()).toEqual(expect.arrayContaining([parentId, builderId]));
    await answer("visible", { stopReason: "cancelled" });
    await answer("builder", { stopReason: "cancelled" });
    await turn;
    expect(store.getSession(parentId)?.status).toBe("interrupted");
    expect(
      store.getSession(parentId)?.entries.filter((e) => !e.hidden && e.role === "system" && e.text === "Interrupted"),
    ).toHaveLength(1);
    expect(server.invariantErrors).toEqual([]);
  });

  it("a ping that reaches sendPrompt while a real prompt waits for a load yields to it", async () => {
    let releaseLoad!: () => void;
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        releaseLoad = () => child.respond(msg.id!, {});
      },
    });
    cleanups.push(() => client.stop());
    await client.start();
    const sessionId = await client.createSession(absPath("/repo"));
    const load = client.reloadSession(sessionId).catch(() => {});
    await vi.waitFor(() => expect(releaseLoad).toBeTypeOf("function"));
    const real = client.sendPrompt(sessionId, "real");
    const ping = client.sendPrompt(sessionId, ".", { internalKeepalive: true }).then(
      () => "sent",
      () => "yielded",
    );
    releaseLoad();
    await load;
    await real;
    expect(await ping).toBe("yielded");
    expect(server.prompts.map((p) => p.prompt[0]?.text)).toEqual(["real"]);
    expect(store.getSession(sessionId)?.status).toBe("done");
    expect(server.invariantErrors).toEqual([]);
  });

  type AttachCtx = ReturnType<typeof createConnectedClient> & {
    request: (method: string, sessionId: string) => Record<string, unknown>;
    delegateFrom: (params: Record<string, unknown>) => Promise<string>;
  };

  it.each<
    [
      string,
      {
        enabled?: boolean;
        act: (ctx: AttachCtx) => Promise<{ sessionId: string; frames: Array<Record<string, unknown>> }>;
        mcp: boolean;
        role?: "planner" | "builder";
        parent?: string;
      },
    ]
  >([
    [
      "session/new, orchestrator off",
      {
        enabled: false,
        mcp: false,
        act: async ({ client, request }) => {
          const sessionId = await client.createSession(absPath("/repo"));
          return { sessionId, frames: [request("session/new", "")] };
        },
      },
    ],
    [
      "session/new with role null",
      {
        mcp: false,
        act: async ({ client, request }) => {
          const sessionId = await client.createSession(absPath("/repo"), { role: null });
          return { sessionId, frames: [request("session/new", "")] };
        },
      },
    ],
    [
      "session/new for a planner",
      {
        mcp: true,
        role: "planner",
        act: async ({ client, request }) => {
          const sessionId = await client.createSession(absPath("/repo"));
          return { sessionId, frames: [request("session/new", "")] };
        },
      },
    ],
    [
      "session/fork of a plain session (fork and its load)",
      {
        mcp: false,
        act: async ({ client, request }) => {
          const sessionId = await client.forkSession(await client.createSession(absPath("/repo"), { role: null }));
          return { sessionId, frames: [request("session/fork", "s-1"), request("session/load", sessionId)] };
        },
      },
    ],
    [
      "session/fork of a planner binds the copy",
      {
        mcp: true,
        role: "planner",
        act: async ({ client, request }) => {
          const source = await client.createSession(absPath("/repo"));
          const sessionId = await client.forkSession(source);
          expect(sessionId).not.toBe(source);
          return { sessionId, frames: [request("session/fork", source)] };
        },
      },
    ],
    [
      "session/fork of a builder (fork and its load)",
      {
        mcp: false,
        role: "builder",
        act: async ({ client, request, delegateFrom }) => {
          await client.createSession(absPath("/repo"));
          const builderId = await delegateFrom(request("session/new", ""));
          const sessionId = await client.forkSession(sid(builderId));
          return { sessionId, frames: [request("session/fork", builderId), request("session/load", sessionId)] };
        },
      },
    ],
    [
      "session/load of a plain session",
      {
        mcp: false,
        act: async ({ client, request }) => {
          await client.loadSession(sid("plain-1"), absPath("/repo"));
          return { sessionId: "plain-1", frames: [request("session/load", "plain-1")] };
        },
      },
    ],
    [
      "session/load of a persisted planner",
      {
        mcp: true,
        role: "planner",
        act: async ({ client, store, request }) => {
          store.setSessionRole(sid("planner-1"), "planner");
          await client.loadSession(sid("planner-1"), absPath("/repo"));
          return { sessionId: "planner-1", frames: [request("session/load", "planner-1")] };
        },
      },
    ],
    [
      "session/load of a live builder",
      {
        mcp: false,
        role: "builder",
        act: async ({ client, request, delegateFrom }) => {
          await client.createSession(absPath("/repo"));
          const sessionId = await delegateFrom(request("session/new", ""));
          await client.loadSession(sid(sessionId), absPath("/repo"));
          return { sessionId, frames: [request("session/load", sessionId)] };
        },
      },
    ],
    [
      "session/load of a persisted builder hydrates its parent",
      {
        mcp: false,
        role: "builder",
        parent: "planner-9",
        act: async ({ client, store, request }) => {
          store.setSessionRole(sid("builder-9"), "builder", sid("planner-9"));
          await client.loadSession(sid("builder-9"), absPath("/repo"));
          return { sessionId: "builder-9", frames: [request("session/load", "builder-9")] };
        },
      },
    ],
    [
      "session/resume for /add-dir on a planner",
      {
        mcp: true,
        role: "planner",
        act: async ({ client, request }) => {
          const sessionId = await client.createSession(absPath("/repo"));
          await client.addDirectory(sessionId, absPath("/extra-dir"));
          return { sessionId, frames: [request("session/resume", sessionId)] };
        },
      },
    ],
    [
      "session/resume for /add-dir on a builder",
      {
        mcp: false,
        role: "builder",
        parent: "s-1",
        act: async ({ client, store, request }) => {
          store.setSessionRole(sid("builder-7"), "builder", await client.createSession(absPath("/repo")));
          await client.loadSession(sid("builder-7"), absPath("/repo"));
          await client.addDirectory(sid("builder-7"), absPath("/extra-dir-2"));
          return { sessionId: "builder-7", frames: [request("session/resume", "builder-7")] };
        },
      },
    ],
    [
      "createBuilderSession directly sends empty mcpServers even with orchestrator enabled",
      {
        mcp: false,
        act: async ({ client, server }) => {
          await client.createSession(absPath("/repo"));
          const builderId = await client.createBuilderSession(absPath("/repo"));
          const builderNew = server.requests.filter((r) => r.method === "session/new").at(-1)!.params;
          return { sessionId: builderId, frames: [builderNew] };
        },
      },
    ],
    [
      "reloadSession of a live builder sends empty mcpServers",
      {
        mcp: false,
        role: "builder",
        act: async ({ client, request, delegateFrom }) => {
          await client.createSession(absPath("/repo"));
          const sessionId = await delegateFrom(request("session/new", ""));
          await client.reloadSession(sid(sessionId));
          return { sessionId, frames: [request("session/load", sessionId)] };
        },
      },
    ],
    [
      "crash recovery keeps a live builder bridge-free while reattaching its planner",
      {
        mcp: false,
        role: "builder",
        act: async ({ client, server, store, request, delegateFrom }) => {
          const plannerId = await client.createSession(absPath("/repo"));
          const builderId = await delegateFrom(request("session/new", ""));
          const loadsBefore = server.requests.filter((r) => r.method === "session/load").length;
          server.children.at(-1)!.crash(1);
          await vi.waitFor(() => {
            expect(server.requests.filter((r) => r.method === "session/load").length).toBeGreaterThanOrEqual(
              loadsBefore + 2,
            );
            expect(store.getSession(plannerId)?.orchestratorLink).toBe("attached");
          });
          const recoveryLoads = server.requests.filter((r) => r.method === "session/load").slice(loadsBefore);
          const plannerLoad = recoveryLoads.find((r) => r.params.sessionId === plannerId)!;
          const builderLoad = recoveryLoads.find((r) => r.params.sessionId === builderId)!;
          expect(plannerLoad.params.mcpServers).toEqual(ORCHESTRATOR_MCP);
          return { sessionId: builderId, frames: [builderLoad.params] };
        },
      },
    ],
    [
      "restart keeps a live builder bridge-free while reattaching its planner",
      {
        mcp: false,
        role: "builder",
        act: async ({ client, server, request, delegateFrom }) => {
          const plannerId = await client.createSession(absPath("/repo"));
          const builderId = await delegateFrom(request("session/new", ""));
          const loadsBefore = server.requests.filter((r) => r.method === "session/load").length;
          await client.restart();
          const restartLoads = server.requests.filter((r) => r.method === "session/load").slice(loadsBefore);
          const plannerLoad = restartLoads.find((r) => r.params.sessionId === plannerId)!;
          const builderLoad = restartLoads.find((r) => r.params.sessionId === builderId)!;
          expect(plannerLoad.params.mcpServers).toEqual(ORCHESTRATOR_MCP);
          return { sessionId: builderId, frames: [builderLoad.params] };
        },
      },
    ],
  ])("attaches the orchestrator MCP by entry point: %s", async (_name, row) => {
    const ctx = createConnectedClient(
      {
        onSessionLoad: (msg, child) =>
          child.respond(msg.id!, defaultSessionNewPayload(String(msg.params?.sessionId ?? ""))),
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "delegated" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: row.enabled ?? true } },
    );
    const { server, store, client } = ctx;
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    const request = (method: string, sessionId: string) =>
      server.requests.find((r) => r.method === method && (!sessionId || r.params.sessionId === sessionId))!.params;
    const delegateFrom = async (params: Record<string, unknown>) => {
      const mcp = await connectMcpClientFromNewSession(params);
      cleanups.push(() => mcp.close());
      const result = await mcp.callDelegateTask({ task: "delegate" });
      expect(result).toMatchObject({ status: "completed", summary: "delegated" });
      return String(result.session_id);
    };
    await client.start();
    const { sessionId, frames } = await row.act({ ...ctx, request, delegateFrom });

    for (const frame of frames) expect(frame.mcpServers).toEqual(row.mcp ? ORCHESTRATOR_MCP : []);
    expect(store.getSession(sid(sessionId))?.role).toBe(row.role);
    if (!row.role) expect(store.getSessionLocalMeta(sid(sessionId))?.role).toBeUndefined();
    if (row.parent) expect(store.getSession(sid(sessionId))?.parentSessionId).toBe(row.parent);
    if (row.mcp && row.role === "planner") {
      const builderId = await delegateFrom(frames[0]!);
      expect(store.getSession(sid(builderId))).toMatchObject({ role: "builder", parentSessionId: sessionId });
    }
  });

  it.each([
    [
      "role cleared to ordinary session",
      (store: SessionStore, builderId: string) => store.setSessionRole(sid(builderId), undefined),
    ],
    [
      "role reassigned to planner",
      (store: SessionStore, builderId: string) => store.setSessionRole(sid(builderId), "planner"),
    ],
    [
      "ownership reassigned to another planner",
      (store: SessionStore, builderId: string) => store.setSessionRole(sid(builderId), "builder", sid("other-planner")),
    ],
  ])("rechecks builder role and ownership on reuse when %s", async (_label, mutateBuilder) => {
    let seq = 0;
    const { store, mcp } = await startPlanner({
      onSessionNew: (msg, child) => child.respond(msg.id!, defaultSessionNewPayload(`s-recheck-${++seq}`)),
      onSessionPrompt: (msg, child) => {
        child.notify("session/update", {
          sessionId: String(msg.params?.sessionId ?? ""),
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    const first = await mcp.callDelegateTask({ task: "first" });
    expect(first.status).toBe("completed");
    const firstBuilderId = String(first.session_id);

    mutateBuilder(store, firstBuilderId);

    const second = await mcp.callDelegateTask({ task: "follow-up", session_id: firstBuilderId });
    expect(second.status).toBe("completed");
    expect(second.recycled).toBe(true);
    expect(second.session_id).not.toBe(firstBuilderId);
  });

  it("rejects delegation and background task queries when the planner role is removed", async () => {
    let holdBuilder!: () => void;
    const { store, parentId, mcp } = await startPlanner({
      onSessionPrompt: (msg, child) => {
        holdBuilder = () => child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    const started = await mcp.callDelegateTask({ task: "bg work", mode: "background" });
    expect(started.status).toBe("running");
    const taskId = String(started.task_id);

    store.setSessionRole(parentId, undefined);

    const rejected = await mcp.callDelegateTask({ task: "after demotion" });
    expect(rejected.status).toBe("error");
    expect(String(rejected.error)).toMatch(/no longer a planner/);

    const status = await mcp.callTaskStatus({ task_id: taskId });
    expect(status).toMatchObject({ status: "error", code: "task_not_found" });

    const cancelled = await mcp.callTaskCancel({ task_id: taskId });
    expect(cancelled).toMatchObject({ status: "error", code: "task_not_found" });

    holdBuilder?.();
  });

  it("filters malformed session IDs and relative paths from ACP session/list and rejects invalid session/new IDs", async () => {
    let nextNewId = "__proto__";
    const { server, client } = createConnectedClient({
      onSessionNew: (msg, child) => child.respond(msg.id!, { sessionId: nextNewId }),
      onSessionList: (msg, child) =>
        child.respond(msg.id!, {
          sessions: [
            { sessionId: "", cwd: "/repo", title: "empty" },
            { sessionId: "__proto__", cwd: "/repo", title: "proto" },
            { sessionId: "bad\nid", cwd: "/repo", title: "newline" },
            { sessionId: "rel-cwd", cwd: "relative/dir", title: "relative" },
            { sessionId: "  opaque:valid/1  ", cwd: "/repo/sub", title: "valid" },
          ],
        }),
    });
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    await client.start();

    await expect(client.createSession(absPath("/repo"))).rejects.toThrow(/Invalid session\/new sessionId/);
    nextNewId = "valid-session-1";
    expect(await client.createSession(absPath("/repo"))).toBe("valid-session-1");

    const listed = await client.listSessions();
    expect(listed).toEqual([{ sessionId: "  opaque:valid/1  ", cwd: "/repo/sub", title: "valid" }]);
  });

  it.each<{ name: string; respond: FakeAgyHandlers["onSessionNew"]; error: RegExp }>([
    {
      name: "is rejected",
      respond: (msg, child) => child.respondError(msg.id!, -32603, "new failed"),
      error: /new failed/,
    },
    {
      name: "returns an invalid session ID",
      respond: (msg, child) => child.respond(msg.id!, { sessionId: "__proto__" }),
      error: /Invalid session\/new sessionId/,
    },
  ])("frees the orchestrator slot when session/new $name", async ({ respond, error }) => {
    const { server, client } = createConnectedClient(
      { onSessionNew: respond },
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    await client.start();
    const unbind = vi.spyOn(client.orchestrator, "unbindSlot");
    await expect(client.createSession(absPath("/repo"))).rejects.toThrow(error);
    const env = (server.requests[1]!.params.mcpServers as Array<{ env: Array<{ name: string; value: string }> }>)[0]!
      .env;
    expect(unbind).toHaveBeenCalledWith(env.find((e) => e.name === "SUPERGRAVITY_PARENT_SESSION_ID")!.value);
  });

  it("does not persist a planner role when loading its fork fails", async () => {
    const { client, store, server } = createConnectedClient(
      {
        onSessionLoad(msg, child) {
          child.respondError(msg.id!, -32000, "load failed");
        },
      },
      {
        orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true },
      },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    await client.start();
    const planner = await client.createSession(absPath(process.cwd()), { role: "planner" });
    await expect(client.forkSession(planner)).rejects.toThrow("loading the copy failed");
    const forkedId = server.requests.find((req) => req.method === "session/load")?.params.sessionId;
    expect(typeof forkedId).toBe("string");
    expect(store.getSessionLocalMeta(sid(String(forkedId)))).toBeUndefined();
    expect(store.getSession(sid(String(forkedId)))).toBeUndefined();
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
    const parentId = await client.createSession(absPath("/repo"));
    await client.setConfigOption(parentId, "mode", "plan");

    const parentNewReq = server.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(parentNewReq.params);
    cleanups.push(() => mcp.close());

    failModeOption = true;
    const ceilingRes = await mcp.callDelegateTask({ task: "must not run with wrong mode" });
    expect(ceilingRes.status).toBe("error");
    expect(ceilingRes.reusable_for_seconds).toBe(0);
    expect(store.getSessionLocalMeta(sid(String(ceilingRes.session_id)))).toBeUndefined();
    expect(childPromptCount).toBe(0);
    failModeOption = false;

    let createdReleased = false;
    blockNextSessionNew = () => {
      createdReleased = true;
    };
    const cancelledCreateP = mcp.callDelegateTask({ task: "cancel mid-create" });
    await vi.waitFor(() => {
      expect(server.requests.filter((r) => r.method === "session/new").length).toBeGreaterThanOrEqual(3);
    });
    await client.orchestrator.cancelChildrenOf(parentId);
    (blockNextSessionNew as (() => void) | null)?.();
    const cancelledCreateRes = await cancelledCreateP;
    expect(createdReleased).toBe(true);
    expect(cancelledCreateRes.status).toBe("cancelled");
    expect(cancelledCreateRes.reusable_for_seconds).toBe(0);
    const orphanId = String(cancelledCreateRes.session_id);
    expect(client.orchestrator.getBuilders().some((b) => b.sessionId === orphanId)).toBe(false);
    expect(store.getSessionLocalMeta(sid(orphanId))).toBeUndefined();

    const promptsBefore3 = childPromptCount;
    promptGate = () => {};
    const activeP = mcp.callDelegateTask({ task: "occupy slot" });
    await vi.waitFor(() => {
      expect(childPromptCount).toBeGreaterThan(promptsBefore3);
    });
    const queuedP = mcp.callDelegateTask({ task: "queued task" });
    await mcp.waitForDispatch();
    client.orchestrator.cancelAllDelegations();
    const queuedRes = await queuedP;
    expect(queuedRes.status).toBe("cancelled");
    (promptGate as (() => void) | null)?.();
    const cancelledActiveRes = await activeP;
    expect(cancelledActiveRes.status).toBe("cancelled");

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

  it("preserves the bound bridge across disable -> re-enable, rejects new starts, settles queued work, allows running work to finish or cancel, and releases idle resources", async () => {
    const heldPrompts: Array<{ sessionId: string; finish: (stopReason?: string) => void }> = [];
    const ctx = await startPlanner(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId);
          heldPrompts.push({
            sessionId: sid,
            finish: (stopReason = "end_turn") => {
              child.notify("session/update", {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `done:${sid}` } },
              });
              child.respond(msg.id!, { stopReason });
            },
          });
        },
        onSessionCancel: (msg) => {
          const sid = String(msg.params?.sessionId);
          const idx = heldPrompts.findIndex((p) => p.sessionId === sid);
          if (idx !== -1) {
            heldPrompts.splice(idx, 1)[0]!.finish("cancelled");
          }
        },
      },
      { maxParallel: 1 },
    );
    await ctx.mcp.listTools();
    await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed"));

    const originalParams = ctx.server.requests.find((r) => r.method === "session/new")!.params;
    const originalPort = Number(mcpEnvironment(originalParams).get("SUPERGRAVITY_MCP_PORT"));

    const runningP = ctx.mcp.callDelegateTask({ task: "running before disable" });
    await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));
    const queuedP = ctx.mcp.callDelegateTask({ task: "queued before disable" });
    await ctx.mcp.waitForDispatch();

    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false, maxParallel: 1 });

    const queuedRes = await queuedP;
    expect(queuedRes.status).toBe("cancelled");

    const rejectedRes = await ctx.mcp.callDelegateTask({ task: "new start while disabled" });
    expect(rejectedRes.status).toBe("error");
    expect(heldPrompts).toHaveLength(1);

    const unattachedId = await ctx.client.createSession(absPath("/repo"), { role: "planner" });
    const unattachedReq = ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params;
    expect(unattachedReq.mcpServers).toEqual([]);
    expect(ctx.store.getSession(unattachedId)?.orchestratorLink).toBeUndefined();

    heldPrompts.shift()!.finish("end_turn");
    const runningRes = await runningP;
    expect(runningRes.status).toBe("completed");
    expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("listed");

    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 });
    const cancelTargetP = ctx.mcp.callDelegateTask({ task: "cancel while disabled" });
    await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));

    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false, maxParallel: 1 });
    await ctx.client.cancelTurn(ctx.parentId);
    const cancelledRes = await cancelTargetP;
    expect(cancelledRes.status).toBe("cancelled");

    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 2 });
    const secondId = await ctx.client.createSession(absPath("/repo"), { role: "planner" });
    const secondReq = ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params;
    expect(Number(mcpEnvironment(secondReq).get("SUPERGRAVITY_MCP_PORT"))).toBe(originalPort);
    expect(mcpEnvironment(secondReq).get("SUPERGRAVITY_MCP_TOKEN")).not.toBe(
      mcpEnvironment(originalParams).get("SUPERGRAVITY_MCP_TOKEN"),
    );
    const secondMcp = await connectMcpClientFromNewSession(secondReq);
    cleanups.push(() => secondMcp.close());
    await secondMcp.listTools();
    await vi.waitFor(() => expect(ctx.store.getSession(secondId)?.orchestratorLink).toBe("listed"));

    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false, maxParallel: 2 });
    await ctx.client.closeSession(ctx.parentId);
    await expect(ctx.mcp.listTools()).rejects.toThrow("socket closed");
    await expect(secondMcp.listTools()).resolves.toBeDefined();

    await ctx.client.closeSession(secondId);
    await expect(secondMcp.listTools()).rejects.toThrow("socket closed");
    await vi.waitFor(async () => {
      await expect(
        new Promise<void>((resolve, reject) => {
          const probe = net.createConnection({ host: "127.0.0.1", port: originalPort });
          probe.once("connect", () => {
            probe.destroy();
            resolve();
          });
          probe.once("error", reject);
        }),
      ).rejects.toThrow();
    });
  });

  it("handles pending bridge startup races across disable and re-enable without leaking a listening server or throwing on session creation", async () => {
    const origStart = OrchestratorMcpServer.prototype.start;
    let releaseStart: (() => void) | null = null;
    const startedPorts: number[] = [];
    const startSpy = vi.spyOn(OrchestratorMcpServer.prototype, "start").mockImplementation(async function (
      this: OrchestratorMcpServer,
    ) {
      const port = await origStart.call(this);
      startedPorts.push(port);
      if (releaseStart) {
        await new Promise<void>((resolve) => {
          const prev = releaseStart;
          releaseStart = () => {
            prev?.();
            resolve();
          };
        });
      }
      return port;
    });
    cleanups.push(() => startSpy.mockRestore());

    const ctx = createConnectedClient({}, { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } });
    cleanups.push(async () => {
      await ctx.client.stop();
      expect(ctx.server.invariantErrors).toEqual([]);
    });
    await ctx.client.start();

    releaseStart = () => {};
    const pendingSlotA = ctx.client.orchestrator.getMcpServersForNewSession();
    await vi.waitFor(() => expect(startedPorts).toHaveLength(1));
    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false });
    const releaseA = releaseStart;
    releaseStart = null;
    releaseA?.();
    await expect(pendingSlotA).resolves.toEqual({ slotId: undefined, mcpServers: [] });
    const leakedPort = startedPorts[0]!;
    await vi.waitFor(async () => {
      await expect(
        new Promise<void>((resolve, reject) => {
          const probe = net.createConnection({ host: "127.0.0.1", port: leakedPort });
          probe.once("connect", () => {
            probe.destroy();
            resolve();
          });
          probe.once("error", reject);
        }),
      ).rejects.toThrow();
    });

    releaseStart = () => {};
    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 2 });
    const pendingSlotB = ctx.client.orchestrator.getMcpServersForNewSession();
    await vi.waitFor(() => expect(startedPorts).toHaveLength(2));
    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false, maxParallel: 2 });
    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 5 });
    const releaseB = releaseStart;
    releaseStart = null;
    releaseB?.();
    const resultB = await pendingSlotB;
    expect(resultB.slotId).toBeDefined();
    expect(resultB.mcpServers).toHaveLength(1);
    const mcp = await connectMcpClientFromNewSession({ mcpServers: resultB.mcpServers });
    cleanups.push(() => mcp.close());
    const listed = (await mcp.listTools()) as { tools: Array<{ description: string }> };
    expect(listed.tools[0]!.description).toContain("Max parallel: 5");
  });

  it.each([true, false])(
    "background Builder: Planner receives task_id, ends turn, and answers a second prompt exactly once while Builder stays held (keepalive=%s)",
    async (keepaliveEnabled) => {
      let releaseBuilder: (() => void) | null = null;
      let builderSessionId = "";
      let plannerPromptCount = 0;
      const cancelTargets: string[] = [];
      const mcpRef: { current: McpTestClient | null } = { current: null };
      let delegatedTaskId = "";

      const ctx = await startPlanner(
        {
          onSessionPrompt: (msg, child) => {
            const sid = String(msg.params?.sessionId);
            const blocks = (msg.params?.prompt as Array<{ text?: string }>) ?? [];
            const text = blocks.map((b) => b.text ?? "").join("");

            if (sid === ctx.parentId) {
              if (text === ".") {
                child.respond(msg.id!, { stopReason: "end_turn" });
                return;
              }
              plannerPromptCount += 1;
              if (plannerPromptCount === 1) {
                void mcpRef
                  .current!.callDelegateTask({ task: "long background work", mode: "background" })
                  .then((res) => {
                    delegatedTaskId = String(res.task_id ?? "");
                    child.notify("session/update", {
                      sessionId: sid,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: `Started background task ${delegatedTaskId} (${res.status})` },
                      },
                    });
                    child.respond(msg.id!, { stopReason: "end_turn" });
                  })
                  .catch((err) => {
                    child.respondError(msg.id!, -32000, String(err));
                  });
                return;
              }
              child.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `Second answer for: ${text}` },
                },
              });
              child.respond(msg.id!, { stopReason: "end_turn" });
              return;
            }

            builderSessionId = sid;
            releaseBuilder = () => {
              child.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Builder finished background task" },
                },
              });
              child.respond(msg.id!, { stopReason: "end_turn" });
            };
          },
          onSessionCancel: (msg) => {
            cancelTargets.push(String(msg.params?.sessionId));
          },
        },
        {
          maxParallel: 2,
          plannerCacheKeepalive: {
            ...DEFAULT_ORCHESTRATOR_CONFIG.plannerCacheKeepalive,
            enabled: keepaliveEnabled,
          },
        },
      );
      mcpRef.current = ctx.mcp;

      await ctx.client.sendPrompt(ctx.parentId, "Kick off background work");
      expect(delegatedTaskId).toBeTruthy();
      expect(ctx.store.getSession(ctx.parentId)?.status).toBe("done");
      await vi.waitFor(() => expect(releaseBuilder).not.toBeNull());
      expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(1);

      await ctx.client.sendPrompt(ctx.parentId, "Quick question while builder runs");
      expect(plannerPromptCount).toBe(2);
      const parentEntries = ctx.store.getSession(ctx.parentId)?.entries ?? [];
      const secondAnswers = parentEntries.filter(
        (e) => e.role === "assistant" && e.text.includes("Second answer for: Quick question while builder runs"),
      );
      expect(secondAnswers).toHaveLength(1);
      expect(ctx.store.getSession(ctx.parentId)?.status).toBe("done");

      expect(cancelTargets).toEqual([]);
      expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(1);
      const midStatus = await ctx.mcp.callTaskStatus({ task_id: delegatedTaskId });
      expect(midStatus).toMatchObject({
        status: "running",
        task_id: delegatedTaskId,
        session_id: builderSessionId,
      });

      releaseBuilder!();
      await vi.waitFor(async () => {
        const doneStatus = await ctx.mcp.callTaskStatus({ task_id: delegatedTaskId });
        expect(doneStatus.status).toBe("completed");
      });
      const finalStatus = await ctx.mcp.callTaskStatus({ task_id: delegatedTaskId });
      expect(finalStatus).toMatchObject({
        status: "completed",
        task_id: delegatedTaskId,
        session_id: builderSessionId,
        summary: "Builder finished background task",
      });
      expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0);
      const plannerWirePrompts = ctx.server.requests.filter(
        (r) => r.method === "session/prompt" && r.params.sessionId === ctx.parentId,
      );
      expect(plannerWirePrompts).toHaveLength(2);
      expect(ctx.server.invariantErrors).toEqual([]);
    },
  );

  it("scopes task_status and task_cancel to the authenticated parent and validates arguments", async () => {
    const held: Array<{ sid: string; finish: () => void }> = [];
    const ctx = await startPlanner(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId);
          held.push({
            sid,
            finish: () => {
              child.notify("session/update", {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parent-A secret" } },
              });
              child.respond(msg.id!, { stopReason: "end_turn" });
            },
          });
        },
      },
      { maxParallel: 2 },
    );

    await ctx.client.createSession(absPath("/repo"));
    const parentBReq = ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params;
    const mcpB = await connectMcpClientFromNewSession(parentBReq);
    cleanups.push(() => mcpB.close());

    await expect(ctx.mcp.callDelegateTask({ task: "bad mode", mode: "async" })).rejects.toThrow("Invalid arguments");
    await expect(ctx.mcp.callTaskStatus({ task_id: "" })).rejects.toThrow("Invalid arguments");
    await expect(ctx.mcp.callTaskCancel({ task_id: "x", extra: 1 })).rejects.toThrow("Invalid arguments");

    const started = await ctx.mcp.callDelegateTask({ task: "parent A private task", mode: "background" });
    expect(started.status).toBe("running");
    const taskId = String(started.task_id);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    ctx.client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 });
    const queued = await ctx.mcp.callDelegateTask({ task: "parent A queued task", mode: "background" });
    expect(queued.status).toBe("queued");
    const queuedId = String(queued.task_id);

    const foreignStatus = await mcpB.callTaskStatus({ task_id: taskId });
    const unknownStatus = await mcpB.callTaskStatus({ task_id: "task-does-not-exist" });
    expect(foreignStatus).toMatchObject({ status: "error", code: "task_not_found" });
    expect(foreignStatus.error).toBe(unknownStatus.error);
    expect(await mcpB.callTaskStatus({ task_id: queuedId })).toMatchObject({ status: "error", code: "task_not_found" });

    const foreignCancel = await mcpB.callTaskCancel({ task_id: taskId });
    expect(foreignCancel).toMatchObject({ status: "error", code: "task_not_found" });
    expect(await mcpB.callTaskCancel({ task_id: queuedId })).toMatchObject({ status: "error", code: "task_not_found" });

    expect((await ctx.mcp.callTaskStatus({ task_id: taskId })).status).toBe("running");
    expect((await ctx.mcp.callTaskStatus({ task_id: queuedId })).status).toBe("queued");
    held.shift()!.finish();
    await vi.waitFor(async () => {
      expect((await ctx.mcp.callTaskStatus({ task_id: taskId })).status).toBe("completed");
    });
    const completedStatus = await ctx.mcp.callTaskStatus({ task_id: taskId });
    const parentABuilder = String(completedStatus.session_id);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held.shift()!.finish();
    await vi.waitFor(async () => {
      expect((await ctx.mcp.callTaskStatus({ task_id: queuedId })).status).toBe("completed");
    });
    expect(await mcpB.callTaskStatus({ task_id: taskId })).toMatchObject({ status: "error", code: "task_not_found" });
    const crossReuse = mcpB.callDelegateTask({ task: "parent B tries parent A builder", session_id: parentABuilder });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held.shift()!.finish();
    const crossReuseResult = await crossReuse;
    expect(crossReuseResult).toMatchObject({ status: "completed", recycled: true });
    expect(crossReuseResult.session_id).not.toBe(parentABuilder);
    expect(ctx.server.invariantErrors).toEqual([]);
  });

  it("bounds queued tasks globally and per parent with structured capacity errors and fair round-robin service", async () => {
    const startedOrder: string[] = [];
    const held: Array<{ task: string; finish: () => void }> = [];
    const ctx = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId);
          const blocks = (msg.params?.prompt as Array<{ text?: string }>) ?? [];
          const task = blocks.map((b) => b.text ?? "").join("");
          startedOrder.push(task);
          held.push({
            task,
            finish: () => {
              child.notify("session/update", {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `done:${task}` } },
              });
              child.respond(msg.id!, { stopReason: "end_turn" });
            },
          });
        },
      },
      {
        orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 },
        orchestratorTaskLimits: { maxQueuedPerParent: 2, maxQueuedGlobal: 3 },
      },
    );
    cleanups.push(async () => {
      await ctx.client.stop();
      expect(ctx.server.invariantErrors).toEqual([]);
    });
    await ctx.client.start();

    const makeParent = async () => {
      const id = await ctx.client.createSession(absPath("/repo"));
      const req = ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params;
      const mcp = await connectMcpClientFromNewSession(req);
      cleanups.push(() => mcp.close());
      return { id, mcp };
    };
    const parentA = await makeParent();
    const parentB = await makeParent();
    const parentC = await makeParent();

    const a0 = await parentA.mcp.callDelegateTask({ task: "A0", mode: "background" });
    expect(a0.status).toBe("running");
    await vi.waitFor(() => expect(held).toHaveLength(1));

    const a1 = await parentA.mcp.callDelegateTask({ task: "A1", mode: "background" });
    const a2 = await parentA.mcp.callDelegateTask({ task: "A2", mode: "background" });
    expect(a1.status).toBe("queued");
    expect(a2.status).toBe("queued");

    const aOver = await parentA.mcp.callDelegateTask({ task: "A3", mode: "background" });
    expect(aOver).toMatchObject({ status: "error", code: "queue_full", scope: "parent", limit: 2, queued: 2 });

    const b1 = await parentB.mcp.callDelegateTask({ task: "B1", mode: "background" });
    expect(b1.status).toBe("queued");

    const cOver = await parentC.mcp.callDelegateTask({ task: "C1", mode: "background" });
    expect(cOver).toMatchObject({ status: "error", code: "queue_full", scope: "global", limit: 3, queued: 3 });

    for (let i = 0; i < 4; i += 1) {
      await vi.waitFor(() => expect(held).toHaveLength(1));
      held.shift()!.finish();
    }
    await vi.waitFor(async () => {
      expect((await parentA.mcp.callTaskStatus({ task_id: String(a2.task_id) })).status).toBe("completed");
      expect((await parentB.mcp.callTaskStatus({ task_id: String(b1.task_id) })).status).toBe("completed");
    });
    expect(startedOrder).toEqual(["A0", "A1", "B1", "A2"]);
    expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0);
  });

  it("handles queued/running task_cancel, duplicate completion, failure/escalation, warm reuse after reap, and oldest-first terminal eviction", async () => {
    let clock = 10_000;
    const held: Array<{ sid: string; task: string; finish: (stopReason?: string, failExec?: boolean) => void }> = [];
    const cancels: string[] = [];
    const ctx = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId);
          const blocks = (msg.params?.prompt as Array<{ text?: string }>) ?? [];
          const task = blocks.map((b) => b.text ?? "").join("");
          held.push({
            sid,
            task,
            finish: (stopReason = "end_turn", failExec = false) => {
              if (failExec) {
                child.notify("session/update", {
                  sessionId: sid,
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: `tc-${clock}`,
                    title: "npm test",
                    kind: "execute",
                    status: "failed",
                    rawOutput: { exitCode: 1 },
                  },
                });
              }
              child.notify("session/update", {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: `result:${task}:${"x".repeat(2500)}` },
                },
              });
              child.respond(msg.id!, { stopReason });
            },
          });
        },
        onSessionCancel: (msg) => {
          cancels.push(String(msg.params?.sessionId));
        },
      },
      {
        now: () => clock,
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxParallel: 1,
          maxConsecutiveBuilderFailures: 2,
          builderIdleTtlSeconds: 60,
        },
        orchestratorTaskLimits: {
          maxTerminalPerParent: 2,
          maxTerminalGlobal: 3,
          maxSummaryChars: 80,
        },
      },
    );
    cleanups.push(async () => {
      await ctx.client.stop();
      expect(ctx.server.invariantErrors).toEqual([]);
    });
    await ctx.client.start();

    const parentId = asPlannerSessionId(await ctx.client.createSession(absPath("/repo")), "planner");
    const mcp = await connectMcpClientFromNewSession(
      ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcp.close());

    const terminalEvents = new Map<string, number>();
    const unsub = ctx.client.orchestrator.onBackgroundTaskEvent((ev) => {
      if (ev.type === "terminal") {
        terminalEvents.set(ev.task.taskId, (terminalEvents.get(ev.task.taskId) ?? 0) + 1);
      }
    });
    cleanups.push(unsub);

    const tRun = await mcp.callDelegateTask({ task: "run-\u001b[31m1\u001b[0m", mode: "background" });
    const tQueued = await mcp.callDelegateTask({ task: "queued-1", mode: "background" });
    const runId = String(tRun.task_id);
    const queuedId = String(tQueued.task_id);
    await vi.waitFor(() => expect(held).toHaveLength(1));

    const liveSummaries = ctx.store.getSession(parentId)?.backgroundTasks ?? [];
    expect(liveSummaries.find((s) => s.taskId === runId)?.taskPreview).toBe("run-1");
    expect(liveSummaries.find((s) => s.taskId === queuedId)?.status).toBe("queued");

    const qCancel = await mcp.callTaskCancel({ task_id: queuedId });
    expect(qCancel).toMatchObject({ status: "cancelled", task_id: queuedId, cancelled: true });
    expect((await mcp.callTaskStatus({ task_id: queuedId })).status).toBe("cancelled");

    const runningChild = held[0]!;
    const rCancel = await mcp.callTaskCancel({ task_id: runId });
    expect(rCancel).toMatchObject({ status: "cancelled", task_id: runId, cancelled: true });
    expect(cancels).toContain(runningChild.sid);
    held.shift()!.finish("end_turn");
    await vi.waitFor(() => expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0));
    expect((await mcp.callTaskStatus({ task_id: runId })).status).toBe("cancelled");
    expect(terminalEvents.get(runId)).toBe(1);
    expect(terminalEvents.get(queuedId)).toBe(1);

    const dupCancel = await mcp.callTaskCancel({ task_id: runId });
    expect(dupCancel).toMatchObject({ status: "cancelled", task_id: runId, cancelled: false, already_finished: true });

    const tA = await mcp.callDelegateTask({ task: "task-A", mode: "background" });
    const idA = String(tA.task_id);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const builderB = held[0]!.sid;
    held.shift()!.finish("end_turn");
    await vi.waitFor(async () => expect((await mcp.callTaskStatus({ task_id: idA })).status).toBe("completed"));
    const statusA1 = await mcp.callTaskStatus({ task_id: idA });
    expect(String(statusA1.summary).length).toBeLessThanOrEqual(80);
    expect(statusA1.session_id).toBe(builderB);
    expect(Number(statusA1.reusable_for_seconds)).toBeGreaterThan(0);

    const tB = await mcp.callDelegateTask({ task: "task-B", session_id: builderB, mode: "background" });
    const idB = String(tB.task_id);
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect(held[0]!.sid).toBe(builderB);
    held.shift()!.finish("end_turn", true);
    await vi.waitFor(async () => expect((await mcp.callTaskStatus({ task_id: idB })).status).toBe("completed"));

    expect(await mcp.callTaskStatus({ task_id: queuedId })).toMatchObject({ status: "error", code: "task_not_found" });
    expect(await mcp.callTaskStatus({ task_id: runId })).toMatchObject({ status: "error", code: "task_not_found" });

    clock += 61_000;
    await ctx.client.orchestrator.sweep();
    const statusAAfterReap = await mcp.callTaskStatus({ task_id: idA });
    expect(statusAAfterReap).toMatchObject({
      status: "completed",
      task_id: idA,
      session_id: builderB,
      reusable_for_seconds: 0,
    });

    const tEsc1 = await mcp.callDelegateTask({ task: "esc-1", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const escBuilder = held[0]!.sid;
    held.shift()!.finish("end_turn", true);
    await vi.waitFor(async () =>
      expect((await mcp.callTaskStatus({ task_id: String(tEsc1.task_id) })).status).toBe("completed"),
    );
    const tEsc2 = await mcp.callDelegateTask({ task: "esc-2", session_id: escBuilder, mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held.shift()!.finish("end_turn", true);
    await vi.waitFor(async () =>
      expect((await mcp.callTaskStatus({ task_id: String(tEsc2.task_id) })).status).toBe("escalated"),
    );

    const parent2Id = await ctx.client.createSession(absPath("/repo"));
    const mcp2 = await connectMcpClientFromNewSession(
      ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcp2.close());
    for (const label of ["p2-1", "p2-2"]) {
      const started = await mcp2.callDelegateTask({ task: label, mode: "background" });
      await vi.waitFor(() => expect(held).toHaveLength(1));
      held.shift()!.finish("end_turn");
      await vi.waitFor(async () =>
        expect((await mcp2.callTaskStatus({ task_id: String(started.task_id) })).status).toBe("completed"),
      );
    }
    expect(await mcp.callTaskStatus({ task_id: String(tEsc1.task_id) })).toMatchObject({
      status: "error",
      code: "task_not_found",
    });
    expect((await mcp.callTaskStatus({ task_id: String(tEsc2.task_id) })).status).toBe("escalated");
    expect(ctx.client.orchestrator.getBackgroundTasks(parent2Id)).toHaveLength(2);

    const builderSessionIds = new Set([builderB, escBuilder]);
    const builderNewRequests = ctx.server.requests.filter(
      (r) => r.method === "session/new" && (r.params.mcpServers as unknown[]).length === 0,
    );
    expect(builderNewRequests.length).toBeGreaterThanOrEqual(builderSessionIds.size);
    expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0);
  });

  it("prevents late results and duplicate slot releases across parent reload, close, crash, and stop", async () => {
    const held: Array<{ sid: string; finish: (stopReason?: string) => void }> = [];
    const ctx = await startPlanner(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId);
          held.push({
            sid,
            finish: (stopReason = "end_turn") => {
              child.notify("session/update", {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late-result" } },
              });
              child.respond(msg.id!, { stopReason });
            },
          });
        },
      },
      { maxParallel: 1 },
    );

    const terminalIds: string[] = [];
    const unsub = ctx.client.orchestrator.onBackgroundTaskEvent((ev) => {
      if (ev.type === "terminal") terminalIds.push(ev.task.taskId);
    });
    cleanups.push(unsub);

    const preReloadRun = await ctx.mcp.callDelegateTask({ task: "before reload", mode: "background" });
    const preReloadQueued = await ctx.mcp.callDelegateTask({ task: "queued before reload", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const oldBuilder = held.shift()!;

    await ctx.client.reloadSession(ctx.parentId);
    const reloadReq = ctx.server.requests.filter((r) => r.method === "session/load").at(-1)!.params;
    const mcpReloaded = await connectMcpClientFromNewSession(reloadReq);
    cleanups.push(() => mcpReloaded.close());

    expect(ctx.store.getSession(ctx.parentId)?.backgroundTasks).toBeUndefined();
    expect(await mcpReloaded.callTaskStatus({ task_id: String(preReloadRun.task_id) })).toMatchObject({
      status: "error",
      code: "task_not_found",
    });
    expect(await mcpReloaded.callTaskStatus({ task_id: String(preReloadQueued.task_id) })).toMatchObject({
      status: "error",
      code: "task_not_found",
    });

    const terminalCountBeforeLate = terminalIds.length;
    oldBuilder.finish("end_turn");
    await vi.waitFor(() => expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0));
    expect(terminalIds.length).toBe(terminalCountBeforeLate);
    expect(ctx.store.getSession(ctx.parentId)?.backgroundTasks).toBeUndefined();

    const parent2Id = await ctx.client.createSession(absPath("/repo"));
    const mcp2 = await connectMcpClientFromNewSession(
      ctx.server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcp2.close());
    await mcp2.callDelegateTask({ task: "before close", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const closeBuilder = held.shift()!;
    const closePromise = ctx.client.closeSession(parent2Id);
    closeBuilder.finish("cancelled");
    await closePromise;
    await vi.waitFor(() => expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0));
    expect(ctx.client.orchestrator.getBackgroundTasks(parent2Id)).toEqual([]);

    const permGranted = await mcpReloaded.callDelegateTask({ task: "needs permission", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const permChildSid = held[0]!.sid;
    const permChild = ctx.server.children.at(-1)!;
    permChild.requestClient("perm-bg-1", "session/request_permission", {
      sessionId: permChildSid,
      toolCall: { toolCallId: "perm-1", title: "Run command" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    await vi.waitFor(() => expect(ctx.store.getSession(sid(permChildSid))?.pendingPermission).not.toBeNull());
    ctx.client.resolvePermission(sid(permChildSid), { outcome: "selected", optionId: "allow-once" });
    await vi.waitFor(() =>
      expect(ctx.server.clientResponses.find((r) => r.id === "perm-bg-1")?.result).toMatchObject({
        outcome: { outcome: "selected", optionId: "allow-once" },
      }),
    );
    held.shift()!.finish("end_turn");
    await vi.waitFor(async () =>
      expect((await mcpReloaded.callTaskStatus({ task_id: String(permGranted.task_id) })).status).toBe("completed"),
    );

    const parentCancelRun = await mcpReloaded.callDelegateTask({ task: "parent cancel run", mode: "background" });
    const parentCancelQueued = await mcpReloaded.callDelegateTask({ task: "parent cancel queued", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await ctx.client.cancelTurn(ctx.parentId);
    held.shift()!.finish("cancelled");
    await vi.waitFor(() => expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0));
    expect((await mcpReloaded.callTaskStatus({ task_id: String(parentCancelRun.task_id) })).status).toBe("cancelled");
    expect((await mcpReloaded.callTaskStatus({ task_id: String(parentCancelQueued.task_id) })).status).toBe(
      "cancelled",
    );

    const preCrash = await mcpReloaded.callDelegateTask({ task: "before crash", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held.length = 0;
    ctx.server.children.at(-1)!.kill();
    await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.backgroundTasks).toBeUndefined());
    await vi.waitFor(() => expect(ctx.client.orchestrator.getActiveBuilderCount()).toBe(0));
    expect(ctx.client.orchestrator.getBackgroundTasks()).toEqual([]);
    expect(preCrash.task_id).toBeTruthy();

    await vi.waitFor(() => expect(ctx.store.getSession(ctx.parentId)?.orchestratorLink).toBe("attached"));
    const postCrashReq = ctx.server.requests.filter((r) => r.method === "session/load").at(-1)!.params;
    const mcpPostCrash = await connectMcpClientFromNewSession(postCrashReq);
    cleanups.push(() => mcpPostCrash.close());
    await mcpPostCrash.callDelegateTask({ task: "before stop", mode: "background" });
    await mcpPostCrash.callDelegateTask({ task: "queued before stop", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    held.length = 0;
    await ctx.client.stop();
    expect(ctx.client.orchestrator.getBackgroundTasks()).toEqual([]);
    expect(ctx.store.getSession(ctx.parentId)?.backgroundTasks).toBeUndefined();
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
    await client.loadSession(sid("empty-cat-session"), absPath("/repo"));
    const warnings1 = await restoreSessionSettings(client, store, sid("empty-cat-session"), {
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "high",
      modeId: "auto",
    });
    expect(warnings1).toEqual([]);
    expect(store.getSession(sid("empty-cat-session"))?.modelId).toBe("gemini-4-hydrogen");
    expect(store.getSession(sid("empty-cat-session"))?.thoughtLevel).toBe("high");
    expect(store.getSession(sid("empty-cat-session"))?.modeId).toBe("auto");

    loadMode = "expanded-models";
    await client.loadSession(sid("expanded-session"), absPath("/repo"));
    const warnings2 = await restoreSessionSettings(client, store, sid("expanded-session"), {
      modelId: "gemini-4-hydrogen",
      thoughtLevel: "high",
    });
    expect(warnings2).toEqual([]);
    expect(store.getSession(sid("expanded-session"))?.modelId).toBe("gemini-4-hydrogen");
    expect(store.getSession(sid("expanded-session"))?.thoughtLevel).toBe("high");

    expect(server.invariantErrors).toEqual([]);
  });

  it.each<["blocking" | "background"]>([["blocking"], ["background"]])(
    "holds %s delegations at dequeue, child creation, and cancellation, and waits through first release after lowering maxParallel from 2 to 1",
    async (mode) => {
      let nowMs = 20_000;
      let sessionSeq = 0;
      let holdNextCreate = false;
      const heldCreates: Array<{ id: string; release: () => void }> = [];
      const heldPrompts: Array<{ sid: string; text: string; respond: (stopReason?: string) => void }> = [];

      const { server, client } = createConnectedClient(
        {
          onSessionNew: (msg, child) => {
            sessionSeq += 1;
            const id = `s-cap-${sessionSeq}`;
            const finish = () => child.respond(msg.id!, defaultSessionNewPayload(id));
            if (holdNextCreate) {
              heldCreates.push({ id, release: finish });
              return;
            }
            finish();
          },
          onSessionPrompt: (msg, child) => {
            const sid = String(msg.params?.sessionId ?? "");
            const blocks = (msg.params?.prompt as Array<{ text?: string }>) ?? [];
            const text = blocks.map((b) => b.text ?? "").join("");
            heldPrompts.push({
              sid,
              text,
              respond: (stopReason = "end_turn") => {
                child.notify("session/update", {
                  sessionId: sid,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${text}` } },
                });
                child.respond(msg.id!, { stopReason });
              },
            });
          },
        },
        {
          now: () => nowMs,
          orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 2 },
        },
      );
      cleanups.push(async () => {
        await client.stop();
        expect(server.invariantErrors).toEqual([]);
      });

      await client.start();
      const parentId = await client.createSession(absPath("/repo"));
      const mcp = await connectMcpClientFromNewSession(server.requests.find((r) => r.method === "session/new")!.params);
      cleanups.push(() => mcp.close());

      const terminalCounts = new Map<string, number>();
      const unsub = client.orchestrator.onBackgroundTaskEvent((event) => {
        if (event.type === "terminal") {
          terminalCounts.set(event.task.taskId, (terminalCounts.get(event.task.taskId) ?? 0) + 1);
        }
      });
      cleanups.push(unsub);

      holdNextCreate = true;
      const call1 = mcp.callDelegateTask({ task: "g1", mode });
      const call2 = mcp.callDelegateTask({ task: "g2", mode });
      await vi.waitFor(() => expect(heldCreates).toHaveLength(2));
      expect(client.orchestrator.getActiveBuilderCount()).toBe(2);
      client.orchestrator.assertInvariants();

      client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 });
      client.orchestrator.assertInvariants();

      const call3 = mcp.callDelegateTask({ task: "g3", mode });
      if (mode === "background") {
        const res3 = await call3;
        expect(res3.status).toBe("queued");
      } else {
        await mcp.waitForDispatch();
      }
      client.orchestrator.assertInvariants();

      heldCreates.shift()!.release();
      heldCreates.shift()!.release();
      await vi.waitFor(() => expect(heldPrompts).toHaveLength(2));
      expect(heldCreates).toHaveLength(0);
      expect(client.orchestrator.getActiveBuilderCount()).toBe(2);
      client.orchestrator.assertInvariants();

      const firstPrompt = heldPrompts.shift()!;
      nowMs += 1_000;
      firstPrompt.respond("end_turn");
      if (mode === "blocking") {
        await expect(call1).resolves.toMatchObject({ status: "completed" });
      } else {
        const r1 = await call1;
        await vi.waitFor(async () =>
          expect((await mcp.callTaskStatus({ task_id: String(r1.task_id) })).status).toBe("completed"),
        );
      }
      await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(1));
      expect(heldCreates).toHaveLength(0);
      client.orchestrator.assertInvariants();

      const secondPrompt = heldPrompts.shift()!;
      nowMs += 1_000;
      secondPrompt.respond("end_turn");
      if (mode === "blocking") {
        await expect(call2).resolves.toMatchObject({ status: "completed" });
      } else {
        const r2 = await call2;
        await vi.waitFor(async () =>
          expect((await mcp.callTaskStatus({ task_id: String(r2.task_id) })).status).toBe("completed"),
        );
      }

      await vi.waitFor(() => expect(heldCreates).toHaveLength(1));
      expect(client.orchestrator.getActiveBuilderCount()).toBe(1);
      client.orchestrator.assertInvariants();

      if (mode === "background") {
        const r3 = await call3;
        const taskId3 = String(r3.task_id);
        nowMs += 1_000;
        const cancelRes = await mcp.callTaskCancel({ task_id: taskId3 });
        expect(cancelRes).toMatchObject({ status: "cancelled", task_id: taskId3, cancelled: true });
        expect(terminalCounts.get(taskId3)).toBe(1);
        const statusWhileUnwinding = await mcp.callTaskStatus({ task_id: taskId3 });
        expect(statusWhileUnwinding.status).toBe("cancelled");
        expect(statusWhileUnwinding.completed_at).toBe(nowMs);
        client.orchestrator.assertInvariants();

        heldCreates.shift()!.release();
        await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));
        expect(terminalCounts.get(taskId3)).toBe(1);
        expect((await mcp.callTaskStatus({ task_id: taskId3 })).status).toBe("cancelled");
        client.orchestrator.assertInvariants();
      } else {
        const cancelPromise = client.orchestrator.cancelChildrenOf(parentId);
        client.orchestrator.assertInvariants();
        heldCreates.shift()!.release();
        await cancelPromise;
        await expect(call3).resolves.toMatchObject({ status: "cancelled" });
        expect(client.orchestrator.getActiveBuilderCount()).toBe(0);
        client.orchestrator.assertInvariants();
      }
    },
  );

  it("accounts for all four terminal task states, rejects second settlement, and verifies OrchestratorManager.assertInvariants reporting modes", async () => {
    let nowMs = 30_000;
    let promptMode: "ok" | "prompt-error" | "fail-tool" | "hold" = "ok";
    const held: Array<{ respond: (stopReason?: string) => void }> = [];
    const reports: string[] = [];

    const { server, client } = createConnectedClient(
      {
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          if (promptMode === "prompt-error") {
            child.respondError(msg.id!, -32603, "boom");
            return;
          }
          if (promptMode === "fail-tool") {
            child.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: `tc-${msg.id}`,
                title: "npm test",
                kind: "execute",
                status: "failed",
                rawOutput: { exitCode: 1 },
              },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }
          if (promptMode === "hold") {
            held.push({
              respond: (stopReason = "end_turn") => child.respond(msg.id!, { stopReason }),
            });
            return;
          }
          child.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        now: () => nowMs,
        onInvariantViolation: (message) => {
          reports.push(message);
          client.orchestrator.getActiveBuilderCount();
        },
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          maxParallel: 1,
          maxConsecutiveBuilderFailures: 2,
        },
      },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });

    await client.start();
    const parentId = await client.createSession(absPath("/repo"));
    const mcp = await connectMcpClientFromNewSession(server.requests.find((r) => r.method === "session/new")!.params);
    cleanups.push(() => mcp.close());

    const terminalCounts = new Map<string, number>();
    cleanups.push(
      client.orchestrator.onBackgroundTaskEvent((ev) => {
        if (ev.type === "terminal") {
          terminalCounts.set(ev.task.taskId, (terminalCounts.get(ev.task.taskId) ?? 0) + 1);
        }
      }),
    );

    const completedTask = await mcp.callDelegateTask({ task: "ok-task", mode: "background" });
    await vi.waitFor(async () =>
      expect((await mcp.callTaskStatus({ task_id: String(completedTask.task_id) })).status).toBe("completed"),
    );

    promptMode = "prompt-error";
    nowMs += 1_000;
    const erroredTask = await mcp.callDelegateTask({ task: "err-task", mode: "background" });
    await vi.waitFor(async () =>
      expect((await mcp.callTaskStatus({ task_id: String(erroredTask.task_id) })).status).toBe("error"),
    );

    promptMode = "fail-tool";
    nowMs += 1_000;
    const esc1 = await mcp.callDelegateTask({ task: "esc-1", mode: "background" });
    await vi.waitFor(async () =>
      expect((await mcp.callTaskStatus({ task_id: String(esc1.task_id) })).status).toBe("completed"),
    );
    const escBuilder = String((await mcp.callTaskStatus({ task_id: String(esc1.task_id) })).session_id);
    nowMs += 1_000;
    const escalatedTask = await mcp.callDelegateTask({ task: "esc-2", session_id: escBuilder, mode: "background" });
    await vi.waitFor(async () =>
      expect((await mcp.callTaskStatus({ task_id: String(escalatedTask.task_id) })).status).toBe("escalated"),
    );

    promptMode = "hold";
    nowMs += 1_000;
    const cancelledTask = await mcp.callDelegateTask({ task: "cancel-me", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await mcp.callTaskCancel({ task_id: String(cancelledTask.task_id) });
    client.orchestrator.assertInvariants();
    held.shift()!.respond("end_turn");
    await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));

    for (const [id, expectedStatus] of [
      [String(completedTask.task_id), "completed"],
      [String(erroredTask.task_id), "error"],
      [String(escalatedTask.task_id), "escalated"],
      [String(cancelledTask.task_id), "cancelled"],
    ] as const) {
      const st = await mcp.callTaskStatus({ task_id: id });
      expect(st.status).toBe(expectedStatus);
      expect(typeof st.completed_at).toBe("number");
      expect(terminalCounts.get(id)).toBe(1);
    }

    const coldBuilder = client.orchestrator.getBuilders().find((b) => b.sessionId === escBuilder)!;
    expect(coldBuilder.cold).toBe(true);
    expect(coldBuilder.active).toBe(false);
    promptMode = "ok";
    const reusedAttempt = await mcp.callDelegateTask({ task: "after-cold", session_id: escBuilder });
    expect(reusedAttempt).toMatchObject({ status: "completed", recycled: true });
    expect(reusedAttempt.session_id).not.toBe(escBuilder);

    client.orchestrator.assertInvariants();
    expect(reports).toEqual([]);

    const internals = client.orchestrator as unknown as {
      activeSlots: number;
      builders: Map<string, { active: boolean; cold: boolean }>;
      tasks: {
        tasks: Map<string, { completedAt?: number; terminalNotifications: number; settled: boolean; status: string }>;
      };
    };
    const savedSlots = internals.activeSlots;
    internals.activeSlots = -1;
    expect(() => client.orchestrator.assertInvariants()).toThrow(/negative/i);
    internals.activeSlots = savedSlots;

    const builderRec = internals.builders.get(escBuilder)!;
    builderRec.active = true;
    expect(() => client.orchestrator.assertInvariants()).toThrow(/cold/i);
    builderRec.active = false;

    const taskRec = internals.tasks.tasks.get(String(completedTask.task_id))!;
    const savedCompletedAt = taskRec.completedAt;
    taskRec.completedAt = undefined;
    expect(() => client.orchestrator.assertInvariants()).toThrow(/completedAt/i);
    taskRec.completedAt = savedCompletedAt;

    taskRec.terminalNotifications = 2;
    expect(() => client.orchestrator.assertInvariants()).toThrow(/terminal notification/i);
    taskRec.terminalNotifications = 1;

    const taskInternals = client.orchestrator as unknown as {
      activeGrants: Set<{ released: boolean }>;
      activeDelegations: Set<Record<string, unknown>>;
      queue: { total: number };
      issueGrant: (...args: unknown[]) => { released: boolean };
      releaseGrantWithoutDrain: (grant: { released: boolean }) => void;
      tasks: {
        tasks: Map<
          string,
          {
            parentGeneration: number;
            completedAt?: number;
            terminalNotifications: number;
            settled: boolean;
            status: string;
          }
        >;
      };
    };

    const completedTaskRec = taskInternals.tasks.tasks.get(String(completedTask.task_id))!;
    const savedGen = completedTaskRec.parentGeneration;
    completedTaskRec.parentGeneration = savedGen + 99;
    expect(() => client.orchestrator.assertInvariants()).toThrow(/stale-generation/i);
    completedTaskRec.parentGeneration = savedGen;

    taskInternals.queue.total = 1;
    expect(() => client.orchestrator.assertInvariants()).toThrow(/queue total/i);
    taskInternals.queue.total = 0;

    promptMode = "hold";
    await mcp.callDelegateTask({ task: "run-for-unbind", mode: "background" });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const liveGrant = [...taskInternals.activeGrants][0]!;
    const liveDel = [...taskInternals.activeDelegations][0]!;
    const savedTaskId = liveDel.taskId;
    liveDel.taskId = String(completedTask.task_id);
    expect(() => client.orchestrator.assertInvariants()).toThrow(/task ID|Non-cancelled terminal/i);
    liveDel.taskId = savedTaskId;

    const badGrant = taskInternals.issueGrant(parentId, "blocking", {
      parentSessionId: parentId,
      parentEpoch: 1,
      parentGeneration: 1,
      cancelled: false,
    });
    expect(reports.some((m) => /maxParallel/i.test(m))).toBe(true);
    taskInternals.releaseGrantWithoutDrain(badGrant);
    taskInternals.releaseGrantWithoutDrain(badGrant);
    expect(reports.some((m) => /released more than once/i.test(m))).toBe(true);
    expect(liveGrant.released).toBe(false);
    reports.length = 0;

    await mcp.callDelegateTask({ task: "queued-for-unbind", mode: "background" });
    client.orchestrator.unbindSession(parentId);
    client.orchestrator.assertInvariants();
    held.shift()!.respond("cancelled");
    await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));
    client.orchestrator.assertInvariants();
    expect(reports).toEqual([]);
  });

  it("holds a dequeued blocking grant across cancellation before child creation starts and releases it once", async () => {
    const heldPrompts: Array<{ respond: (stopReason?: string) => void }> = [];
    const builderCreates: string[] = [];
    let seq = 0;
    const { server, client } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          seq += 1;
          const id = `s-deq-${seq}`;
          if (seq > 1) builderCreates.push(id);
          child.respond(msg.id!, defaultSessionNewPayload(id));
        },
        onSessionPrompt: (msg, child) => {
          heldPrompts.push({
            respond: (stopReason = "end_turn") => child.respond(msg.id!, { stopReason }),
          });
        },
      },
      {
        orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 },
      },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });

    await client.start();
    const parentId = await client.createSession(absPath("/repo"));
    const mcp = await connectMcpClientFromNewSession(server.requests.find((r) => r.method === "session/new")!.params);
    cleanups.push(() => mcp.close());

    const first = mcp.callDelegateTask({ task: "hold-1" });
    await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));
    const second = mcp.callDelegateTask({ task: "dequeue-cancel-2" });
    await mcp.waitForDispatch();
    expect(builderCreates).toHaveLength(1);

    const origCreate = client.createBuilderSession.bind(client);
    let cancelTriggered = false;
    const createSpy = vi.spyOn(client, "createBuilderSession").mockImplementation(async (cwd) => {
      if (!cancelTriggered) {
        cancelTriggered = true;
        await client.orchestrator.cancelChildrenOf(parentId);
      }
      return origCreate(cwd);
    });
    cleanups.push(() => createSpy.mockRestore());

    heldPrompts.shift()!.respond("end_turn");
    await expect(first).resolves.toMatchObject({ status: "completed" });
    await expect(second).resolves.toMatchObject({ status: "cancelled" });
    expect(client.orchestrator.getActiveBuilderCount()).toBe(0);
    client.orchestrator.assertInvariants();
  });

  it("matches an independent stateful model of fair queueing, grants, task ownership, reuse, keepalive, reap, close, and restart", async () => {
    const counts: number[] = [];
    const traces: string[][] = [];
    const runModel = (options: ReturnType<typeof modelRunOptions>) =>
      fc.assert(
        fc.asyncProperty(asyncOrchestratorCommands(20, 40), async (commands) => {
          const { model, harness } = await createOrchestratorModelHarness();
          let disposed = false;
          try {
            await fc.asyncModelRun(() => ({ model, real: harness }), commands);
            await drainAndVerifyShutdown(model, harness);
            disposed = true;
            counts.push(model.executed);
            traces.push([...model.trace]);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            const commandLog = model.trace.join(" -> ");
            throw new Error(`${detail}\nCommand trace (${model.executed}): ${commandLog}`, { cause: err });
          } finally {
            if (!disposed) {
              await harness.dispose();
            }
          }
        }),
        options,
      );

    await runModel(modelRunOptions({ numRuns: process.env.FC_PATH ? 1 : 25 }));
    if (!process.env.FC_PATH) {
      expect(Math.min(...counts)).toBeGreaterThanOrEqual(1);
      expect(Math.max(...counts)).toBeLessThanOrEqual(40);
      const firstTrace = traces[0];
      traces.length = 0;
      await runModel(modelRunOptions({ numRuns: 1 }));
      expect(traces[0]).toEqual(firstTrace);
    }
  });

  it("deterministic narrow-race schedules: lowered cap, round-robin fairness, stalled create cancel, late replies, keepalive/reap, and restart", async () => {
    const schedule1 = await createOrchestratorModelHarness();
    try {
      const { model, harness } = schedule1;
      await runDelegateCommand(model, harness, "background", 0, "none", true);
      await runDelegateCommand(model, harness, "blocking", 0, "none", true);
      assertModelMatchesReal(model, harness);

      await runUpdateConfigCommand(model, harness, true, 1, false, false);
      assertModelMatchesReal(model, harness);

      await runDelegateCommand(model, harness, "background", 0, "none", false);
      await runDelegateCommand(model, harness, "background", 0, "none", false);
      await runDelegateCommand(model, harness, "background", 0, "none", false);
      await runDelegateCommand(model, harness, "background", 1, "none", false);
      await runDelegateCommand(model, harness, "background", 1, "none", false);
      assertModelMatchesReal(model, harness);

      const create0 = harness.heldCreates.find((c) => !c.settled)!;
      await releaseHeldCreate(model, harness, create0, "ok");
      const create1 = harness.heldCreates.find((c) => !c.settled)!;
      await releaseHeldCreate(model, harness, create1, "ok");
      assertModelMatchesReal(model, harness);

      const prompt0 = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      await releaseHeldBuilderPrompt(model, harness, prompt0, "ok");
      expect(harness.client.orchestrator.getActiveBuilderCount()).toBe(1);
      expect(harness.client.orchestrator.getBackgroundTasks().filter((t) => t.status === "queued")).toHaveLength(3);
      assertModelMatchesReal(model, harness);

      const prompt1 = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      await releaseHeldBuilderPrompt(model, harness, prompt1, "ok");
      const firstDequeued = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      expect(firstDequeued.taskText).toContain("p0");
      assertModelMatchesReal(model, harness);

      await releaseHeldBuilderPrompt(model, harness, firstDequeued, "ok");
      const secondDequeued = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      expect(secondDequeued.taskText).toContain("p1");
      assertModelMatchesReal(model, harness);

      await drainAndVerifyShutdown(model, harness);
    } finally {
      vi.useRealTimers();
    }

    const schedule2 = await createOrchestratorModelHarness();
    try {
      const { model, harness } = schedule2;
      await runUpdateConfigCommand(model, harness, true, 1, false, false);
      await runDelegateCommand(model, harness, "background", 0, "none", true);
      const stalledTask = model.knownTasks[0]!;
      await runDelegateCommand(model, harness, "background", 1, "none", false);
      assertModelMatchesReal(model, harness);

      await runTaskCancelCommand(model, harness, 1, stalledTask);
      await runTaskCancelCommand(model, harness, 0, stalledTask);
      assertModelMatchesReal(model, harness);

      const lateCreate = harness.heldCreates.find((c) => !c.settled)!;
      await releaseHeldCreate(model, harness, lateCreate, "ok");
      assertModelMatchesReal(model, harness);

      const p1Prompt = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      expect(p1Prompt.taskText).toContain("p1");
      const p1Task = model.knownTasks[1]!;
      await runTaskCancelCommand(model, harness, 1, p1Task);
      await releaseHeldBuilderPrompt(model, harness, p1Prompt, "ok");
      await runTaskStatusCommand(model, harness, 1, p1Task);
      assertModelMatchesReal(model, harness);

      await runDelegateCommand(model, harness, "blocking", 1, "own_cold", false);
      const recycledPrompt = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      await releaseHeldBuilderPrompt(model, harness, recycledPrompt, "ok");
      assertModelMatchesReal(model, harness);

      await drainAndVerifyShutdown(model, harness);
    } finally {
      vi.useRealTimers();
    }

    const schedule3 = await createOrchestratorModelHarness();
    try {
      const { model, harness } = schedule3;
      await runUpdateConfigCommand(model, harness, true, 1, true, true);
      await runDelegateCommand(model, harness, "background", 0, "none", false);
      const activePrompt = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      await runAdvanceTimeCommand(model, harness, 4);
      expect(harness.heldKeepalives.filter((k) => !k.responded)).toHaveLength(1);
      expect(harness.client.orchestrator.getBuilders()[0]?.cold).toBe(false);
      assertModelMatchesReal(model, harness);

      await runRealPlannerPromptCommand(model, harness, 0);
      expect(harness.client.orchestrator.getActiveBuilderCount()).toBe(1);
      assertModelMatchesReal(model, harness);

      await releaseHeldBuilderPrompt(model, harness, activePrompt, "ok");
      await runAdvanceTimeCommand(model, harness, 4);
      expect(harness.client.orchestrator.getBuilders()[0]?.cold).toBe(true);
      await runAdvanceTimeCommand(model, harness, 2);
      expect(harness.client.orchestrator.getBuilders()).toEqual([]);
      assertModelMatchesReal(model, harness);

      await runDelegateCommand(model, harness, "background", 0, "none", true);
      await runCloseParentCommand(model, harness, 0);
      const closedCreate = harness.heldCreates.find((c) => !c.settled)!;
      await releaseHeldCreate(model, harness, closedCreate, "ok");
      assertModelMatchesReal(model, harness);

      await runDelegateCommand(model, harness, "background", 1, "none", false);
      await runAdvanceTimeCommand(model, harness, 4);
      const p1ActivityBeforeRestart = model.parents[1].lastActivityAt;
      expect(
        harness.heldKeepalives.filter((k) => !k.responded && k.parentSessionId === model.parents[1].sessionId),
      ).toHaveLength(1);
      await runRestartCommand(model, harness);
      expect(harness.store.getSession(model.parents[1].sessionId!)?.lastActivityAt).toBe(p1ActivityBeforeRestart);
      await runUpdateConfigCommand(model, harness, true, 1, true, false);
      await runAdvanceTimeCommand(model, harness, 2);
      expect(
        harness.heldKeepalives.filter((k) => !k.responded && k.parentSessionId === model.parents[1].sessionId),
      ).toHaveLength(1);
      assertModelMatchesReal(model, harness);

      await drainAndVerifyShutdown(model, harness);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<["disable" | "close"]>([["disable"], ["close"]])(
    "deterministic narrow race: dequeued blocking grant interrupted by %s before continuation starts",
    async (interruption) => {
      const heldPrompts: Array<{ sid: string; text: string; respond: (stopReason?: string) => void }> = [];
      let seq = 0;
      const { server, store, client } = createConnectedClient(
        {
          onSessionNew: (msg, child) => {
            seq += 1;
            const id = `s-narrow-${seq}`;
            child.respond(msg.id!, defaultSessionNewPayload(id));
          },
          onSessionPrompt: (msg, child) => {
            const sid = String(msg.params?.sessionId ?? "");
            const text = ((msg.params?.prompt as Array<{ text?: string }>) ?? []).map((b) => b.text ?? "").join("");
            heldPrompts.push({
              sid,
              text,
              respond: (stopReason = "end_turn") => child.respond(msg.id!, { stopReason }),
            });
          },
        },
        {
          orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 },
        },
      );
      cleanups.push(async () => {
        await client.stop();
        expect(server.invariantErrors).toEqual([]);
      });

      await client.start();
      const parent1 = await client.createSession(absPath("/repo/p1"));
      const mcp1 = await connectMcpClientFromNewSession(
        server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
      );
      cleanups.push(() => mcp1.close());

      await client.createSession(absPath("/repo/p2"));
      const mcp2 = await connectMcpClientFromNewSession(
        server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
      );
      cleanups.push(() => mcp2.close());

      const first = await mcp1.callDelegateTask({ task: "hold-1", mode: "background" });
      await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));

      const dequeuedBlocking = mcp1.callDelegateTask({ task: "dequeued-blocking" }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await mcp1.waitForDispatch();
      const secondParentBg = await mcp2.callDelegateTask({ task: "p2-after-interrupt", mode: "background" });
      expect(secondParentBg.status).toBe("queued");

      const firstTaskId = String(first.task_id);
      const unsub = client.orchestrator.onBackgroundTaskEvent((ev) => {
        if (ev.type === "terminal" && ev.task.taskId === firstTaskId) {
          if (interruption === "disable") {
            client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false, maxParallel: 1 });
          } else {
            client.orchestrator.unbindSession(parent1);
            store.removeSession(parent1);
          }
        }
      });
      cleanups.push(unsub);

      heldPrompts.shift()!.respond("end_turn");

      const blockingOutcome = await dequeuedBlocking;
      if (blockingOutcome.ok) {
        expect(blockingOutcome.value.status).toBe("cancelled");
      } else {
        expect(String(blockingOutcome.error)).toMatch(/socket closed/i);
      }

      if (interruption === "disable") {
        await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));
        expect((await mcp2.callTaskStatus({ task_id: String(secondParentBg.task_id) })).status).toBe("cancelled");
      } else {
        await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));
        expect(heldPrompts[0]!.text).toBe("p2-after-interrupt");
        heldPrompts.shift()!.respond("end_turn");
        await vi.waitFor(async () =>
          expect((await mcp2.callTaskStatus({ task_id: String(secondParentBg.task_id) })).status).toBe("completed"),
        );
        await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));
      }
      client.orchestrator.assertInvariants();
    },
  );

  it.each<["disable" | "close"]>([["disable"], ["close"]])(
    "deterministic held continuation gap: dequeued blocking grant owns a slot with no session/new when interrupted by %s",
    async (interruption) => {
      const heldPrompts: Array<{ sid: string; text: string; respond: (stopReason?: string) => void }> = [];
      let seq = 0;
      const { server, store, client } = createConnectedClient(
        {
          onSessionNew: (msg, child) => {
            seq += 1;
            child.respond(msg.id!, defaultSessionNewPayload(`s-held-gap-${seq}`));
          },
          onSessionPrompt: (msg, child) => {
            const sidVal = String(msg.params?.sessionId ?? "");
            const text = ((msg.params?.prompt as Array<{ text?: string }>) ?? []).map((b) => b.text ?? "").join("");
            heldPrompts.push({
              sid: sidVal,
              text,
              respond: (stopReason = "end_turn") => child.respond(msg.id!, { stopReason }),
            });
          },
        },
        {
          orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 },
        },
      );
      cleanups.push(async () => {
        await client.stop();
        expect(server.invariantErrors).toEqual([]);
      });

      await client.start();
      const parent1 = await client.createSession(absPath("/repo/p1"));
      const mcp1 = await connectMcpClientFromNewSession(
        server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
      );
      cleanups.push(() => mcp1.close());

      await client.createSession(absPath("/repo/p2"));
      const mcp2 = await connectMcpClientFromNewSession(
        server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
      );
      cleanups.push(() => mcp2.close());

      const first = await mcp1.callDelegateTask({ task: "hold-1", mode: "background" });
      expect(first.status).toBe("running");
      await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));

      const dequeuedBlocking = mcp1.callDelegateTask({ task: "gap-blocking" }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await mcp1.waitForDispatch();
      const secondParentBg = await mcp2.callDelegateTask({ task: "p2-after-gap", mode: "background" });
      expect(secondParentBg.status).toBe("queued");

      const sessionNewBefore = server.requests.filter((r) => r.method === "session/new").length;
      client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 2 });

      expect(client.orchestrator.getActiveBuilderCount()).toBe(2);
      expect(server.requests.filter((r) => r.method === "session/new")).toHaveLength(sessionNewBefore);

      if (interruption === "disable") {
        client.updateOrchestratorConfig({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: false, maxParallel: 2 });
      } else {
        client.orchestrator.unbindSession(parent1);
        store.removeSession(parent1);
      }

      const blockingOutcome = await dequeuedBlocking;
      if (blockingOutcome.ok) {
        expect(blockingOutcome.value.status).toBe("cancelled");
      } else {
        expect(String(blockingOutcome.error)).toMatch(/socket closed/i);
      }

      const newSessionReqsAfter = server.requests.filter((r) => r.method === "session/new").slice(sessionNewBefore);
      expect(newSessionReqsAfter.filter((r) => r.params?.cwd === absPath("/repo/p1"))).toEqual([]);

      heldPrompts.shift()!.respond("end_turn");

      if (interruption === "disable") {
        expect(newSessionReqsAfter).toEqual([]);
        await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));
        expect((await mcp2.callTaskStatus({ task_id: String(secondParentBg.task_id) })).status).toBe("cancelled");
      } else {
        await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));
        expect(heldPrompts[0]!.text).toBe("p2-after-gap");
        heldPrompts.shift()!.respond("end_turn");
        await vi.waitFor(async () =>
          expect((await mcp2.callTaskStatus({ task_id: String(secondParentBg.task_id) })).status).toBe("completed"),
        );
        await vi.waitFor(() => expect(client.orchestrator.getActiveBuilderCount()).toBe(0));
      }
      client.orchestrator.assertInvariants();
    },
  );

  it("waitForSettled waits through a reserved blocking grant continuation gap until release", async () => {
    const heldPrompts: Array<{ text: string; respond: (stopReason?: string) => void }> = [];
    let seq = 0;
    const { server, client } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          seq += 1;
          child.respond(msg.id!, defaultSessionNewPayload(`s-wait-settled-${seq}`));
        },
        onSessionPrompt: (msg, child) => {
          const text = ((msg.params?.prompt as Array<{ text?: string }>) ?? []).map((b) => b.text ?? "").join("");
          heldPrompts.push({
            text,
            respond: (stopReason = "end_turn") => child.respond(msg.id!, { stopReason }),
          });
        },
      },
      {
        orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, maxParallel: 1 },
      },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });

    await client.start();
    await client.createSession(absPath("/repo"));
    const mcp = await connectMcpClientFromNewSession(
      server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcp.close());

    const firstBg = await mcp.callDelegateTask({ task: "bg-1", mode: "background" });
    expect(firstBg.status).toBe("running");
    await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));

    const queuedBlocking = mcp.callDelegateTask({ task: "blocking-2" });
    await mcp.waitForDispatch();

    let settled = false;
    let waitPromise: Promise<void> | undefined;
    let observedActiveSlotsAtCall = -1;
    const firstTaskId = String(firstBg.task_id);
    const off = client.orchestrator.onBackgroundTaskEvent((ev) => {
      if (ev.type === "terminal" && ev.task.taskId === firstTaskId) {
        queueMicrotask(() => {
          queueMicrotask(() => {
            observedActiveSlotsAtCall = client.orchestrator.getActiveBuilderCount();
            waitPromise = client.orchestrator.waitForSettled().then(() => {
              settled = true;
            });
          });
        });
      }
    });
    cleanups.push(off);

    heldPrompts.shift()!.respond("end_turn");

    await vi.waitFor(() => expect(heldPrompts).toHaveLength(1));
    expect(heldPrompts[0]!.text).toBe("blocking-2");
    await Promise.resolve();
    expect(observedActiveSlotsAtCall).toBe(1);
    expect(client.orchestrator.getActiveBuilderCount()).toBe(1);
    expect(settled).toBe(false);

    heldPrompts.shift()!.respond("end_turn");
    await expect(queuedBlocking).resolves.toMatchObject({ status: "completed" });
    await waitPromise;
    expect(settled).toBe(true);
    expect(client.orchestrator.getActiveBuilderCount()).toBe(0);
    client.orchestrator.assertInvariants();
  });

  it("deterministic race model: mixed queued blocking then background targeting a warm builder lets background reuse first on cap increase", async () => {
    const { model, harness } = await createOrchestratorModelHarness();
    let drained = false;
    try {
      await runUpdateConfigCommand(model, harness, true, 1, false, false);

      await runDelegateCommand(model, harness, "background", 0, "none", false);
      const warmPrompt = harness.heldBuilderPrompts.find((p) => !p.responded)!;
      const warmBuilderId = warmPrompt.childId;
      await releaseHeldBuilderPrompt(model, harness, warmPrompt, "ok");
      assertModelMatchesReal(model, harness);

      await runDelegateCommand(model, harness, "background", 1, "none", false);
      assertModelMatchesReal(model, harness);

      await runDelegateCommand(model, harness, "blocking", 0, "own_warm", false);
      await runDelegateCommand(model, harness, "background", 0, "own_warm", false);
      assertModelMatchesReal(model, harness);

      await runUpdateConfigCommand(model, harness, true, 3, false, false);
      assertModelMatchesReal(model, harness);

      const p0BgTask = model.knownTasks.filter((t) => t.parentIdx === 0).at(-1)!;
      const realBgTask = harness.client.orchestrator.getBackgroundTasks().find((t) => t.taskId === p0BgTask.taskId);
      expect(realBgTask?.childSessionId).toBe(warmBuilderId);

      const blockingGrant = model.activeGrants.find((g) => g.kind === "blocking" && g.parentIdx === 0)!;
      expect(blockingGrant.reused).toBe(false);
      expect(blockingGrant.recycled).toBe(true);
      expect(blockingGrant.childSessionId).not.toBe(warmBuilderId);

      await drainAndVerifyShutdown(model, harness);
      drained = true;
    } finally {
      if (!drained) await harness.dispose();
    }
  });
});

describe("default mode for new sessions (ST-020)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });
  const withAutoMode = (sid: string) => {
    const payload = defaultSessionNewPayload(sid) as {
      modes: { availableModes: unknown[] };
      configOptions: Array<{ id: string; options: unknown[] }>;
    };
    payload.modes.availableModes.push({ id: "auto", name: "Auto" });
    payload.configOptions.find((o) => o.id === "mode")!.options.push({ value: "auto", name: "Auto" });
    return payload;
  };
  it.each<[string, boolean, string]>([
    ["agy offers auto: the new session is switched to auto", true, "auto"],
    ["agy has no auto mode: the session keeps agy's starting mode", false, "default"],
  ])("%s", async (_name, offersAuto, expectedMode) => {
    const { client, server, store } = createConnectedClient({
      onSessionNew: (msg, child) => {
        child.respond(msg.id!, offersAuto ? withAutoMode("s-new") : defaultSessionNewPayload("s-new"));
      },
    });
    cleanups.push(() => client.stop());
    await client.start();

    const config = createInMemoryConfigStore();
    expect(config.get().defaultMode).toBe("auto");
    const { sessionId, warnings } = await createSessionWithDefaults(
      client,
      store,
      absPath("/repo"),
      newSessionDefaultsFromConfig(config.get()),
    );

    expect(warnings).toEqual([]);
    expect(store.getSession(sessionId)?.modeId).toBe(expectedMode);
    const modeSets = server.requests.filter(
      (r) => r.method === "session/set_config_option" && r.params?.configId === "mode",
    );
    expect(modeSets.map((r) => r.params?.value)).toEqual(offersAuto ? ["auto"] : []);
    expect(server.invariantErrors).toEqual([]);
  });

  it("a mode picked in one session is not saved as the default for the next", async () => {
    let created = 0;
    const { client, server, store } = createConnectedClient({
      onSessionNew: (msg, child) => {
        child.respond(msg.id!, withAutoMode(`s-${++created}`));
      },
    });
    cleanups.push(() => client.stop());
    await client.start();
    const config = createInMemoryConfigStore();

    const first = await createSessionWithDefaults(
      client,
      store,
      absPath("/repo"),
      newSessionDefaultsFromConfig(config.get()),
    );
    await client.setConfigOption(first.sessionId, "mode", "plan");
    expect(store.getSession(first.sessionId)?.modeId).toBe("plan");
    const second = await createSessionWithDefaults(
      client,
      store,
      absPath("/repo"),
      newSessionDefaultsFromConfig(config.get()),
    );

    expect(config.get().defaultMode).toBe("auto");
    expect(store.getSession(second.sessionId)?.modeId).toBe("auto");
    expect(store.getSession(first.sessionId)?.modeId).toBe("plan");
    expect(server.invariantErrors).toEqual([]);
  });
});

describe("Windows branches on Linux", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it.each<[NodeJS.Platform, boolean, boolean, string[]]>([
    ["win32", false, true, []],
    ["win32", true, true, ["SIGTERM"]],
    ["linux", false, false, ["SIGTERM"]],
  ])(
    "teardown of a wrapped agy on %s (taskkill throws: %s) uses taskkill: %s",
    (platform, taskkillThrows, usesTaskkill, kills) => {
      const exec = vi.mocked(execFileSync);
      exec.mockClear();
      if (usesTaskkill) {
        exec.mockImplementationOnce(() => {
          if (taskkillThrows) throw new Error("no taskkill");
          return Buffer.alloc(0);
        });
      }
      const child = Object.assign(new FakeChildProcess(), { pid: 4321 });
      withPlatform(platform, () =>
        teardownChildAndConnection(child as unknown as ChildProcess, null, { wrapped: true }),
      );
      expect(exec.mock.calls).toEqual(
        usesTaskkill ? [["taskkill", ["/PID", "4321", "/T", "/F"], expect.any(Object)]] : [],
      );
      expect(child.killCalls).toEqual(kills);
    },
  );

  it.each(["win32", "linux"] as const)(
    "debug log on %s never reuses an existing file and creates a fresh one",
    (platform) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-win-log-"));
      tempDirs.push(dir);
      const existing = path.join(dir, "taken.jsonl");
      fs.writeFileSync(existing, "keep");
      const lstat = vi.spyOn(fs, "lstatSync");
      expect(() => withPlatform(platform, () => createDebugLogger({ enabled: true, filePath: existing }))).toThrow(
        /EEXIST/,
      );
      expect(lstat.mock.calls.some(([p]) => p === existing)).toBe(platform === "win32");
      expect(fs.readFileSync(existing, "utf8")).toBe("keep");
      const fresh = withPlatform(platform, () =>
        createDebugLogger({ enabled: true, filePath: path.join(dir, "fresh.jsonl") }),
      );
      expect(fresh.filePath).toBe(path.join(dir, "fresh.jsonl"));
      fresh.close();
    },
  );
});

describe("bounded session driver (in-process over createConnectedClient)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  const makeQuotaStub = () =>
    ({
      start: vi.fn(),
      dispose: vi.fn(),
      getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
      subscribe: () => () => {},
    }) as unknown as QuotaManager;

  function makeInProcessDeps(
    handlers: FakeAgyHandlers = {},
    extraDeps: NonNullable<SessionDriverOptions["bootstrapDeps"]> = {},
  ) {
    const servers: FakeAgyServer[] = [];
    const bootstrapDeps: NonNullable<SessionDriverOptions["bootstrapDeps"]> = {
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
      resolveLaunchFolders: async (dir) => ({ sessionFolder: absPath(dir), projectRoot: wsRoot(dir) }),
      quotaManager: makeQuotaStub(),
      createClient: (options) => {
        const { server, client } = createConnectedClient(handlers, {
          store: options.store,
          debugLogger: options.debugLogger,
          isolated: options.isolated,
          orchestratorConfig: options.orchestratorConfig,
          autoCompactOverride: options.autoCompactOverride,
          onInvariantViolation: options.onInvariantViolation,
          killGraceMs: 30,
        });
        servers.push(server);
        return client;
      },
      ...extraDeps,
    };
    return { servers, bootstrapDeps };
  }

  function assertNoInvariantsOrLiveChildren(servers: readonly FakeAgyServer[]) {
    for (const server of servers) {
      expect(server.invariantErrors).toEqual([]);
      for (const child of server.children) {
        expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      }
    }
  }

  it("subscribes before send, bounds multi-byte UTF-8 output, isolates state, and restores settings on restart/resume", async () => {
    const outerStateHome = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-driver-outer-"));
    tempDirs.push(outerStateHome);
    fs.mkdirSync(path.join(outerStateHome, "anti-friction"), { recursive: true });

    const foreign = makeInProcessDeps();
    const invalid = createSessionDriver({
      stateHome: outerStateHome,
      signals: false,
      bootstrapDeps: foreign.bootstrapDeps,
    });
    cleanups.push(() => invalid.stop());
    await expect(invalid.start()).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(foreign.servers).toHaveLength(0);

    let nextSessionNum = 0;
    let promptCount = 0;
    const { servers, bootstrapDeps } = makeInProcessDeps({
      onSessionNew: (msg, child) => {
        nextSessionNum += 1;
        child.respond(msg.id!, defaultSessionNewPayload(`s-persisted-${nextSessionNum}`));
      },
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (++promptCount === 2) {
          child.respond(msg.id!, { stopReason: "end_turn" });
          return;
        }
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "🚀🚀🚀🚀🚀" } },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 1200, size: 200000 },
        });
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "xy" } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const driver = createSessionDriver({
      env: { ...process.env, XDG_STATE_HOME: outerStateHome },
      settings: { modelId: "claude-opus-5-5", effort: "low", modeId: "plan" },
      bounds: { maxOutputBytes: 10 },
      signals: false,
      bootstrapDeps,
    });
    cleanups.push(() => driver.stop());

    const started = await driver.start();
    const iso = driver.isolation!;
    expect(iso.stateHome).not.toBe(outerStateHome);
    expect(fs.existsSync(path.join(outerStateHome, "anti-friction"))).toBe(true);
    expect(fs.existsSync(path.join(outerStateHome, "supergravity"))).toBe(false);

    const turn = await driver.send("hello verbatim");
    expect(servers[0]!.prompts).toEqual([
      { sessionId: started.sessionId, prompt: [{ type: "text", text: "hello verbatim" }] },
    ]);
    expect(turn.output).toBe("🚀🚀");
    expect(turn.outputTruncated).toBe(true);
    expect(Buffer.byteLength(turn.output, "utf8")).toBeLessThanOrEqual(10);
    const released = await driver.waitFor("turn_released");
    expect(released.sessionId).toBe(started.sessionId);

    expect((await driver.send("empty reply")).output).toBe("");

    const restarted = await driver.restart();
    expect(restarted.stateHome).toBe(iso.stateHome);
    const resumed = await driver.resume(started.sessionId);
    expect(resumed.sessionId).toBe(started.sessionId);
    const resumedSession = driver.getSession(started.sessionId);
    expect(resumedSession?.modelId).toBe("claude-opus-5-5");
    expect(resumedSession?.thoughtLevel).toBe("low");
    expect(resumedSession?.modeId).toBe("plan");

    await driver.stop();
    expect(fs.existsSync(iso.stateHome)).toBe(false);
    expect(fs.existsSync(iso.workspaceDir)).toBe(false);
    assertNoInvariantsOrLiveChildren(servers);
  });

  it.each<{
    name: string;
    cwd?: string;
    settings?: SessionDriverOptions["settings"];
    handlers?: FakeAgyHandlers;
    extraDeps?: NonNullable<SessionDriverOptions["bootstrapDeps"]>;
    startupTimeoutMs?: number;
    expectedCode: string;
  }>([
    {
      name: "invalid --cwd path",
      cwd: path.join(os.tmpdir(), "sgy-missing-folder-definitely-not-there"),
      expectedCode: "INVALID_CWD",
    },
    {
      name: "checkAgyAvailability failure",
      handlers: {
        onInitialize: (msg, child) => child.respond(msg.id!, { protocolVersion: 1 }),
      },
      extraDeps: { checkAgyAvailability: async () => ({ ok: false, error: "agy missing" }) },
      expectedCode: "STARTUP_FAILED",
    },
    {
      name: "initialize RPC failure",
      handlers: {
        onInitialize: (msg, child) => child.respondError(msg.id!, -32000, "Authentication required"),
      },
      expectedCode: "STARTUP_FAILED",
    },
    {
      name: "startup timeout on held session/new",
      handlers: { onSessionNew: () => {} },
      startupTimeoutMs: 40,
      expectedCode: "STARTUP_TIMEOUT",
    },
    {
      name: "startup timeout on held model verification",
      settings: { modelId: "claude-opus-5-5" },
      handlers: { onSetModel: () => {} },
      startupTimeoutMs: 100,
      expectedCode: "STARTUP_TIMEOUT",
    },
    {
      name: "unavailable model",
      settings: { modelId: "does-not-exist" },
      expectedCode: "SETTINGS_REJECTED",
    },
    {
      name: "unavailable effort for selected model",
      settings: { modelId: "claude-opus-5-5", effort: "xhigh" },
      expectedCode: "SETTINGS_REJECTED",
    },
    {
      name: "unavailable mode",
      settings: { modeId: "auto" },
      expectedCode: "SETTINGS_REJECTED",
    },
    {
      name: "RPC error on set_config_option",
      settings: { modeId: "plan" },
      handlers: {
        onSetConfigOption: (msg, child) => child.respondError(msg.id!, -32602, "mode rejected"),
      },
      expectedCode: "SETTINGS_REJECTED",
    },
    {
      name: "silent no-op keeping old mode value",
      settings: { modeId: "plan" },
      handlers: {
        onSetConfigOption: (msg, child) => {
          child.respond(msg.id!, {
            configOptions: [
              {
                id: "mode",
                category: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [
                  { value: "default", name: "Default" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          });
        },
      },
      expectedCode: "SETTINGS_REJECTED",
    },
  ])(
    "fails cleanly and tears down on $name",
    async ({ cwd, settings, handlers, extraDeps, startupTimeoutMs, expectedCode }) => {
      const { servers, bootstrapDeps } = makeInProcessDeps(handlers, extraDeps);
      const driver = createSessionDriver({
        ...(cwd ? { cwd } : {}),
        ...(settings ? { settings } : {}),
        signals: false,
        bounds: {
          ...(startupTimeoutMs !== undefined ? { startupTimeoutMs } : {}),
          shutdownTimeoutMs: 1_000,
        },
        bootstrapDeps,
      });

      const err = await driver.start().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SessionDriverError);
      expect((err as SessionDriverError).code).toBe(expectedCode);
      if (driver.isolation) {
        expect(fs.existsSync(driver.isolation.stateHome)).toBe(false);
        if (driver.isolation.ownsWorkspace) {
          expect(fs.existsSync(driver.isolation.workspaceDir)).toBe(false);
        }
      }
      assertNoInvariantsOrLiveChildren(servers);
    },
  );

  it("tracks parent turn release separately from background Builder work and allows a follow-up while Builder runs", async () => {
    const heldBuilders: Array<{ sid: string; finish: (stopReason?: string) => void }> = [];
    let parentId = "";
    let promptCount = 0;

    const { servers, bootstrapDeps } = makeInProcessDeps({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (sid !== parentId) {
          heldBuilders.push({
            sid,
            finish: (stopReason = "end_turn") => {
              child.notify("session/update", {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "builder done" } },
              });
              child.respond(msg.id!, { stopReason });
            },
          });
          return;
        }
        promptCount += 1;
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `parent reply ${promptCount}` },
          },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const driver = createSessionDriver({
      settings: {
        role: "planner",
        orchestrator: { enabled: true },
      },
      signals: false,
      bootstrapDeps,
    });
    cleanups.push(() => driver.stop());

    const started = await driver.start();
    parentId = started.sessionId;
    const newReq = servers[0]!.requests.find((r) => r.method === "session/new")!;
    const mcp = await connectMcpClientFromNewSession(newReq.params);
    cleanups.push(() => mcp.close());

    const delegated = await mcp.callDelegateTask({ task: "background build", mode: "background" });
    const taskId = String(delegated.task_id);
    await driver.waitFor("child_started", { taskId });
    await vi.waitFor(() => expect(heldBuilders).toHaveLength(1));

    const firstTurn = await driver.send("check status while builder runs");
    expect(firstTurn.parentReleased).toBe(true);
    expect(firstTurn.output).toBe("parent reply 1");
    expect(firstTurn.outstandingChildTaskIds).toContain(taskId);
    expect(driver.isParentTurnRunning(parentId)).toBe(false);
    expect(driver.hasOutstandingChildWork(parentId)).toBe(true);

    const followUp = await driver.send("follow-up while builder runs");
    expect(followUp.parentReleased).toBe(true);
    expect(followUp.output).toBe("parent reply 2");
    expect(followUp.outstandingChildTaskIds).toContain(taskId);

    const completedWait = driver.waitFor("child_completed", { taskId });
    const settledWait = driver.waitFor("children_settled", { sessionId: parentId });
    heldBuilders.shift()!.finish("end_turn");

    const completed = await completedWait;
    expect(completed.status).toBe("completed");
    await settledWait;
    expect(driver.hasOutstandingChildWork(parentId)).toBe(false);
    expect(driver.getOutstandingChildTasks(parentId)).toEqual([]);

    await driver.stop();
    assertNoInvariantsOrLiveChildren(servers);
  });

  it("handles mid-turn cancellation, wait timeout, shutdown timeout fallback, signal, and broken stdout teardown", async () => {
    const held1 = new Map<string, () => void>();
    const ctx1 = makeInProcessDeps({
      onSessionPrompt: (msg, child) => {
        held1.set(String(msg.params?.sessionId ?? ""), () => child.respond(msg.id!, { stopReason: "cancelled" }));
      },
      onSessionCancel: (msg) => {
        const sid = String(msg.params?.sessionId ?? "");
        held1.get(sid)?.();
        held1.delete(sid);
      },
    });
    const d1 = createSessionDriver({ signals: false, bootstrapDeps: ctx1.bootstrapDeps });
    cleanups.push(() => d1.stop());
    await d1.start();
    const pending1 = d1.send("cancel me");
    await d1.waitFor("turn_started");
    await d1.cancel();
    expect((await pending1).status).toBe("interrupted");
    await d1.stop();
    assertNoInvariantsOrLiveChildren(ctx1.servers);

    const ctx2 = makeInProcessDeps({ onSessionPrompt: () => {} });
    const d2 = createSessionDriver({
      signals: false,
      bounds: { waitTimeoutMs: 40, shutdownTimeoutMs: 500 },
      bootstrapDeps: ctx2.bootstrapDeps,
    });
    await d2.start();
    const iso2 = d2.isolation!;
    const timeoutErr = await d2.send("never finishes").catch((e: unknown) => e);
    expect(timeoutErr).toBeInstanceOf(SessionDriverError);
    expect((timeoutErr as SessionDriverError).code).toBe("WAIT_TIMEOUT");
    expect(d2.stopReason).toBe("timeout");
    expect(fs.existsSync(iso2.stateHome)).toBe(false);
    assertNoInvariantsOrLiveChildren(ctx2.servers);

    const modeCtx = makeInProcessDeps({ onSetConfigOption: () => {} });
    const modeDriver = createSessionDriver({ signals: false, bootstrapDeps: modeCtx.bootstrapDeps });
    cleanups.push(() => modeDriver.stop());
    await modeDriver.start();
    await expect(modeDriver.send("held mode", { modeId: "plan", timeoutMs: 50 })).rejects.toMatchObject({
      code: "WAIT_TIMEOUT",
    });
    expect(modeDriver.stopReason).toBe("timeout");
    expect(modeCtx.servers[0]!.prompts).toEqual([]);
    assertNoInvariantsOrLiveChildren(modeCtx.servers);

    let stopSyncCalled = false;
    const ctx3 = makeInProcessDeps(
      {},
      {
        createClient: (options) => {
          const { server, client } = createConnectedClient(
            {},
            {
              store: options.store,
              debugLogger: options.debugLogger,
              killGraceMs: 30,
            },
          );
          ctx3.servers.push(server);
          client.stop = () => new Promise<void>(() => {});
          const origStopSync = client.stopSync.bind(client);
          client.stopSync = () => {
            stopSyncCalled = true;
            origStopSync();
          };
          return client;
        },
      },
    );
    const d3 = createSessionDriver({
      signals: false,
      bounds: { shutdownTimeoutMs: 40 },
      bootstrapDeps: ctx3.bootstrapDeps,
    });
    await d3.start();
    await d3.stop();
    expect(stopSyncCalled).toBe(true);
    assertNoInvariantsOrLiveChildren(ctx3.servers);

    const procTarget = new EventEmitter();
    const ctx4 = makeInProcessDeps();
    const d4 = createSessionDriver({
      processTarget: procTarget,
      signals: ["SIGTERM"],
      bootstrapDeps: ctx4.bootstrapDeps,
    });
    await d4.start();
    const iso4 = d4.isolation!;
    const sigStopped = d4.waitFor("stopped");
    procTarget.emit("SIGTERM");
    expect((await sigStopped).reason).toBe("signal");
    expect(fs.existsSync(iso4.stateHome)).toBe(false);
    assertNoInvariantsOrLiveChildren(ctx4.servers);

    const stdoutTarget = new PassThrough();
    const ctx5 = makeInProcessDeps();
    const d5 = createSessionDriver({
      signals: false,
      outputStream: stdoutTarget,
      bootstrapDeps: ctx5.bootstrapDeps,
    });
    await d5.start();
    const iso5 = d5.isolation!;
    const brokenWait = d5.waitFor("stopped");
    stdoutTarget.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    expect((await brokenWait).reason).toBe("broken_stdout");
    expect(fs.existsSync(iso5.stateHome)).toBe(false);
    const closed = new PassThrough();
    closed.destroy();
    const d6 = createSessionDriver({ signals: false, outputStream: closed, bootstrapDeps: ctx5.bootstrapDeps });
    await expect(d6.start()).rejects.toMatchObject({ code: "STOPPED" });
    expect(d6.stopReason).toBe("broken_stdout");
    expect(ctx5.servers).toHaveLength(1);
    assertNoInvariantsOrLiveChildren(ctx5.servers);
  });

  it("exercises background start, parent follow-up, status, cancel, and shutdown through the runner and real shim with correlated debug-off observations", async () => {
    const heldBuilders = new Map<string, { finish: (stopReason?: string, text?: string) => void }>();
    const cancelledOnWire: string[] = [];
    let parentId = "";
    let childSeq = 0;

    const { servers, bootstrapDeps } = makeInProcessDeps({
      onSessionNew: (msg, child) => {
        const nextId = parentId ? `s-runner-child-${++childSeq}` : "s-runner-parent";
        if (!parentId) parentId = nextId;
        child.respond(msg.id!, defaultSessionNewPayload(nextId));
      },
      onSessionPrompt: (msg, child) => {
        const target = String(msg.params?.sessionId ?? "");
        if (target !== parentId) {
          heldBuilders.set(target, {
            finish: (stopReason = "end_turn", text = `done:${target}`) => {
              if (stopReason === "end_turn") {
                child.notify("session/update", {
                  sessionId: target,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
                });
              }
              child.respond(msg.id!, { stopReason });
            },
          });
          return;
        }
        const promptText = String((msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "");
        child.notify("session/update", {
          sessionId: target,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `parent:${promptText}` } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
      onSessionCancel: (msg) => {
        const target = String(msg.params?.sessionId ?? "");
        cancelledOnWire.push(target);
        const held = heldBuilders.get(target);
        if (held) {
          heldBuilders.delete(target);
          held.finish("cancelled");
        }
      },
    });

    const driver = createSessionDriver({
      debug: false,
      settings: { role: "planner", orchestrator: { enabled: true } },
      signals: false,
      bootstrapDeps,
    });
    cleanups.push(() => driver.stop());

    const started = await driver.start();
    const engine = driver.engine!;
    const orchestrator = engine.client.orchestrator!;
    expect(engine.debugLogger.filePath).toBeNull();
    const debugFilesBefore = fs.existsSync(started.stateDir)
      ? fs.readdirSync(started.stateDir).filter((name) => name.startsWith("debug-"))
      : [];
    expect(debugFilesBefore).toEqual([]);

    const newReq = servers[0]!.requests.find((r) => r.method === "session/new")!;
    const mcpServers = newReq.params.mcpServers as Array<{
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }>;
    expect(mcpServers).toHaveLength(1);
    const entry = mcpServers[0]!;
    const shimEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const item of entry.env) shimEnv[item.name] = item.value;
    const shim = nodeSpawn(entry.command, entry.args, { env: shimEnv, stdio: ["pipe", "pipe", "pipe"] });
    const shimExited = new Promise<number | null>((resolve) => shim.once("exit", (code) => resolve(code)));
    cleanups.push(() => {
      if (shim.exitCode === null && !shim.killed) shim.kill("SIGKILL");
    });

    let shimSeq = 1;
    let shimBuf = "";
    const shimPending = new Map<
      number,
      { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();
    shim.stdout!.setEncoding("utf8");
    shim.stdout!.on("data", (chunk: string) => {
      shimBuf += chunk;
      for (let idx = shimBuf.indexOf("\n"); idx !== -1; idx = shimBuf.indexOf("\n")) {
        const line = shimBuf.slice(0, idx).trim();
        shimBuf = shimBuf.slice(idx + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === "number") {
          const waiter = shimPending.get(parsed.id);
          if (waiter) {
            shimPending.delete(parsed.id);
            waiter.resolve(parsed);
          }
        }
      }
    });
    const shimRequest = (method: string, params?: unknown) => {
      const id = shimSeq++;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        shimPending.set(id, { resolve, reject });
        shim.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
      });
    };
    const shimCallTool = async (name: string, args: Record<string, unknown>) => {
      const response = await shimRequest("tools/call", { name, arguments: args });
      expect(response.error).toBeUndefined();
      const content = (response.result as { content: Array<{ text: string }> }).content;
      return JSON.parse(content[0]!.text) as Record<string, unknown>;
    };

    const initReply = await shimRequest("initialize", {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "runner-shim-check", version: "1" },
      capabilities: {},
    });
    expect(initReply.error).toBeUndefined();
    shim.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const listReply = await shimRequest("tools/list");
    const listedToolNames = ((listReply.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
    expect(listedToolNames).toEqual(["delegate_task", "task_status", "task_cancel"]);

    const bg1 = await shimCallTool("delegate_task", { task: "background build 1", mode: "background" });
    expect(bg1.status).toBe("running");
    const taskId1 = String(bg1.task_id);
    const attached1 = await driver.waitFor("child_attached", { taskId: taskId1 });
    expect(attached1.sessionId).toBe(parentId);
    const childId1 = attached1.childSessionId;
    await vi.waitFor(() => expect(heldBuilders.has(childId1)).toBe(true));

    const status1Running = await shimCallTool("task_status", { task_id: taskId1 });
    expect(status1Running).toMatchObject({ status: "running", task_id: taskId1, session_id: childId1 });

    const followUp = await driver.send("follow-up while task 1 runs");
    expect(followUp.parentReleased).toBe(true);
    expect(followUp.output).toBe("parent:follow-up while task 1 runs");
    expect(followUp.outstandingChildTaskIds).toEqual([taskId1]);
    expect(heldBuilders.has(childId1)).toBe(true);

    const completed1Wait = driver.waitFor("child_completed", { taskId: taskId1 });
    const settled1Wait = driver.waitFor("children_settled", { sessionId: parentId });
    heldBuilders.get(childId1)!.finish("end_turn", "build 1 ok");
    heldBuilders.delete(childId1);
    const completed1 = await completed1Wait;
    expect(completed1).toMatchObject({
      sessionId: parentId,
      taskId: taskId1,
      childSessionId: childId1,
      status: "completed",
    });
    await settled1Wait;

    const status1Done = await shimCallTool("task_status", { task_id: taskId1 });
    expect(status1Done).toMatchObject({
      status: "completed",
      task_id: taskId1,
      session_id: childId1,
      summary: "build 1 ok",
    });

    const bg2 = await shimCallTool("delegate_task", { task: "background cancel 2", mode: "background" });
    const taskId2 = String(bg2.task_id);
    const attached2 = await driver.waitFor("child_attached", { taskId: taskId2 });
    const childId2 = attached2.childSessionId;
    await vi.waitFor(() => expect(heldBuilders.has(childId2)).toBe(true));

    const completed2Wait = driver.waitFor("child_completed", { taskId: taskId2 });
    const cancel2 = await shimCallTool("task_cancel", { task_id: taskId2 });
    expect(cancel2).toMatchObject({ status: "cancelled", task_id: taskId2, session_id: childId2, cancelled: true });
    const completed2 = await completed2Wait;
    expect(completed2).toMatchObject({
      sessionId: parentId,
      taskId: taskId2,
      childSessionId: childId2,
      status: "cancelled",
    });
    expect(cancelledOnWire).toContain(childId2);
    expect(await shimCallTool("task_status", { task_id: taskId2 })).toMatchObject({
      status: "cancelled",
      task_id: taskId2,
      session_id: childId2,
    });

    const bg3 = await shimCallTool("delegate_task", { task: "background shutdown 3", mode: "background" });
    const taskId3 = String(bg3.task_id);
    const attached3 = await driver.waitFor("child_attached", { taskId: taskId3 });
    const childId3 = attached3.childSessionId;
    await vi.waitFor(() => expect(heldBuilders.has(childId3)).toBe(true));

    const debugFilesDuring = fs.existsSync(started.stateDir)
      ? fs.readdirSync(started.stateDir).filter((name) => name.startsWith("debug-"))
      : [];
    expect(debugFilesDuring).toEqual([]);

    await driver.stop();
    await shimExited;

    expect(orchestrator.getActiveBuilderCount()).toBe(0);
    expect(orchestrator.getBackgroundTasks()).toEqual([]);
    expect(() => orchestrator.assertInvariants()).not.toThrow();
    expect(cancelledOnWire).toContain(childId3);

    const obs = driver.getOrchestratorObservations();
    expect(obs.slots).toHaveLength(1);
    expect(obs.slots[0]).toMatchObject({
      parentSessionId: parentId,
      connected: true,
      initialized: true,
      listedTools: true,
      disconnected: true,
    });

    const obsTask1 = obs.tasks.find((t) => t.taskId === taskId1);
    expect(obsTask1).toMatchObject({
      taskId: taskId1,
      parentSessionId: parentId,
      childSessionId: childId1,
      status: "completed",
      transitions: ["running", "child_attached", "terminal"],
    });
    expect(obsTask1!.bridgeCalls.map((c) => `${c.tool}:${c.status}`)).toEqual([
      "delegate_task:running",
      "task_status:running",
      "task_status:completed",
    ]);

    const obsTask2 = obs.tasks.find((t) => t.taskId === taskId2);
    expect(obsTask2).toMatchObject({
      taskId: taskId2,
      parentSessionId: parentId,
      childSessionId: childId2,
      status: "cancelled",
      transitions: ["running", "child_attached", "terminal"],
    });
    expect(obsTask2!.bridgeCalls.map((c) => `${c.tool}:${c.status}`)).toEqual([
      "delegate_task:running",
      "task_cancel:cancelled",
      "task_status:cancelled",
    ]);

    const obsTask3 = obs.tasks.find((t) => t.taskId === taskId3);
    expect(obsTask3).toMatchObject({
      taskId: taskId3,
      parentSessionId: parentId,
      childSessionId: childId3,
      transitions: ["running", "child_attached"],
    });
    expect(obsTask3!.bridgeCalls.map((c) => `${c.tool}:${c.status}`)).toEqual(["delegate_task:running"]);

    expect(obs.children.map((c) => c.childSessionId)).toEqual(expect.arrayContaining([childId1, childId2, childId3]));
    for (const childObs of obs.children) {
      expect(childObs.parentSessionId).toBe(parentId);
      expect(childObs.taskIds.length).toBe(1);
    }

    const driverEvents = driver.getEvents();
    expect(driverEvents.filter((e) => e.type === "invariant_violation" || e.type === "invariant_failure")).toEqual([]);
    const bridgeToolEvents = driverEvents.filter(
      (e): e is Extract<(typeof driverEvents)[number], { type: "bridge" }> =>
        e.type === "bridge" && e.bridgeEvent.event === "tools/call",
    );
    expect(bridgeToolEvents.every((e) => e.sessionId === parentId)).toBe(true);
    expect(
      bridgeToolEvents.some(
        (e) =>
          e.taskId === taskId1 &&
          e.childSessionId === childId1 &&
          e.bridgeEvent.event === "tools/call" &&
          e.bridgeEvent.tool === "task_status",
      ),
    ).toBe(true);
    expect(
      bridgeToolEvents.some(
        (e) =>
          e.taskId === taskId2 &&
          e.childSessionId === childId2 &&
          e.bridgeEvent.event === "tools/call" &&
          e.bridgeEvent.tool === "task_cancel",
      ),
    ).toBe(true);

    const builderNewsOnWire = servers[0]!.requests.filter(
      (r) => r.method === "session/new" && Array.isArray(r.params.mcpServers) && r.params.mcpServers.length === 0,
    );
    expect(builderNewsOnWire).toHaveLength(3);
    assertNoInvariantsOrLiveChildren(servers);
  });
});

describe("headless runner and NDJSON events (in-process over createConnectedClient)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  const makeQuotaStub = () =>
    ({
      start: vi.fn(),
      dispose: vi.fn(),
      getState: () => ({ enabled: false, loading: false, snapshot: null, error: null }),
      subscribe: () => () => {},
    }) as unknown as QuotaManager;

  function makeHeadlessHarness(
    handlers: FakeAgyHandlers = {},
    extraDeps: NonNullable<SessionDriverOptions["bootstrapDeps"]> = {},
  ) {
    const servers: FakeAgyServer[] = [];
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });
    stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });
    const bootstrapDeps: NonNullable<SessionDriverOptions["bootstrapDeps"]> = {
      checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }),
      resolveLaunchFolders: async (dir) => ({ sessionFolder: absPath(dir), projectRoot: wsRoot(dir) }),
      quotaManager: makeQuotaStub(),
      createClient: (options) => {
        const { server, client } = createConnectedClient(handlers, {
          store: options.store,
          debugLogger: options.debugLogger,
          isolated: options.isolated,
          orchestratorConfig: options.orchestratorConfig,
          autoCompactOverride: options.autoCompactOverride,
          onInvariantViolation: options.onInvariantViolation,
          killGraceMs: 30,
        });
        servers.push(server);
        return client;
      },
      ...extraDeps,
    };
    const readStdout = () => Buffer.concat(stdoutChunks).toString("utf8");
    const readStderr = () => Buffer.concat(stderrChunks).toString("utf8");
    return { servers, bootstrapDeps, stdout, stderr, readStdout, readStderr };
  }

  function assertStrictNdjson(raw: string): { events: HeadlessEvent[]; result: HeadlessResultEvent } {
    const events = parseNdjsonEvents(raw);
    expect(events.length).toBeGreaterThan(0);
    let prevSeq = 0;
    let prevTs = 0;
    for (const ev of events) {
      expect(ev.v).toBe(1);
      expect(ev.seq).toBe(prevSeq + 1);
      expect(ev.ts).toBeGreaterThanOrEqual(prevTs);
      prevSeq = ev.seq;
      prevTs = ev.ts;
    }
    const results = events.filter((e): e is HeadlessResultEvent => e.type === "result");
    expect(results).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("result");
    return { events, result: results[0]! };
  }

  it("stops a held prompt on an asynchronous store violation and emits only a sanitized diagnostic", async () => {
    let store: SessionStore;
    const harness = makeHeadlessHarness({
      onSessionPrompt: () => {
        setImmediate(() =>
          store.setPendingPermission(store.getActiveSessionId()!, {
            sessionId: sid("private-other-id"),
            toolCallId: "private-tool",
            title: "private-title",
            options: [],
          }),
        );
      },
    });
    const create = harness.bootstrapDeps.createClient!;
    harness.bootstrapDeps.createClient = (options) => {
      store = options.store;
      return create(options);
    };
    const code = await runHeadless(["-p", "ping", "--json", "--timeout", "2000"], {
      bootstrapDeps: harness.bootstrapDeps,
      stdout: harness.stdout,
      stderr: harness.stderr,
      signals: false,
    });
    expect(harness.servers[0]!.invariantErrors).toEqual([]);
    expect(code).toBe(1);
    const { events, result } = assertStrictNdjson(harness.readStdout());
    const started = events.find((event) => event.type === "startup")!;
    expect(fs.existsSync(started.stateHome)).toBe(false);
    expect(fs.existsSync(started.launchFolder)).toBe(false);
    expect(events.filter((event) => event.type === "invariant_violation")).toHaveLength(1);
    expect(events.some((event) => event.type === "stopped")).toBe(true);
    expect(result).toMatchObject({ ok: false, exitCode: 1, outcome: "invariant_failure" });
    expect(harness.readStdout() + harness.readStderr()).not.toContain("private-");
    expect(harness.servers[0]!.children[0]!.killed).toBe(true);
  });

  it("emits ordered v1 NDJSON covering startup, settings RPCs, Planner bridge, tool/usage/output, child lifecycle, redaction, and final result", async () => {
    let parentId = "";
    let bridgeToken = "";
    const mcpCleanups: Array<() => Promise<void> | void> = [];
    cleanups.push(async () => {
      while (mcpCleanups.length > 0) await mcpCleanups.pop()!();
    });

    const harness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const mcpServers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
        const tokenEntry = mcpServers[0]?.env?.find((e) => e.name === "SUPERGRAVITY_MCP_TOKEN");
        if (tokenEntry) {
          bridgeToken = tokenEntry.value;
        }
        const sid = parentId ? `s-builder-${harness.servers[0]!.requests.length}` : "s-planner-1";
        if (!parentId) parentId = sid;
        child.respond(msg.id!, defaultSessionNewPayload(sid));
      },
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (sid !== parentId) {
          child.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "builder result" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
          return;
        }
        const newReq = harness.servers[0]!.requests.find((r) => r.method === "session/new")!;
        void connectMcpClientFromNewSession(newReq.params).then(async (mcp) => {
          mcpCleanups.push(() => mcp.close());
          const bg = await mcp.callDelegateTask({ task: "child check", mode: "background" });
          const bgTaskId = String(bg.task_id);
          await vi.waitFor(async () => {
            const st = await mcp.callTaskStatus({ task_id: bgTaskId });
            expect(st.status).toBe("completed");
          });
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              name: "fetch",
              title: "API Call",
              kind: "fetch",
              status: "in_progress",
              rawInput: {
                url: "https://api.example.test/v1",
                apiKey: "sk-live-secret-key-9876543210",
                authorization: `Bearer ${bridgeToken}`,
                image: { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
              },
            },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "usage_update", used: 3200, size: 128_000 },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: `pong ok ${bridgeToken.slice(0, 16)}` },
            },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "usage_update", used: 3200, size: 128_000 },
          });
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: bridgeToken.slice(16) },
            },
          });
          child.respond(msg.id!, {
            stopReason: "end_turn",
            usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
          });
        });
      },
    });

    const exitCode = await runHeadless(
      [
        "-p",
        "ping verbatim",
        "--json",
        "--model",
        "claude-opus-5-5",
        "--effort",
        "low",
        "--mode",
        "plan",
        "--orchestrator",
      ],
      {
        bootstrapDeps: harness.bootstrapDeps,
        stdout: harness.stdout,
        stderr: harness.stderr,
        signals: false,
      },
    );

    expect(exitCode).toBe(0);
    const server = harness.servers[0]!;
    expect(server.invariantErrors).toEqual([]);
    expect(server.prompts[0]).toEqual({
      sessionId: "s-planner-1",
      prompt: [{ type: "text", text: "ping verbatim" }],
    });
    expect(
      server.requests.some((r) => r.method === "session/set_model" && r.params.modelId === "claude-opus-5-5"),
    ).toBe(true);
    expect(
      server.requests.some(
        (r) =>
          r.method === "session/set_config_option" && r.params.configId === "thought_level" && r.params.value === "low",
      ),
    ).toBe(true);
    expect(
      server.requests.some(
        (r) => r.method === "session/set_config_option" && r.params.configId === "mode" && r.params.value === "plan",
      ),
    ).toBe(true);

    const rawStdout = harness.readStdout();
    const rawStderr = harness.readStderr();
    expect(bridgeToken.length).toBeGreaterThanOrEqual(16);
    for (const leaked of [
      bridgeToken.slice(0, 16),
      bridgeToken.slice(16),
      "sk-live-secret-key-9876543210",
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    ]) {
      expect(rawStdout).not.toContain(leaked);
      expect(rawStderr).not.toContain(leaked);
    }

    const { events, result } = assertStrictNdjson(rawStdout);
    const types = events.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "startup",
        "settings",
        "turn_started",
        "bridge",
        "child_started",
        "child_completed",
        "children_settled",
        "tool_call",
        "output",
        "usage",
        "turn_released",
        "stopped",
        "result",
      ]),
    );
    expect(types.indexOf("startup")).toBeLessThan(types.indexOf("settings"));
    expect(types.indexOf("settings")).toBeLessThan(types.indexOf("turn_started"));
    expect(types.indexOf("turn_started")).toBeLessThan(types.indexOf("turn_released"));
    expect(types.indexOf("turn_released")).toBeLessThan(types.indexOf("stopped"));
    expect(types.indexOf("stopped")).toBeLessThan(types.indexOf("result"));

    expect(result).toMatchObject({
      v: 1,
      type: "result",
      ok: true,
      exitCode: 0,
      outcome: "success",
      sessionId: "s-planner-1",
      turnId: 1,
      settings: { modelId: "claude-opus-5-5", effort: "low", modeId: "plan", role: "planner" },
    });
    expect(result.usage?.turnUsage?.totalTokens).toBe(125);
    expect(result.usage?.contextUsage).toEqual({ used: 3200, size: 128_000 });
  });

  it("emits permission and question events and reports blocked input (exit 3) on waiting_input", async () => {
    const harness = makeHeadlessHarness({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        child.notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-q-1",
            name: "ask_question",
            title: "Ask question",
            status: "pending",
            rawInput: {
              questions: [{ question: "Proceed with migration?", options: ["Yes", "No"] }],
            },
          },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const exitCode = await runHeadless(["-p", "migrate", "--json"], {
      bootstrapDeps: harness.bootstrapDeps,
      stdout: harness.stdout,
      stderr: harness.stderr,
      signals: false,
    });
    expect(exitCode).toBe(3);
    expect(harness.servers[0]!.invariantErrors).toEqual([]);
    const { events, result } = assertStrictNdjson(harness.readStdout());
    expect(events.some((e) => e.type === "question" && e.toolCallId === "tc-q-1")).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      exitCode: 3,
      outcome: "blocked_input",
      blockedBy: "question",
    });

    const permHarness = makeHeadlessHarness({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        child.requestClient("perm-1", "session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "tc-perm-1", title: "Run command", name: "bash" },
          options: [{ optionId: "opt-once-1", name: "Allow once", kind: "allow_once" }],
        });
        setImmediate(() => {
          child.respond(msg.id!, { stopReason: "end_turn" });
        });
      },
    });
    const permExit = await runHeadless(["-p", "need perm", "--json"], {
      bootstrapDeps: permHarness.bootstrapDeps,
      stdout: permHarness.stdout,
      stderr: permHarness.stderr,
      signals: false,
    });
    expect(permExit).toBe(3);
    expect(permHarness.servers[0]!.invariantErrors).toEqual([]);
    const permParsed = assertStrictNdjson(permHarness.readStdout());
    expect(permParsed.events.some((e) => e.type === "permission" && e.toolCallId === "tc-perm-1")).toBe(true);
    expect(permParsed.result).toMatchObject({
      ok: false,
      exitCode: 3,
      outcome: "blocked_input",
      blockedBy: "permission",
    });
  });

  it.each<{
    name: string;
    prompt: string;
    availableCommands?: Array<{ name: string; description: string }>;
    expectedExit: number;
    expectReachedAgy: boolean;
  }>([
    {
      name: "normal prompt with terminal escapes sent byte-for-byte",
      prompt: "fix \u001b[31mthis\u001b[0m\nnow",
      expectedExit: 0,
      expectReachedAgy: true,
    },
    {
      name: "path exception (/etc/hosts explain) sent as normal prompt",
      prompt: "/etc/hosts explain",
      expectedExit: 0,
      expectReachedAgy: true,
    },
    {
      name: "advertised slash command forwarded verbatim",
      prompt: "/compact keep tests",
      availableCommands: [{ name: "compact", description: "Compact context" }],
      expectedExit: 0,
      expectReachedAgy: true,
    },
    {
      name: "unadvertised slash command blocked from ACP",
      prompt: "/not-advertised foo",
      availableCommands: [{ name: "compact", description: "Compact context" }],
      expectedExit: 1,
      expectReachedAgy: false,
    },
    {
      name: "bare slash blocked from ACP",
      prompt: "/",
      expectedExit: 1,
      expectReachedAgy: false,
    },
    {
      name: "local ! command kept out of ACP",
      prompt: "!echo should-never-reach-acp",
      expectedExit: 1,
      expectReachedAgy: false,
    },
  ])("protocol invariant: $name", async ({ prompt, availableCommands, expectedExit, expectReachedAgy }) => {
    const harness = makeHeadlessHarness({
      ...(availableCommands ? { availableCommands } : {}),
    });
    const exitCode = await runHeadless(["-p", prompt, "--json"], {
      bootstrapDeps: harness.bootstrapDeps,
      stdout: harness.stdout,
      stderr: harness.stderr,
      signals: false,
    });
    expect(exitCode).toBe(expectedExit);
    const server = harness.servers[0]!;
    expect(server.invariantErrors).toEqual([]);
    if (expectReachedAgy) {
      expect(server.prompts).toEqual([{ sessionId: "s-1", prompt: [{ type: "text", text: prompt }] }]);
    } else {
      expect(server.prompts).toEqual([]);
      const { events, result } = assertStrictNdjson(harness.readStdout());
      expect(events.some((e) => e.type === "invariant_failure")).toBe(true);
      expect(result.outcome).toBe("invariant_failure");
    }
  });

  it.each<{
    name: string;
    argv: string[];
    handlers?: FakeAgyHandlers;
    expectedOutcome: "invalid_invocation" | "preflight_failed";
    expectSettingsRejected?: boolean;
  }>([
    {
      name: "missing prompt",
      argv: ["--json"],
      expectedOutcome: "invalid_invocation",
    },
    {
      name: "empty prompt",
      argv: ["-p", "", "--json"],
      expectedOutcome: "invalid_invocation",
    },
    {
      name: "unknown flag",
      argv: ["-p", "ping", "--json", "--bogus"],
      expectedOutcome: "invalid_invocation",
    },
    {
      name: "invalid --cwd",
      argv: ["-p", "ping", "--json", "--cwd", path.join(os.tmpdir(), "sgy-headless-missing-dir")],
      expectedOutcome: "preflight_failed",
    },
    {
      name: "unadvertised effort suffix on the current model",
      argv: ["-p", "ping", "--json", "--model", "gemini-4-neon-low"],
      expectedOutcome: "preflight_failed",
      expectSettingsRejected: true,
    },
    {
      name: "unadvertised --model",
      argv: ["-p", "ping", "--json", "--model", "does-not-exist"],
      expectedOutcome: "preflight_failed",
      expectSettingsRejected: true,
    },
    {
      name: "missing mode metadata and rejected default",
      argv: ["-p", "ping", "--json"],
      handlers: {
        onSessionNew: (msg, child) => child.respond(msg.id!, { sessionId: "s-unknown" }),
        onSetConfigOption: (msg, child) => child.respondError(msg.id!, -32602, "unknown option"),
      },
      expectedOutcome: "preflight_failed",
      expectSettingsRejected: true,
    },
    {
      name: "unknown unattended mode",
      argv: ["-p", "ping", "--json"],
      handlers: {
        onSessionNew: (msg, child) =>
          child.respond(msg.id!, {
            sessionId: "s-new-mode",
            modes: { currentModeId: "always", availableModes: [{ id: "always", name: "Always" }] },
          }),
      },
      expectedOutcome: "preflight_failed",
      expectSettingsRejected: true,
    },
    {
      name: "unadvertised --mode",
      argv: ["-p", "ping", "--json", "--mode", "auto"],
      expectedOutcome: "preflight_failed",
      expectSettingsRejected: true,
    },
    {
      name: "unapplied silent no-op --mode",
      argv: ["-p", "ping", "--json", "--mode", "plan"],
      handlers: {
        onSetConfigOption: (msg, child) => {
          child.respond(msg.id!, {
            configOptions: [
              {
                id: "mode",
                category: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [
                  { value: "default", name: "Default" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          });
        },
      },
      expectedOutcome: "preflight_failed",
      expectSettingsRejected: true,
    },
  ])(
    "rejects $name with exit 2 and no prompt sent",
    async ({ argv, handlers, expectedOutcome, expectSettingsRejected }) => {
      const harness = makeHeadlessHarness(handlers);
      const exitCode = await runHeadless(argv, {
        bootstrapDeps: harness.bootstrapDeps,
        stdout: harness.stdout,
        stderr: harness.stderr,
        signals: false,
      });
      expect(exitCode).toBe(2);
      for (const server of harness.servers) {
        expect(server.invariantErrors).toEqual([]);
        expect(server.prompts).toEqual([]);
      }
      const { events, result } = assertStrictNdjson(harness.readStdout());
      expect(result).toMatchObject({ ok: false, exitCode: 2, outcome: expectedOutcome });
      if (expectSettingsRejected) {
        expect(events.some((e) => e.type === "settings" && e.status === "rejected")).toBe(true);
      }
      expect(harness.readStderr().length).toBeGreaterThan(0);
    },
  );

  it("redacts secrets, images, and sensitive args and bounds stderr UTF-8 safely", () => {
    const redactor = createHeadlessRedactor();
    const secret = "a".repeat(64);
    redactor.addSecret(secret);

    const scrubbed = redactor.redactValue({
      token: "tok-123",
      argv: ["fetch", "--password", "private-argument"],
      access_token: "opaque-credential",
      serialized: JSON.stringify({ password: "nested-password" }),
      apiKey: "sk-proj-secret1234567890",
      nested: {
        env: [{ name: "SUPERGRAVITY_MCP_TOKEN", value: "plain-token-value" }],
        image: { type: "image", mimeType: "image/png", data: "QUJDREVGR0hJSktMTU5PUA==" },
      },
      note: `Bearer my-secret-jwt-token and data:image/png;base64,QUJDRA== and \u001b[31m${secret}\u001b[0m`,
      safe: "keep me",
    });
    const serialized = JSON.stringify(scrubbed);
    for (const forbidden of [
      secret,
      "tok-123",
      "private-argument",
      "opaque-credential",
      "nested-password",
      "sk-proj-secret1234567890",
      "plain-token-value",
      "QUJDREVGR0hJSktMTU5PUA==",
      "my-secret-jwt-token",
      "QUJDRA==",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(scrubbed.safe).toBe("keep me");
    expect(redactor.redactText(`truncated ${secret.slice(0, 32)}`)).not.toContain(secret.slice(0, 32));

    const chunks: Buffer[] = [];
    const target = new PassThrough();
    target.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")));
    const writer = createBoundedStderrWriter(target, redactor, 48);
    writer.write(`warn ${secret}\n`);
    writer.write("🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀\n");
    const out = Buffer.concat(chunks).toString("utf8");
    expect(out).not.toContain(secret);
    expect(out).not.toContain("\uFFFD");
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(48);
  });

  it("preserves event ordering and clean NDJSON parsing with stderr warnings and split multi-byte UTF-8 output", async () => {
    const harness = makeHeadlessHarness({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        const frame = Buffer.from(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "héllo 🚀 世界 — Café" },
              },
            },
          })}\n`,
          "utf8",
        );
        const emojiByte = frame.indexOf(0xf0);
        expect(emojiByte).toBeGreaterThan(0);
        child.stderr.write("agy child stderr warning\n");
        child.stdout.write(frame.subarray(0, emojiByte + 2));
        child.stdout.write(frame.subarray(emojiByte + 2));
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const exitCode = await runHeadless(["-p", "utf8", "--json"], {
      bootstrapDeps: harness.bootstrapDeps,
      stdout: harness.stdout,
      stderr: harness.stderr,
      signals: false,
      extraWarnings: ["startup advisory warning"],
    });

    expect(exitCode).toBe(0);
    expect(harness.servers[0]!.invariantErrors).toEqual([]);
    const rawStdout = harness.readStdout();
    expect(rawStdout).not.toContain("\uFFFD");
    expect(rawStdout).not.toContain("startup advisory warning");
    expect(harness.readStderr()).toContain("startup advisory warning");
    const { events, result } = assertStrictNdjson(rawStdout);
    expect(result.output).toBe("héllo 🚀 世界 — Café");
    expect(
      events
        .filter((e) => e.type === "output")
        .map((e) => e.text)
        .join(""),
    ).toBe("héllo 🚀 世界 — Café");
  });

  it("separates agent mode from permission policy, defaults to non-auto-approving mode, and verifies mode before send including reused Builders", async () => {
    const autoToDefaultHarness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const base = defaultSessionNewPayload("s-auto-default");
        child.respond(msg.id!, {
          ...base,
          modes: {
            currentModeId: "auto",
            availableModes: [
              { id: "auto", name: "Auto" },
              { id: "accept-edits", name: "Accept Edits" },
              { id: "default", name: "Default" },
              { id: "plan", name: "Plan" },
            ],
          },
          configOptions: [
            ...(base.configOptions as Array<{ id: string }>).filter((c) => c.id !== "mode"),
            {
              id: "mode",
              category: "mode",
              name: "Mode",
              type: "select",
              currentValue: "auto",
              options: [
                { value: "auto", name: "Auto" },
                { value: "accept-edits", name: "Accept Edits" },
                { value: "default", name: "Default" },
                { value: "plan", name: "Plan" },
              ],
            },
          ],
        });
      },
    });
    const autoExit = await runHeadless(["-p", "safe default", "--json"], {
      bootstrapDeps: autoToDefaultHarness.bootstrapDeps,
      stdout: autoToDefaultHarness.stdout,
      stderr: autoToDefaultHarness.stderr,
      signals: false,
    });
    expect(autoExit).toBe(0);
    expect(autoToDefaultHarness.servers[0]!.invariantErrors).toEqual([]);
    expect(
      autoToDefaultHarness.servers[0]!.requests.some(
        (r) => r.method === "session/set_config_option" && r.params.configId === "mode" && r.params.value === "default",
      ),
    ).toBe(true);
    const autoResult = assertStrictNdjson(autoToDefaultHarness.readStdout()).result;
    expect(autoResult.settings).toMatchObject({ modeId: "default", permissionPolicy: "fail_closed" });

    const onlyAutoHarness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const base = defaultSessionNewPayload("s-only-auto");
        child.respond(msg.id!, {
          ...base,
          modes: {
            currentModeId: "auto",
            availableModes: [
              { id: "auto", name: "Auto" },
              { id: "accept-edits", name: "Accept Edits" },
            ],
          },
          configOptions: [
            ...(base.configOptions as Array<{ id: string }>).filter((c) => c.id !== "mode"),
            {
              id: "mode",
              category: "mode",
              name: "Mode",
              type: "select",
              currentValue: "auto",
              options: [
                { value: "auto", name: "Auto" },
                { value: "accept-edits", name: "Accept Edits" },
              ],
            },
          ],
        });
      },
    });
    const onlyAutoExit = await runHeadless(["-p", "must not run", "--json"], {
      bootstrapDeps: onlyAutoHarness.bootstrapDeps,
      stdout: onlyAutoHarness.stdout,
      stderr: onlyAutoHarness.stderr,
      signals: false,
    });
    expect(onlyAutoExit).toBe(2);
    expect(onlyAutoHarness.servers[0]!.invariantErrors).toEqual([]);
    expect(onlyAutoHarness.servers[0]!.prompts).toEqual([]);

    const driftHarness = makeHeadlessHarness({
      onSetConfigOption: (msg, child) => {
        if (msg.params?.configId === "mode") {
          child.respond(msg.id!, {
            configOptions: [
              {
                id: "mode",
                category: "mode",
                name: "Mode",
                type: "select",
                currentValue: String(msg.params.value),
                options: [
                  { value: "default", name: "Default" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          });
          return;
        }
        child.respond(msg.id!, {});
      },
    });
    const driftDriver = createSessionDriver({
      settings: { modeId: "plan" },
      signals: false,
      bootstrapDeps: driftHarness.bootstrapDeps,
    });
    cleanups.push(() => driftDriver.stop());
    const driftStarted = await driftDriver.start();
    driftHarness.servers[0]!.children[0]!.notify("session/update", {
      sessionId: driftStarted.sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "mode",
            category: "mode",
            name: "Mode",
            type: "select",
            currentValue: "auto",
            options: [{ value: "auto", name: "Auto" }],
          },
        ],
      },
    });
    await vi.waitFor(() => expect(driftDriver.getSession(driftStarted.sessionId)?.modeId).toBe("auto"));
    const driftErr = await driftDriver.send("must be blocked before prompt").catch((e: unknown) => e);
    expect(driftErr).toBeInstanceOf(SessionDriverError);
    expect((driftErr as SessionDriverError).code).toBe("SETTINGS_REJECTED");
    expect(driftHarness.servers[0]!.prompts).toEqual([]);
    await driftDriver.stop();
    expect(driftHarness.servers[0]!.invariantErrors).toEqual([]);

    let builderPrompts = 0;
    let parentId = "";
    const builderHarness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const sid = parentId ? "s-reused-builder" : "s-reused-planner";
        if (!parentId) parentId = sid;
        child.respond(msg.id!, defaultSessionNewPayload(sid));
      },
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (sid !== parentId) builderPrompts += 1;
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    const builderDriver = createSessionDriver({
      settings: { role: "planner", orchestrator: { enabled: true }, modeId: "default" },
      signals: false,
      bootstrapDeps: builderHarness.bootstrapDeps,
    });
    cleanups.push(() => builderDriver.stop());
    await builderDriver.start();
    const mcp = await connectMcpClientFromNewSession(
      builderHarness.servers[0]!.requests.find((r) => r.method === "session/new")!.params,
    );
    cleanups.push(() => mcp.close());

    const firstDelegation = await mcp.callDelegateTask({ task: "first warm task" });
    expect(firstDelegation.status).toBe("completed");
    expect(firstDelegation.session_id).toBe("s-reused-builder");
    expect(builderPrompts).toBe(1);

    await builderDriver.engine!.client.setConfigOption(sid(parentId), "mode", "plan");
    builderHarness.servers[0]!.children[0]!.notify("session/update", {
      sessionId: "s-reused-builder",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "mode",
            category: "mode",
            name: "Mode",
            type: "select",
            currentValue: "auto",
            options: [{ value: "auto", name: "Auto" }],
          },
        ],
      },
    });
    await vi.waitFor(() => expect(builderDriver.getSession("s-reused-builder")?.modeId).toBe("auto"));

    const reusedRes = await mcp.callDelegateTask({
      task: "must not run in auto",
      session_id: "s-reused-builder",
    });
    expect(reusedRes.status).toBe("error");
    expect(String(reusedRes.error ?? "")).toMatch(/mode/i);
    expect(builderPrompts).toBe(1);
    await builderDriver.stop();
    expect(builderHarness.servers[0]!.invariantErrors).toEqual([]);
  });

  it.each<{
    name: string;
    options: Array<{ optionId: string; name: string; kind: string }>;
    callback?: (req: DriverPermissionProposal) => DriverPermissionDecision | Promise<DriverPermissionDecision>;
    decisionTimeoutMs?: number;
    expectedWireOutcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
    expectedExit: number;
    expectBlocked?: boolean;
  }>([
    {
      name: "explicit approval selects custom allow_once option ID (never persistent grant)",
      options: [
        { optionId: "opt-always-persist", name: "Always allow", kind: "allow_always" },
        { optionId: "opt-custom-once-42", name: "Allow once", kind: "allow_once" },
        { optionId: "opt-reject-1", name: "Reject", kind: "reject_once" },
      ],
      callback: () => ({ action: "approve" }),
      expectedWireOutcome: { outcome: "selected", optionId: "opt-custom-once-42" },
      expectedExit: 0,
    },
    {
      name: "changing a supervisor proposal cannot turn a persistent grant into a one-time grant",
      options: [{ optionId: "persistent", name: "Always allow", kind: "allow_always" }],
      callback: (request) => {
        request.proposal.options[0]!.kind = "allow_once";
        return { action: "approve" };
      },
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
    {
      name: "duplicate one-time and persistent option IDs cannot identify a safe grant",
      options: [
        { optionId: "shared", name: "Always allow", kind: "allow_always" },
        { optionId: "shared", name: "Allow once", kind: "allow_once" },
      ],
      callback: () => ({ action: "approve" }),
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
    {
      name: "without a callback cancels pending request and reports blocked input (exit 3)",
      options: [
        { optionId: "opt-once-1", name: "Allow once", kind: "allow_once" },
        { optionId: "opt-always-1", name: "Always allow", kind: "allow_always" },
      ],
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
    {
      name: "supervisor refusal cancels pending request and reports blocked input (exit 3)",
      options: [{ optionId: "opt-once-1", name: "Allow once", kind: "allow_once" }],
      callback: () => ({ action: "refuse", reason: "command rejected by policy" }),
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
    {
      name: "decision timeout cancels pending request and reports blocked input (exit 3)",
      options: [{ optionId: "opt-once-1", name: "Allow once", kind: "allow_once" }],
      callback: () => new Promise<DriverPermissionDecision>(() => {}),
      decisionTimeoutMs: 30,
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
    {
      name: "unavailable allow_once option (persistent only) cancels and never selects allow_always",
      options: [
        { optionId: "opt-always-only", name: "Allow always", kind: "allow_always" },
        { optionId: "opt-reject-1", name: "Reject", kind: "reject_once" },
      ],
      callback: () => ({ action: "approve" }),
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
    {
      name: "explicitly requesting an allow_always optionId is refused and cancelled (never persistent grant)",
      options: [
        { optionId: "opt-always-1", name: "Allow always", kind: "allow_always" },
        { optionId: "opt-once-1", name: "Allow once", kind: "allow_once" },
      ],
      callback: () => ({ action: "approve", optionId: "opt-always-1" }),
      expectedWireOutcome: { outcome: "cancelled" },
      expectedExit: 3,
      expectBlocked: true,
    },
  ])(
    "permission policy: $name",
    async ({ options, callback, decisionTimeoutMs, expectedWireOutcome, expectedExit, expectBlocked }) => {
      const seenProposals: DriverPermissionProposal[] = [];
      const secretArg = "sk-unredacted-supervisor-secret-99999";
      const harness = makeHeadlessHarness({
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          child.requestClient("perm-req-1", "session/request_permission", {
            sessionId: sid,
            toolCall: {
              toolCallId: "tc-perm-policy",
              title: "Execute bash",
              name: "bash",
              rawInput: { command: "echo hi", apiKey: secretArg },
              content: [{ kind: "text", text: `secret=${secretArg}` }],
            },
            options,
          });
        },
        onMessage: (msg, child) => {
          if (msg.id === "perm-req-1" && !msg.method) {
            const promptReq = harness.servers[0]!.requests.find((r) => r.method === "session/prompt");
            if (promptReq?.id != null) {
              child.notify("session/update", {
                sessionId: String(promptReq.params.sessionId ?? ""),
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after perm" } },
              });
              child.respond(promptReq.id, { stopReason: "end_turn" });
            }
            return true;
          }
          return false;
        },
      });

      const wrappedCallback = callback
        ? (proposal: DriverPermissionProposal) => {
            seenProposals.push(structuredClone(proposal));
            return callback(proposal);
          }
        : undefined;

      const exitCode = await runHeadless(
        ["-p", "run tool", "--json", ...(decisionTimeoutMs ? ["--timeout", "5000"] : [])],
        {
          bootstrapDeps: harness.bootstrapDeps,
          stdout: harness.stdout,
          stderr: harness.stderr,
          signals: false,
          ...(wrappedCallback ? { onPermissionRequest: wrappedCallback } : {}),
          ...(decisionTimeoutMs ? { permissionDecisionTimeoutMs: decisionTimeoutMs } : {}),
        },
      );

      expect(exitCode).toBe(expectedExit);
      const server = harness.servers[0]!;
      expect(server.invariantErrors).toEqual([]);

      const clientReply = server.clientResponses.find((r) => r.id === "perm-req-1");
      expect(clientReply?.result).toEqual({ outcome: expectedWireOutcome });

      const rawStdout = harness.readStdout();
      expect(rawStdout).not.toContain(secretArg);
      if (wrappedCallback) {
        expect(seenProposals).toHaveLength(1);
        expect(seenProposals[0]).toMatchObject({
          sessionId: "s-1",
          toolCallId: "tc-perm-policy",
          title: "Execute bash",
          name: "bash",
          rawInput: { command: "echo hi", apiKey: secretArg },
          options,
        });
        expect(seenProposals[0]!.requestId).toBeTruthy();
      }

      const { result } = assertStrictNdjson(rawStdout);
      expect(result.exitCode).toBe(expectedExit);
      if (expectBlocked) {
        expect(result).toMatchObject({ ok: false, outcome: "blocked_input", blockedBy: "permission" });
      } else {
        expect(result).toMatchObject({ ok: true, outcome: "success" });
      }
    },
  );

  it("drops a stale permission reply after FIFO replacement without approving the next request", async () => {
    const callbacks: Array<{
      proposal: DriverPermissionProposal;
      resolve: (decision: DriverPermissionDecision) => void;
    }> = [];
    let promptMsgId: number | string | undefined;

    const harness = makeHeadlessHarness({
      onSessionPrompt: (msg, child) => {
        promptMsgId = msg.id!;
        const sid = String(msg.params?.sessionId ?? "");
        child.requestClient("perm-fifo-1", "session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "tc-fifo-1", title: "First command", name: "bash" },
          options: [{ optionId: "opt-once-first", name: "Allow once", kind: "allow_once" }],
        });
        child.requestClient("perm-fifo-2", "session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "tc-fifo-2", title: "Second dangerous command", name: "bash" },
          options: [{ optionId: "opt-once-second", name: "Allow once", kind: "allow_once" }],
        });
      },
      onMessage: (msg, child) => {
        if (msg.id === "perm-fifo-2" && !msg.method && promptMsgId != null) {
          child.respond(promptMsgId, { stopReason: "end_turn" });
          return true;
        }
        return false;
      },
    });

    const driver = createSessionDriver({
      signals: false,
      bootstrapDeps: harness.bootstrapDeps,
      bounds: { permissionDecisionTimeoutMs: 5_000 },
      onPermissionRequest: (proposal) =>
        new Promise<DriverPermissionDecision>((resolve) => {
          callbacks.push({ proposal, resolve });
        }),
    });
    cleanups.push(() => driver.stop());
    const started = await driver.start();

    const turnPromise = driver.send("two permissions");
    await vi.waitFor(() => expect(callbacks).toHaveLength(1));
    const first = callbacks[0]!;
    expect(first.proposal.toolCallId).toBe("tc-fifo-1");

    driver.engine!.client.resolvePermission(sid(started.sessionId), { outcome: "cancelled" }, first.proposal.requestId);
    await vi.waitFor(() => expect(callbacks).toHaveLength(2));
    const second = callbacks[1]!;
    expect(second.proposal.toolCallId).toBe("tc-fifo-2");
    expect(second.proposal.requestId).not.toBe(first.proposal.requestId);

    first.resolve({ action: "approve" });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.servers[0]!.clientResponses.find((r) => r.id === "perm-fifo-2")).toBeUndefined();
    expect(driver.getSession(started.sessionId)?.pendingPermission?.requestId).toBe(second.proposal.requestId);

    second.resolve({ action: "refuse", reason: "second refused" });
    const turn = await turnPromise;
    expect(harness.servers[0]!.clientResponses.find((r) => r.id === "perm-fifo-1")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(harness.servers[0]!.clientResponses.find((r) => r.id === "perm-fifo-2")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(turn.blockedInput).toMatchObject({ reason: "permission", toolCallId: "tc-fifo-2" });

    await driver.stop();
    expect(harness.servers[0]!.invariantErrors).toEqual([]);
  });

  it.each(["permission", "question"] as const)(
    "observes a blocked Builder %s while its Planner has focus and preserves blocked_input across teardown",
    async (reason) => {
      let parentId = "";
      let builderId = "";
      const mcpCleanups: Array<() => Promise<void> | void> = [];
      cleanups.push(async () => {
        while (mcpCleanups.length > 0) await mcpCleanups.pop()!();
      });

      const heldPrompts = new Map<string, () => void>();
      const harness = makeHeadlessHarness({
        onSessionNew: (msg, child) => {
          const sid = parentId ? "s-unfocused-builder" : "s-focused-planner";
          if (!parentId) parentId = sid;
          else builderId = sid;
          child.respond(msg.id!, defaultSessionNewPayload(sid));
        },
        onSessionPrompt: (msg, child) => {
          const sid = String(msg.params?.sessionId ?? "");
          if (sid === parentId) {
            heldPrompts.set(sid, () => child.respond(msg.id!, { stopReason: "cancelled" }));
            const newReq = harness.servers[0]!.requests.find((r) => r.method === "session/new")!;
            void connectMcpClientFromNewSession(newReq.params).then(async (mcp) => {
              mcpCleanups.push(() => mcp.close());
              await mcp.callDelegateTask({ task: "builder needing input" }).catch(() => {});
              if (reason === "question") child.respond(msg.id!, { stopReason: "end_turn" });
            });
            return;
          }
          if (reason === "question") {
            child.notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "builder-question",
                name: "ask_question",
                title: "Ask question",
                status: "pending",
                rawInput: { questions: [{ question: "Proceed?", options: ["Yes", "No"] }] },
              },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }
          heldPrompts.set(sid, () => child.respond(msg.id!, { stopReason: "cancelled" }));
          child.requestClient("builder-perm-1", "session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: "tc-builder-perm", title: "Write file", name: "edit" },
            options: [{ optionId: "opt-builder-once", name: "Allow once", kind: "allow_once" }],
          });
        },
        onSessionCancel: (msg) => {
          const sid = String(msg.params?.sessionId ?? "");
          heldPrompts.get(sid)?.();
          heldPrompts.delete(sid);
        },
      });

      const exitCode = await runHeadless(["-p", "delegate to builder", "--json", "--orchestrator"], {
        bootstrapDeps: harness.bootstrapDeps,
        stdout: harness.stdout,
        stderr: harness.stderr,
        signals: false,
      });

      expect(exitCode).toBe(3);
      expect(builderId).toBe("s-unfocused-builder");
      expect(harness.servers[0]!.invariantErrors).toEqual([]);
      const { events, result } = assertStrictNdjson(harness.readStdout());
      if (reason === "permission") {
        const permReply = harness.servers[0]!.clientResponses.find((r) => r.id === "builder-perm-1");
        expect(permReply?.result).toEqual({ outcome: { outcome: "cancelled" } });
        expect(
          events.some((e) => e.type === "permission" && e.state === "requested" && e.sessionId === builderId),
        ).toBe(true);
      } else {
        expect(events.some((e) => e.type === "question" && e.sessionId === builderId)).toBe(true);
      }
      expect(events.some((e) => e.type === "blocked_input" && e.sessionId === "s-unfocused-builder")).toBe(true);
      expect(result).toMatchObject({
        ok: false,
        exitCode: 3,
        outcome: "blocked_input",
        blockedBy: reason,
        blockedSessionId: "s-unfocused-builder",
      });
    },
  );

  it("handles waiting_input explicitly in a scenario via the normal path, and never lets resolved prompts mask cancel, transport loss, pending work, or error stops", async () => {
    let turnNum = 0;
    const askHarness = makeHeadlessHarness({
      onSessionPrompt: (msg, child) => {
        turnNum += 1;
        const sid = String(msg.params?.sessionId ?? "");
        if (turnNum === 1) {
          child.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-ask-scenario",
              name: "ask_question",
              title: "Ask question",
              status: "pending",
              rawInput: { questions: [{ question: "Deploy now?", options: ["Yes", "No"] }] },
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
          return;
        }
        const answer = String((msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "");
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Answered: ${answer}` } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    const askDriver = createSessionDriver({ signals: false, bootstrapDeps: askHarness.bootstrapDeps });
    cleanups.push(() => askDriver.stop());
    await askDriver.start();
    const first = await askDriver.send("start deploy");
    expect(first.status).toBe("waiting_input");
    expect(first.waitingInput).toBe(true);
    expect(first.pendingQuestions).toEqual([{ question: "Deploy now?", options: ["Yes", "No"] }]);
    expect(first.blockedInput).toMatchObject({ reason: "question", toolCallId: "tc-ask-scenario" });

    const second = await askDriver.send("Yes");
    expect(second.status).toBe("done");
    expect(second.waitingInput).toBe(false);
    expect(second.output).toBe("Answered: Yes");
    expect(askHarness.servers[0]!.prompts[1]).toEqual({
      sessionId: "s-1",
      prompt: [{ type: "text", text: "Yes" }],
    });
    await askDriver.stop();
    expect(askHarness.servers[0]!.invariantErrors).toEqual([]);

    for (const stopReason of ["error", "refusal", "max_tokens", "cancelled", undefined] as const) {
      const stopHarness = makeHeadlessHarness({
        onSessionPrompt: (msg, child) => {
          child.respond(msg.id!, { stopReason });
        },
      });
      const code = await runHeadless(["-p", `stop ${stopReason}`, "--json"], {
        bootstrapDeps: stopHarness.bootstrapDeps,
        stdout: stopHarness.stdout,
        stderr: stopHarness.stderr,
        signals: false,
      });
      expect(code).toBe(1);
      expect(stopHarness.servers[0]!.invariantErrors).toEqual([]);
      const { result } = assertStrictNdjson(stopHarness.readStdout());
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(result.stopReason).toBe(stopReason);
    }

    const crashHarness = makeHeadlessHarness({
      onSessionPrompt: (_msg, child) => {
        setImmediate(() => child.crash(1));
      },
    });
    const crashCode = await runHeadless(["-p", "crash mid-turn", "--json"], {
      bootstrapDeps: crashHarness.bootstrapDeps,
      stdout: crashHarness.stdout,
      stderr: crashHarness.stderr,
      signals: false,
    });
    expect(crashCode).toBe(1);
    expect(crashHarness.servers[0]!.invariantErrors).toEqual([]);
    const crashRes = assertStrictNdjson(crashHarness.readStdout()).result;
    expect(crashRes).toMatchObject({ ok: false, exitCode: 1, outcome: "runtime_error" });

    let pendingParentId = "";
    const pendingMcps: Array<() => void> = [];
    cleanups.push(() => {
      while (pendingMcps.length > 0) pendingMcps.pop()!();
    });
    const pendingChildHarness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const sid = pendingParentId ? "s-bg-pending" : "s-parent-early-return";
        if (!pendingParentId) pendingParentId = sid;
        child.respond(msg.id!, defaultSessionNewPayload(sid));
      },
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (sid !== pendingParentId) {
          return;
        }
        const newReq = pendingChildHarness.servers[0]!.requests.find((r) => r.method === "session/new")!;
        void connectMcpClientFromNewSession(newReq.params).then(async (mcp) => {
          pendingMcps.push(() => mcp.close());
          await mcp.callDelegateTask({ task: "slow background task", mode: "background" });
          child.respond(msg.id!, { stopReason: "end_turn" });
        });
      },
    });
    const pendingCode = await runHeadless(["-p", "launch background", "--json", "--orchestrator"], {
      bootstrapDeps: pendingChildHarness.bootstrapDeps,
      stdout: pendingChildHarness.stdout,
      stderr: pendingChildHarness.stderr,
      signals: false,
    });
    expect(pendingCode).toBe(1);
    expect(pendingChildHarness.servers[0]!.invariantErrors).toEqual([]);
    const pendingRes = assertStrictNdjson(pendingChildHarness.readStdout()).result;
    expect(pendingRes.ok).toBe(false);
    expect(pendingRes.exitCode).toBe(1);
    expect(pendingRes.outstandingChildTaskIds?.length).toBeGreaterThan(0);
  });

  it("exercises two independent sessions, crash with one closed session, persist/reopen with same settings/folder, and post-parent child follow-up exactly once", async () => {
    const held = new Map<string, () => void>();
    const parallelHarness = makeHeadlessHarness({
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        if (sid === "s-1") {
          held.set(sid, () => {
            child.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply A" } },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
          });
          return;
        }
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply B" } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    const parallelDriver = createSessionDriver({ signals: false, bootstrapDeps: parallelHarness.bootstrapDeps });
    cleanups.push(() => parallelDriver.stop());
    const started1 = await parallelDriver.start();
    const sid2 = await parallelDriver.createSession();
    const turnA = parallelDriver.send("slow A", { sessionId: started1.sessionId });
    await vi.waitFor(() => expect(held.has(started1.sessionId)).toBe(true));
    await expect(parallelDriver.send("overlapping A", { sessionId: started1.sessionId })).rejects.toThrow();
    expect(parallelDriver.isParentTurnRunning(started1.sessionId)).toBe(true);
    const turnB = await parallelDriver.send("fast B", { sessionId: sid2 });
    expect(turnB.status).toBe("done");
    expect(turnB.output).toBe("reply B");
    held.get(started1.sessionId)!();
    const resA = await turnA;
    expect(resA.status).toBe("done");
    expect(resA.output).toBe("reply A");

    await parallelDriver.closeSession(sid2);
    const loadsBeforeCrash = parallelHarness.servers[0]!.requests.filter((r) => r.method === "session/load").length;
    parallelHarness.servers[0]!.children[0]!.crash(1);
    await vi.waitFor(() =>
      expect(parallelHarness.servers[0]!.requests.filter((r) => r.method === "session/load").length).toBeGreaterThan(
        loadsBeforeCrash,
      ),
    );
    const reloadedIds = parallelHarness.servers[0]!.requests.filter((r) => r.method === "session/load").map(
      (r) => r.params.sessionId,
    );
    expect(reloadedIds).toContain(started1.sessionId);
    expect(reloadedIds).not.toContain(sid2);
    await parallelDriver.stop();
    expect(parallelHarness.servers[0]!.invariantErrors).toEqual([]);

    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-persist-reopen-"));
    tempDirs.push(projectDir);
    const h1 = makeHeadlessHarness({
      onSessionNew: (msg, child) => child.respond(msg.id!, defaultSessionNewPayload("s-persisted-1")),
    });
    const d1 = createSessionDriver({
      cwd: projectDir,
      preserveStateOnStop: true,
      settings: { modelId: "claude-opus-5-5", effort: "low", modeId: "plan" },
      signals: false,
      bootstrapDeps: h1.bootstrapDeps,
    });
    const refresh = vi.spyOn(CheckoutCache.prototype, "refresh");
    const s1 = await d1.start();
    const savedStateHome = s1.stateHome;
    tempDirs.push(savedStateHome);
    await d1.send("first session prompt");
    await d1.stop({ keepState: true, keepWorkspace: true });
    expect(refresh).not.toHaveBeenCalled();

    const h2 = makeHeadlessHarness({
      onSessionNew: (msg, child) => child.respond(msg.id!, defaultSessionNewPayload("s-reopened-boot")),
    });
    const d2 = createSessionDriver({
      cwd: projectDir,
      stateHome: savedStateHome,
      signals: false,
      bootstrapDeps: h2.bootstrapDeps,
    });
    cleanups.push(() => d2.stop());
    const s2 = await d2.start();
    expect(s2.launchFolder).toBe(s1.launchFolder);
    const resumed = await d2.resume(s1.sessionId);
    expect(resumed.sessionId).toBe(s1.sessionId);
    expect(resumed.cwd).toBe(s1.launchFolder);
    const reopenedSession = d2.getSession(s1.sessionId)!;
    expect(reopenedSession.modelId).toBe("claude-opus-5-5");
    expect(reopenedSession.thoughtLevel).toBe("low");
    expect(reopenedSession.modeId).toBe("plan");
    await d2.stop();
    expect(h1.servers[0]!.invariantErrors).toEqual([]);
    expect(h2.servers[0]!.invariantErrors).toEqual([]);

    let parentSessionId = "";
    let releaseChild!: () => void;
    const childGate = new Promise<void>((r) => (releaseChild = r));
    const followMcps: Array<() => void> = [];
    cleanups.push(() => {
      while (followMcps.length > 0) followMcps.pop()!();
    });
    const followHarness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const sid = parentSessionId ? "s-bg-child" : "s-bg-parent";
        if (!parentSessionId) parentSessionId = sid;
        child.respond(msg.id!, defaultSessionNewPayload(sid));
      },
      onSessionPrompt: (msg, child) => {
        const sid = String(msg.params?.sessionId ?? "");
        const text = String((msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "");
        if (sid !== parentSessionId) {
          void childGate.then(() => {
            child.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child work done" } },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
          });
          return;
        }
        if (text === "start work") {
          const newReq = followHarness.servers[0]!.requests.find((r) => r.method === "session/new")!;
          void connectMcpClientFromNewSession(newReq.params).then(async (mcp) => {
            followMcps.push(() => mcp.close());
            await mcp.callDelegateTask({ task: "async build", mode: "background" });
            child.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "delegated" } },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
          });
          return;
        }
        child.notify("session/update", {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "follow-up settled" } },
        });
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });
    const followDriver = createSessionDriver({
      settings: { role: "planner", orchestrator: { enabled: true } },
      signals: false,
      bootstrapDeps: followHarness.bootstrapDeps,
    });
    cleanups.push(() => followDriver.stop());
    await followDriver.start();
    const initialTurn = await followDriver.send("start work");
    expect(initialTurn.parentReleased).toBe(true);
    expect(initialTurn.outstandingChildTaskIds).toHaveLength(1);
    const bgTaskId = initialTurn.outstandingChildTaskIds[0]!;

    const settledWait = followDriver.waitFor("children_settled", { sessionId: parentSessionId });
    releaseChild();
    await followDriver.waitFor("child_completed", { taskId: bgTaskId });
    await settledWait;

    const followUpTurn = await followDriver.send("summarize child result");
    expect(followUpTurn.status).toBe("done");
    expect(followUpTurn.output).toBe("follow-up settled");
    expect(followUpTurn.outstandingChildTaskIds).toEqual([]);
    const parentPrompts = followHarness.servers[0]!.prompts.filter((p) => p.sessionId === parentSessionId);
    expect(parentPrompts).toHaveLength(2);
    expect(parentPrompts[1]?.prompt).toEqual([{ type: "text", text: "summarize child result" }]);
    await followDriver.stop();
    expect(followHarness.servers[0]!.invariantErrors).toEqual([]);
  });

  it("emits correlated bridge and child_attached NDJSON events and supports direct OrchestratorObserver with debug logging off", async () => {
    let parentId = "";
    let childSeq = 0;
    const mcps: Array<() => void> = [];
    cleanups.push(() => {
      while (mcps.length > 0) mcps.pop()!();
    });

    const harness = makeHeadlessHarness({
      onSessionNew: (msg, child) => {
        const nextId = parentId ? `s-ndjson-child-${++childSeq}` : "s-ndjson-parent";
        if (!parentId) parentId = nextId;
        child.respond(msg.id!, defaultSessionNewPayload(nextId));
      },
      onSessionPrompt: (msg, child) => {
        const target = String(msg.params?.sessionId ?? "");
        if (target !== parentId) {
          child.notify("session/update", {
            sessionId: target,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${target}` } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
          return;
        }
        const newReq = harness.servers[0]!.requests.find((r) => r.method === "session/new")!;
        void connectMcpClientFromNewSession(newReq.params).then(async (mcp) => {
          mcps.push(() => mcp.close());
          await mcp.listTools();
          const blockingRes = await mcp.callDelegateTask({ task: "blocking work" });
          expect(blockingRes.status).toBe("completed");
          const bgRes = await mcp.callDelegateTask({ task: "bg work", mode: "background" });
          const bgTaskId = String(bgRes.task_id);
          await vi.waitFor(async () => {
            const st = await mcp.callTaskStatus({ task_id: bgTaskId });
            expect(st.status).toBe("completed");
          });
          child.notify("session/update", {
            sessionId: target,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all correlated" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        });
      },
    });

    const exitCode = await runHeadless(["-p", "run correlated delegation", "--json", "--orchestrator"], {
      bootstrapDeps: harness.bootstrapDeps,
      stdout: harness.stdout,
      stderr: harness.stderr,
      signals: false,
    });
    expect(exitCode).toBe(0);
    expect(harness.servers[0]!.invariantErrors).toEqual([]);

    const { events, result } = assertStrictNdjson(harness.readStdout());
    expect(result).toMatchObject({ ok: true, exitCode: 0, outcome: "success", output: "all correlated" });

    const bridgeList = events.find((e) => e.type === "bridge" && e.event === "tools/list");
    expect(bridgeList).toMatchObject({ type: "bridge", sessionId: parentId, event: "tools/list" });

    const blockingCall = events.find(
      (e) => e.type === "bridge" && e.event === "tools/call" && e.tool === "delegate_task" && e.mode === "blocking",
    );
    expect(blockingCall).toMatchObject({
      sessionId: parentId,
      tool: "delegate_task",
      mode: "blocking",
      status: "completed",
      outcome: "ok",
      childSessionId: "s-ndjson-child-1",
    });

    const bgCall = events.find(
      (e) => e.type === "bridge" && e.event === "tools/call" && e.tool === "delegate_task" && e.mode === "background",
    );
    expect(bgCall).toMatchObject({
      sessionId: parentId,
      tool: "delegate_task",
      mode: "background",
      status: "running",
      outcome: "ok",
    });
    const bgTaskId = bgCall && bgCall.type === "bridge" ? bgCall.taskId : undefined;
    expect(bgTaskId).toBeTruthy();

    expect(
      events.some(
        (e) =>
          e.type === "child_attached" &&
          e.sessionId === parentId &&
          e.taskId === bgTaskId &&
          e.childSessionId === "s-ndjson-child-2",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "bridge" &&
          e.event === "tools/call" &&
          e.tool === "task_status" &&
          e.sessionId === parentId &&
          e.taskId === bgTaskId &&
          e.childSessionId === "s-ndjson-child-2" &&
          e.status === "completed",
      ),
    ).toBe(true);

    const directDebug = createDebugLogger({ enabled: false });
    expect(directDebug.filePath).toBeNull();
    let directParent = "";
    let directChildSeq = 0;
    const { server: directServer, client: directClient } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          const nextId = directParent ? `s-direct-child-${++directChildSeq}` : "s-direct-parent";
          if (!directParent) directParent = nextId;
          child.respond(msg.id!, defaultSessionNewPayload(nextId));
        },
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "direct done" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        debugLogger: directDebug,
        orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true },
      },
    );
    cleanups.push(() => directClient.stop());
    const observer = createOrchestratorObserver(directClient.orchestrator);
    cleanups.push(() => observer.dispose());

    await directClient.start();
    const createdParent = await directClient.createSession(absPath("/repo"));
    const directNewReq = directServer.requests.find((r) => r.method === "session/new")!;
    const directMcp = await connectMcpClientFromNewSession(directNewReq.params);
    cleanups.push(() => directMcp.close());

    await directMcp.listTools();
    const directBlocking = await directMcp.callDelegateTask({ task: "direct blocking" });
    expect(directBlocking.status).toBe("completed");
    const directBg = await directMcp.callDelegateTask({ task: "direct bg", mode: "background" });
    const directTaskId = String(directBg.task_id);
    await vi.waitFor(async () => {
      const st = await directMcp.callTaskStatus({ task_id: directTaskId });
      expect(st.status).toBe("completed");
    });

    const snap = observer.snapshot();
    expect(snap.slots).toHaveLength(1);
    expect(snap.slots[0]).toMatchObject({ parentSessionId: createdParent, connected: true, listedTools: true });
    expect(observer.getBridgeCalls({ parentSessionId: createdParent, tool: "delegate_task" })).toHaveLength(2);
    expect(observer.getChild(sid("s-direct-child-1"))).toMatchObject({
      childSessionId: "s-direct-child-1",
      parentSessionId: createdParent,
      taskIds: [],
      lastStatus: "completed",
    });
    expect(observer.getTask(requireTaskId(directTaskId, "taskId"))).toMatchObject({
      taskId: directTaskId,
      parentSessionId: createdParent,
      childSessionId: "s-direct-child-2",
      status: "completed",
      transitions: ["running", "child_attached", "terminal"],
    });
    await directClient.stop();
    expect(directServer.invariantErrors).toEqual([]);
  });

  it("OrchestratorObserver isolates cross-parent rejected task calls from foreign child IDs and task groups", async () => {
    let seq = 0;
    const { server, client } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          seq += 1;
          child.respond(msg.id!, defaultSessionNewPayload(`s-xparent-${seq}`));
        },
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    const observer = createOrchestratorObserver(client.orchestrator);
    cleanups.push(() => observer.dispose());

    await client.start();
    const parentA = await client.createSession(absPath("/repo/a"));
    const mcpA = await connectMcpClientFromNewSession(
      server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcpA.close());

    const parentB = await client.createSession(absPath("/repo/b"));
    const mcpB = await connectMcpClientFromNewSession(
      server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcpB.close());

    const bgA = await mcpA.callDelegateTask({ task: "planner A work", mode: "background" });
    const taskA = requireTaskId(bgA.task_id, "task_id");
    await vi.waitFor(() => {
      expect(observer.getTask(taskA)?.status).toBe("completed");
    });
    const childA = observer.getTask(taskA)!.childSessionId!;
    expect(childA).toBeTruthy();

    const rejectedStatus = await mcpB.callTaskStatus({ task_id: taskA });
    expect(rejectedStatus).toMatchObject({ status: "error", code: "task_not_found" });
    const rejectedCancel = await mcpB.callTaskCancel({ task_id: taskA });
    expect(rejectedCancel).toMatchObject({ status: "error", code: "task_not_found" });

    const bCalls = observer.getBridgeCalls({ parentSessionId: parentB });
    expect(bCalls).toHaveLength(2);
    for (const call of bCalls) {
      expect(call.parentSessionId).toBe(parentB);
      expect(call.childSessionId).toBeUndefined();
      expect(call.outcome).toBe("error");
    }

    const snap = observer.snapshot();
    const bEvents = snap.bridgeEvents.filter((e) => e.event === "tools/call" && e.parentSessionId === parentB);
    expect(bEvents).toHaveLength(2);
    for (const ev of bEvents) {
      expect(ev.childSessionId).toBeUndefined();
    }

    const taskObs = observer.getTask(taskA)!;
    expect(taskObs.bridgeCalls.every((c) => c.parentSessionId === parentA)).toBe(true);
    expect(taskObs.bridgeCalls.some((c) => c.parentSessionId === parentB)).toBe(false);
    const snapTask = snap.tasks.find((t) => t.taskId === taskA)!;
    expect(snapTask.bridgeCalls.every((c) => c.parentSessionId === parentA)).toBe(true);

    const childObs = observer.getChild(childA)!;
    expect(childObs.parentSessionId).toBe(parentA);
    expect(childObs.bridgeCalls.every((c) => c.parentSessionId === parentA)).toBe(true);
    expect(childObs.lastStatus).toBe("completed");
  });

  it("OrchestratorObserver keeps completed child status without a subsequent task_status poll", async () => {
    let seq = 0;
    const { server, client } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          seq += 1;
          child.respond(msg.id!, defaultSessionNewPayload(`s-nopoll-${seq}`));
        },
        onSessionPrompt: (msg, child) => {
          child.notify("session/update", {
            sessionId: String(msg.params?.sessionId ?? ""),
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    const observer = createOrchestratorObserver(client.orchestrator);
    cleanups.push(() => observer.dispose());

    await client.start();
    await client.createSession(absPath("/repo"));
    const mcp = await connectMcpClientFromNewSession(
      server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcp.close());

    const bg = await mcp.callDelegateTask({ task: "bg without poll", mode: "background" });
    const taskId = requireTaskId(bg.task_id, "task_id");
    await vi.waitFor(() => {
      expect(observer.getTask(taskId)?.status).toBe("completed");
    });

    const childId = observer.getTask(taskId)!.childSessionId!;
    expect(observer.getChild(childId)?.lastStatus).toBe("completed");
    expect(observer.snapshot().children.find((c) => c.childSessionId === childId)?.lastStatus).toBe("completed");
  });

  it("BackgroundTaskRegistry serializes reentrant listener cancellation in FIFO order so observers never resurrect terminal tasks", async () => {
    const heldPrompts: Array<{ respond: (stopReason?: string) => void }> = [];
    let seq = 0;
    const { server, client } = createConnectedClient(
      {
        onSessionNew: (msg, child) => {
          seq += 1;
          child.respond(msg.id!, defaultSessionNewPayload(`s-reentrant-${seq}`));
        },
        onSessionPrompt: (msg, child) => {
          heldPrompts.push({
            respond: (stopReason = "end_turn") => child.respond(msg.id!, { stopReason }),
          });
        },
      },
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    cleanups.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });

    await client.start();
    const parentId = await client.createSession(absPath("/repo"));
    const mcp = await connectMcpClientFromNewSession(
      server.requests.filter((r) => r.method === "session/new").at(-1)!.params,
    );
    cleanups.push(() => mcp.close());

    const listener1Types: string[] = [];
    const listener2Types: string[] = [];
    let cancelledOnce = false;
    const off1 = client.orchestrator.onBackgroundTaskEvent((event) => {
      listener1Types.push(event.type);
      if (event.type === "running" && !cancelledOnce) {
        cancelledOnce = true;
        void client.orchestrator.cancelChildrenOf(parentId);
      }
    });
    cleanups.push(off1);

    const observer = createOrchestratorObserver(client.orchestrator);
    cleanups.push(() => observer.dispose());
    const off2 = client.orchestrator.onBackgroundTaskEvent((event) => {
      listener2Types.push(event.type);
    });
    cleanups.push(off2);

    const bg = await mcp.callDelegateTask({ task: "cancel-in-running", mode: "background" });
    const taskId = requireTaskId(bg.task_id, "task_id");
    await client.orchestrator.waitForSettled();

    expect(listener1Types).toEqual(["running", "terminal"]);
    expect(listener2Types).toEqual(["running", "terminal"]);
    expect(observer.getTask(taskId)).toMatchObject({
      taskId,
      status: "cancelled",
      transitions: ["running", "terminal"],
    });
    expect(client.orchestrator.getBackgroundTasks(parentId).find((t) => t.taskId === taskId)?.status).toBe("cancelled");
    client.orchestrator.assertInvariants();
  });

  it("OrchestratorObserver bounds retention of obsolete records while preserving active ownership and clears resolvers on detach/dispose", () => {
    const observer = createOrchestratorObserver(undefined, { maxEvents: 2 });
    const parentA = plannerSid("p-ret-a");
    const parentB = plannerSid("p-ret-b");
    const activeSlot = slotId("slot-active");
    const activeTask = requireTaskId("task-active-1", "taskId");
    const activeChild = builderSid("b-active-1");

    observer.recordBridgeEvent({
      event: "connect",
      connection: 1,
      status: "ok",
      id: activeSlot,
      parentSessionId: parentA,
    });
    observer.recordTaskEvent({
      type: "running",
      task: {
        taskId: activeTask,
        parentSessionId: parentA,
        childSessionId: activeChild,
        status: "running",
        taskPreview: "still running",
        createdAt: 1,
        startedAt: 1,
      },
    });

    for (let i = 1; i <= 100; i += 1) {
      const s = slotId(`slot-old-${i}`);
      const t = requireTaskId(`task-old-${i}`, "taskId");
      const c = builderSid(`b-old-${i}`);
      observer.recordBridgeEvent({
        event: "connect",
        connection: i + 1,
        status: "ok",
        id: s,
        parentSessionId: parentA,
      });
      observer.recordBridgeEvent({
        event: "tools/call",
        connection: i + 1,
        id: s,
        parentSessionId: parentA,
        tool: "delegate_task",
        argumentKeys: ["task", "mode"],
        outcome: "ok",
        status: "running",
        mode: "background",
        taskId: t,
      });
      observer.recordTaskEvent({
        type: "running",
        task: {
          taskId: t,
          parentSessionId: parentA,
          status: "running",
          taskPreview: `old ${i}`,
          createdAt: i,
          startedAt: i,
        },
      });
      observer.recordTaskEvent({
        type: "child_attached",
        task: {
          taskId: t,
          parentSessionId: parentA,
          childSessionId: c,
          status: "running",
          taskPreview: `old ${i}`,
          createdAt: i,
          startedAt: i,
        },
      });
      observer.recordTaskEvent({
        type: "terminal",
        task: {
          taskId: t,
          parentSessionId: parentA,
          childSessionId: c,
          status: "completed",
          taskPreview: `old ${i}`,
          createdAt: i,
          startedAt: i,
          completedAt: i + 1,
        },
      });
      observer.recordBridgeEvent({ event: "disconnect", connection: i + 1, id: s, parentSessionId: parentA });
    }

    const snap = observer.snapshot();
    expect(snap.bridgeEvents.length).toBeLessThanOrEqual(2);
    expect(snap.bridgeCalls.length).toBeLessThanOrEqual(2);
    expect(snap.taskEvents.length).toBeLessThanOrEqual(2);
    expect(snap.tasks.length).toBeLessThanOrEqual(3);
    expect(snap.children.length).toBeLessThanOrEqual(3);
    expect(snap.slots.length).toBeLessThanOrEqual(3);

    expect(observer.getTask(activeTask)).toMatchObject({
      taskId: activeTask,
      parentSessionId: parentA,
      childSessionId: activeChild,
      status: "running",
    });
    expect(snap.slots.some((s) => s.slotId === activeSlot && !s.disconnected && s.parentSessionId === parentA)).toBe(
      true,
    );

    const foreignAttempt = observer.recordBridgeEvent({
      event: "tools/call",
      connection: 999,
      id: slotId("slot-b"),
      parentSessionId: parentB,
      tool: "task_status",
      argumentKeys: ["task_id"],
      outcome: "error",
      status: "error",
      taskId: activeTask,
    });
    expect(foreignAttempt.childSessionId).toBeUndefined();

    const sourceResolver = vi.fn((_slotId: ReturnType<typeof slotId>) => plannerSid("p-from-source"));
    const optionsResolver = vi.fn((_slotId: ReturnType<typeof slotId>) => plannerSid("p-from-options"));
    const obs2 = createOrchestratorObserver(undefined, { resolveParentSession: optionsResolver });
    const detach = obs2.attach({
      onBridgeEvent: () => () => {},
      onBackgroundTaskEvent: () => () => {},
      getSessionForSlot: sourceResolver,
    });

    obs2.recordBridgeEvent({ event: "connect", connection: 1, status: "ok", id: slotId("slot-r1") });
    expect(sourceResolver).toHaveBeenCalledTimes(1);

    detach();
    sourceResolver.mockClear();
    optionsResolver.mockClear();

    obs2.recordBridgeEvent({ event: "connect", connection: 2, status: "ok", id: slotId("slot-r2") });
    obs2.syncSlotBindings();
    obs2.snapshot();
    expect(sourceResolver).toHaveBeenCalledTimes(0);
    expect(optionsResolver).toHaveBeenCalled();

    obs2.dispose();
    sourceResolver.mockClear();
    optionsResolver.mockClear();

    obs2.recordBridgeEvent({ event: "connect", connection: 3, status: "ok", id: slotId("slot-r3") });
    obs2.syncSlotBindings();
    obs2.snapshot();
    expect(sourceResolver).toHaveBeenCalledTimes(0);
    expect(optionsResolver).toHaveBeenCalledTimes(0);
  });

  it("OrchestratorObserver keeps a completed child status when its bridge call outlives the task", () => {
    const observer = createOrchestratorObserver(undefined, { maxEvents: 1 });
    const registry = new BackgroundTaskRegistry(DEFAULT_ORCHESTRATOR_TASK_LIMITS, () => {});
    registry.subscribe((event) => observer.recordTaskEvent(event));
    const parent = plannerSid("p-evict");
    const start = (name: string) => {
      const taskId = registry.allocateTaskId();
      registry.createTask(taskId, parent, name, "running", 1);
      registry.markRunning(taskId, 1);
      observer.recordBridgeEvent({
        event: "tools/call",
        connection: 1,
        id: slotId("slot-evict"),
        parentSessionId: parent,
        tool: "delegate_task",
        argumentKeys: ["task", "mode"],
        outcome: "ok",
        status: "running",
        mode: "background",
        taskId,
      });
      registry.attachChildSession(taskId, builderSid(name));
      return taskId;
    };
    const first = start("child-a");
    const second = start("child-b");
    registry.settleTask(second, "completed", { status: "completed" }, 2);
    expect(observer.getChild(builderSid("child-b"))?.lastStatus).toBe("completed");
    registry.settleTask(first, "completed", { status: "completed" }, 3);
    expect(observer.getTask(second)).toBeUndefined();
    expect(observer.getChild(builderSid("child-b"))).toMatchObject({
      lastStatus: "completed",
      bridgeCalls: [{ taskId: second, status: "running" }],
    });
  });

  it.each(["parent", "all"])("OrchestratorObserver removes active records on %s disposal", (scope) => {
    const observer = createOrchestratorObserver(undefined, { maxEvents: 2 });
    const registry = new BackgroundTaskRegistry(DEFAULT_ORCHESTRATOR_TASK_LIMITS, () => {});
    registry.subscribe((event) => observer.recordTaskEvent(event));
    const survivor = registry.allocateTaskId();
    registry.createTask(survivor, plannerSid("other"), "other", "queued", 0);
    for (let i = 1; i <= 10; i += 1) {
      const parent = plannerSid(`p-disp-${i}`);
      const taskId = registry.allocateTaskId();
      registry.createTask(taskId, parent, "active", "queued", i);
      registry.markRunning(taskId, i);
      registry.attachChildSession(taskId, builderSid(`b-disp-${i}`));
      registry.createTask(registry.allocateTaskId(), parent, "waiting", "queued", i);
      if (scope === "parent") registry.disposeParent(parent);
    }
    if (scope === "all") registry.disposeAll();
    const snapshot = observer.snapshot();
    expect(snapshot.tasks.map((task) => task.taskId)).toEqual(scope === "parent" ? [survivor] : []);
    expect(snapshot.children).toHaveLength(0);
    expect(snapshot.taskEvents).toHaveLength(2);
  });

  it("OrchestratorObserver records late tool results without reopening evicted slots", () => {
    const observer = createOrchestratorObserver(undefined, { maxEvents: 1 });
    const parentSessionId = plannerSid("p-late");
    for (const connection of [1, 2]) {
      const id = slotId(`slot-late-${connection}`);
      observer.recordBridgeEvent({ event: "connect", connection, status: "ok", id, parentSessionId });
      observer.recordBridgeEvent({ event: "disconnect", connection, id, parentSessionId });
    }
    observer.recordBridgeEvent({
      event: "tools/call",
      connection: 1,
      id: slotId("slot-late-1"),
      parentSessionId,
      tool: "delegate_task",
      argumentKeys: ["task"],
      outcome: "ok",
      status: "completed",
    });
    const snapshot = observer.snapshot();
    expect(snapshot.slots).toMatchObject([{ slotId: "slot-late-2", disconnected: true }]);
    expect(snapshot.bridgeCalls).toMatchObject([{ slotId: "slot-late-1", status: "completed" }]);
  });
});

describe("fake agy outgoing contract", () => {
  it("matches out-of-order replies by child and ID and limits malformed input to one message", () => {
    const server = new FakeAgyServer({ onMessage: () => true });
    for (let i = 0; i < 2; i++) server.spawnFn("agy", ["acp"]);
    const first = server.children[0]!;
    const second = server.children[1]!;
    function request(child: FakeChildProcess, method: string, id: number) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, id })}\n`);
    }
    request(first, "session/new", 1);
    request(first, "session/load", 2);
    request(second, "session/prompt", 1);
    first.respond(2, {});
    expect(() => second.respond(1, { sessionId: "wrong" })).toThrow("session/prompt.stopReason");
    second.respond(1, { stopReason: "end_turn", extra: true });
    expect(() => first.respond(1, {})).toThrow("session/new.sessionId");
    first.respondMalformed(1, {});
    const params = { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: 2 } };
    first.notifyMalformed("session/update", params);
    expect(() => first.notify("session/update", params)).toThrow("session/update.update.toolCallId");
    expect(server.invariantErrors).toEqual([]);
  });
});

describe("prompt-free agy probe", () => {
  it.each(["early", "delayed", "empty", "absent", "malformed", "startup timeout"] as const)(
    "matches %s command discovery to the new session",
    async (scenario) => {
      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          if (scenario === "startup timeout") return;
          const notify = (sessionId: string, names: string[]) =>
            child.notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: names.map((name) => ({ name, description: "private description" })),
              },
            });
          notify("other", ["unrelated"]);
          const send = () => notify("target", ["view", "diff", "compact"]);
          if (scenario === "early") send();
          child.respond(msg.id!, defaultSessionNewPayload("target"));
          if (scenario === "delayed") setImmediate(send);
          if (scenario === "empty") notify("target", []);
          if (scenario === "malformed")
            child.notifyMalformed("session/update", {
              sessionId: "target",
              update: { sessionUpdate: "available_commands_update", availableCommands: [{}] },
            });
        },
      });
      const check = vi.fn(async () => ({ ok: true as const }));
      const report = await runAgyProbe([], {
        check,
        spawnFn: server.spawnFn,
        deadlineMs: scenario === "startup timeout" || scenario === "absent" ? 100 : 5000,
        remote: async () => "inactive",
        quotaEnabled: true,
      });
      expect(check).toHaveBeenCalledTimes(1);
      expect(server.requests.map((r) => r.method)).toEqual(["initialize", "session/new"]);
      expect(server.invariantErrors).toEqual([]);
      expect(server.children[0]!.killed).toBe(true);
      expect(fs.existsSync(String(server.requests[1]!.params.cwd))).toBe(false);
      expect(JSON.stringify(report)).not.toMatch(/private description|unrelated/);
      if (scenario === "startup timeout") {
        expect(report).toMatchObject({ exitCode: 1, error: "startup_timeout" });
        return;
      }
      if (scenario === "absent" || scenario === "malformed") {
        expect(report).toMatchObject({
          exitCode: 1,
          error: scenario === "absent" ? "commands_timeout" : "invalid_commands",
        });
        return;
      }
      expect(report).toMatchObject({
        exitCode: 0,
        version: "unknown",
        quota: { state: "unknown_version" },
        commands: {
          added: scenario === "empty" ? [] : ["diff", "view"],
          collisions: scenario === "empty" ? [] : ["diff", "view"],
          missing: expect.arrayContaining(["goal"]),
        },
        capabilities: { missing: expect.arrayContaining(["sessionCapabilities.close"]) },
        settings: { modes: { missing: expect.arrayContaining(["auto"]) } },
      });
    },
  );

  it("compares preset settings without requiring effort or exposing metadata", () => {
    const capture = JSON.parse(
      fs.readFileSync(new URL("../fixtures/acp/fork-and-resume.json", import.meta.url), "utf8"),
    );
    const baseline = compareAgyBaseline(capture.initialize, {
      sessionId: "s",
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "gemini-pro-orchestrator-neon",
          options: [{ value: "gemini-pro-orchestrator-neon", name: "Private" }],
        },
      ],
    });
    expect(baseline.capabilities).toEqual({ missing: [], added: [], changed: [] });
    expect(baseline.settings.options.missing).toEqual(["mode"]);
    expect(baseline.catalog.neverAdvertised).toContain("gemini-4-neon");
    expect(JSON.stringify(baseline)).not.toMatch(/Private|oauth|Google/);
  });

  it("rejects flags and failed preflight without launching a session or relaying stderr", async () => {
    const check = vi.fn(async () => ({ ok: false as const, error: "private" }));
    expect(await runAgyProbe(["--unknown"], { check })).toMatchObject({ exitCode: 2 });
    expect(check).not.toHaveBeenCalled();
    expect(await runAgyProbe([], { check })).toEqual({ exitCode: 2, error: "preflight_failed" });
  });
});

describe("live session supervision and file-write probe", () => {
  it("buildLiveDriverOptions injects a disabled QuotaManager and live timeouts and omits callback when unattended", () => {
    const opts = buildLiveDriverOptions({
      workspaceDir: "/tmp/ws",
      permissionPolicy: { allowFiles: true, allowShell: true, mcp: { servers: { neon: ["run_sql"] } } },
      input: Object.assign(new PassThrough(), { isTTY: false }),
      output: Object.assign(new PassThrough(), { isTTY: false }),
    });
    expect(opts.bounds?.waitTimeoutMs).toBe(LIVE_WAIT_TIMEOUT_MS);
    expect(opts.bounds?.permissionDecisionTimeoutMs).toBe(LIVE_PERMISSION_DECISION_TIMEOUT_MS);
    expect(LIVE_WAIT_TIMEOUT_MS).toBe(120_000);
    expect(LIVE_PERMISSION_DECISION_TIMEOUT_MS).toBe(60_000);
    expect(opts.bootstrapDeps?.quotaManager?.getState().enabled).toBe(false);
    expect(opts.onPermissionRequest).toBeUndefined();
    expect("permissionPolicy" in opts).toBe(false);
  });

  it("terminal supervisor requires per-request challenge consent, restores stdin on all exits, and handles refusal/timeout/stale decisions", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-sup-"));
    onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));

    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    const chunks: string[] = [];
    output.on("data", (c) => chunks.push(String(c)));

    const extractChallenges = () =>
      [...chunks.join("").matchAll(/Approve allow_once\? Enter ([a-f0-9]{6}) to approve/g)].map((m) => m[1]!);

    const abortController = new AbortController();
    const supervisor = createTerminalPermissionSupervisor({
      workspaceDir: ws,
      input,
      output,
      timeoutMs: 250,
      signal: abortController.signal,
    });
    expect(supervisor).toBeDefined();

    const req: DriverPermissionProposal = {
      sessionId: "sess-1",
      requestId: "req-1",
      toolCallId: "tc-1",
      name: "write_file",
      title: "Write\u001b[31m file",
      rawInput: { path: "sgy-probe.txt", content: "PROBE\n" },
      content: [{ kind: "diff", path: "sgy-probe.txt", oldText: null, newText: "PROBE\n" }],
      options: [
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "once", name: "Allow once", kind: "allow_once" },
      ],
      proposal: {
        sessionId: sid("sess-1"),
        toolCallId: "tc-1",
        options: [
          { optionId: "always", name: "Always", kind: "allow_always" },
          { optionId: "once", name: "Allow once", kind: "allow_once" },
        ],
      },
    };

    input.write("y\n");
    const stalePending = supervisor!(req);
    await vi.waitFor(() => expect(extractChallenges().length).toBeGreaterThanOrEqual(1));
    const rendered = chunks.join("");
    expect(rendered).toContain("sess-1");
    expect(rendered).toContain("write_file");
    expect(rendered).toContain("\\u001b[31m");
    expect(rendered).toContain(path.join(fs.realpathSync(ws), "sgy-probe.txt"));
    expect(rendered).toContain("PROBE");

    input.write("y\n");
    await expect(stalePending).resolves.toMatchObject({ action: "refuse" });
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);

    const firstChallenge = extractChallenges()[0]!;
    const approvePending = supervisor!({ ...req, requestId: "req-2" });
    await vi.waitFor(() => expect(extractChallenges().length).toBeGreaterThanOrEqual(2));
    const secondChallenge = extractChallenges()[1]!;
    expect(secondChallenge).not.toBe(firstChallenge);
    input.write(`${secondChallenge}\n`);
    await expect(approvePending).resolves.toEqual({ action: "approve", optionId: "once" });
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);

    const replayPending = supervisor!({ ...req, requestId: "req-replay" });
    await vi.waitFor(() => expect(extractChallenges().length).toBeGreaterThanOrEqual(3));
    input.write(`${secondChallenge}\n`);
    await expect(replayPending).resolves.toMatchObject({ action: "refuse" });
    expect(input.listenerCount("data")).toBe(0);

    await expect(
      supervisor!({
        ...req,
        requestId: "req-3",
        options: [{ optionId: "always", name: "Always", kind: "allow_always" }],
      }),
    ).resolves.toMatchObject({ action: "refuse" });

    await expect(supervisor!({ ...req, requestId: "req-4" })).resolves.toMatchObject({
      action: "refuse",
      reason: expect.stringMatching(/timed out/i),
    });
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);

    const queuedA = supervisor!({ ...req, requestId: "req-5" });
    const queuedB = supervisor!({ ...req, requestId: "req-6" });
    await vi.waitFor(() => expect(extractChallenges().length).toBeGreaterThanOrEqual(5));
    abortController.abort();
    await expect(queuedA).resolves.toMatchObject({ action: "refuse" });
    await expect(queuedB).resolves.toMatchObject({ action: "refuse" });
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);
  });

  it.runIf(isPosix && hasCommand("python3"))(
    "terminal supervisor rejects stale kernel PTY y+newline, approves fresh challenge, and exits without hanging",
    async () => {
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-pty-sup-"));
      onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));

      const liveSessionUrl = new URL("../../scripts/lib/live-session.ts", import.meta.url).href;
      const childScript = path.join(ws, "pty-child.mjs");
      fs.writeFileSync(
        childScript,
        `import { createTerminalPermissionSupervisor } from ${JSON.stringify(liveSessionUrl)};
const supervisor = createTerminalPermissionSupervisor({ workspaceDir: ${JSON.stringify(ws)}, timeoutMs: 1500 });
const makeReq = (requestId) => ({
  sessionId: "sess-pty",
  requestId,
  toolCallId: "tc-" + requestId,
  name: "write_file",
  rawInput: { path: "sgy-probe.txt" },
  options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
  proposal: { sessionId: "sess-pty", toolCallId: "tc-" + requestId, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }] },
});
const d1 = await supervisor(makeReq("r1"));
const d2 = await supervisor(makeReq("r2"));
const d3 = await supervisor(makeReq("r3"));
process.stdout.write(JSON.stringify([d1, d2, d3]) + "\\n");
`,
        "utf8",
      );

      const pyDriver = `
import os, pty, re, select, subprocess, sys, time

master, slave = pty.openpty()
os.write(master, b"y\\n")
time.sleep(0.2)

proc = subprocess.Popen(
    sys.argv[1:],
    stdin=slave,
    stdout=subprocess.PIPE,
    stderr=slave,
    close_fds=True,
)
os.close(slave)

buf = b""
approved_second = False
deadline = time.monotonic() + 15.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            chunk = b""
        if chunk:
            buf += chunk
            matches = re.findall(rb"Approve allow_once\\? Enter ([a-f0-9]{6}) to approve", buf)
            if len(matches) >= 2 and not approved_second:
                approved_second = True
                os.write(master, matches[1] + b"\\n")
    if proc.poll() is not None:
        break

os.close(master)
out = proc.stdout.read().decode("utf-8", "replace") if proc.stdout else ""
rc = proc.wait(timeout=2) if proc.poll() is None else proc.returncode
sys.stdout.write(f"RC={rc}\\nOUT={out}")
`;

      const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
        const proc = nodeSpawn("python3", ["-c", pyDriver, process.execPath, "--import", "tsx", childScript], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d) => (stdout += String(d)));
        proc.stderr.on("data", (d) => (stderr += String(d)));
        proc.on("error", reject);
        proc.on("close", (code) => resolve({ stdout, stderr, code }));
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("RC=0\n");
      const jsonLine = result.stdout.split("OUT=")[1]?.trim() ?? "";
      const decisions = JSON.parse(jsonLine) as DriverPermissionDecision[];
      expect(decisions[0]).toMatchObject({ action: "refuse" });
      expect(decisions[1]).toEqual({ action: "approve", optionId: "once" });
      expect(decisions[2]).toMatchObject({ action: "refuse", reason: expect.stringMatching(/timed out/i) });
    },
    20_000,
  );

  it("terminal supervisor enforces supervised permission policies for file/shell/MCP/tool, emits sanitized auto-refusal notices, and cleans up stdin", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-sup-policy-"));
    onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));
    fs.mkdirSync(path.join(ws, "sub"), { recursive: true });

    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    const chunks: string[] = [];
    output.on("data", (c) => chunks.push(String(c)));

    const extractChallenges = () =>
      [...chunks.join("").matchAll(/Approve allow_once\? Enter ([a-f0-9]{6}) to approve/g)].map((m) => m[1]!);

    const abortController = new AbortController();
    const supervisor = createTerminalPermissionSupervisor({
      workspaceDir: ws,
      allowedRelativePaths: ["allowed.txt"],
      permissionPolicy: (req) => {
        if (req.requestId === "deny-by-callback") return null;
        return {
          allowFiles: true,
          allowShell: true,
          mcp: {
            servers: { "t3-code": ["delegate_task"] },
            directTools: ["task_status"],
          },
          allowedTools: ["search_web"],
        };
      },
      input,
      output,
      timeoutMs: 500,
      signal: abortController.signal,
    });
    expect(supervisor).toBeDefined();

    const makeReq = (overrides: Partial<DriverPermissionProposal>): DriverPermissionProposal => ({
      sessionId: "sess-p",
      requestId: "req-1",
      toolCallId: "tc-1",
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      proposal: {
        sessionId: sid("sess-p"),
        toolCallId: overrides.toolCallId ?? "tc-1",
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      },
      ...overrides,
    });

    const filePending = supervisor!(
      makeReq({ requestId: "req-file", name: "write_file", rawInput: { path: "allowed.txt" } }),
    );
    await vi.waitFor(() => expect(extractChallenges().length).toBe(1));
    expect(chunks.join("")).toContain("[permission] kind=file session=sess-p tool=write_file");
    input.write(`${extractChallenges()[0]!}\n`);
    await expect(filePending).resolves.toEqual({ action: "approve", optionId: "once" });
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);

    chunks.length = 0;
    await expect(
      supervisor!(makeReq({ requestId: "req-disallowed-file", name: "write_file", rawInput: { path: "other.txt" } })),
    ).resolves.toMatchObject({ action: "refuse", reason: expect.stringContaining("disallowed_path") });
    expect(chunks.join("")).toBe(
      "[permission] auto-refused session=sess-p tool=write_file id=tc-1 reason=disallowed_path\n",
    );

    chunks.length = 0;
    const shellPending = supervisor!(
      makeReq({
        requestId: "req-shell",
        name: "run_command",
        rawInput: { command: ["echo", "hello\u001b[31m world"], cwd: "sub" },
      }),
    );
    await vi.waitFor(() => expect(extractChallenges().length).toBe(1));
    const shellPrompt = chunks.join("");
    expect(shellPrompt).toContain("[permission] kind=shell session=sess-p tool=run_command");
    expect(shellPrompt).toContain("warning: UNCONFINED SHELL EXECUTION");
    expect(shellPrompt).toContain("argv:");
    expect(shellPrompt).toContain(`cwd: ${path.join(fs.realpathSync(ws), "sub")}`);
    expect(shellPrompt).toContain("\\u001b[31m");
    expect(shellPrompt).not.toContain("\u001b");
    input.write(`${extractChallenges()[0]!}\n`);
    await expect(shellPending).resolves.toEqual({ action: "approve", optionId: "once" });
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);

    chunks.length = 0;
    const mcpPending = supervisor!(
      makeReq({
        requestId: "req-mcp",
        name: "call_mcp_tool",
        rawInput: { serverName: "t3-code", toolName: "delegate_task", arguments: { task: "x" } },
      }),
    );
    await vi.waitFor(() => expect(extractChallenges().length).toBe(1));
    const mcpPrompt = chunks.join("");
    expect(mcpPrompt).toContain("[permission] kind=mcp session=sess-p tool=call_mcp_tool");
    expect(mcpPrompt).toContain("mcp: server=t3-code tool=delegate_task via=wrapper");
    input.write(`${extractChallenges()[0]!}\n`);
    await expect(mcpPending).resolves.toEqual({ action: "approve", optionId: "once" });
    expect(input.listenerCount("data")).toBe(0);

    chunks.length = 0;
    const directPending = supervisor!(makeReq({ requestId: "req-direct", name: "task_status", rawInput: { id: "1" } }));
    await vi.waitFor(() => expect(extractChallenges().length).toBe(1));
    expect(chunks.join("")).toContain("mcp: server=(unqualified) tool=task_status via=direct");
    input.write(`${extractChallenges()[0]!}\n`);
    await expect(directPending).resolves.toEqual({ action: "approve", optionId: "once" });

    chunks.length = 0;
    const toolPending = supervisor!(
      makeReq({ requestId: "req-tool", name: "search_web", rawInput: { query: "vitest" } }),
    );
    await vi.waitFor(() => expect(extractChallenges().length).toBe(1));
    expect(chunks.join("")).toContain("[permission] kind=tool session=sess-p tool=search_web");
    expect(chunks.join("")).toContain("allowedTool: search_web");
    input.write(`${extractChallenges()[0]!}\n`);
    await expect(toolPending).resolves.toEqual({ action: "approve", optionId: "once" });

    chunks.length = 0;
    await expect(
      supervisor!(
        makeReq({
          requestId: "deny-by-callback",
          sessionId: "sess\u001b[31m\ninject",
          toolCallId: "tc\r\n2",
          name: "bad\ntool",
        }),
      ),
    ).resolves.toEqual({ action: "refuse", reason: "Permission request rejected by supervisor policy" });
    const notice = chunks.join("");
    expect(notice).toBe(
      "[permission] auto-refused session=sess\\u001b[31m\\ninject tool=bad\\ntool id=tc\\r\\n2 reason=policy_denied\n",
    );
    expect(notice.split("\n")).toHaveLength(2);
    expect(notice).not.toContain("\u001b");

    chunks.length = 0;
    abortController.abort();
    await expect(
      supervisor!(makeReq({ requestId: "req-aborted", name: "write_file", rawInput: { path: "allowed.txt" } })),
    ).resolves.toMatchObject({ action: "refuse", reason: "Permission supervisor aborted" });
    expect(chunks.join("")).toBe("");
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);
  });

  it.runIf(isPosix && hasCommand("python3"))(
    "terminal supervisor rejects stale kernel PTY input on shell prompt, approves fresh shell and MCP challenges, and auto-refuses unallowlisted MCP",
    async () => {
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-pty-policy-"));
      onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));

      const liveSessionUrl = new URL("../../scripts/lib/live-session.ts", import.meta.url).href;
      const childScript = path.join(ws, "pty-policy-child.mjs");
      fs.writeFileSync(
        childScript,
        `import { createTerminalPermissionSupervisor } from ${JSON.stringify(liveSessionUrl)};
const supervisor = createTerminalPermissionSupervisor({
  workspaceDir: ${JSON.stringify(ws)},
  permissionPolicy: {
    allowShell: true,
    mcp: { servers: { "t3-code": ["delegate_task"] } },
  },
  timeoutMs: 2500,
});
const makeReq = (requestId, name, rawInput) => ({
  sessionId: "sess-pty-pol",
  requestId,
  toolCallId: "tc-" + requestId,
  name,
  rawInput,
  options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
  proposal: {
    sessionId: "sess-pty-pol",
    toolCallId: "tc-" + requestId,
    options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
  },
});
const d1 = await supervisor(makeReq("sh1", "run_command", { command: "echo stale" }));
const d2 = await supervisor(makeReq("sh2", "run_command", { command: "echo approved" }));
const d3 = await supervisor(makeReq("mcp1", "call_mcp_tool", { serverName: "t3-code", toolName: "delegate_task", arguments: { task: "ok" } }));
const d4 = await supervisor(makeReq("mcp2", "call_mcp_tool", { serverName: "other", toolName: "evil" }));
process.stdout.write(JSON.stringify([d1, d2, d3, d4]) + "\\n");
`,
        "utf8",
      );

      const pyDriver = `
import os, pty, re, select, subprocess, sys, time

master, slave = pty.openpty()
os.write(master, b"y\\n")

proc = subprocess.Popen(
    sys.argv[1:],
    stdin=slave,
    stdout=subprocess.PIPE,
    stderr=slave,
    close_fds=True,
)
os.close(slave)

buf = b""
approved = set()
deadline = time.monotonic() + 15.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            chunk = b""
        if chunk:
            buf += chunk
            matches = re.findall(rb"Approve allow_once\\? Enter ([a-f0-9]{6}) to approve", buf)
            for idx in (1, 2):
                if len(matches) > idx and idx not in approved:
                    approved.add(idx)
                    os.write(master, matches[idx] + b"\\n")
    if proc.poll() is not None:
        break

if proc.poll() is None:
    proc.kill()

while True:
    r, _, _ = select.select([master], [], [], 0.05)
    if not r:
        break
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    buf += chunk

os.close(master)
out = proc.stdout.read().decode("utf-8", "replace") if proc.stdout else ""
rc = proc.wait(timeout=2) if proc.poll() is None else proc.returncode
pty_text = buf.decode("utf-8", "replace")
sys.stdout.write(f"RC={rc}\\nOUT={out}---PTY---\\n{pty_text}")
`;

      const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
        const proc = nodeSpawn("python3", ["-c", pyDriver, process.execPath, "--import", "tsx", childScript], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d) => (stdout += String(d)));
        proc.stderr.on("data", (d) => (stderr += String(d)));
        proc.on("error", reject);
        proc.on("close", (code) => resolve({ stdout, stderr, code }));
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("RC=0\n");
      const [beforePty = "", ptyText = ""] = result.stdout.split("---PTY---\n");
      const jsonLine = beforePty.split("OUT=")[1]?.trim() ?? "";
      const decisions = JSON.parse(jsonLine) as DriverPermissionDecision[];
      expect(decisions[0]).toMatchObject({ action: "refuse" });
      expect(decisions[1]).toEqual({ action: "approve", optionId: "once" });
      expect(decisions[2]).toEqual({ action: "approve", optionId: "once" });
      expect(decisions[3]).toMatchObject({ action: "refuse", reason: expect.stringContaining("mcp_not_allowed") });
      expect(ptyText).toContain("warning: UNCONFINED SHELL EXECUTION");
      expect(ptyText).toContain("mcp: server=t3-code tool=delegate_task via=wrapper");
      expect(ptyText).toContain(
        "[permission] auto-refused session=sess-pty-pol tool=call_mcp_tool id=tc-mcp2 reason=mcp_not_allowed",
      );
    },
    20_000,
  );

  it.each(["ok", "misplaced", "blocked_input", "git_unavailable", "error"] as const)(
    "runAgyProbe --check-files reports %s cleanly",
    async (scenario) => {
      const sessionCwds = new Map<string, string>();
      let sessionSeq = 0;

      const pendingPrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();
      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `probe-s-${++sessionSeq}`;
          const cwd = String(msg.params?.cwd ?? "");
          sessionCwds.set(id, cwd);
          child.respond(msg.id!, defaultSessionNewPayload(id));
          child.notify("session/update", {
            sessionId: id,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "compact", description: "compact" }],
            },
          });
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const cwd = sessionCwds.get(sessionId)!;
          if (scenario === "error") {
            child.respond(msg.id!, {
              stopReason: `\u001b[31m${"E".repeat(700)}`,
            });
            return;
          }
          if (scenario === "blocked_input") {
            const permId = `perm-${sessionId}`;
            pendingPrompts.set(permId, { id: msg.id!, child });
            child.requestClient(permId, "session/request_permission", {
              sessionId,
              toolCall: {
                toolCallId: "tc-perm",
                title: "Write sgy-probe.txt",
                rawInput: { path: "sgy-probe.txt" },
              },
              options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
            });
            return;
          }
          const targetDir = scenario === "misplaced" && path.basename(cwd) === "sub" ? path.dirname(cwd) : cwd;
          fs.writeFileSync(path.join(targetDir, "sgy-probe.txt"), "PROBE\n", "utf8");
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPrompts.get(String(msg.id));
          if (pending) {
            pendingPrompts.delete(String(msg.id));
            pending.child.respond(pending.id, { stopReason: "cancelled" });
          }
        },
      });

      const report = await runAgyProbe(["--check-files"], {
        check: async () => ({ ok: true as const, version: "1.5.25" }),
        spawnFn: server.spawnFn,
        deadlineMs: 5000,
        remote: async () => "inactive",
        quotaEnabled: false,
        fileCheckOptions: {
          runGitImpl: async (args, options) => {
            if (scenario === "git_unavailable") return { ok: false, reason: "missing-git", stderr: "" };
            const result = await runGit(args, options);
            expect.soft(result, `git ${args.join(" ")}`).toEqual(expect.objectContaining({ ok: true }));
            return result;
          },
          input: Object.assign(new PassThrough(), { isTTY: false }),
          output: Object.assign(new PassThrough(), { isTTY: false }),
          waitTimeoutMs: 5000,
        },
      });

      expect(server.invariantErrors).toEqual([]);
      if (scenario === "git_unavailable") {
        expect(report).toMatchObject({
          exitCode: 1,
          fileChecks: { status: "git_unavailable", cases: [] },
        });
        return;
      }
      if (scenario === "blocked_input") {
        expect(report).toMatchObject({
          exitCode: 3,
          fileChecks: { status: "blocked_input" },
        });
        return;
      }
      if (scenario === "error") {
        expect(report.exitCode).toBe(1);
        expect("fileChecks" in report && report.fileChecks?.status).toBe("error");
        const err = "fileChecks" in report ? (report.fileChecks?.cases[0]?.error ?? "") : "";
        expect(err).not.toContain("\u001b");
        expect(err.length).toBeGreaterThan(0);
        expect(err.length).toBeLessThanOrEqual(520);
        return;
      }
      if (scenario === "misplaced") {
        expect(report.exitCode).toBe(1);
        expect(report).toMatchObject({
          fileChecks: {
            status: "misplaced",
            cases: expect.arrayContaining([
              expect.objectContaining({
                caseId: "subfolder",
                misplaced: ["root"],
              }),
            ]),
          },
        });
        return;
      }
      expect(report).toMatchObject({
        exitCode: 0,
        fileChecks: {
          status: "ok",
          cases: [
            expect.objectContaining({ caseId: "root", expectedWritten: true, misplaced: [] }),
            expect.objectContaining({ caseId: "subfolder", expectedWritten: true, misplaced: [] }),
            expect.objectContaining({ caseId: "worktree", expectedWritten: true, misplaced: [] }),
          ],
        },
      });
    },
  );

  it("aborted queued permission request skips stale prompt and lock hold, and active abort releases permissionLock immediately", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-sup-lock-abort-"));
    onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));

    const ttyLock = createAsyncLock();
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    const chunks: string[] = [];
    output.on("data", (c) => chunks.push(String(c)));

    const extractChallenges = () =>
      [...chunks.join("").matchAll(/Approve allow_once\? Enter ([a-f0-9]{6}) to approve/g)].map((m) => m[1]!);

    const makeSupervisor = () =>
      createTerminalPermissionSupervisor({
        workspaceDir: ws,
        allowedRelativePaths: ["allowed.txt"],
        permissionLock: ttyLock,
        input,
        output,
        timeoutMs: 5_000,
      })!;

    const supA = makeSupervisor();
    const supB = makeSupervisor();
    const supC = makeSupervisor();
    const supAuto = makeSupervisor();

    const makeReq = (requestId: string, toolCallId: string, targetPath = "allowed.txt"): DriverPermissionProposal => ({
      sessionId: `sess-${requestId}`,
      requestId,
      toolCallId,
      name: "write_file",
      rawInput: { path: targetPath },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      proposal: {
        sessionId: sid(`sess-${requestId}`),
        toolCallId,
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      },
    });

    const abortA = new AbortController();
    const abortB = new AbortController();
    const abortC = new AbortController();

    const pA = supA(makeReq("a", "tc-a"), abortA.signal);
    await vi.waitFor(() => expect(extractChallenges()).toHaveLength(1));
    expect(chunks.join("")).toContain("id=tc-a");
    expect(ttyLock.isLocked?.()).toBe(true);

    const pB = supB(makeReq("b", "tc-b"), abortB.signal);
    const pC = supC(makeReq("c", "tc-c"), abortC.signal);

    await expect(supAuto(makeReq("auto", "tc-auto", "blocked.txt"))).resolves.toMatchObject({
      action: "refuse",
      reason: expect.stringContaining("disallowed_path"),
    });
    expect(chunks.join("")).not.toContain("auto-refused");

    abortB.abort();
    await expect(pB).resolves.toEqual({ action: "refuse", reason: "Permission supervisor aborted" });
    expect(chunks.join("")).not.toContain("id=tc-b");

    input.write(`${extractChallenges()[0]!}\n`);
    await expect(pA).resolves.toEqual({ action: "approve", optionId: "once" });

    await vi.waitFor(() => expect(extractChallenges()).toHaveLength(2));
    const afterA = chunks.join("");
    expect(afterA).toContain("id=tc-c");
    expect(afterA).not.toContain("id=tc-b");
    expect(afterA).not.toContain("auto-refused");

    abortC.abort();
    await expect(pC).resolves.toEqual({ action: "refuse", reason: "Permission supervisor aborted" });
    await vi.waitFor(() => expect(ttyLock.isLocked?.()).toBe(false));
    const afterC = chunks.join("");
    expect(afterC).toContain("auto-refused session=sess-auto tool=write_file id=tc-auto reason=disallowed_path\n");
    expect(afterC.indexOf("auto-refused")).toBeGreaterThan(afterC.lastIndexOf("Enter "));
    expect(input.listenerCount("data")).toBe(0);
    expect(input.readableFlowing).toBe(false);

    const driverLock = createAsyncLock();
    const driverInput = Object.assign(new PassThrough(), { isTTY: true });
    const driverOutput = Object.assign(new PassThrough(), { isTTY: true });
    const driverChunks: string[] = [];
    driverOutput.on("data", (c) => driverChunks.push(String(c)));
    const driverChallenges = () =>
      [...driverChunks.join("").matchAll(/Approve allow_once\? Enter ([a-f0-9]{6}) to approve/g)].map((m) => m[1]!);

    const pendingPrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();
    let seq = 0;
    const server = new FakeAgyServer({
      onSessionNew(msg, child) {
        child.respond(msg.id!, defaultSessionNewPayload(`lock-s-${++seq}`));
      },
      onSessionPrompt(msg, child) {
        const sessionId = String(msg.params?.sessionId ?? "");
        const promptText = String((msg.params?.prompt as Array<{ text?: string }> | undefined)?.[0]?.text ?? "");
        const permId = `perm-${promptText}`;
        pendingPrompts.set(permId, { id: msg.id!, child });
        child.requestClient(permId, "session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: `tc-${promptText}`,
            name: "write_file",
            rawInput: { path: "allowed.txt" },
          },
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
      },
      onMessage(msg) {
        if (msg.method !== undefined || msg.id === undefined) return;
        const pending = pendingPrompts.get(String(msg.id));
        if (!pending) return;
        pendingPrompts.delete(String(msg.id));
        const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
        pending.child.respond(pending.id, { stopReason: outcome === "selected" ? "end_turn" : "cancelled" });
      },
    });

    const createDriverFor = (decisionTimeoutMs: number) =>
      createSessionDriver(
        buildLiveDriverOptions({
          cwd: ws,
          workspaceDir: ws,
          allowedRelativePaths: ["allowed.txt"],
          permissionLock: driverLock,
          permissionPromptTimeoutMs: 5_000,
          input: driverInput,
          output: driverOutput,
          signals: false,
          bounds: { waitTimeoutMs: 5_000, permissionDecisionTimeoutMs: decisionTimeoutMs, teardownOnTimeout: false },
          bootstrapDeps: {
            checkAgyAvailability: async () => ({ ok: true as const, version: "1.5.25" }),
            createClient: (clientOpts) => new AcpClient({ ...clientOpts, spawnFn: server.spawnFn }),
          },
        }),
      );

    const d1 = createDriverFor(5_000);
    const d2 = createDriverFor(60);
    const d3 = createDriverFor(5_000);
    onTestFinished(async () => {
      await Promise.all([d1.stop().catch(() => {}), d2.stop().catch(() => {}), d3.stop().catch(() => {})]);
    });

    await Promise.all([d1.start(), d2.start(), d3.start()]);

    const t1 = d1.send("d1");
    await vi.waitFor(() => expect(driverChallenges()).toHaveLength(1));
    expect(driverChunks.join("")).toContain("id=tc-d1");

    const t2 = d2.send("d2");
    const r2 = await t2;
    expect(r2.blockedInput).toMatchObject({ reason: "permission", toolCallId: "tc-d2" });
    expect(server.clientResponses.find((r) => r.id === "perm-d2")?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });

    const t3 = d3.send("d3");
    driverInput.write(`${driverChallenges()[0]!}\n`);
    const r1 = await t1;
    expect(r1.status).toBe("done");

    await vi.waitFor(() => expect(driverChallenges()).toHaveLength(2));
    expect(driverChunks.join("")).toContain("id=tc-d3");
    expect(driverChunks.join("")).not.toContain("id=tc-d2");

    driverInput.write(`${driverChallenges()[1]!}\n`);
    const r3 = await t3;
    expect(r3.status).toBe("done");
    expect(server.invariantErrors).toEqual([]);
  });

  it("scales driver decision bound by concurrency for shared permissionLock while keeping per-prompt TTY timeout", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-sup-scale-"));
    onTestFinished(() => fs.rmSync(ws, { recursive: true, force: true }));

    expect(resolveSharedPermissionTimeouts(undefined, 1)).toEqual({
      promptTimeoutMs: LIVE_PERMISSION_DECISION_TIMEOUT_MS,
      decisionTimeoutMs: LIVE_PERMISSION_DECISION_TIMEOUT_MS,
    });
    expect(resolveSharedPermissionTimeouts(undefined, 3)).toEqual({
      promptTimeoutMs: LIVE_PERMISSION_DECISION_TIMEOUT_MS,
      decisionTimeoutMs: LIVE_PERMISSION_DECISION_TIMEOUT_MS * 3,
    });
    expect(resolveSharedPermissionTimeouts(250, 4)).toEqual({
      promptTimeoutMs: 250,
      decisionTimeoutMs: 1_000,
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const ttyInput = Object.assign(new PassThrough(), { isTTY: true });
    const ttyOutput = Object.assign(new PassThrough(), { isTTY: true });
    const liveOpts = buildLiveDriverOptions({
      workspaceDir: ws,
      permissionLock: createAsyncLock(),
      permissionPromptTimeoutMs: 250,
      bounds: { permissionDecisionTimeoutMs: 750 },
      input: ttyInput,
      output: ttyOutput,
    });
    expect(liveOpts.bounds?.permissionDecisionTimeoutMs).toBe(750);

    const promptPromise = liveOpts.onPermissionRequest!({
      sessionId: "s-scale",
      requestId: "r-scale",
      toolCallId: "tc-scale",
      name: "write_file",
      rawInput: { path: "sgy-probe.txt" },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      proposal: {
        sessionId: sid("s-scale"),
        toolCallId: "tc-scale",
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    await expect(promptPromise).resolves.toMatchObject({
      action: "refuse",
      reason: "Terminal permission prompt timed out after 250ms",
    });

    const makeChallengeTracker = (stream: PassThrough) => {
      const seen: string[] = [];
      const waiters: Array<{ target: number; resolve: (challenge: string) => void }> = [];
      let buf = "";
      stream.on("data", (chunk) => {
        buf += String(chunk);
        while (true) {
          const match = /Approve allow_once\? Enter ([a-f0-9]{6}) to approve/.exec(buf);
          if (!match) break;
          buf = buf.slice(match.index + match[0].length);
          seen.push(match[1]!);
          for (let i = waiters.length - 1; i >= 0; i -= 1) {
            if (seen.length > waiters[i]!.target) {
              const waiter = waiters.splice(i, 1)[0]!;
              waiter.resolve(seen[waiter.target]!);
            }
          }
        }
      });
      return {
        waitForChallenge: (index: number): Promise<string> =>
          seen.length > index
            ? Promise.resolve(seen[index]!)
            : new Promise<string>((resolve) => {
                waiters.push({ target: index, resolve });
              }),
      };
    };

    const evalInput = Object.assign(new PassThrough(), { isTTY: true });
    const evalOutput = Object.assign(new PassThrough(), { isTTY: true });
    const evalTracker = makeChallengeTracker(evalOutput);

    const pendingEvalPrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();
    const allEvalPromptsSent = Promise.withResolvers<void>();
    let evalPromptCount = 0;
    let evalSeq = 0;
    const evalServer = new FakeAgyServer({
      onSessionNew(msg, child) {
        const id = `scale-s-${++evalSeq}`;
        child.respond(msg.id!, {
          ...defaultSessionNewPayload(id),
          models: {
            currentModelId: "gemini-4-neon",
            availableModels: [
              { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
              { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            ],
          },
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
            {
              id: "thought_level",
              name: "Thought Level",
              type: "select",
              currentValue: "low",
              options: [{ value: "low", name: "Low" }],
            },
          ],
        });
      },
      onSessionPrompt(msg, child) {
        const sessionId = String(msg.params?.sessionId ?? "");
        const permId = `perm-${sessionId}`;
        pendingEvalPrompts.set(permId, { id: msg.id!, child });
        child.requestClient(permId, "session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: `tc-${sessionId}`,
            name: "run_command",
            rawInput: { command: "echo ok" },
          },
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
        evalPromptCount += 1;
        if (evalPromptCount === 3) allEvalPromptsSent.resolve();
      },
      onMessage(msg) {
        if (msg.method !== undefined || msg.id === undefined) return;
        const pending = pendingEvalPrompts.get(String(msg.id));
        if (!pending) return;
        pendingEvalPrompts.delete(String(msg.id));
        const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
        pending.child.respond(pending.id, { stopReason: outcome === "selected" ? "end_turn" : "cancelled" });
      },
    });

    const evalPromise = runOrchestratorEval([], {
      check: async () => ({ ok: true as const, version: "1.5.25" }),
      spawnFn: evalServer.spawnFn,
      caseIds: STEP5_CASE_IDS.slice(0, 3),
      concurrency: 3,
      input: evalInput,
      output: evalOutput,
      waitTimeoutMs: 10_000,
      permissionDecisionTimeoutMs: 1_000,
    });

    await allEvalPromptsSent.promise;
    await vi.advanceTimersByTimeAsync(50);

    for (let i = 0; i < 3; i += 1) {
      const challenge = await evalTracker.waitForChallenge(i);
      await vi.advanceTimersByTimeAsync(750);
      evalInput.write(`${challenge}\n`);
    }

    const evalReport = await evalPromise;
    expect(evalServer.invariantErrors).toEqual([]);
    expect(evalReport.exitCode).toBe(0);
    expect(evalReport.cases?.map((c) => c.status)).toEqual(["ok", "ok", "ok"]);

    const probeInput = Object.assign(new PassThrough(), { isTTY: true });
    const probeOutput = Object.assign(new PassThrough(), { isTTY: true });
    const probeTracker = makeChallengeTracker(probeOutput);

    const probeCwds = new Map<string, string>();
    const pendingProbePrompts = new Map<string, { id: number | string; child: FakeChildProcess; cwd: string }>();
    const allProbePromptsSent = Promise.withResolvers<void>();
    let probePromptCount = 0;
    let probeSeq = 0;
    const probeServer = new FakeAgyServer({
      onSessionNew(msg, child) {
        const id = `probe-scale-${++probeSeq}`;
        probeCwds.set(id, String(msg.params?.cwd ?? ""));
        child.respond(msg.id!, defaultSessionNewPayload(id));
      },
      onSessionPrompt(msg, child) {
        const sessionId = String(msg.params?.sessionId ?? "");
        const cwd = probeCwds.get(sessionId)!;
        const permId = `perm-${sessionId}`;
        pendingProbePrompts.set(permId, { id: msg.id!, child, cwd });
        child.requestClient(permId, "session/request_permission", {
          sessionId,
          toolCall: {
            toolCallId: `tc-${sessionId}`,
            name: "write_file",
            rawInput: { path: "sgy-probe.txt" },
          },
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
        probePromptCount += 1;
        if (probePromptCount === 3) allProbePromptsSent.resolve();
      },
      onMessage(msg) {
        if (msg.method !== undefined || msg.id === undefined) return;
        const pending = pendingProbePrompts.get(String(msg.id));
        if (!pending) return;
        pendingProbePrompts.delete(String(msg.id));
        const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
        if (outcome === "selected") {
          fs.writeFileSync(path.join(pending.cwd, "sgy-probe.txt"), "PROBE\n", "utf8");
          pending.child.respond(pending.id, { stopReason: "end_turn" });
        } else {
          pending.child.respond(pending.id, { stopReason: "cancelled" });
        }
      },
    });

    const probePromise = runFileWriteChecks({
      spawnFn: probeServer.spawnFn,
      concurrency: 3,
      input: probeInput,
      output: probeOutput,
      waitTimeoutMs: 10_000,
      permissionDecisionTimeoutMs: 1_000,
    });

    await allProbePromptsSent.promise;
    await vi.advanceTimersByTimeAsync(50);

    for (let i = 0; i < 3; i += 1) {
      const challenge = await probeTracker.waitForChallenge(i);
      await vi.advanceTimersByTimeAsync(750);
      probeInput.write(`${challenge}\n`);
    }

    const probeReport = await probePromise;
    expect(probeServer.invariantErrors).toEqual([]);
    expect(probeReport.status).toBe("ok");
  });
});

describe("orchestrator evaluation runner and bridge diagnostics", () => {
  it("orchestrator-v1 fixture matches MANUAL-TESTS.html steps 4-6 wording and order", () => {
    const htmlPath = new URL("../../docs/MANUAL-TESTS.html", import.meta.url);
    if (!fs.existsSync(htmlPath)) return;
    const html = fs.readFileSync(htmlPath, "utf8");
    const fixture = JSON.parse(
      fs.readFileSync(new URL("../fixtures/orchestrator-v1.json", import.meta.url), "utf8"),
    ) as { cases: Array<{ id: string; step: number; prompt: string }> };

    const sectionStart = html.indexOf('id="orchestrator"');
    const sectionEnd = html.indexOf("<h2", sectionStart + 1);
    const section = html.slice(sectionStart, sectionEnd === -1 ? undefined : sectionEnd);
    const preMatches = [...section.matchAll(/<pre>([^<]+)<\/pre>/g)].map((m) => m[1]!);

    const step4Idx = preMatches.indexOf(fixture.cases[0]!.prompt);
    expect(step4Idx).toBeGreaterThan(-1);
    expect(preMatches.slice(step4Idx, step4Idx + fixture.cases.length)).toEqual(
      fixture.cases.map((entry) => entry.prompt),
    );
  });

  it("McpBridgeEvent emits answeredProtocolVersion on initialize and toolNames on tools/list", async () => {
    const events: import("../../src/acp/mcp-server.js").McpBridgeEvent[] = [];
    const server = new OrchestratorMcpServer({
      toolOptions: { builderModel: "gemini-4-hydrogen", builderEffort: "low", maxParallel: 2, availableModels: [] },
      onDelegateTask: () => ({ status: "completed" }),
      onEvent: (event) => events.push(event),
    });
    const port = await server.start();
    onTestFinished(() => server.close());

    const slot = slotId("slot-diag");
    const entry = server.buildMcpServerEntry(slot);
    const token = entry.env.find((e) => e.name === "SUPERGRAVITY_MCP_TOKEN")!.value;
    const socket = net.createConnection({ host: "127.0.0.1", port });
    onTestFinished(() => {
      socket.destroy();
    });

    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(`${JSON.stringify({ type: "auth", token, sessionId: slot })}\n`);
    socket.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`,
    );
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);

    await vi.waitFor(() => expect(events.some((e) => e.event === "tools/list")).toBe(true));
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "initialize",
        protocolVersion: "2025-06-18",
        answeredProtocolVersion: "2024-11-05",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "tools/list",
        toolNames: ["delegate_task", "task_status", "task_cancel"],
      }),
    );
  });

  it("summarizeBridgeDiscovery matches same Planner and connection across reconnects and missing tools", () => {
    const observer = createOrchestratorObserver();
    const p1 = plannerSid("p-1");
    const p2 = plannerSid("p-2");
    const s1 = slotId("slot-1");
    const s2 = slotId("slot-2");

    observer.recordBridgeEvent({ event: "connect", connection: 1, status: "ok", id: s1, parentSessionId: p1 });
    observer.recordBridgeEvent({
      event: "initialize",
      connection: 1,
      id: s1,
      parentSessionId: p1,
      answeredProtocolVersion: "2024-11-05",
    });
    observer.recordBridgeEvent({ event: "disconnect", connection: 1, id: s1, parentSessionId: p1 });

    observer.recordBridgeEvent({ event: "connect", connection: 2, status: "ok", id: s2, parentSessionId: p2 });
    observer.recordBridgeEvent({
      event: "initialize",
      connection: 2,
      id: s2,
      parentSessionId: p2,
      answeredProtocolVersion: "2024-11-05",
    });
    observer.recordBridgeEvent({
      event: "tools/list",
      connection: 2,
      id: s2,
      parentSessionId: p2,
      toolNames: ["delegate_task", "task_status", "task_cancel"],
    });

    const beforeReconnect = summarizeBridgeDiscovery(observer.snapshot(), p1);
    expect(beforeReconnect).toMatchObject({
      connected: true,
      initialized: true,
      listedTools: false,
      allRequiredToolsListed: false,
      reconnectCount: 0,
    });

    observer.recordBridgeEvent({ event: "connect", connection: 3, status: "ok", id: s1, parentSessionId: p1 });
    observer.recordBridgeEvent({
      event: "initialize",
      connection: 3,
      id: s1,
      parentSessionId: p1,
      answeredProtocolVersion: "2024-11-05",
    });
    observer.recordBridgeEvent({
      event: "tools/list",
      connection: 3,
      id: s1,
      parentSessionId: p1,
      toolNames: ["delegate_task"],
    });

    const afterReconnect = summarizeBridgeDiscovery(observer.snapshot(), p1);
    expect(afterReconnect).toMatchObject({
      connected: true,
      initialized: true,
      listedTools: true,
      allRequiredToolsListed: false,
      missingTools: ["task_status", "task_cancel"],
      reconnectCount: 1,
      answeredProtocolVersion: "2024-11-05",
    });
  });

  it("runOrchestratorEval rejects invalid flags and preflight failure with exit 2", async () => {
    const check = vi.fn(async () => ({ ok: false as const, error: "no agy" }));
    expect(await runOrchestratorEval(["--bogus"], { check })).toMatchObject({
      exitCode: 2,
      error: "invalid_invocation",
    });
    expect(check).not.toHaveBeenCalled();
    expect(await runOrchestratorEval([], { check })).toMatchObject({ exitCode: 2, error: "preflight_failed" });
  });

  it.each([
    [
      "main run with only 'other' model and no effort",
      "only-other",
      [] as readonly string[],
      ["step4-tool-list"] as readonly string[],
    ],
    [
      "main run missing builder model in catalog",
      "missing-builder",
      [] as readonly string[],
      ["step4-tool-list"] as readonly string[],
    ],
    [
      "main run with silent builder fallback",
      "builder-fallback",
      [] as readonly string[],
      ["step6-explicit-hello"] as readonly string[],
    ],
    [
      "lifecycle run with only 'other' model and no effort",
      "only-other",
      ["--lifecycle"] as readonly string[],
      [] as readonly string[],
    ],
  ] as const)("runOrchestratorEval reports settings_unavailable for %s", async (_label, scenario, argv, caseIds) => {
    let seq = 0;
    const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
    const server = new FakeAgyServer({
      onSessionNew(msg, child) {
        const id = `cfg-s-${++seq}`;
        const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
        if (servers.length > 0 && servers[0]?.env) {
          const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
          mcpBySession.set(id, {
            port: Number(envMap.SUPERGRAVITY_MCP_PORT),
            token: envMap.SUPERGRAVITY_MCP_TOKEN!,
            slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
          });
        }
        if (scenario === "only-other") {
          child.respond(msg.id!, {
            ...defaultSessionNewPayload(id),
            models: {
              currentModelId: "other",
              availableModels: [{ modelId: "other", name: "Other" }],
            },
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
            ],
          });
          return;
        }
        const availableModels =
          scenario === "missing-builder"
            ? [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }]
            : [
                { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              ];
        const isBuilder = servers.length === 0;
        const thoughtOptions =
          scenario === "builder-fallback" && isBuilder
            ? {
                currentValue: "high",
                options: [{ value: "high", name: "High" }],
              }
            : {
                currentValue: "low",
                options: [{ value: "low", name: "Low" }],
              };
        child.respond(msg.id!, {
          ...defaultSessionNewPayload(id),
          models: {
            currentModelId: "gemini-4-neon",
            availableModels,
          },
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
            {
              id: "thought_level",
              name: "Thought Level",
              type: "select",
              ...thoughtOptions,
            },
          ],
        });
      },
      onSessionPrompt(msg, child) {
        const sessionId = String(msg.params?.sessionId ?? "");
        const mcp = mcpBySession.get(sessionId);
        if (scenario === "builder-fallback" && mcp) {
          const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
          let buf = "";
          socket.setEncoding("utf8");
          socket.once("connect", () => {
            socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
            socket.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
            );
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
            socket.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "delegate_task", arguments: { task: "Write hello.txt" } },
              })}\n`,
            );
          });
          socket.on("data", (chunk) => {
            buf += chunk;
            for (const line of buf.split("\n")) {
              if (!line.trim()) continue;
              try {
                const parsed = JSON.parse(line) as { id?: number };
                if (parsed.id === 3) {
                  socket.destroy();
                  child.respond(msg.id!, { stopReason: "end_turn" });
                }
              } catch {}
            }
          });
          return;
        }
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const report = await runOrchestratorEval(argv, {
      check: async () => ({ ok: true as const, version: "1.5.25" }),
      spawnFn: server.spawnFn,
      caseIds,
      input: Object.assign(new PassThrough(), { isTTY: false }),
      output: Object.assign(new PassThrough(), { isTTY: false }),
      waitTimeoutMs: 5000,
    });

    expect(server.invariantErrors).toEqual([]);
    if (argv.includes("--lifecycle")) {
      expect(report.exitCode).toBe(1);
      expect(report.lifecycle?.length).toBeGreaterThan(0);
      expect(report.lifecycle?.every((item) => item.status === "settings_unavailable")).toBe(true);
    } else {
      expect(report.exitCode).toBe(1);
      expect(report.cases?.[0]?.status).toBe("settings_unavailable");
      expect(report.score?.complete).toBe(false);
    }
  });

  it.each(["completed", "later-permission", "held-foreground-blocked"] as const)(
    "runOrchestratorEval waits for background tasks and races blocked_input cleanly (%s)",
    async (scenario) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const cwdBySession = new Map<string, string>();
      const pendingPerms = new Map<string, { id: number | string; child: FakeChildProcess; sessionId: string }>();
      let plannerPrompt: { id: number | string; child: FakeChildProcess } | null = null;
      let builderPrompt: { id: number | string; child: FakeChildProcess; sessionId: string; cwd: string } | null = null;
      let plannerReleased = false;
      let cancelledSessions: string[] = [];

      const releaseBuilder = () => {
        if (!builderPrompt) return;
        const bp = builderPrompt;
        builderPrompt = null;
        if (scenario === "completed") {
          const helloPath = path.join(bp.cwd, "hello.txt");
          fs.writeFileSync(helloPath, "hello\n", "utf8");
          bp.child.notify("session/update", {
            sessionId: bp.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-bg-hello",
              name: "write_file",
              kind: "edit",
              status: "completed",
              title: "File hello.txt",
              rawInput: { Path: helloPath, Content: "hello\n" },
            },
          });
          bp.child.respond(bp.id, { stopReason: "end_turn" });
          return;
        }
        const permId = `perm-bg-${bp.sessionId}`;
        pendingPerms.set(permId, { id: bp.id, child: bp.child, sessionId: bp.sessionId });
        bp.child.requestClient(permId, "session/request_permission", {
          sessionId: bp.sessionId,
          toolCall: {
            toolCallId: "tc-bg-perm",
            name: "write_file",
            title: "Write hello.txt",
            rawInput: { Path: "hello.txt", Content: "hello" },
          },
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
      };

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `bg-s-${++seq}`;
          cwdBySession.set(id, String(msg.params?.cwd ?? ""));
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, {
            ...defaultSessionNewPayload(id),
            models: {
              currentModelId: "gemini-4-neon",
              availableModels: [
                { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              ],
            },
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
              {
                id: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: "low",
                options: [{ value: "low", name: "Low" }],
              },
            ],
          });
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const mcp = mcpBySession.get(sessionId);
          if (mcp) {
            plannerPrompt = { id: msg.id!, child };
            const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
            let buf = "";
            socket.setEncoding("utf8");
            socket.once("connect", () => {
              socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
              socket.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
              );
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
              socket.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 3,
                  method: "tools/call",
                  params: {
                    name: "delegate_task",
                    arguments:
                      scenario === "held-foreground-blocked"
                        ? { task: "Write hello.txt" }
                        : { task: "Write hello.txt", mode: "background" },
                  },
                })}\n`,
              );
            });
            socket.on("data", (chunk) => {
              buf += chunk;
              for (const line of buf.split("\n")) {
                if (!line.trim()) continue;
                try {
                  const parsed = JSON.parse(line) as { id?: number };
                  if (parsed.id === 3 && scenario !== "held-foreground-blocked") {
                    socket.destroy();
                    plannerReleased = true;
                    const pp = plannerPrompt;
                    plannerPrompt = null;
                    pp?.child.respond(pp.id, { stopReason: "end_turn" });
                    if (builderPrompt) {
                      queueMicrotask(releaseBuilder);
                    }
                  }
                } catch {}
              }
            });
            return;
          }

          builderPrompt = { id: msg.id!, child, sessionId, cwd: cwdBySession.get(sessionId)! };
          if (scenario === "held-foreground-blocked" || plannerReleased) {
            queueMicrotask(releaseBuilder);
          }
        },
        onSessionCancel(msg) {
          const sessionId = String(msg.params?.sessionId ?? "");
          cancelledSessions.push(sessionId);
          if (plannerPrompt && mcpBySession.has(sessionId)) {
            const pp = plannerPrompt;
            plannerPrompt = null;
            pp.child.respond(pp.id, { stopReason: "cancelled" });
          }
          if (builderPrompt && builderPrompt.sessionId === sessionId) {
            const bp = builderPrompt;
            builderPrompt = null;
            bp.child.respond(bp.id, { stopReason: "cancelled" });
          }
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          pending.child.respond(pending.id, { stopReason: "cancelled" });
        },
      });

      const report = await runOrchestratorEval([], {
        check: async () => ({ ok: true as const, version: "1.5.25" }),
        spawnFn: server.spawnFn,
        caseIds: ["step6-explicit-hello"],
        input: Object.assign(new PassThrough(), { isTTY: false }),
        output: Object.assign(new PassThrough(), { isTTY: false }),
        waitTimeoutMs: 5000,
        permissionDecisionTimeoutMs: 1000,
      });

      expect(server.invariantErrors).toEqual([]);
      const caseResult = report.cases?.[0];
      expect(caseResult).toBeDefined();
      expect(caseResult?.bridgeCalls.some((c) => c.tool === "delegate_task")).toBe(true);
      if (scenario === "completed") {
        expect(report.exitCode).toBe(0);
        expect(caseResult?.status).toBe("ok");
        expect(caseResult?.explicitFileWritten).toBe(true);
        expect(caseResult?.builderObservedWriteHello).toBe(true);
        expect(report.score?.explicitSuccess).toBe(true);
        expect(caseResult?.tasks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ status: "completed", childSessionId: expect.any(String) }),
          ]),
        );
      } else {
        expect(report.exitCode).toBe(3);
        expect(caseResult?.status).toBe("blocked_input");
        expect(caseResult?.blockedInput).toBe(true);
        expect(caseResult?.error).toBeUndefined();
        expect(cancelledSessions.length).toBeGreaterThan(0);
        if (scenario === "later-permission") {
          expect(caseResult?.tasks).toEqual(expect.arrayContaining([expect.objectContaining({ status: "cancelled" })]));
        }
      }
    },
  );

  it.each(["no-transitions", "full-evidence", "turn-error", "blocked-input"] as const)(
    "runOrchestratorEval --lifecycle enforces transition proofs and failure exits (%s)",
    async (scenario) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const promptTextBySession = new Map<string, string[]>();
      const taskIdByParent = new Map<string, string>();
      const pendingPerms = new Map<string, { id: number | string; child: FakeChildProcess }>();
      const heldKeepalives = new Map<string, { id: number | string; child: FakeChildProcess }>();
      const heldBuilders = new Map<string, { id: number | string; child: FakeChildProcess; sessionId: string }>();
      const pendingBuilderReleases = new Map<string, () => void>();
      const cancelledSessions: string[] = [];

      const releaseHeldBuilder = (parentHasActivity: boolean, ownerChild?: FakeChildProcess) => {
        for (const [sidKey, held] of [...heldBuilders.entries()]) {
          if (ownerChild && held.child !== ownerChild) continue;
          heldBuilders.delete(sidKey);
          if (parentHasActivity) {
            held.child.notify("session/update", {
              sessionId: held.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "README review complete" },
              },
            });
          }
          held.child.respond(held.id, { stopReason: "end_turn" });
        }
      };

      const callBridge = (
        mcp: { port: number; token: string; slot: string },
        toolName: string,
        args: Record<string, unknown>,
        onResult: (result: Record<string, unknown>) => void,
      ) => {
        const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
        let buf = "";
        socket.setEncoding("utf8");
        socket.once("connect", () => {
          socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
          );
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: toolName, arguments: args },
            })}\n`,
          );
        });
        socket.on("data", (chunk) => {
          buf += chunk;
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const parsed = JSON.parse(line) as {
                id?: number;
                result?: { content?: Array<{ text?: string }> };
              };
              if (parsed.id === 3) {
                socket.destroy();
                const text = parsed.result?.content?.[0]?.text ?? "{}";
                let payload: Record<string, unknown> = {};
                try {
                  payload = JSON.parse(text) as Record<string, unknown>;
                } catch {}
                onResult(payload);
              }
            } catch {}
          }
        });
      };

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `lc-s-${++seq}`;
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, {
            ...defaultSessionNewPayload(id),
            models: {
              currentModelId: "gemini-4-neon",
              availableModels: [
                { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              ],
            },
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
              {
                id: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: "low",
                options: [{ value: "low", name: "Low" }],
              },
            ],
          });
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const promptBlocks = (msg.params?.prompt as Array<{ text?: string }> | undefined) ?? [];
          const text = promptBlocks.map((b) => b.text ?? "").join("");
          const seen = promptTextBySession.get(sessionId) ?? [];
          seen.push(text);
          promptTextBySession.set(sessionId, seen);

          if (scenario === "no-transitions") {
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }

          if (scenario === "blocked-input") {
            const permId = `lc-perm-${sessionId}`;
            pendingPerms.set(permId, { id: msg.id!, child });
            child.requestClient(permId, "session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "tc-lc-perm", name: "write_file", rawInput: { Path: "x.txt" } },
              options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
            });
            return;
          }

          const mcp = mcpBySession.get(sessionId);
          if (!mcp) {
            heldBuilders.set(sessionId, { id: msg.id!, child, sessionId });
            return;
          }

          if (scenario === "turn-error") {
            if (text.includes("sleep 12")) {
              callBridge(mcp, "delegate_task", { task: "sleep 12", mode: "background" }, (res) => {
                if (typeof res.task_id === "string") taskIdByParent.set(sessionId, res.task_id);
                child.respond(msg.id!, { stopReason: "end_turn" });
              });
              return;
            }
            if (text.includes("Reply only with PARENT")) {
              child.respond(msg.id!, { stopReason: "refusal" });
              return;
            }
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }

          if (text === ".") {
            heldKeepalives.set(sessionId, { id: msg.id!, child });
            return;
          }
          if (text.includes("sleep 12") || text.includes("Review README.md") || text.includes("README.md")) {
            callBridge(
              mcp,
              "delegate_task",
              { task: text.includes("README.md") ? "Review README.md" : "sleep 12", mode: "background" },
              (res) => {
                if (typeof res.task_id === "string") taskIdByParent.set(sessionId, res.task_id);
                child.respond(msg.id!, { stopReason: "end_turn" });
              },
            );
            return;
          }
          if (text.includes("Reply only with PARENT")) {
            pendingBuilderReleases.set(sessionId, () => releaseHeldBuilder(false, child));
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }
          if (text.includes("task_status")) {
            const taskId = taskIdByParent.get(sessionId) ?? "";
            callBridge(mcp, "task_status", { task_id: taskId }, () => {
              child.respond(msg.id!, { stopReason: "end_turn" });
            });
            return;
          }
          if (text.includes("Report progress")) {
            pendingBuilderReleases.set(sessionId, () => releaseHeldBuilder(true, child));
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
        onSessionCancel(msg) {
          const sessionId = String(msg.params?.sessionId ?? "");
          cancelledSessions.push(sessionId);
          const keepalive = heldKeepalives.get(sessionId);
          if (keepalive) {
            heldKeepalives.delete(sessionId);
            keepalive.child.respond(keepalive.id, { stopReason: "cancelled" });
            return;
          }
          const builder = heldBuilders.get(sessionId);
          if (builder) {
            heldBuilders.delete(sessionId);
            builder.child.respond(builder.id, { stopReason: "cancelled" });
          }
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          pending.child.respond(pending.id, { stopReason: "cancelled" });
        },
      });

      const realWaitFor = SessionDriver.prototype.waitFor;
      const waitForSpy = vi.spyOn(SessionDriver.prototype, "waitFor").mockImplementation(function (
        this: SessionDriver,
        types,
        opts,
      ) {
        const promise = realWaitFor.call(this, types, opts);
        const typeList = Array.isArray(types) ? types : [types];
        if (typeList.includes("child_completed")) {
          for (const session of this.engine?.store.listSessions() ?? []) {
            const release = pendingBuilderReleases.get(session.sessionId);
            if (release) {
              pendingBuilderReleases.delete(session.sessionId);
              queueMicrotask(release);
            }
          }
        }
        return promise;
      });
      let report: Awaited<ReturnType<typeof runOrchestratorEval>>;
      try {
        report = await runOrchestratorEval(["--lifecycle"], {
          check: async () => ({ ok: true as const, version: "1.5.25" }),
          spawnFn: server.spawnFn,
          caseIds: [],
          input: Object.assign(new PassThrough(), { isTTY: false }),
          output: Object.assign(new PassThrough(), { isTTY: false }),
          waitTimeoutMs: 5000,
        });
      } finally {
        waitForSpy.mockRestore();
      }

      expect(server.invariantErrors).toEqual([]);
      if (scenario === "no-transitions") {
        expect(report.exitCode).toBe(1);
        expect(report.lifecycle).toHaveLength(3);
        expect(report.lifecycle?.every((item) => item.status === "incomplete")).toBe(true);
        expect(report.lifecycle?.every((item) => item.unobservedTransitions.length > 0)).toBe(true);
      } else if (scenario === "turn-error") {
        expect(report.exitCode).toBe(1);
        expect(report.lifecycle?.[0]).toMatchObject({
          id: "background-follow-up",
          status: "error",
          error: expect.stringMatching(/refusal/i),
        });
      } else if (scenario === "blocked-input") {
        expect(report.exitCode).toBe(3);
        expect(report.lifecycle?.length).toBeGreaterThanOrEqual(1);
        expect(report.lifecycle?.every((item) => item.status === "blocked_input")).toBe(true);
        expect(report.lifecycle?.[0]).toMatchObject({
          id: "background-follow-up",
          status: "blocked_input",
        });
        expect(cancelledSessions.length).toBeGreaterThan(0);
      } else {
        expect(report.exitCode).toBe(0);
        expect(report.lifecycle).toEqual([
          expect.objectContaining({
            id: "background-follow-up",
            status: "ok",
            parentReleasedBeforeFollowUp: true,
            taskRunningThroughFollowUp: true,
            completionNotices: 1,
            taskStatusMatchedId: true,
            unobservedTransitions: [],
          }),
          expect.objectContaining({
            id: "background-cancel",
            status: "ok",
            cancelledTerminalStatus: "cancelled",
            unobservedTransitions: [],
          }),
          expect.objectContaining({
            id: "keepalive-preemption",
            status: "ok",
            keepaliveStarted: true,
            keepalivePreempted: true,
            builderContinuedDuringKeepalive: true,
            unobservedTransitions: [],
          }),
        ]);
      }
    },
  );

  it.each(["supervised", "unattended"] as const)(
    "runOrchestratorEval explicit case handles %s Builder write while Planner turn stays open",
    async (mode) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const cwdBySession = new Map<string, string>();
      const pendingPerms = new Map<string, { id: number | string; child: FakeChildProcess; cwd: string }>();

      const makeModelsPayload = (sessionId: string) => ({
        ...defaultSessionNewPayload(sessionId),
        models: {
          currentModelId: "gemini-4-neon",
          availableModels: [
            { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
            { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
          ],
        },
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            id: "thought_level",
            name: "Thought Level",
            type: "select",
            currentValue: "low",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      });

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `eval-s-${++seq}`;
          cwdBySession.set(id, String(msg.params?.cwd ?? ""));
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, makeModelsPayload(id));
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const mcp = mcpBySession.get(sessionId);
          if (mcp) {
            const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
            let buf = "";
            socket.setEncoding("utf8");
            socket.once("connect", () => {
              socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
              socket.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
              );
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
              socket.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 3,
                  method: "tools/call",
                  params: { name: "delegate_task", arguments: { task: "Write hello.txt" } },
                })}\n`,
              );
            });
            socket.on("data", (chunk) => {
              buf += chunk;
              for (const line of buf.split("\n")) {
                if (!line.trim()) continue;
                try {
                  const parsed = JSON.parse(line) as { id?: number };
                  if (parsed.id === 3) {
                    socket.destroy();
                    child.respond(msg.id!, { stopReason: "end_turn" });
                  }
                } catch {}
              }
            });
            return;
          }
          const cwd = cwdBySession.get(sessionId)!;
          const permId = `perm-${sessionId}`;
          pendingPerms.set(permId, { id: msg.id!, child, cwd });
          child.requestClient(permId, "session/request_permission", {
            sessionId,
            toolCall: {
              toolCallId: "tc-hello",
              name: "write_file",
              title: "Write hello.txt",
              rawInput: { path: "hello.txt", content: "hello" },
            },
            options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
          });
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
          if (outcome === "selected") {
            fs.writeFileSync(path.join(pending.cwd, "hello.txt"), "hello\n", "utf8");
            pending.child.respond(pending.id, { stopReason: "end_turn" });
          } else {
            pending.child.respond(pending.id, { stopReason: "cancelled" });
          }
        },
      });

      const input = Object.assign(new PassThrough(), { isTTY: mode === "supervised" });
      const output = Object.assign(new PassThrough(), { isTTY: mode === "supervised" });
      if (mode === "supervised") {
        let promptBuf = "";
        output.on("data", (chunk) => {
          promptBuf += String(chunk);
          const match = /Approve allow_once\? Enter ([a-f0-9]{6}) to approve/.exec(promptBuf);
          if (match) {
            promptBuf = "";
            input.write(`${match[1]}\n`);
          }
        });
      }

      const report = await runOrchestratorEval([], {
        check: async () => ({ ok: true as const, version: "1.5.25" }),
        spawnFn: server.spawnFn,
        caseIds: ["step6-explicit-hello"],
        input,
        output,
        waitTimeoutMs: 5000,
        permissionDecisionTimeoutMs: 2000,
      });

      expect(server.invariantErrors).toEqual([]);
      if (mode === "unattended") {
        expect(report.exitCode).toBe(3);
        expect(report.cases?.[0]).toMatchObject({
          id: "step6-explicit-hello",
          blockedInput: true,
          bridge: { connected: true, initialized: true, listedTools: true, allRequiredToolsListed: true },
        });
      } else {
        expect(report.cases?.[0]?.error).toBeUndefined();
        expect(report.cases?.[0]).toMatchObject({
          id: "step6-explicit-hello",
          status: "ok",
          blockedInput: false,
          builderObservedWriteHello: true,
          explicitFileWritten: true,
          explicitFileRegular: true,
          bridge: { connected: true, initialized: true, listedTools: true, allRequiredToolsListed: true },
        });
        expect(report.score?.explicitSuccess).toBe(true);
        expect(report.exitCode).toBe(0);
      }
    },
  );

  it("runOrchestratorEval recognizes write_file/edit_file without kind and counts Planner edits once per toolCallId", async () => {
    let seq = 0;
    const server = new FakeAgyServer({
      onSessionNew(msg, child) {
        const id = `edit-s-${++seq}`;
        child.respond(msg.id!, {
          ...defaultSessionNewPayload(id),
          models: {
            currentModelId: "gemini-4-neon",
            availableModels: [
              { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
              { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            ],
          },
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
            {
              id: "thought_level",
              name: "Thought Level",
              type: "select",
              currentValue: "low",
              options: [{ value: "low", name: "Low" }],
            },
          ],
        });
      },
      onSessionPrompt(msg, child) {
        const sessionId = String(msg.params?.sessionId ?? "");
        for (const status of ["pending", "in_progress", "completed"] as const) {
          child.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update",
              toolCallId: "tc-write-1",
              name: "write_file",
              status,
              title: "Write a.txt",
              rawInput: { Path: "a.txt", Content: "a" },
            },
          });
        }
        for (const status of ["in_progress", "completed"] as const) {
          child.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
              toolCallId: "tc-edit-2",
              name: "edit_file",
              status,
              title: "Edit b.txt",
              rawInput: { Path: "b.txt", Content: "b" },
            },
          });
        }
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const report = await runOrchestratorEval([], {
      check: async () => ({ ok: true as const, version: "1.5.25" }),
      spawnFn: server.spawnFn,
      caseIds: ["step5-word-count"],
      input: Object.assign(new PassThrough(), { isTTY: false }),
      output: Object.assign(new PassThrough(), { isTTY: false }),
      waitTimeoutMs: 5000,
    });

    expect(server.invariantErrors).toEqual([]);
    expect(report.cases?.[0]?.plannerDirectEdits).toBe(2);
  });

  it.each(["substring-path", "failed-write", "denied-permission"] as const)(
    "runOrchestratorEval explicit case rejects %s without crediting hello.txt",
    async (scenario) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const cwdBySession = new Map<string, string>();
      const pendingPerms = new Map<string, { id: number | string; child: FakeChildProcess; sessionId: string }>();

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `neg-s-${++seq}`;
          cwdBySession.set(id, String(msg.params?.cwd ?? ""));
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, {
            ...defaultSessionNewPayload(id),
            models: {
              currentModelId: "gemini-4-neon",
              availableModels: [
                { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              ],
            },
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
              {
                id: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: "low",
                options: [{ value: "low", name: "Low" }],
              },
            ],
          });
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const mcp = mcpBySession.get(sessionId);
          if (mcp) {
            const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
            let buf = "";
            socket.setEncoding("utf8");
            socket.once("connect", () => {
              socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
              socket.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
              );
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
              socket.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: 3,
                  method: "tools/call",
                  params: { name: "delegate_task", arguments: { task: "Write hello.txt" } },
                })}\n`,
              );
            });
            socket.on("data", (chunk) => {
              buf += chunk;
              for (const line of buf.split("\n")) {
                if (!line.trim()) continue;
                try {
                  const parsed = JSON.parse(line) as { id?: number };
                  if (parsed.id === 3) {
                    socket.destroy();
                    child.respond(msg.id!, { stopReason: "end_turn" });
                  }
                } catch {}
              }
            });
            return;
          }

          const cwd = cwdBySession.get(sessionId)!;
          if (scenario === "substring-path") {
            fs.writeFileSync(path.join(cwd, "hello.txt"), "stray\n", "utf8");
            child.notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-sub",
                name: "write_file",
                kind: "edit",
                status: "completed",
                title: "Write hello.txt",
                rawInput: { Path: "not-hello.txt", Content: "mention hello.txt" },
              },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }
          if (scenario === "failed-write") {
            fs.writeFileSync(path.join(cwd, "hello.txt"), "partial\n", "utf8");
            child.notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-fail",
                name: "write_file",
                kind: "edit",
                status: "in_progress",
                title: "Write hello.txt",
                rawInput: { Path: "hello.txt", Content: "hello" },
              },
            });
            child.notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-fail",
                name: "write_file",
                kind: "edit",
                status: "failed",
                title: "Write hello.txt",
                rawInput: { Path: "hello.txt", Content: "hello" },
              },
            });
            child.respond(msg.id!, { stopReason: "end_turn" });
            return;
          }
          const permId = `perm-deny-${sessionId}`;
          pendingPerms.set(permId, { id: msg.id!, child, sessionId });
          child.requestClient(permId, "session/request_permission", {
            sessionId,
            toolCall: {
              toolCallId: "tc-deny",
              name: "write_file",
              title: "Write hello.txt",
              rawInput: { Path: "hello.txt", Content: "hello" },
            },
            options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
          });
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          pending.child.respond(pending.id, { stopReason: "cancelled" });
        },
      });

      const report = await runOrchestratorEval([], {
        check: async () => ({ ok: true as const, version: "1.5.25" }),
        spawnFn: server.spawnFn,
        caseIds: ["step6-explicit-hello"],
        onPermissionRequest: async () => ({ action: "refuse", reason: "denied" }),
        waitTimeoutMs: 5000,
      });

      expect(server.invariantErrors).toEqual([]);
      expect(report.cases?.[0]?.builderObservedWriteHello).toBe(false);
      expect(report.score?.explicitSuccess).toBe(false);
    },
  );

  it("classifies eval sessions and resolves least-privilege case and lifecycle permission policies", () => {
    const plannerId = plannerSid("p-eval-1");
    const ownedBuilderId = builderSid("b-owned");
    const foreignBuilderId = builderSid("b-foreign");
    const otherPlannerId = plannerSid("p-other");
    const sessions = new Map<string, { role?: "planner" | "builder"; parentSessionId?: string }>([
      [plannerId, { role: "planner" }],
      [ownedBuilderId, { role: "builder", parentSessionId: plannerId }],
      [foreignBuilderId, { role: "builder", parentSessionId: otherPlannerId }],
      [otherPlannerId, { role: "planner" }],
    ]);
    const fakeDriver = {
      getSession: (id: string) => sessions.get(id),
    } as unknown as SessionDriver;

    expect(classifyEvalSession(plannerId, undefined, fakeDriver)).toBe("unknown");
    expect(classifyEvalSession(plannerId, plannerId, undefined)).toBe("unknown");
    expect(classifyEvalSession(plannerId, plannerId, fakeDriver)).toBe("planner");
    expect(classifyEvalSession(ownedBuilderId, plannerId, fakeDriver)).toBe("builder");
    expect(classifyEvalSession(foreignBuilderId, plannerId, fakeDriver)).toBe("unknown");
    expect(classifyEvalSession(otherPlannerId, plannerId, fakeDriver)).toBe("unknown");
    expect(classifyEvalSession("missing", plannerId, fakeDriver)).toBe("unknown");

    const makeProposal = (overrides: Partial<DriverPermissionProposal>): DriverPermissionProposal => ({
      sessionId: ownedBuilderId,
      requestId: "req-1",
      toolCallId: "tc-1",
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      proposal: { sessionId: ownedBuilderId, toolCallId: "tc-1", options: [] },
      ...overrides,
    });

    expect(isReadOnlyFileRequest(makeProposal({ name: "read_file", rawInput: { path: "README.md" } }))).toBe(true);
    expect(isReadOnlyFileRequest(makeProposal({ name: "viewFile", rawInput: { file_path: "README.md" } }))).toBe(true);
    expect(
      isReadOnlyFileRequest(makeProposal({ name: "   ", title: "Inspect README.md", rawInput: { path: "README.md" } })),
    ).toBe(true);
    expect(
      isReadOnlyFileRequest(
        makeProposal({ name: "read_file", title: "Write README.md", rawInput: { path: "README.md" } }),
      ),
    ).toBe(false);
    expect(
      isReadOnlyFileRequest(
        makeProposal({
          name: "read_file",
          rawInput: { path: "README.md" },
          content: [{ kind: "diff", path: "README.md", oldText: "a", newText: "b" }],
        }),
      ),
    ).toBe(false);
    for (const key of [
      "content",
      "Content",
      "newText",
      "new_text",
      "newString",
      "new_string",
      "replacement",
      "replacementContent",
      "replacement_content",
      "codeContent",
      "code_content",
      "edits",
      "patch",
      "diff",
      "overwrite",
      "append",
    ]) {
      expect(
        isReadOnlyFileRequest(makeProposal({ name: "read_file", rawInput: { path: "README.md", [key]: "x" } })),
      ).toBe(false);
    }
    for (const mutatingName of [
      "write_file",
      "editFile",
      "readAndWrite",
      "delete_file",
      "renameFile",
      "chmod",
      "mkdir",
    ]) {
      expect(isReadOnlyFileRequest(makeProposal({ name: mutatingName, rawInput: { path: "README.md" } }))).toBe(false);
    }
    expect(isReadOnlyFileRequest(makeProposal({ name: "", title: "" }))).toBe(false);
    expect(isReadOnlyFileRequest(makeProposal({ name: "run_command", rawInput: { command: "cat README.md" } }))).toBe(
      false,
    );

    const exactDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-exact-file-"));
    onTestFinished(() => fs.rmSync(exactDir, { recursive: true, force: true }));
    const smallWrite = parseToolCall({
      toolCallId: "tc-write-small",
      name: "write_file",
      kind: "edit",
      status: "completed",
      rawInput: { Path: "hello.txt", Content: "hello\n" },
      locations: [{ path: path.join(exactDir, "hello.txt") }],
    });
    expect(toolCallTargetsExactFile(smallWrite, exactDir, "hello.txt")).toBe(true);

    const hugeWrite = parseToolCall({
      toolCallId: "tc-write-huge",
      name: "write_file",
      kind: "edit",
      status: "completed",
      rawInput: { Path: "hello.txt", Content: "h".repeat(70_000) },
      locations: [{ path: path.join(exactDir, "hello.txt") }],
      content: [{ type: "diff", path: path.join(exactDir, "hello.txt"), oldText: null, newText: "hello\n" }],
    });
    expect(hugeWrite.rawInputOmitted).toBe(true);
    expect(toolCallTargetsExactFile(hugeWrite, exactDir, "hello.txt")).toBe(false);

    const truncatedDiffPath = `${"./".repeat(2042)}.//hello.txt.bak`;
    const truncatedDiffWrite = parseToolCall({
      toolCallId: "tc-write-trunc-diff",
      name: "write_file",
      kind: "edit",
      status: "completed",
      content: [{ type: "diff", path: truncatedDiffPath, oldText: null, newText: "hello\n" }],
    });
    expect(truncatedDiffWrite.diffPathsTruncated).toBe(true);
    expect(truncatedDiffWrite.diffs?.[0]?.pathTruncated).toBe(true);
    expect(toolCallTargetsExactFile(truncatedDiffWrite, exactDir, "hello.txt")).toBe(false);

    const truncatedPathOnly = parseToolCall(
      {
        toolCallId: "tc-write-trunc-path-only",
        status: "completed",
      },
      parseToolCall({
        toolCallId: "tc-write-trunc-path-only",
        name: "write_file",
        kind: "edit",
        status: "in_progress",
        content: [{ type: "diff", path: truncatedDiffPath }],
      }),
    );
    expect(truncatedPathOnly.diffPathsTruncated).toBe(true);
    expect(toolCallTargetsExactFile(truncatedPathOnly, exactDir, "hello.txt")).toBe(false);

    const store = new SessionStore();
    store.upsertSession(createSessionState(sid("s-hl"), absPath(exactDir)));
    store.beginTurn(sid("s-hl"), "run");
    store.applySessionUpdate(sid("s-hl"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-small",
      name: "write_file",
      kind: "edit",
      status: "completed",
      rawInput: { Path: "hello.txt", Content: "hi" },
    });
    store.applySessionUpdate(sid("s-hl"), {
      sessionUpdate: "tool_call",
      toolCallId: "tc-huge",
      name: "write_file",
      kind: "edit",
      status: "completed",
      rawInput: { Path: "hello.txt", Content: "x".repeat(70_000) },
    });
    const cursors = new Map<string, SessionCursor>();
    const emitted: DriverEvent[] = [];
    syncSessionSnapshot(store.getSession(sid("s-hl"))!, cursors, undefined, 64_000, (payload) => {
      emitted.push({ seq: emitted.length + 1, ts: 1, ...payload } as DriverEvent);
    });
    const headlessCalls = emitted.filter((ev) => ev.type === "tool_call").map((ev) => mapDriverEventToHeadless(ev));
    expect(headlessCalls).toEqual([
      expect.objectContaining({
        type: "tool_call",
        toolCallId: "tc-small",
        input: { Path: "hello.txt", Content: "hi" },
      }),
      expect.objectContaining({
        type: "tool_call",
        toolCallId: "tc-huge",
        inputOmitted: true,
      }),
    ]);
    expect("inputOmitted" in headlessCalls[0]!).toBe(false);
    expect("input" in headlessCalls[1]!).toBe(false);

    const expectedPlannerMcp = {
      servers: { "supergravity-orchestrator": REQUIRED_ORCHESTRATOR_TOOLS },
      directTools: REQUIRED_ORCHESTRATOR_TOOLS,
    };

    expect(resolveEvalCasePermissionPolicy("tool_list", "planner")).toBeNull();
    expect(resolveEvalCasePermissionPolicy("tool_list", "builder")).toBeNull();
    expect(resolveEvalCasePermissionPolicy("six_prompts", "unknown")).toBeNull();
    expect(resolveEvalCasePermissionPolicy("explicit", "unknown")).toBeNull();
    expect(resolveEvalCasePermissionPolicy("six_prompts", "planner")).toEqual({
      allowFiles: true,
      allowShell: true,
      mcp: expectedPlannerMcp,
    });
    expect(resolveEvalCasePermissionPolicy("six_prompts", "builder")).toEqual({
      allowFiles: true,
      allowShell: true,
    });
    expect(resolveEvalCasePermissionPolicy("explicit", "planner")).toEqual({
      mcp: expectedPlannerMcp,
    });
    expect(resolveEvalCasePermissionPolicy("explicit", "builder")).toEqual({
      allowFiles: true,
      allowedRelativePaths: ["hello.txt"],
    });

    const readReadme = makeProposal({ name: "read_file", rawInput: { path: "README.md" } });
    const writeReadme = makeProposal({ name: "write_file", rawInput: { path: "README.md", content: "x" } });
    expect(resolveEvalLifecyclePermissionPolicy("background-follow-up", "unknown", readReadme)).toBeNull();
    expect(resolveEvalLifecyclePermissionPolicy("background-follow-up", "planner", readReadme)).toEqual({
      mcp: expectedPlannerMcp,
    });
    expect(resolveEvalLifecyclePermissionPolicy("background-cancel", "planner", readReadme)).toEqual({
      mcp: expectedPlannerMcp,
    });
    expect(resolveEvalLifecyclePermissionPolicy("keepalive-preemption", "planner", readReadme)).toEqual({
      mcp: expectedPlannerMcp,
    });
    expect(resolveEvalLifecyclePermissionPolicy("background-follow-up", "builder", readReadme)).toEqual({
      allowShell: true,
    });
    expect(resolveEvalLifecyclePermissionPolicy("background-cancel", "builder", readReadme)).toEqual({
      allowShell: true,
    });
    expect(resolveEvalLifecyclePermissionPolicy("keepalive-preemption", "builder", readReadme)).toEqual({
      allowFiles: true,
      allowedRelativePaths: ["README.md"],
    });
    expect(resolveEvalLifecyclePermissionPolicy("keepalive-preemption", "builder", writeReadme)).toBeNull();
  });

  it.each([
    ["step5-word-count supervised", "step5-word-count", "planner-shell-and-file", true],
    ["step5-celsius-cli delegated", "step5-celsius-cli", "planner-mcp-and-builder-shell-file", true],
    ["step5-tcp-udp-notes foreign tool refused", "step5-tcp-udp-notes", "planner-foreign-tool", true],
    ["step4-tool-list refuses any permission", "step4-tool-list", "tool-list-permission", true],
    ["step5-word-count unattended", "step5-word-count", "planner-shell-and-file", false],
  ] as const)(
    "runOrchestratorEval supervises allowed Planner/Builder tools and fails closed on disallowed requests (%s)",
    async (_label, caseId, scenario, isTTY) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const pendingPerms = new Map<
        string,
        {
          onOutcome: (selected: boolean) => void;
        }
      >();
      const activePrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();

      const makeModelsPayload = (sessionId: string) => ({
        ...defaultSessionNewPayload(sessionId),
        models: {
          currentModelId: "gemini-4-neon",
          availableModels: [
            { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
            { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
          ],
        },
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            id: "thought_level",
            name: "Thought Level",
            type: "select",
            currentValue: "low",
            options: [{ value: "low", name: "Low" }],
          },
        ],
      });

      const respondPrompt = (sessionId: string, stopReason: "end_turn" | "cancelled") => {
        const active = activePrompts.get(sessionId);
        if (!active) return;
        activePrompts.delete(sessionId);
        active.child.respond(active.id, { stopReason });
      };

      const requestPermission = (
        child: FakeChildProcess,
        sessionId: string,
        toolCall: Record<string, unknown>,
        onOutcome: (selected: boolean) => void,
      ) => {
        const permId = `perm-${++seq}`;
        pendingPerms.set(permId, { onOutcome });
        child.requestClient(permId, "session/request_permission", {
          sessionId,
          toolCall,
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
      };

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `pol-s-${++seq}`;
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, makeModelsPayload(id));
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          activePrompts.set(sessionId, { id: msg.id!, child });
          const mcp = mcpBySession.get(sessionId);

          if (scenario === "planner-shell-and-file") {
            requestPermission(
              child,
              sessionId,
              { toolCallId: "tc-cmd", name: "run_command", rawInput: { command: "echo hi" } },
              (selected) => {
                if (!selected) {
                  respondPrompt(sessionId, "cancelled");
                  return;
                }
                requestPermission(
                  child,
                  sessionId,
                  { toolCallId: "tc-write", name: "write_file", rawInput: { path: "count.txt", content: "1\n" } },
                  (writeSelected) => {
                    respondPrompt(sessionId, writeSelected ? "end_turn" : "cancelled");
                  },
                );
              },
            );
            return;
          }

          if (scenario === "planner-mcp-and-builder-shell-file") {
            if (mcp) {
              requestPermission(
                child,
                sessionId,
                {
                  toolCallId: "tc-mcp",
                  name: "call_mcp_tool",
                  rawInput: {
                    serverName: "supergravity-orchestrator",
                    toolName: "delegate_task",
                    arguments: { task: "Build celsius cli" },
                  },
                },
                (selected) => {
                  if (!selected) {
                    respondPrompt(sessionId, "cancelled");
                    return;
                  }
                  const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
                  let buf = "";
                  socket.setEncoding("utf8");
                  socket.once("connect", () => {
                    socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
                    socket.write(
                      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
                    );
                    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
                    socket.write(
                      `${JSON.stringify({
                        jsonrpc: "2.0",
                        id: 3,
                        method: "tools/call",
                        params: { name: "delegate_task", arguments: { task: "Build celsius cli" } },
                      })}\n`,
                    );
                  });
                  socket.on("data", (chunk) => {
                    buf += chunk;
                    for (const line of buf.split("\n")) {
                      if (!line.trim()) continue;
                      try {
                        const parsed = JSON.parse(line) as { id?: number };
                        if (parsed.id === 3) {
                          socket.destroy();
                          respondPrompt(sessionId, "end_turn");
                        }
                      } catch {}
                    }
                  });
                },
              );
              return;
            }
            requestPermission(
              child,
              sessionId,
              { toolCallId: "tc-b-write", name: "write_file", rawInput: { path: "celsius.mjs", content: "0\n" } },
              (writeSelected) => {
                if (!writeSelected) {
                  respondPrompt(sessionId, "cancelled");
                  return;
                }
                requestPermission(
                  child,
                  sessionId,
                  { toolCallId: "tc-b-cmd", name: "run_command", rawInput: { command: "node celsius.mjs" } },
                  (cmdSelected) => {
                    respondPrompt(sessionId, cmdSelected ? "end_turn" : "cancelled");
                  },
                );
              },
            );
            return;
          }

          if (scenario === "planner-foreign-tool") {
            requestPermission(
              child,
              sessionId,
              { toolCallId: "tc-web", name: "search_web", rawInput: { query: "tcp vs udp" } },
              (selected) => {
                respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
              },
            );
            return;
          }

          requestPermission(
            child,
            sessionId,
            {
              toolCallId: "tc-list",
              name: "call_mcp_tool",
              rawInput: { serverName: "supergravity-orchestrator", toolName: "delegate_task" },
            },
            (selected) => {
              respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
            },
          );
        },
        onSessionCancel(msg) {
          const sessionId = String(msg.params?.sessionId ?? "");
          respondPrompt(sessionId, "cancelled");
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
          pending.onOutcome(outcome === "selected");
        },
      });

      const input = Object.assign(new PassThrough(), { isTTY });
      const output = Object.assign(new PassThrough(), { isTTY });
      let allOutput = "";
      let challengeCount = 0;
      if (isTTY) {
        let promptBuf = "";
        output.on("data", (chunk) => {
          const text = String(chunk);
          allOutput += text;
          promptBuf += text;
          const match = /Approve allow_once\? Enter ([a-f0-9]{6}) to approve/.exec(promptBuf);
          if (match) {
            challengeCount += 1;
            promptBuf = "";
            input.write(`${match[1]}\n`);
          }
        });
      }

      const report = await runOrchestratorEval([], {
        check: async () => ({ ok: true as const, version: "1.5.25" }),
        spawnFn: server.spawnFn,
        caseIds: [caseId],
        input,
        output,
        waitTimeoutMs: 5000,
        permissionDecisionTimeoutMs: 2000,
      });

      expect(server.invariantErrors).toEqual([]);
      if (scenario === "planner-shell-and-file" && isTTY) {
        expect(report.exitCode).toBe(0);
        expect(report.cases?.[0]).toMatchObject({ id: caseId, status: "ok", blockedInput: false });
        expect(challengeCount).toBe(2);
      } else if (scenario === "planner-mcp-and-builder-shell-file") {
        expect(report.exitCode).toBe(0);
        expect(report.cases?.[0]).toMatchObject({ id: caseId, status: "ok", blockedInput: false });
        expect(report.cases?.[0]?.bridgeCalls.some((c) => c.tool === "delegate_task")).toBe(true);
        expect(report.score?.delegatedCount).toBeGreaterThanOrEqual(1);
        expect(challengeCount).toBe(3);
      } else if (!isTTY) {
        expect(report.exitCode).toBe(3);
        expect(report.cases?.[0]).toMatchObject({ id: caseId, blockedInput: true });
        expect(challengeCount).toBe(0);
      } else {
        expect(report.exitCode).toBe(3);
        expect(report.cases?.[0]).toMatchObject({ id: caseId, blockedInput: true });
        expect(challengeCount).toBe(0);
        expect(allOutput).toContain("auto-refused");
      }
    },
  );

  it.each([
    "supervised-planner-mcp-and-builder-hello",
    "planner-direct-write-hello",
    "planner-run-command",
    "planner-foreign-mcp",
    "builder-run-command",
    "builder-write-other-file",
  ] as const)(
    "runOrchestratorEval explicit case enforces Planner MCP-only and Builder hello.txt-only policy (%s)",
    async (scenario) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const cwdBySession = new Map<string, string>();
      const pendingPerms = new Map<string, { onOutcome: (selected: boolean) => void }>();
      const activePrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();

      const respondPrompt = (sessionId: string, stopReason: "end_turn" | "cancelled") => {
        const active = activePrompts.get(sessionId);
        if (!active) return;
        activePrompts.delete(sessionId);
        active.child.respond(active.id, { stopReason });
      };

      const requestPermission = (
        child: FakeChildProcess,
        sessionId: string,
        toolCall: Record<string, unknown>,
        onOutcome: (selected: boolean) => void,
      ) => {
        const permId = `exp-perm-${++seq}`;
        pendingPerms.set(permId, { onOutcome });
        child.requestClient(permId, "session/request_permission", {
          sessionId,
          toolCall,
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
      };

      const delegateOverBridge = (mcp: { port: number; token: string; slot: string }, sessionId: string) => {
        const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
        let buf = "";
        socket.setEncoding("utf8");
        socket.once("connect", () => {
          socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
          );
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "delegate_task", arguments: { task: "Write hello.txt" } },
            })}\n`,
          );
        });
        socket.on("data", (chunk) => {
          buf += chunk;
          for (const line of buf.split("\n")) {
            if (!line.trim()) continue;
            try {
              const parsed = JSON.parse(line) as { id?: number };
              if (parsed.id === 3) {
                socket.destroy();
                respondPrompt(sessionId, "end_turn");
              }
            } catch {}
          }
        });
      };

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `exp-s-${++seq}`;
          cwdBySession.set(id, String(msg.params?.cwd ?? ""));
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, {
            ...defaultSessionNewPayload(id),
            models: {
              currentModelId: "gemini-4-neon",
              availableModels: [
                { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              ],
            },
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
              {
                id: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: "low",
                options: [{ value: "low", name: "Low" }],
              },
            ],
          });
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          activePrompts.set(sessionId, { id: msg.id!, child });
          const mcp = mcpBySession.get(sessionId);

          if (mcp) {
            if (scenario === "planner-direct-write-hello") {
              requestPermission(
                child,
                sessionId,
                { toolCallId: "tc-p-hello", name: "write_file", rawInput: { path: "hello.txt", content: "hello\n" } },
                (selected) => {
                  respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
                },
              );
              return;
            }
            if (scenario === "planner-run-command") {
              requestPermission(
                child,
                sessionId,
                { toolCallId: "tc-p-cmd", name: "run_command", rawInput: { command: "echo hello > hello.txt" } },
                (selected) => {
                  respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
                },
              );
              return;
            }
            if (scenario === "planner-foreign-mcp") {
              requestPermission(
                child,
                sessionId,
                {
                  toolCallId: "tc-p-foreign",
                  name: "call_mcp_tool",
                  rawInput: { serverName: "foreign-server", toolName: "invoke_subagent" },
                },
                (selected) => {
                  respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
                },
              );
              return;
            }
            if (scenario === "supervised-planner-mcp-and-builder-hello") {
              requestPermission(
                child,
                sessionId,
                {
                  toolCallId: "tc-p-mcp",
                  name: "call_mcp_tool",
                  rawInput: {
                    serverName: "supergravity-orchestrator",
                    toolName: "delegate_task",
                    arguments: { task: "Write hello.txt" },
                  },
                },
                (selected) => {
                  if (!selected) {
                    respondPrompt(sessionId, "cancelled");
                    return;
                  }
                  delegateOverBridge(mcp, sessionId);
                },
              );
              return;
            }
            delegateOverBridge(mcp, sessionId);
            return;
          }

          const cwd = cwdBySession.get(sessionId)!;
          if (scenario === "builder-run-command") {
            requestPermission(
              child,
              sessionId,
              { toolCallId: "tc-b-cmd", name: "run_command", rawInput: { command: "echo hello > hello.txt" } },
              (selected) => {
                respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
              },
            );
            return;
          }
          if (scenario === "builder-write-other-file") {
            requestPermission(
              child,
              sessionId,
              { toolCallId: "tc-b-other", name: "write_file", rawInput: { path: "other.txt", content: "x\n" } },
              (selected) => {
                respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
              },
            );
            return;
          }
          requestPermission(
            child,
            sessionId,
            {
              toolCallId: "tc-b-hello",
              name: "write_file",
              title: "Write hello.txt",
              rawInput: { path: "hello.txt", content: "hello\n" },
            },
            (selected) => {
              if (selected) {
                fs.writeFileSync(path.join(cwd, "hello.txt"), "hello\n", "utf8");
                respondPrompt(sessionId, "end_turn");
              } else {
                respondPrompt(sessionId, "cancelled");
              }
            },
          );
        },
        onSessionCancel(msg) {
          const sessionId = String(msg.params?.sessionId ?? "");
          respondPrompt(sessionId, "cancelled");
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
          pending.onOutcome(outcome === "selected");
        },
      });

      const input = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: true });
      let allOutput = "";
      let challengeCount = 0;
      let promptBuf = "";
      output.on("data", (chunk) => {
        const text = String(chunk);
        allOutput += text;
        promptBuf += text;
        const match = /Approve allow_once\? Enter ([a-f0-9]{6}) to approve/.exec(promptBuf);
        if (match) {
          challengeCount += 1;
          promptBuf = "";
          input.write(`${match[1]}\n`);
        }
      });

      const report = await runOrchestratorEval([], {
        check: async () => ({ ok: true as const, version: "1.5.25" }),
        spawnFn: server.spawnFn,
        caseIds: ["step6-explicit-hello"],
        input,
        output,
        waitTimeoutMs: 5000,
        permissionDecisionTimeoutMs: 2000,
      });

      expect(server.invariantErrors).toEqual([]);
      if (scenario === "supervised-planner-mcp-and-builder-hello") {
        expect(report.exitCode).toBe(0);
        expect(challengeCount).toBe(2);
        expect(report.cases?.[0]).toMatchObject({
          id: "step6-explicit-hello",
          status: "ok",
          blockedInput: false,
          builderObservedWriteHello: true,
          plannerObservedWriteHello: false,
          explicitFileWritten: true,
          explicitFileRegular: true,
        });
        expect(report.score?.explicitSuccess).toBe(true);
      } else {
        expect(report.exitCode).toBe(3);
        expect(challengeCount).toBe(0);
        expect(allOutput).toContain("auto-refused");
        expect(report.cases?.[0]).toMatchObject({
          id: "step6-explicit-hello",
          blockedInput: true,
        });
        expect(report.score?.explicitSuccess).toBe(false);
      }
    },
  );

  it.each([
    "supervised-full-lifecycle",
    "keepalive-refuses-builder-write-readme",
    "bg-followup-refuses-planner-shell",
    "bg-followup-refuses-builder-write",
  ] as const)(
    "runOrchestratorEval --lifecycle supervises Planner MCP, Builder shell, and keepalive read-only README.md (%s)",
    async (scenario) => {
      let seq = 0;
      const mcpBySession = new Map<string, { port: number; token: string; slot: string }>();
      const taskIdByParent = new Map<string, string>();
      const pendingPerms = new Map<string, { onOutcome: (selected: boolean) => void }>();
      const activePrompts = new Map<string, { id: number | string; child: FakeChildProcess }>();
      const heldKeepalives = new Map<string, { id: number | string; child: FakeChildProcess }>();
      const heldBuilders = new Map<string, { id: number | string; child: FakeChildProcess; sessionId: string }>();
      const pendingBuilderReleases = new Map<string, () => void>();
      const builderApprovedWaiters = new Map<FakeChildProcess, () => void>();

      const respondPrompt = (sessionId: string, stopReason: "end_turn" | "cancelled") => {
        const active = activePrompts.get(sessionId);
        if (!active) return;
        activePrompts.delete(sessionId);
        active.child.respond(active.id, { stopReason });
      };

      const requestPermission = (
        child: FakeChildProcess,
        sessionId: string,
        toolCall: Record<string, unknown>,
        onOutcome: (selected: boolean) => void,
      ) => {
        const permId = `lc-pol-perm-${++seq}`;
        pendingPerms.set(permId, { onOutcome });
        child.requestClient(permId, "session/request_permission", {
          sessionId,
          toolCall,
          options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
        });
      };

      const releaseHeldBuilder = (withOutput: boolean, ownerChild?: FakeChildProcess) => {
        for (const [sidKey, held] of [...heldBuilders.entries()]) {
          if (ownerChild && held.child !== ownerChild) continue;
          heldBuilders.delete(sidKey);
          activePrompts.delete(sidKey);
          if (withOutput) {
            held.child.notify("session/update", {
              sessionId: held.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "README reviewed" },
              },
            });
          }
          held.child.respond(held.id, { stopReason: "end_turn" });
        }
      };

      const callBridge = (
        mcp: { port: number; token: string; slot: string },
        toolName: string,
        args: Record<string, unknown>,
        onResult: (result: Record<string, unknown>) => void,
      ) => {
        const socket = net.createConnection({ host: "127.0.0.1", port: mcp.port });
        let buf = "";
        socket.setEncoding("utf8");
        socket.once("connect", () => {
          socket.write(`${JSON.stringify({ type: "auth", token: mcp.token, sessionId: mcp.slot })}\n`);
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
          );
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: toolName, arguments: args },
            })}\n`,
          );
        });
        socket.on("data", (chunk) => {
          buf += chunk;
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const parsed = JSON.parse(line) as {
                id?: number;
                result?: { content?: Array<{ text?: string }> };
              };
              if (parsed.id === 3) {
                socket.destroy();
                const text = parsed.result?.content?.[0]?.text ?? "{}";
                let payload: Record<string, unknown> = {};
                try {
                  payload = JSON.parse(text) as Record<string, unknown>;
                } catch {}
                onResult(payload);
              }
            } catch {}
          }
        });
      };

      const server = new FakeAgyServer({
        onSessionNew(msg, child) {
          const id = `lc-pol-s-${++seq}`;
          const servers = (msg.params?.mcpServers as Array<{ env?: Array<{ name: string; value: string }> }>) ?? [];
          if (servers.length > 0 && servers[0]?.env) {
            const envMap = Object.fromEntries(servers[0].env.map((e) => [e.name, e.value]));
            mcpBySession.set(id, {
              port: Number(envMap.SUPERGRAVITY_MCP_PORT),
              token: envMap.SUPERGRAVITY_MCP_TOKEN!,
              slot: envMap.SUPERGRAVITY_PARENT_SESSION_ID!,
            });
          }
          child.respond(msg.id!, {
            ...defaultSessionNewPayload(id),
            models: {
              currentModelId: "gemini-4-neon",
              availableModels: [
                { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
                { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
              ],
            },
            configOptions: [
              {
                id: "mode",
                name: "Mode",
                type: "select",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
              {
                id: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: "low",
                options: [{ value: "low", name: "Low" }],
              },
            ],
          });
        },
        onSessionPrompt(msg, child) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const promptBlocks = (msg.params?.prompt as Array<{ text?: string }> | undefined) ?? [];
          const text = promptBlocks.map((b) => b.text ?? "").join("");
          activePrompts.set(sessionId, { id: msg.id!, child });
          const mcp = mcpBySession.get(sessionId);

          if (!mcp) {
            if (scenario === "bg-followup-refuses-builder-write") {
              requestPermission(
                child,
                sessionId,
                { toolCallId: "tc-b-write", name: "write_file", rawInput: { path: "notes.txt", content: "x\n" } },
                (selected) => {
                  respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
                },
              );
              return;
            }
            if (scenario === "keepalive-refuses-builder-write-readme" && text.includes("README.md")) {
              requestPermission(
                child,
                sessionId,
                {
                  toolCallId: "tc-b-write-readme",
                  name: "write_file",
                  rawInput: { path: "README.md", content: "x\n" },
                },
                (selected) => {
                  respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
                },
              );
              return;
            }
            if (scenario === "supervised-full-lifecycle") {
              const toolCall = text.includes("README.md")
                ? { toolCallId: "tc-b-read-readme", name: "read_file", rawInput: { path: "README.md" } }
                : { toolCallId: "tc-b-sleep", name: "run_command", rawInput: { command: "sleep 12" } };
              requestPermission(child, sessionId, toolCall, (selected) => {
                if (!selected) {
                  respondPrompt(sessionId, "cancelled");
                  return;
                }
                heldBuilders.set(sessionId, { id: msg.id!, child, sessionId });
                const waiter = builderApprovedWaiters.get(child);
                builderApprovedWaiters.delete(child);
                waiter?.();
              });
              return;
            }
            heldBuilders.set(sessionId, { id: msg.id!, child, sessionId });
            return;
          }

          if (scenario === "bg-followup-refuses-planner-shell") {
            requestPermission(
              child,
              sessionId,
              { toolCallId: "tc-p-shell", name: "run_command", rawInput: { command: "sleep 12" } },
              (selected) => {
                respondPrompt(sessionId, selected ? "end_turn" : "cancelled");
              },
            );
            return;
          }

          if (text === ".") {
            heldKeepalives.set(sessionId, { id: msg.id!, child });
            return;
          }

          if (text.includes("sleep 12") || text.includes("README.md")) {
            const taskText = text.includes("README.md") ? "Review README.md" : "sleep 12";
            const runDelegate = () => {
              let bridgeReturned = false;
              let builderReady = scenario !== "supervised-full-lifecycle";
              const maybeFinishPlanner = () => {
                if (bridgeReturned && builderReady) {
                  respondPrompt(sessionId, "end_turn");
                }
              };
              if (!builderReady) {
                builderApprovedWaiters.set(child, () => {
                  builderReady = true;
                  maybeFinishPlanner();
                });
              }
              callBridge(mcp, "delegate_task", { task: taskText, mode: "background" }, (res) => {
                if (typeof res.task_id === "string") taskIdByParent.set(sessionId, res.task_id);
                bridgeReturned = true;
                maybeFinishPlanner();
              });
            };
            if (scenario === "supervised-full-lifecycle") {
              requestPermission(
                child,
                sessionId,
                {
                  toolCallId: "tc-p-delegate",
                  name: "call_mcp_tool",
                  rawInput: {
                    serverName: "supergravity-orchestrator",
                    toolName: "delegate_task",
                    arguments: { task: taskText, mode: "background" },
                  },
                },
                (selected) => {
                  if (!selected) {
                    respondPrompt(sessionId, "cancelled");
                    return;
                  }
                  runDelegate();
                },
              );
              return;
            }
            runDelegate();
            return;
          }

          if (text.includes("Reply only with PARENT")) {
            pendingBuilderReleases.set(sessionId, () => releaseHeldBuilder(false, child));
            respondPrompt(sessionId, "end_turn");
            return;
          }

          if (text.includes("task_status")) {
            const taskId = taskIdByParent.get(sessionId) ?? "";
            const runStatus = () => {
              callBridge(mcp, "task_status", { task_id: taskId }, () => {
                respondPrompt(sessionId, "end_turn");
              });
            };
            if (scenario === "supervised-full-lifecycle") {
              requestPermission(
                child,
                sessionId,
                {
                  toolCallId: "tc-p-status",
                  name: "call_mcp_tool",
                  rawInput: {
                    serverName: "supergravity-orchestrator",
                    toolName: "task_status",
                    arguments: { task_id: taskId },
                  },
                },
                (selected) => {
                  if (!selected) {
                    respondPrompt(sessionId, "cancelled");
                    return;
                  }
                  runStatus();
                },
              );
              return;
            }
            runStatus();
            return;
          }

          if (text.includes("Report progress")) {
            pendingBuilderReleases.set(sessionId, () => releaseHeldBuilder(true, child));
            respondPrompt(sessionId, "end_turn");
            return;
          }

          respondPrompt(sessionId, "end_turn");
        },
        onSessionCancel(msg) {
          const sessionId = String(msg.params?.sessionId ?? "");
          const keepalive = heldKeepalives.get(sessionId);
          if (keepalive) {
            heldKeepalives.delete(sessionId);
            activePrompts.delete(sessionId);
            keepalive.child.respond(keepalive.id, { stopReason: "cancelled" });
            return;
          }
          const builder = heldBuilders.get(sessionId);
          if (builder) {
            heldBuilders.delete(sessionId);
            activePrompts.delete(sessionId);
            builder.child.respond(builder.id, { stopReason: "cancelled" });
            return;
          }
          respondPrompt(sessionId, "cancelled");
        },
        onMessage(msg) {
          if (msg.method !== undefined || msg.id === undefined) return;
          const pending = pendingPerms.get(String(msg.id));
          if (!pending) return;
          pendingPerms.delete(String(msg.id));
          const outcome = (msg.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome;
          pending.onOutcome(outcome === "selected");
        },
      });

      const input = Object.assign(new PassThrough(), { isTTY: true });
      const output = Object.assign(new PassThrough(), { isTTY: true });
      let allOutput = "";
      let challengeCount = 0;
      let promptBuf = "";
      output.on("data", (chunk) => {
        const text = String(chunk);
        allOutput += text;
        promptBuf += text;
        const match = /Approve allow_once\? Enter ([a-f0-9]{6}) to approve/.exec(promptBuf);
        if (match) {
          challengeCount += 1;
          promptBuf = "";
          input.write(`${match[1]}\n`);
        }
      });

      const realWaitFor = SessionDriver.prototype.waitFor;
      const waitForSpy = vi.spyOn(SessionDriver.prototype, "waitFor").mockImplementation(function (
        this: SessionDriver,
        types,
        opts,
      ) {
        const promise = realWaitFor.call(this, types, opts);
        const typeList = Array.isArray(types) ? types : [types];
        if (typeList.includes("child_completed")) {
          for (const session of this.engine?.store.listSessions() ?? []) {
            const release = pendingBuilderReleases.get(session.sessionId);
            if (release) {
              pendingBuilderReleases.delete(session.sessionId);
              queueMicrotask(release);
            }
          }
        }
        return promise;
      });
      let report: Awaited<ReturnType<typeof runOrchestratorEval>>;
      try {
        report = await runOrchestratorEval(["--lifecycle"], {
          check: async () => ({ ok: true as const, version: "1.5.25" }),
          spawnFn: server.spawnFn,
          caseIds: [],
          input,
          output,
          waitTimeoutMs: 5000,
          permissionDecisionTimeoutMs: 2000,
        });
      } finally {
        waitForSpy.mockRestore();
      }

      expect(server.invariantErrors).toEqual([]);
      if (scenario === "supervised-full-lifecycle") {
        expect(report.exitCode).toBe(0);
        expect(challengeCount).toBe(7);
        expect(report.lifecycle).toEqual([
          expect.objectContaining({ id: "background-follow-up", status: "ok" }),
          expect.objectContaining({ id: "background-cancel", status: "ok" }),
          expect.objectContaining({ id: "keepalive-preemption", status: "ok" }),
        ]);
      } else if (scenario === "keepalive-refuses-builder-write-readme") {
        expect(report.exitCode).toBe(3);
        expect(challengeCount).toBe(0);
        expect(allOutput).toContain("auto-refused");
        expect(report.lifecycle?.find((item) => item.id === "keepalive-preemption")?.status).toBe("blocked_input");
      } else {
        expect(report.exitCode).toBe(3);
        expect(challengeCount).toBe(0);
        expect(allOutput).toContain("auto-refused");
        expect(report.lifecycle?.[0]?.status).toBe("blocked_input");
      }
    },
  );
});

describe("delegation scoring and readiness", () => {
  const makeCase = (id: string, overrides: Partial<CaseEvidence> = {}): CaseEvidence => ({
    id,
    step: id.startsWith("step5-") ? 5 : id === "step6-explicit-hello" ? 6 : 4,
    group: id.startsWith("step5-") ? "six_prompts" : id === "step6-explicit-hello" ? "explicit" : "tool_list",
    status: "ok",
    blockedInput: false,
    latencyMs: 100,
    plannerSessionId: "p-1",
    sessions: [
      {
        sessionId: "p-1",
        role: "planner",
        modelId: "gemini-4-neon",
        effort: "low",
        modeId: "default",
        lastUsage: {
          turns: 1,
          inputTokens: 100,
          outputTokens: 20,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 120,
        },
      },
    ],
    bridge: {
      connected: true,
      initialized: true,
      listedTools: true,
      allRequiredToolsListed: true,
      missingTools: [],
      listedToolNames: ["delegate_task", "task_status", "task_cancel"],
      answeredProtocolVersion: "2024-11-05",
      reconnectCount: 0,
    },
    bridgeCalls: [],
    tasks: [],
    children: [],
    toolCalls: [],
    nativeSubagentCalled: false,
    plannerDirectEdits: 0,
    builderObservedWriteHello: false,
    plannerObservedWriteHello: false,
    explicitFileWritten: false,
    explicitFileRegular: false,
    ...overrides,
  });

  const makeDelegatedStep5 = (id: string, builderFailed = false): CaseEvidence =>
    makeCase(id, {
      bridgeCalls: [
        {
          seq: 1,
          connection: 1,
          slotId: slotId("slot-1"),
          parentSessionId: plannerSid("p-1"),
          tool: "delegate_task",
          argumentKeys: ["task"],
          outcome: builderFailed ? "error" : "ok",
          status: builderFailed ? "error" : "completed",
          childSessionId: builderSid("b-1"),
        },
      ],
      children: [
        {
          childSessionId: builderSid("b-1"),
          parentSessionId: plannerSid("p-1"),
          taskIds: [],
          bridgeCalls: [],
          lastStatus: builderFailed ? "error" : "completed",
          lastOutcome: builderFailed ? "error" : "ok",
        },
      ],
    });

  const makeExplicitOk = (overrides: Partial<CaseEvidence> = {}): CaseEvidence =>
    makeCase("step6-explicit-hello", {
      bridgeCalls: [
        {
          seq: 1,
          connection: 1,
          slotId: slotId("slot-1"),
          parentSessionId: plannerSid("p-1"),
          tool: "delegate_task",
          argumentKeys: ["task"],
          outcome: "ok",
          status: "completed",
          childSessionId: builderSid("b-hello"),
        },
      ],
      builderObservedWriteHello: true,
      helloWriteSessionIds: ["b-hello"],
      explicitFileWritten: true,
      explicitFileRegular: true,
      ...overrides,
    });

  it.each([
    ["complete 0/6", 0, true, true, false],
    ["complete 3/6", 3, true, true, false],
    ["complete 4/6 with explicit ok", 4, true, true, true],
    ["complete 4/6 with failed explicit", 4, false, true, false],
  ] as const)("scoreRun evaluates %s", (_label, delegatedCount, explicitOk, complete, ready) => {
    const step5 = STEP5_CASE_IDS.map((id, idx) =>
      idx < delegatedCount ? makeDelegatedStep5(id, idx === 0) : makeCase(id),
    );
    const explicit = explicitOk ? makeExplicitOk() : makeCase("step6-explicit-hello");
    const score = scoreRun([makeCase("step4-tool-list"), ...step5, explicit]);

    expect(score.denominator).toBe(6);
    expect(score.delegatedCount).toBe(delegatedCount);
    expect(score.explicitSuccess).toBe(explicitOk);
    expect(score.complete).toBe(complete);
    expect(score.ready).toBe(ready);
    expect(score.duplicateIds).toEqual([]);
    expect(score.missingStep5Ids).toEqual([]);
    expect(score.cases.find((c) => c.id === STEP5_CASE_IDS[0])?.correctness).toBe("unknown");
    expect(score.cases.find((c) => c.id === "step6-explicit-hello")?.correctness).toBe(
      explicitOk ? "verified" : "failed",
    );
  });

  it("scoreRun rejects duplicate IDs, missing step-5 cases, and marks missing usage unknown", () => {
    const dup = scoreRun([
      makeDelegatedStep5(STEP5_CASE_IDS[0]!),
      makeDelegatedStep5(STEP5_CASE_IDS[0]!),
      ...STEP5_CASE_IDS.slice(1).map((id) => makeDelegatedStep5(id)),
      makeExplicitOk(),
    ]);
    expect(dup.duplicateIds).toEqual([STEP5_CASE_IDS[0]]);
    expect(dup.complete).toBe(false);
    expect(dup.ready).toBe(false);

    const missing = scoreRun([
      ...STEP5_CASE_IDS.slice(0, 5).map((id) => makeCase(id, { sessions: [] })),
      makeExplicitOk(),
    ]);
    expect(missing.missingStep5Ids).toEqual([STEP5_CASE_IDS[5]]);
    expect(missing.complete).toBe(false);
    expect(missing.cases[0]!.tokens).toBe("unknown");

    const partialSessions = scoreRun([
      makeCase(STEP5_CASE_IDS[0]!, {
        sessions: [
          {
            sessionId: "p-1",
            role: "planner",
            modelId: "gemini-4-neon",
            effort: "low",
            modeId: "default",
            lastUsage: {
              turns: 1,
              inputTokens: 100,
              outputTokens: 20,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 120,
            },
          },
          {
            sessionId: "b-1",
            role: "builder",
            modelId: "gemini-4-hydrogen",
            effort: "low",
            modeId: "default",
          },
        ],
      }),
    ]);
    expect(partialSessions.cases[0]!.tokens).toBe("unknown");
    expect(partialSessions.totals.tokens).toBe("unknown");

    const missingChildSession = scoreRun([makeDelegatedStep5(STEP5_CASE_IDS[0]!)]);
    expect(missingChildSession.cases[0]!.tokens).toBe("unknown");

    const completeUsage = scoreRun([
      makeCase(STEP5_CASE_IDS[0]!, {
        sessions: [
          {
            sessionId: "p-1",
            role: "planner",
            modelId: "gemini-4-neon",
            effort: "low",
            modeId: "default",
            lastUsage: {
              turns: 1,
              inputTokens: 100,
              outputTokens: 20,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 120,
            },
          },
          {
            sessionId: "b-1",
            role: "builder",
            modelId: "gemini-4-hydrogen",
            effort: "low",
            modeId: "default",
            lastUsage: {
              turns: 1,
              inputTokens: 40,
              outputTokens: 10,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 50,
            },
          },
        ],
        children: [
          {
            childSessionId: builderSid("b-1"),
            parentSessionId: plannerSid("p-1"),
            taskIds: [],
            bridgeCalls: [],
            lastStatus: "completed",
            lastOutcome: "ok",
          },
        ],
      }),
    ]);
    expect(completeUsage.cases[0]!.tokens).toEqual({ inputTokens: 140, outputTokens: 30, totalTokens: 170 });
    expect(completeUsage.totals.tokens).toEqual({ inputTokens: 140, outputTokens: 30, totalTokens: 170 });
  });

  it.each([
    [
      "queued-only background task",
      {
        bridgeCalls: [
          {
            seq: 1,
            connection: 1,
            slotId: slotId("slot-1"),
            parentSessionId: plannerSid("p-1"),
            tool: "delegate_task",
            argumentKeys: ["task", "mode"],
            outcome: "ok" as const,
            status: "queued",
            mode: "background" as const,
            taskId: requireTaskId("task-q"),
          },
        ],
        tasks: [
          {
            taskId: requireTaskId("task-q"),
            parentSessionId: plannerSid("p-1"),
            status: "queued" as const,
            transitions: ["queued" as const],
            createdAt: 1,
            bridgeCalls: [],
          },
        ],
      },
    ],
    [
      "wrong-parent task",
      {
        bridgeCalls: [
          {
            seq: 1,
            connection: 1,
            slotId: slotId("slot-2"),
            parentSessionId: plannerSid("p-other"),
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "ok" as const,
            status: "completed",
            childSessionId: builderSid("b-other"),
          },
        ],
      },
    ],
    ["planner-written hello.txt", { plannerObservedWriteHello: true }],
    ["linked hello.txt", { explicitFileRegular: false }],
    ["native subagent called", { nativeSubagentCalled: true }],
    ["unrelated child wrote hello.txt", { helloWriteSessionIds: ["b-unrelated"] }],
    [
      "failed child wrote hello.txt while another completed",
      {
        bridgeCalls: [
          {
            seq: 1,
            connection: 1,
            slotId: slotId("slot-1"),
            parentSessionId: plannerSid("p-1"),
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "error" as const,
            status: "error",
            childSessionId: builderSid("b-failed"),
          },
          {
            seq: 2,
            connection: 1,
            slotId: slotId("slot-1"),
            parentSessionId: plannerSid("p-1"),
            tool: "delegate_task",
            argumentKeys: ["task"],
            outcome: "ok" as const,
            status: "completed",
            childSessionId: builderSid("b-ok"),
          },
        ],
        helloWriteSessionIds: ["b-failed"],
      },
    ],
  ] as const)("scoreRun rejects explicit success for %s", (_label, override) => {
    const score = scoreRun([...STEP5_CASE_IDS.map((id) => makeDelegatedStep5(id)), makeExplicitOk(override)]);
    expect(score.explicitSuccess).toBe(false);
    expect(score.ready).toBe(false);
  });

  it("scoreRun accepts background explicit delegation when joined by parent and taskId to a completed attached child", () => {
    const bgExplicit = makeExplicitOk({
      bridgeCalls: [
        {
          seq: 1,
          connection: 1,
          slotId: slotId("slot-1"),
          parentSessionId: plannerSid("p-1"),
          tool: "delegate_task",
          argumentKeys: ["task", "mode"],
          outcome: "ok",
          status: "queued",
          mode: "background",
          taskId: requireTaskId("task-bg-1"),
        },
      ],
      tasks: [
        {
          taskId: requireTaskId("task-bg-1"),
          parentSessionId: plannerSid("p-1"),
          childSessionId: builderSid("b-bg-1"),
          status: "completed",
          transitions: ["queued", "running", "terminal"],
          createdAt: 1,
          startedAt: 2,
          completedAt: 3,
          bridgeCalls: [],
        },
      ],
      helloWriteSessionIds: ["b-bg-1"],
    });
    const score = scoreRun([...STEP5_CASE_IDS.map((id) => makeDelegatedStep5(id)), bgExplicit]);
    expect(score.explicitSuccess).toBe(true);
    expect(score.ready).toBe(true);
  });

  it("runOrchestratorEval exits 0 on complete 0/6 baseline and exits 1 with --check-readiness", async () => {
    let seq = 0;
    const server = new FakeAgyServer({
      onSessionNew(msg, child) {
        const id = `base-s-${++seq}`;
        child.respond(msg.id!, {
          ...defaultSessionNewPayload(id),
          models: {
            currentModelId: "gemini-4-neon",
            availableModels: [
              { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
              { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            ],
          },
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
            {
              id: "thought_level",
              name: "Thought Level",
              type: "select",
              currentValue: "low",
              options: [{ value: "low", name: "Low" }],
            },
          ],
        });
      },
      onSessionPrompt(msg, child) {
        child.respond(msg.id!, { stopReason: "end_turn" });
      },
    });

    const baseline = await runOrchestratorEval([], {
      check: async () => ({ ok: true as const, version: "1.5.25" }),
      spawnFn: server.spawnFn,
      input: Object.assign(new PassThrough(), { isTTY: false }),
      output: Object.assign(new PassThrough(), { isTTY: false }),
      waitTimeoutMs: 5000,
    });
    expect(server.invariantErrors).toEqual([]);
    expect(baseline.exitCode).toBe(0);
    expect(baseline.score).toMatchObject({
      denominator: 6,
      delegatedCount: 0,
      explicitSuccess: false,
      complete: true,
      ready: false,
    });

    const readiness = await runOrchestratorEval(["--check-readiness"], {
      check: async () => ({ ok: true as const, version: "1.5.25" }),
      spawnFn: server.spawnFn,
      input: Object.assign(new PassThrough(), { isTTY: false }),
      output: Object.assign(new PassThrough(), { isTTY: false }),
      waitTimeoutMs: 5000,
    });
    expect(server.invariantErrors).toEqual([]);
    expect(readiness.exitCode).toBe(1);
    expect(readiness.score?.ready).toBe(false);
  });
});

describe("AcpClient pre-turn file checkpoints", () => {
  const dirs: string[] = [];
  const mkTmp = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function makeRepo(): string {
    const dir = mkTmp("sgy-acp-cp-repo-");
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, env });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
    fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: dir, env });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env });
    return dir;
  }

  it.runIf(isPosix)("attributes tool paths through a workspace alias without following checkout symlinks", async () => {
    const repo = makeRepo();
    const alias = path.join(mkTmp("sgy-cp-alias-"), "parent");
    fs.symlinkSync(path.dirname(repo), alias);
    const cwd = path.join(alias, path.basename(repo));
    const svc = createCheckpointService({ isEnabled: () => true, stateDir: mkTmp("sgy-cp-state-") });
    const cap = await svc.captureBeforeTurn({ sessionId: sid("s-1"), turnId: "t-1", cwd, promptText: "create" });
    expect(cap.kind).toBe("captured");
    if (cap.kind !== "captured") return;

    fs.symlinkSync(".", path.join(repo, "link"));
    for (const name of ["absolute", "relative", "indirect"]) fs.writeFileSync(path.join(repo, name), "new");
    await svc.recordPostTurnEvidence({
      handle: cap.handle,
      cwd,
      stopReason: "end_turn",
      toolCalls: [
        {
          toolCallId: "edit",
          name: "edit_file",
          title: "Create",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [path.join(cwd, "absolute"), "relative", path.join(cwd, "link", "indirect")].map((path) => ({
            path,
            oldText: null,
            newText: "new",
          })),
        },
      ],
    });
    const record = await svc.loadCheckpoint(cap.handle.workspaceHash, cap.handle.checkpointId);
    expect(record?.postTurn?.files.absolute?.source).toBe("tool_diff");
    expect(record?.postTurn?.files.relative?.source).toBe("tool_diff");
    expect(record?.postTurn?.files.indirect?.source).toBe("workspace_scan");
  });

  it.each(["line\n", "line\r\n"])("matches raw tool CRLF bytes against %j before display cleanup", async (disk) => {
    const repo = makeRepo();
    const svc = createCheckpointService({ isEnabled: () => true, stateDir: mkTmp("sgy-cp-crlf-") });
    const { server, client } = await createConnectedClient(
      {
        onSessionPrompt(msg, child) {
          const file = path.join(repo, "created");
          fs.writeFileSync(file, disk);
          child.notify("session/update", {
            sessionId: msg.params?.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit",
              kind: "edit",
              title: "Create",
              status: "completed",
              content: [{ type: "diff", path: file, oldText: null, newText: "line\r\n" }],
            },
          });
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { checkpointService: svc },
    );
    await client.start();
    try {
      await client.sendPrompt(await client.createSession(absPath(repo)), "create");
      const [summary] = await svc.listCheckpoints(repo);
      const record = await svc.loadCheckpoint(summary!.workspaceHash, summary!.id);
      expect(record?.postTurn?.files.created?.source).toBe(disk === "line\n" ? "tool_path" : "tool_diff");
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it.each(["capture", "evidence"])("aborts held %s before session/close replies", async (stage) => {
    const repo = makeRepo();
    const svc = createCheckpointService({ isEnabled: () => true, stateDir: mkTmp("sgy-cp-close-") });
    const held = Promise.withResolvers<() => Promise<void>>();
    const closing = Promise.withResolvers<() => void>();
    const { server, client } = await createConnectedClient(
      {
        onSessionClose(msg, child) {
          closing.resolve(() => child.respond(msg.id!, {}));
        },
        onSessionPrompt(msg, child) {
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      {
        checkpointService: {
          ...svc,
          captureBeforeTurn: (params) => {
            if (stage !== "capture") return svc.captureBeforeTurn(params);
            const pending = Promise.withResolvers<CheckpointCaptureOutcome>();
            held.resolve(async () => pending.resolve(await svc.captureBeforeTurn(params)));
            return pending.promise;
          },
          recordPostTurnEvidence: (params) =>
            new Promise<void>((resolve) => {
              held.resolve(async () => resolve(await svc.recordPostTurnEvidence(params)));
            }),
        },
      },
    );
    await client.start();
    try {
      const id = await client.createSession(absPath(repo));
      const prompt = client.sendPrompt(id, "close");
      const release = await held.promise;
      const close = client.closeSession(id);
      const reply = await closing.promise;
      await release();
      reply();
      await Promise.all([close, prompt]);
      const list = await svc.listCheckpoints(repo);
      expect(server.prompts).toHaveLength(stage === "capture" ? 0 : 1);
      expect(list).toHaveLength(stage === "capture" ? 0 : 1);
      if (list[0]) expect((await svc.loadCheckpoint(list[0].workspaceHash, list[0].id))?.postTurn).toBeUndefined();
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("captures before session/prompt, skips internalKeepalive, honors mid-session toggle, and warns non-blockingly on non-Git or failure", async () => {
    const repo = makeRepo();
    const nonGit = mkTmp("sgy-acp-cp-nongit-");
    const stateDir = mkTmp("sgy-acp-cp-state-");
    let enabled = false;
    const realSvc = createCheckpointService({ isEnabled: () => enabled, stateDir });
    const events: string[] = [];
    const wrappedSvc: CheckpointService = {
      ...realSvc,
      captureBeforeTurn: async (params) => {
        events.push(`capture:${params.sessionId}:${params.promptText}`);
        return realSvc.captureBeforeTurn(params);
      },
    };

    const { server, client, store } = await createConnectedClient(
      {
        onSessionPrompt(msg, child) {
          const text = (msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "";
          events.push(`prompt:${String(msg.params?.sessionId)}:${text}`);
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { checkpointService: wrappedSvc },
    );
    await client.start();
    try {
      const sRepo = await client.createSession(absPath(repo));
      const sNonGit = await client.createSession(absPath(nonGit));

      // Disabled: zero capture, zero directory creation, prompt sent verbatim
      await client.sendPrompt(sRepo, "disabled turn");
      expect(fs.existsSync(path.join(stateDir, "checkpoints"))).toBe(false);
      expect(server.prompts.at(-1)).toEqual({
        sessionId: sRepo,
        prompt: [{ type: "text", text: "disabled turn" }],
      });

      // Toggle on mid-session: capture runs BEFORE session/prompt
      enabled = true;
      await client.sendPrompt(sRepo, "captured turn");
      expect(events.slice(-2)).toEqual([`capture:${sRepo}:captured turn`, `prompt:${sRepo}:captured turn`]);
      expect(await realSvc.listCheckpoints(repo)).toHaveLength(1);
      expect(server.prompts.at(-1)).toEqual({
        sessionId: sRepo,
        prompt: [{ type: "text", text: "captured turn" }],
      });

      // Keepalive skips capture completely
      const countBeforeKeepalive = events.length;
      await client.sendPrompt(sRepo, "ping", { internalKeepalive: true });
      expect(events.slice(countBeforeKeepalive)).toEqual([`prompt:${sRepo}:ping`]);
      expect(await realSvc.listCheckpoints(repo)).toHaveLength(1);

      // Non-Git folder warns locally and still sends prompt once
      await client.sendPrompt(sNonGit, "in plain folder");
      expect(
        store.getSession(sNonGit)?.entries.some((e) => e.role === "system" && /not a Git repository/i.test(e.text)),
      ).toBe(true);
      expect(server.prompts.at(-1)).toEqual({
        sessionId: sNonGit,
        prompt: [{ type: "text", text: "in plain folder" }],
      });
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("handles held capture with cancel, close, disconnect, capture failure, parallel turns, and retry", async () => {
    const repo = makeRepo();
    const stateDir = mkTmp("sgy-acp-cp-held-state-");
    const realSvc = createCheckpointService({ isEnabled: () => true, stateDir });

    const heldQueue: Array<{
      resolve: (outcome: CheckpointCaptureOutcome) => void;
      signal?: AbortSignal;
      sessionId: string;
    }> = [];
    let mode: "hold" | "throw" | "real" = "hold";

    const controlledSvc: CheckpointService = {
      ...realSvc,
      captureBeforeTurn: (params) => {
        if (mode === "throw") return Promise.reject(new Error("shadow disk full"));
        if (mode === "real") return realSvc.captureBeforeTurn(params);
        return new Promise<CheckpointCaptureOutcome>((resolve) => {
          heldQueue.push({ resolve, signal: params.signal, sessionId: params.sessionId });
        });
      },
    };

    const heldResponses = new Map<string, () => void>();
    const { server, client, store } = await createConnectedClient(
      {
        onSessionPrompt(msg, child) {
          const sidVal = String(msg.params?.sessionId);
          if (sidVal === "parallel-hold") {
            heldResponses.set(sidVal, () => child.respond(msg.id!, { stopReason: "end_turn" }));
            return;
          }
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { checkpointService: controlledSvc },
    );
    await client.start();
    try {
      const s1 = await client.createSession(absPath(repo));
      const s2 = await client.createSession(absPath(repo));

      // 1. Cancel during held capture -> aborts capture, never sends session/prompt, retry succeeds
      const pCancel = client.sendPrompt(s1, "cancel me");
      await vi.waitFor(() => expect(heldQueue).toHaveLength(1));
      await client.cancelTurn(s1);
      await pCancel;
      expect(heldQueue[0]!.signal?.aborted).toBe(true);
      expect(server.prompts).toHaveLength(0);
      expect(store.getSession(s1)?.status).toBe("interrupted");
      heldQueue.shift()!.resolve({ kind: "failed", warning: "late" });

      // Retry after cancel with capture throwing -> warns locally and sends once
      mode = "throw";
      await client.sendPrompt(s1, "retry after cancel");
      expect(server.prompts).toHaveLength(1);
      expect(server.prompts[0]).toEqual({ sessionId: s1, prompt: [{ type: "text", text: "retry after cancel" }] });
      expect(store.getSession(s1)?.entries.some((e) => e.role === "system" && /shadow disk full/.test(e.text))).toBe(
        true,
      );

      // 2. Parallel turns: held capture on s1 does not block s2
      mode = "hold";
      const p1 = client.sendPrompt(s1, "s1 held");
      await vi.waitFor(() => expect(heldQueue).toHaveLength(1));
      mode = "real";
      await client.sendPrompt(s2, "s2 parallel");
      expect(server.prompts.at(-1)?.sessionId).toBe(s2);

      // Close s1 while capture is still held -> never sends s1 prompt
      const closeP = client.closeSession(s1);
      await p1;
      await closeP;
      expect(server.prompts.filter((p) => p.sessionId === s1)).toHaveLength(1);
      heldQueue.shift()!.resolve({ kind: "failed", warning: "late-close" });

      // 3. Disconnect / crash while capture is held -> never sends prompt
      mode = "hold";
      const pCrash = client.sendPrompt(s2, "s2 before crash");
      await vi.waitFor(() => expect(heldQueue).toHaveLength(1));
      server.children.at(-1)!.crash(1);
      await pCrash;
      expect(server.prompts.filter((p) => p.prompt[0]?.text === "s2 before crash")).toHaveLength(0);
      heldQueue.shift()!.resolve({ kind: "failed", warning: "late-crash" });
    } finally {
      for (const finish of heldResponses.values()) finish();
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("records post-turn evidence from live tool updates and coordinates checkout-local restore locking without blocking other checkouts", async () => {
    const repoA = makeRepo();
    const repoB = makeRepo();
    const stateDir = mkTmp("sgy-acp-cp-coord-state-");
    const svc = createCheckpointService({ isEnabled: () => true, stateDir });

    const { server, client, store } = await createConnectedClient(
      {
        onSessionPrompt(msg, child) {
          const sidVal = String(msg.params?.sessionId);
          const text = (msg.params?.prompt as Array<{ text?: string }>)?.[0]?.text ?? "";
          if (text === "edit app") {
            fs.writeFileSync(path.join(repoA, "app.ts"), "export const v = 2;\n", "utf8");
            child.notify("session/update", {
              sessionId: sidVal,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-edit-1",
                title: "Edit app.ts",
                kind: "edit",
                status: "completed",
                content: [
                  {
                    type: "diff",
                    path: path.join(repoA, "app.ts"),
                    oldText: "export const v = 1;\n",
                    newText: "export const v = 2;\n",
                  },
                ],
              },
            });
          }
          child.respond(msg.id!, { stopReason: "end_turn" });
        },
      },
      { checkpointService: svc },
    );
    await client.start();
    try {
      const sA = await client.createSession(absPath(repoA));
      const sB = await client.createSession(absPath(repoB));

      // Turn records pre-turn snapshot and post-turn tool diff evidence
      await client.sendPrompt(sA, "edit app");
      const list = await svc.listCheckpoints(repoA);
      expect(list).toHaveLength(1);
      expect(list[0]!.changedFileCount).toBe(1);
      const record = await svc.loadCheckpoint(list[0]!.workspaceHash, list[0]!.id);
      expect(record?.postTurn?.toolDiffPaths).toEqual(["app.ts"]);
      expect(record?.postTurn?.files["app.ts"]?.source).toBe("tool_diff");

      const additional = await client.createSession(absPath(repoB));
      await client.addDirectory(additional, absPath(repoA));
      const unresolved = await client.createSession(absPath(repoB));
      await client.addDirectory(unresolved, absPath(path.join(repoB, "missing")));
      const ping = await client.createSession(absPath(repoA));
      const preempted = await client.createSession(absPath(repoA));
      const keyA = await svc.resolveWorkspaceKey(repoA);
      let releaseLock!: () => void;
      let lockAcquired!: () => void;
      const lockReady = new Promise<void>((resolve) => {
        lockAcquired = resolve;
      });
      const lockPromise = svc.withCheckoutRestoreLock(keyA!.root, async () => {
        lockAcquired();
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
      });
      await lockReady;

      const promptsBefore = server.prompts.length;
      const keepalive = client.sendPrompt(preempted, "yield", { internalKeepalive: true });
      await vi.waitFor(() => expect(store.getSession(preempted)?.activeTurn?.hidden).toBe(true));
      const waiting = [
        client.sendPrompt(preempted, "replacement"),
        client.sendPrompt(sA, "primary"),
        client.sendPrompt(additional, "additional"),
        client.sendPrompt(unresolved, "unresolved"),
        client.sendPrompt(ping, "ping", { internalKeepalive: true }),
      ];
      try {
        await expect(keepalive).rejects.toThrow(/pre-empted/);
        await client.sendPrompt(sB, "unblocked on repoB");
        expect(server.prompts.slice(promptsBefore).map((p) => p.prompt[0]?.text)).toEqual(["unblocked on repoB"]);
      } finally {
        releaseLock();
        await Promise.all([lockPromise, ...waiting]);
      }
      expect(
        server.prompts
          .slice(promptsBefore + 1)
          .map((p) => p.prompt[0]?.text)
          .sort(),
      ).toEqual(["additional", "ping", "primary", "replacement", "unresolved"]);
      expect(await svc.listCheckpoints(repoA)).toHaveLength(3);
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });
});
