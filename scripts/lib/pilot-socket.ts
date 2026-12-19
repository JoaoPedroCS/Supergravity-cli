import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { errorMessage, isRecord } from "../../src/util/guards.js";
import {
  createBoundedStderrWriter,
  createHeadlessRedactor,
  type BoundedStderrWriter,
  type WritableTextStream,
} from "./headless-redaction.js";
import { createPilotDriver, type PilotDriver } from "./pilot-driver.js";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  extractJsonRpcId,
  mapPilotErrorToRpc,
  PILOT_ERROR_CODES,
  PilotError,
  type JsonRpcId,
  type PilotDriverOptions,
  type PilotErrorCode,
} from "./pilot-protocol.js";

const SUN_PATH_SAFE_MAX_BYTES = 100;
const DEFAULT_DAEMON_IDLE_TIMEOUT_MS = 10 * 60_000;
const MIN_DAEMON_IDLE_TIMEOUT_MS = 50;
const DEFAULT_CLIENT_TIMEOUT_MS = 30_000;

const DRIVER_METHODS = new Set<string>([
  "launch",
  "send_keys",
  "resize",
  "wait_for_text",
  "wait_for_idle",
  "snapshot",
  "read_debug_log",
  "signal",
  "assert_clean_exit",
  "close_session",
]);

export type PilotSocketErrorCode =
  "SOCKET_PATH_OCCUPIED" | "SOCKET_PATH_TOO_LONG" | "INSECURE_SOCKET_DIR" | "SOCKET_FAILED";

export class PilotSocketError extends Error {
  readonly code: PilotSocketErrorCode;

  constructor(code: PilotSocketErrorCode, message: string) {
    super(message);
    this.name = "PilotSocketError";
    this.code = code;
  }
}

export interface PilotDaemonOptions {
  driver?: PilotDriver;
  driverOptions?: PilotDriverOptions;
  socketPath?: string;
  baseDir?: string;
  idleTimeoutMs?: number;
  maxMessageBytes?: number;
  signals?: readonly NodeJS.Signals[] | false;
  stderr?: WritableTextStream;
}

export interface PilotDaemon {
  readonly socketPath: string;
  readonly socketDir: string;
  readonly ownsSocketDir: boolean;
  readonly driver: PilotDriver;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export interface PilotSocketCallOptions {
  timeoutMs?: number;
}

function removeFileQuiet(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

function removeDirQuiet(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5 });
  } catch {}
}

function checkSocketPathLength(socketPath: string): void {
  const bytes = Buffer.byteLength(socketPath, "utf8");
  if (bytes >= SUN_PATH_SAFE_MAX_BYTES) {
    throw new PilotSocketError(
      "SOCKET_PATH_TOO_LONG",
      `Unix socket path (${bytes} bytes) exceeds safe POSIX sun_path limit of ${SUN_PATH_SAFE_MAX_BYTES - 1} bytes`,
    );
  }
}

function validateExplicitSocketPath(socketPath: string): { socketPath: string; socketDir: string } {
  if (socketPath.trim().length === 0 || !path.isAbsolute(socketPath)) {
    throw new PilotSocketError("INSECURE_SOCKET_DIR", "Explicit socketPath must be a non-empty absolute path");
  }
  checkSocketPathLength(socketPath);

  if (fs.lstatSync(socketPath, { throwIfNoEntry: false }) !== undefined) {
    throw new PilotSocketError("SOCKET_PATH_OCCUPIED", `Refused to bind occupied socket path: ${socketPath}`);
  }

  const parentDir = path.dirname(socketPath);
  const parentStat = fs.lstatSync(parentDir, { throwIfNoEntry: false });
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new PilotSocketError(
      "INSECURE_SOCKET_DIR",
      `Socket parent directory must be an existing non-symlink directory`,
    );
  }
  if (process.platform !== "win32") {
    if ((parentStat.mode & 0o077) !== 0) {
      throw new PilotSocketError(
        "INSECURE_SOCKET_DIR",
        `Socket parent directory must be owner-only (0700), got mode ${(parentStat.mode & 0o777).toString(8)}`,
      );
    }
    if (typeof process.getuid === "function" && parentStat.uid !== process.getuid()) {
      throw new PilotSocketError("INSECURE_SOCKET_DIR", "Socket parent directory is not owned by the current user");
    }
  }

  return { socketPath, socketDir: parentDir };
}

