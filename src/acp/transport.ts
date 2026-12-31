import { execFileSync, type spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AnyMessage,
  type ClientConnection,
  type InitializeRequest,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import {
  killChildProcessSync,
  markWrappedChild,
  mergeEnv,
  resolveAgySpawn,
  terminateChildProcess,
} from "./agy-command.js";
import { scrubBridgePayload, type DebugLogger } from "./debug-log.js";
import { formatStartupError } from "./startup-errors.js";
import { isRecord } from "../util/guards.js";
import { stripTerminalControls } from "../util/terminal-text.js";

export const SESSION_UPDATE_INTERNAL_METHOD = "_supergravity/session_update";
const MAX_STDERR_CHARS = 4096;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

export { terminateChildProcess };

export function appendTail(current: string, chunk: unknown, maxChars: number = MAX_STDERR_CHARS): string {
  const next = `${current}${String(chunk)}`;
  return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

function safeLog(debugLogger: DebugLogger, direction: "in" | "out" | "app", payload: unknown): void {
  try {
    debugLogger.log(direction, payload);
  } catch {}
}

function sanitizeUnexpectedExitStderr(stderrText: string, bridgeSecrets: ReadonlySet<string>): string {
  if (stderrText.length === 0) return "";
  const stripped = stripTerminalControls(scrubBridgePayload(stderrText, bridgeSecrets), { keepLayout: true });
  return appendTail("", scrubBridgePayload(stripped, bridgeSecrets), MAX_STDERR_CHARS).trim();
}

export function createLoggedStream(
  base: Stream,
  debugLogger: DebugLogger,
  bridgeSecrets: ReadonlySet<string> = new Set(),
): Stream {
  const loggingEnabled = debugLogger.filePath !== null;

  const readable = base.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(raw, controller) {
        // agy can echo its MCP environment in errors and session updates, even without --debug.
        const message = scrubBridgePayload(raw, bridgeSecrets);
        if (loggingEnabled) {
          safeLog(debugLogger, "in", message);
        }
        // Rewrite incoming session/update to an internal method so
        // ClientApp's built-in SessionUpdateRouter does not reject or drop
        // valid-for-store payloads while preserving FIFO dispatch ordering.
        if (isRecord(message) && !("id" in message) && message.method === methods.client.session.update) {
          controller.enqueue({ ...message, method: SESSION_UPDATE_INTERNAL_METHOD });
          return;
        }
        controller.enqueue(message);
      },
    }),
  );

  if (!loggingEnabled) {
    return { readable, writable: base.writable };
  }

  const writer = base.writable.getWriter();
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      try {
        writer.releaseLock();
      } catch {}
    }
  };

  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      safeLog(debugLogger, "out", message);
      await writer.write(message);
    },
    async close() {
      if (released) {
        return;
      }
      try {
        await writer.close();
      } finally {
        release();
      }
    },
    async abort(reason) {
      if (released) {
        return;
      }
      try {
        await writer.abort(reason);
      } finally {
        release();
      }
    },
  });

  return { readable, writable };
}

export function teardownChildAndConnection(
  child: ChildProcess | null,
  conn: ClientConnection | null,
  { kill = true, wrapped = false }: { kill?: boolean; wrapped?: boolean } = {},
): void {
  let treeTerminated = false;
  if (
    kill &&
    process.platform === "win32" &&
    wrapped &&
    child?.pid !== undefined &&
    child.exitCode == null &&
    child.signalCode == null
  ) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 500,
        stdio: "ignore",
      });
      treeTerminated = true;
    } catch {}
  }
  try {
    conn?.close();
  } catch {}
  if (!child) return;
  try {
    child.stdin?.end();
  } catch {}
  if (kill && !treeTerminated && !child.killed && child.exitCode == null && child.signalCode == null) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
}

export interface AgyTransportOptions {
  isolated: boolean;
  spawnFn: typeof spawn;
  debugLogger: DebugLogger;
  appVersion: string;
  killGraceMs?: number;
  autoCompactOverride?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onSessionUpdate: (notification: SessionNotification) => void;
  onRequestPermission: (params: RequestPermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse>;
  onUnexpectedExit: (child: ChildProcess, conn: ClientConnection) => void;
  isStopped: () => boolean;
}

const SHUTDOWN_CANCEL_TIMEOUT_MS = 500;
const DEFAULT_TRANSPORT_KILL_GRACE_MS = 2000;

export class AgyTransport {
  private platform: NodeJS.Platform = process.platform;
  private wrapped = false;
  private readonly bridgeSecrets = new Set<string>();
  private readonly terminatingChildren = new Set<{
    child: ChildProcess;
    platform: NodeJS.Platform;
    promise: Promise<void>;
  }>();
  private readonly stderrDetachers = new Map<ChildProcess, () => void>();
  child: ChildProcess | null = null;
  connection: ClientConnection | null = null;

