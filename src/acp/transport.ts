import type { spawn, ChildProcess } from "node:child_process";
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
import { markWrappedChild, resolveAgySpawn, terminateChildProcess } from "./agy-command.js";
import type { DebugLogger } from "./debug-log.js";
import { formatStartupError } from "./startup-errors.js";
import { isRecord } from "../util/guards.js";

export const SESSION_UPDATE_INTERNAL_METHOD = "_supergravity/session_update";
const MAX_STDERR_CHARS = 4096;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

export { terminateChildProcess };

export function appendTail(
  current: string,
  chunk: unknown,
  maxChars: number = MAX_STDERR_CHARS,
): string {
  const next = `${current}${String(chunk)}`;
  return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

function safeLog(debugLogger: DebugLogger, direction: "in" | "out", payload: AnyMessage): void {
  try {
    debugLogger.log(direction, payload);
  } catch {
    // Never allow debug logging failures to interrupt ACP traffic.
  }
}

export function createLoggedStream(base: Stream, debugLogger: DebugLogger): Stream {
  const loggingEnabled = debugLogger.filePath !== null;

  const readable = base.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        if (loggingEnabled) {
          safeLog(debugLogger, "in", message);
        }
        // Rewrite incoming session/update in-place to an internal method so
        // ClientApp's built-in SessionUpdateRouter does not reject or drop
        // valid-for-store payloads while preserving FIFO dispatch ordering.
        if (
          isRecord(message) &&
          !("id" in message) &&
          message.method === methods.client.session.update
        ) {
          message.method = SESSION_UPDATE_INTERNAL_METHOD;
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
      } catch {
        // Ignore if already released.
      }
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
  { kill = true }: { kill?: boolean } = {},
): void {
  try {
    conn?.close();
  } catch {
    // Ignore connection close errors during teardown.
  }
  if (!child) {
    return;
  }
  try {
    child.stdin?.end();
  } catch {
    // Ignore stdin close errors during teardown.
  }
  if (kill && !child.killed && child.exitCode == null && child.signalCode == null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore kill errors if process already exited.
    }
  }
}

export interface AgyTransportOptions {
  isolated: boolean;
  spawnFn: typeof spawn;
  debugLogger: DebugLogger;
  appVersion: string;
  autoCompactOverride?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onSessionUpdate: (notification: SessionNotification) => void;
  onRequestPermission: (
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ) => Promise<RequestPermissionResponse>;
  onUnexpectedExit: (child: ChildProcess, conn: ClientConnection) => void;
  isStopped: () => boolean;
}

/**
 * Manages the `agy acp` child process, stdio NDJSON transport, and `initialize`
 * handshake (with `clientCapabilities: {}`).
 */
const SHUTDOWN_CANCEL_TIMEOUT_MS = 500;

export class AgyTransport {
  child: ChildProcess | null = null;
  connection: ClientConnection | null = null;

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

  teardown(kill: boolean): ChildProcess | null {
    const conn = this.connection;
    const child = this.child;
    this.connection = null;
    this.child = null;
    teardownChildAndConnection(child, conn, { kill });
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
          [...inFlightIds].map((sessionId) =>
            cancelConn.agent.notify(methods.agent.session.cancel, { sessionId }),
          ),
        ),
        delay(SHUTDOWN_CANCEL_TIMEOUT_MS),
      ]);
    }
    onBeforeTeardown();
    const child = this.teardown(false);
    const terminated = child ? terminateChildProcess(child, killGraceMs) : Promise.resolve();
    if (recoveryPromise) {
      await recoveryPromise.catch(() => {});
    }
    await terminated;
  }

  async spawnAndInitialize(options: AgyTransportOptions): Promise<InitializeResponse> {
    const args = options.isolated ? ["acp", "--process-per-session"] : ["acp"];
    const baseEnv = options.env ?? process.env;
    const resolved = resolveAgySpawn(args, {
      platform: options.platform ?? process.platform,
      env: baseEnv,
    });
    let child: ChildProcess;
    try {
      child = options.spawnFn(resolved.cmd, resolved.args, {
        stdio: ["pipe", "pipe", "pipe"],
        ...(resolved.windowsHide ? { windowsHide: true } : {}),
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(options.autoCompactOverride
          ? {
              env: {
                ...baseEnv,
                AGY_CLI_AUTO_COMPACT_OVERRIDE: options.autoCompactOverride,
              },
            }
          : {}),
      });
    } catch (error) {
      throw formatStartupError(error);
    }
    if (resolved.wrapped) {
      markWrappedChild(child);
    }

    if (!child.stdin || !child.stdout) {
      teardownChildAndConnection(child, null);
      throw new Error("Spawned 'agy acp' process is missing stdio pipes.");
    }

    let stderrText = "";
    const onStderr = (chunk: unknown): void => {
      stderrText = appendTail(stderrText, chunk);
    };
    child.stderr?.on("data", onStderr);
    const detachStderr = (): void => {
      child.stderr?.off("data", onStderr);
      stderrText = "";
    };

    const rawStream = ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const stream = createLoggedStream(rawStream, options.debugLogger);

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
        ({ params, signal }): Promise<RequestPermissionResponse> =>
          options.onRequestPermission(params, signal),
      );

    const conn = app.connect(stream);
    this.child = child;
    this.connection = conn;

    let initialized = false;
    let deathHandled = false;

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
    });

    try {
      const initRequest: InitializeRequest = {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "supergravity-cli", version: options.appVersion },
      };
      const initResponse = await conn.agent.request<InitializeResponse>(
        methods.agent.initialize,
        initRequest,
      );
      initialized = true;
      detachStderr();
      return initResponse;
    } catch (error) {
      const capturedStderr = stderrText;
      detachStderr();
      if (this.child === child) {
        this.child = null;
      }
      if (this.connection === conn) {
        this.connection = null;
      }
      teardownChildAndConnection(child, conn);
      throw formatStartupError(error, capturedStderr);
    }
  }
}