export async function startPilotDaemon(options: PilotDaemonOptions = {}): Promise<PilotDaemon> {
  const driver = options.driver ?? createPilotDriver(options.driverOptions);
  const maxMessageBytes = Math.max(1024, Math.floor(options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES));
  const idleTimeoutMs =
    options.idleTimeoutMs === undefined
      ? DEFAULT_DAEMON_IDLE_TIMEOUT_MS
      : Math.max(MIN_DAEMON_IDLE_TIMEOUT_MS, Math.floor(options.idleTimeoutMs));
  const redactor = createHeadlessRedactor(options.driverOptions?.secrets);
  const diag: BoundedStderrWriter | null = options.stderr ? createBoundedStderrWriter(options.stderr, redactor) : null;

  let resolvedSocketPath: string;
  let socketDir: string;
  let ownsSocketDir = false;

  if (options.socketPath !== undefined) {
    const validated = validateExplicitSocketPath(options.socketPath);
    resolvedSocketPath = validated.socketPath;
    socketDir = validated.socketDir;
  } else {
    let baseDir = options.baseDir ?? os.tmpdir();
    if (
      options.baseDir === undefined &&
      process.platform !== "win32" &&
      Buffer.byteLength(path.join(baseDir, "sgyp-XXXXXX", "p.sock"), "utf8") >= SUN_PATH_SAFE_MAX_BYTES &&
      fs.existsSync("/tmp")
    ) {
      baseDir = "/tmp";
    }
    socketDir = fs.mkdtempSync(path.join(baseDir, "sgyp-"));
    ownsSocketDir = true;
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(socketDir, 0o700);
      } catch (error) {
        removeDirQuiet(socketDir);
        throw new PilotSocketError("INSECURE_SOCKET_DIR", `Failed to chmod private socket dir: ${errorMessage(error)}`);
      }
    }
    resolvedSocketPath = path.join(socketDir, "p.sock");
    try {
      checkSocketPathLength(resolvedSocketPath);
    } catch (error) {
      removeDirQuiet(socketDir);
      throw error;
    }
  }

  const sockets = new Set<net.Socket>();
  let socketBound = false;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let activeRequests = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armIdleTimer = (): void => {
    clearIdleTimer();
    if (closing || activeRequests > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (closing || activeRequests > 0) return;
      void close();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const sendJson = (socket: net.Socket, payload: Record<string, unknown>): void => {
    if (socket.destroyed || socket.writableEnded) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch {}
  };

  const sendResult = (socket: net.Socket, id: JsonRpcId, result: unknown): void => {
    sendJson(socket, { jsonrpc: "2.0", id, result });
  };

  const sendError = (
    socket: net.Socket,
    id: JsonRpcId,
    code: number,
    message: string,
    data?: Record<string, unknown>,
  ): void => {
    sendJson(socket, {
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: redactor.redactText(message),
        ...(data !== undefined ? { data: redactor.redactValue(data) } : {}),
      },
    });
  };

  const handleLine = async (socket: net.Socket, line: string): Promise<void> => {
    activeRequests += 1;
    clearIdleTimer();
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        sendError(socket, null, -32700, "Parse error");
        return;
      }

      if (!isRecord(parsed)) {
        sendError(socket, null, -32600, "Invalid Request");
        return;
      }

      const hasId = "id" in parsed && parsed.id !== undefined;
      const id = extractJsonRpcId(parsed.id) ?? null;

      if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || parsed.method.length === 0) {
        sendError(socket, id, -32600, "Invalid Request");
        return;
      }

      const method = parsed.method;
      if (method === "ping") {
        if (hasId) sendResult(socket, id, { ok: true });
        return;
      }

      if (method === "shutdown") {
        let triggered = false;
        const triggerClose = () => {
          if (triggered) return;
          triggered = true;
          void close();
        };
        if (hasId && !socket.destroyed && !socket.writableEnded) {
          const payload = `${JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } })}\n`;
          try {
            socket.once("close", triggerClose);
            socket.once("error", triggerClose);
            socket.end(payload, triggerClose);
          } catch {
            triggerClose();
          }
        } else {
          queueMicrotask(triggerClose);
        }
        return;
      }

      if (!DRIVER_METHODS.has(method)) {
        if (hasId) sendError(socket, id, -32601, `Method not found: ${method}`);
        return;
      }

      try {
        const result = await driver.dispatch(method, parsed.params ?? {});
        if (hasId) sendResult(socket, id, result);
      } catch (error) {
        if (hasId) {
          const mapped = mapPilotErrorToRpc(error);
          sendError(socket, id, mapped.code, mapped.message, mapped.data);
        }
      }
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
      if (!closing && activeRequests === 0) {
        armIdleTimer();
      }
    }
  };

  const server = net.createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);

    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let discardingOversized = false;

    socket.on("close", () => {
      sockets.delete(socket);
      lineChunks = [];
      lineBytes = 0;
    });
    socket.on("error", () => {
      socket.destroy();
    });

    socket.on("data", (chunk: Buffer | string) => {
      if (closing) return;
      let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      while (buf.byteLength > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          if (discardingOversized) return;
          if (lineBytes + buf.byteLength > maxMessageBytes) {
            lineChunks = [];
            lineBytes = 0;
            discardingOversized = true;
            return;
          }
          lineChunks.push(buf);
          lineBytes += buf.byteLength;
          return;
        }

        const segment = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);

        if (discardingOversized) {
          discardingOversized = false;
          sendError(socket, null, -32600, `Request exceeds maximum size of ${maxMessageBytes} bytes`, {
            code: "FRAME_TOO_LARGE",
          });
          continue;
        }

        if (lineBytes + segment.byteLength > maxMessageBytes) {
          lineChunks = [];
          lineBytes = 0;
          sendError(socket, null, -32600, `Request exceeds maximum size of ${maxMessageBytes} bytes`, {
            code: "FRAME_TOO_LARGE",
          });
          continue;
        }

        const complete = lineChunks.length === 0 ? segment : Buffer.concat([...lineChunks, segment]);
        lineChunks = [];
        lineBytes = 0;
        const line = complete.toString("utf8").trim();
        if (line.length === 0) continue;
        void handleLine(socket, line).catch((error) => {
          diag?.writeLine(`pilot-socket handler error: ${errorMessage(error)}`);
        });
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(resolvedSocketPath);
    });
    socketBound = true;
    if (process.platform !== "win32") {
      fs.chmodSync(resolvedSocketPath, 0o600);
    }
  } catch (error) {
    try {
      server.close();
    } catch {}
    if (socketBound) removeFileQuiet(resolvedSocketPath);
    if (ownsSocketDir) removeDirQuiet(socketDir);
    if ((error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE") {
      throw new PilotSocketError("SOCKET_PATH_OCCUPIED", `Refused to bind occupied socket path: ${resolvedSocketPath}`);
    }
    throw new PilotSocketError("SOCKET_FAILED", `Failed to bind Unix socket: ${errorMessage(error)}`);
  }

  server.on("error", (error) => {
    diag?.writeLine(`pilot-socket server error: ${errorMessage(error)}`);
  });

  const signalHandlers: Array<{ sig: NodeJS.Signals; handler: () => void }> = [];

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    clearIdleTimer();

    for (const { sig, handler } of signalHandlers) {
      process.removeListener(sig, handler);
    }
    signalHandlers.length = 0;

    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();

    closePromise = (async () => {
      try {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      } catch {}
      try {
        await driver.disposeAll();
      } finally {
        if (socketBound) {
          removeFileQuiet(resolvedSocketPath);
        }
        if (ownsSocketDir) {
          removeDirQuiet(socketDir);
        }
        resolveClosed();
      }
    })();

    return closePromise;
  };

  const signals = options.signals === false ? [] : (options.signals ?? []);
  for (const sig of signals) {
    const handler = () => {
      void close();
    };
    process.on(sig, handler);
    signalHandlers.push({ sig, handler });
  }

  armIdleTimer();

  return {
    socketPath: resolvedSocketPath,
    socketDir,
    ownsSocketDir,
    driver,
    closed,
    close,
  };
}