  private detachChildStderr(child: ChildProcess | null): void {
    if (!child) return;
    const detach = this.stderrDetachers.get(child);
    if (!detach) return;
    this.stderrDetachers.delete(child);
    detach();
  }

  registerBridgeSecret(secret: string): void {
    this.bridgeSecrets.add(secret);
  }

  isConnected(): boolean {
    return Boolean(this.connection && !this.connection.signal.aborted);
  }

  requireConnection(): ClientConnection {
    if (!this.connection || this.connection.signal.aborted) {
      throw new Error("ACP client is not connected. Call start() first.");
    }
    return this.connection;
  }

  clearDead(deadChild: ChildProcess, deadConn: ClientConnection): void {
    if (this.child === deadChild) {
      this.child = null;
    }
    if (this.connection === deadConn) {
      this.connection = null;
    }
    deadConn.close(new Error("agy acp exited unexpectedly"));
  }

  private terminateOwnedChild(
    child: ChildProcess,
    conn: ClientConnection | null,
    wrapped: boolean,
    killGraceMs: number,
    platform: NodeJS.Platform,
  ): Promise<void> {
    if (!wrapped) {
      teardownChildAndConnection(child, conn, { kill: false, wrapped: false });
    }
    const entry = {
      child,
      platform,
      promise: Promise.resolve(),
    };
    const promise = terminateChildProcess(child, killGraceMs, platform).finally(() => {
      this.terminatingChildren.delete(entry);
      this.detachChildStderr(child);
      if (wrapped) {
        teardownChildAndConnection(child, conn, { kill: false, wrapped: true });
      }
    });
    entry.promise = promise;
    this.terminatingChildren.add(entry);
    return promise;
  }

  teardown(kill: boolean): ChildProcess | null {
    const conn = this.connection;
    const child = this.child;
    this.connection = null;
    this.child = null;
    this.detachChildStderr(child);
    teardownChildAndConnection(child, conn, { kill, wrapped: this.wrapped });
    if (kill) {
      for (const entry of this.terminatingChildren) {
        this.detachChildStderr(entry.child);
        killChildProcessSync(entry.child, entry.platform, true);
      }
    }
    return child;
  }

  async cancelInFlightAndStop(
    inFlightIds: ReadonlySet<string>,
    killGraceMs: number,
    onBeforeTeardown: () => void,
    recoveryPromise: Promise<void> | null,
  ): Promise<void> {
    const cancelConn = this.connection;
    if (cancelConn && !cancelConn.signal.aborted && inFlightIds.size > 0) {
      await Promise.race([
        Promise.allSettled(
          [...inFlightIds].map((sessionId) => cancelConn.agent.notify(methods.agent.session.cancel, { sessionId })),
        ),
        delay(SHUTDOWN_CANCEL_TIMEOUT_MS),
      ]);
    }
    onBeforeTeardown();
    const platform = this.platform;
    const wrapped = this.wrapped;
    let terminated: Promise<void> | undefined;
    if (wrapped && this.child) {
      // Preserve the wrapper PID until taskkill has targeted its tree.
      const child = this.child;
      const conn = this.connection;
      this.child = null;
      this.connection = null;
      terminated = this.terminateOwnedChild(child, conn, true, killGraceMs, platform);
    } else {
      const child = this.teardown(false);
      terminated = child ? this.terminateOwnedChild(child, null, false, killGraceMs, platform) : undefined;
    }
    if (recoveryPromise) {
      await recoveryPromise.catch(() => {});
    }
    await terminated;
    if (this.terminatingChildren.size > 0) {
      await Promise.allSettled([...this.terminatingChildren].map((entry) => entry.promise));
    }
  }

  async spawnAndInitialize(options: AgyTransportOptions): Promise<InitializeResponse> {
    const args = options.isolated ? ["acp", "--process-per-session"] : ["acp"];
    const platform = options.platform ?? process.platform;
    const env = mergeEnv(
      options.env ?? process.env,
      {
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: "false",
        ...(options.autoCompactOverride ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: options.autoCompactOverride } : {}),
      },
      platform,
    );
    let resolved: ReturnType<typeof resolveAgySpawn>;
    let child: ChildProcess;
    try {
      resolved = resolveAgySpawn(args, { platform, env });
      child = options.spawnFn(resolved.cmd, resolved.args, {
        stdio: ["pipe", "pipe", "pipe"],
        ...(resolved.windowsHide ? { windowsHide: true } : {}),
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        env,
      });
    } catch (error) {
      throw formatStartupError(error);
    }
    if (resolved.wrapped) {
      markWrappedChild(child);
    }

    const killGraceMs = options.killGraceMs ?? DEFAULT_TRANSPORT_KILL_GRACE_MS;
    if (!child.stdin || !child.stdout) {
      await this.terminateOwnedChild(child, null, resolved.wrapped, killGraceMs, platform);
      throw new Error("Spawned 'agy acp' process is missing stdio pipes.");
    }

    let stderrText = "";
    let initSettled = false;
    const onStderr = (chunk: unknown): void => {
      stderrText = appendTail(stderrText, chunk);
    };
    let stderrDetached = false;
    const detachStderr = (): void => {
      if (!stderrDetached) {
        stderrDetached = true;
        child.stderr?.off("data", onStderr);
        this.stderrDetachers.delete(child);
      }
      if (initSettled) {
        stderrText = "";
      }
    };
    child.stderr?.on("data", onStderr);
    this.stderrDetachers.set(child, detachStderr);

    const rawStream = ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const stream = createLoggedStream(rawStream, options.debugLogger, this.bridgeSecrets);

    const app = client({ name: "supergravity-cli" })
      .onNotification(
        SESSION_UPDATE_INTERNAL_METHOD,
        (raw) => raw as SessionNotification,
        ({ params }) => {
          options.onSessionUpdate(params);
        },
      )
      .onRequest(
        methods.client.session.requestPermission,
        (raw) => raw as RequestPermissionRequest,
        ({ params, signal }): Promise<RequestPermissionResponse> => options.onRequestPermission(params, signal),
      );

    const conn = app.connect(stream);
    this.platform = platform;
    this.wrapped = resolved.wrapped;
    this.child = child;
    this.connection = conn;

    let initialized = false;
    let deathHandled = false;
    let unexpectedExit = false;
    let unexpectedExitLogged = false;
    let unexpectedExitReason = "agy acp exited unexpectedly";

    const logUnexpectedExitStderr = (): void => {
      if (unexpectedExitLogged || !unexpectedExit) return;
      const stderr = sanitizeUnexpectedExitStderr(stderrText, this.bridgeSecrets);
      if (stderr.length === 0) return;
      unexpectedExitLogged = true;
      safeLog(options.debugLogger, "app", {
        event: "agy_unexpected_exit_stderr",
        reason: unexpectedExitReason,
        stderr,
      });
    };

    const handleChildDeath = (reasonError?: Error): void => {
      if (deathHandled) {
        return;
      }
      deathHandled = true;

      if (!initialized) {
        conn.close(reasonError ?? new Error("agy acp exited before initialization completed"));
        return;
      }
      if (options.isStopped() || this.child !== child) {
        return;
      }
      unexpectedExit = true;
      unexpectedExitReason = reasonError?.message ?? "agy acp exited unexpectedly";
      options.onUnexpectedExit(child, conn);
    };

    child.on("error", (error) => {
      handleChildDeath(error);
    });
    child.once("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      handleChildDeath(new Error(`agy acp exited with ${detail}`));
    });
    child.once("close", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      handleChildDeath(new Error(`agy acp closed with ${detail}`));
      logUnexpectedExitStderr();
      detachStderr();
    });

    try {
      const initRequest: InitializeRequest = {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "supergravity-cli", version: options.appVersion },
      };
      const initResponse = await conn.agent.request<InitializeResponse>(methods.agent.initialize, initRequest);
      if (options.isStopped() || this.child !== child || deathHandled) {
        throw new Error("agy acp stopped during initialization");
      }
      initialized = true;
      initSettled = true;
      return initResponse;
    } catch (error) {
      initSettled = true;
      const capturedStderr = sanitizeUnexpectedExitStderr(stderrText, this.bridgeSecrets);
      detachStderr();
      const ownsChild = this.child === child;
      if (ownsChild) {
        this.child = null;
      }
      if (this.connection === conn) {
        this.connection = null;
      }
      if (ownsChild) {
        await this.terminateOwnedChild(child, conn, resolved.wrapped, killGraceMs, platform);
      } else {
        teardownChildAndConnection(null, conn, { kill: false });
      }
      throw formatStartupError(error, capturedStderr);
    }
  }
}