export function callPilotSocket<T = unknown>(
  socketPath: string,
  method: string,
  params?: unknown,
  options: PilotSocketCallOptions = {},
): Promise<T> {
  const timeoutMs = Math.max(50, Math.floor(options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS));

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let buffer = "";
    const socket = net.createConnection(socketPath);

    const finish = (error: Error | null, value?: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value as T);
    };

    const timer = setTimeout(() => {
      finish(new PilotError("TIMEOUT", `Pilot socket call "${method}" timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    socket.once("error", (error) => {
      finish(new PilotSocketError("SOCKET_FAILED", `Pilot socket call "${method}" failed: ${errorMessage(error)}`));
    });

    socket.once("connect", () => {
      const request = {
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      socket.write(`${JSON.stringify(request)}\n`);
    });

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        finish(new PilotError("INTERNAL_ERROR", `Invalid JSON response from pilot daemon: ${errorMessage(error)}`));
        return;
      }
      if (!isRecord(parsed)) {
        finish(new PilotError("INTERNAL_ERROR", "Malformed response from pilot daemon"));
        return;
      }
      if (isRecord(parsed.error)) {
        const message = typeof parsed.error.message === "string" ? parsed.error.message : "Pilot RPC error";
        const data = isRecord(parsed.error.data) ? parsed.error.data : undefined;
        const rawCode = data && typeof data.code === "string" ? data.code : undefined;
        const code: PilotErrorCode =
          rawCode && PILOT_ERROR_CODES.has(rawCode as PilotErrorCode) ? (rawCode as PilotErrorCode) : "INTERNAL_ERROR";
        finish(new PilotError(code, message, data));
        return;
      }
      finish(null, parsed.result as T);
    });

    socket.once("end", () => {
      if (!settled) {
        finish(new PilotSocketError("SOCKET_FAILED", `Pilot daemon closed connection before answering "${method}"`));
      }
    });

    socket.once("close", () => {
      if (!settled) {
        finish(new PilotSocketError("SOCKET_FAILED", `Pilot daemon closed connection before answering "${method}"`));
      }
    });
  });
}
