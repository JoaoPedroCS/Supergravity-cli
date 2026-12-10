import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../store/state-dir.js";
import { isRecord } from "../util/guards.js";

export type DebugDirection = "in" | "out";

export interface DebugLogger {
  readonly filePath: string | null;
  log(direction: DebugDirection, payload: unknown): void;
  close(): void;
}

export interface CreateDebugLoggerOptions {
  enabled: boolean;
  filePath?: string;
  /** Environment used to resolve `XDG_STATE_HOME` / `HOME` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Determine whether JSON-RPC debug logging is enabled via CLI flags or env.
 */
export function isDebugEnabled(argv: string[], env: NodeJS.ProcessEnv): boolean {
  return (
    argv.includes("--debug") ||
    env.SUPERGRAVITY_DEBUG === "1" ||
    env.ANTI_FRICTION_DEBUG === "1"
  );
}

/**
 * Per-user state directory for debug logs: `$XDG_STATE_HOME/supergravity`, falling
 * back to `~/.local/state/supergravity`.
 */
export function debugLogDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolveStateDir(env);
}

function defaultDebugLogPath(env: NodeJS.ProcessEnv): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(debugLogDirectory(env), `debug-${stamp}-${process.pid}.jsonl`);
}

/** JSON replacer that swaps inline base64 image data for a length marker. */
function imageDataReplacer(_key: string, value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "image" &&
    typeof (value as { data?: unknown }).data === "string"
  ) {
    return {
      ...(value as Record<string, unknown>),
      data: `[${(value as { data: string }).data.length} chars base64 omitted]`,
    };
  }
  return value;
}

function shouldRedactImages(direction: DebugDirection, payload: unknown): boolean {
  return direction === "out" && isRecord(payload) && payload.method === "session/prompt";
}

/**
 * Create an opt-in JSONL debug logger. The file is created atomically with mode
 * 0600 and `O_EXCL`, so an existing file or symlink at the path is never reused.
 */
export function createDebugLogger(options: CreateDebugLoggerOptions): DebugLogger {
  if (!options.enabled) {
    return {
      filePath: null,
      log: () => {},
      close: () => {},
    };
  }

  const targetPath = options.filePath ?? defaultDebugLogPath(options.env ?? process.env);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      fs.lstatSync(targetPath);
      const err = new Error(`EEXIST: file already exists, open '${targetPath}'`) as NodeJS.ErrnoException;
      err.code = "EEXIST";
      throw err;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  const { O_WRONLY, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  let fd: number | null = fs.openSync(targetPath, O_WRONLY | O_CREAT | O_EXCL | O_APPEND, 0o600);
  let pending: string[] = [];
  let flushTimer: NodeJS.Immediate | null = null;
  let writing = false;
  let closed = false;

  const closeFdSafe = (): void => {
    if (fd === null) {
      return;
    }
    const targetFd = fd;
    fd = null;
    try {
      fs.closeSync(targetFd);
    } catch {
      // Ignore close errors during teardown.
    }
  };

  const flushAsync = (): void => {
    flushTimer = null;
    if (closed || fd === null || writing || pending.length === 0) {
      return;
    }
    const outputFd = fd;
    const chunk = Buffer.from(pending.join(""));
    pending = [];
    writing = true;
    const writeRemaining = (offset: number): void => {
      fs.write(outputFd, chunk, offset, chunk.length - offset, null, (error, written) => {
        if (error || written === 0) {
          pending = [];
          closeFdSafe();
          return;
        }
        if (offset + written < chunk.length) {
          writeRemaining(offset + written);
          return;
        }
        writing = false;
        if (closed) {
          flushAndClose();
        } else if (pending.length > 0) {
          flushAsync();
        }
      });
    };
    writeRemaining(0);
  };

  const flushAndClose = (): void => {
    if (fd === null) return;
    const chunk = Buffer.from(pending.join(""));
    pending = [];
    try {
      for (let offset = 0; offset < chunk.length;) {
        const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
        if (written === 0) break;
        offset += written;
      }
    } catch {
      // Logging is best-effort, including at shutdown.
    } finally {
      closeFdSafe();
    }
  };

  return {
    filePath: targetPath,
    log(direction: DebugDirection, payload: unknown): void {
      if (closed || fd === null) {
        return;
      }
      const entry = {
        ts: new Date().toISOString(),
        direction,
        payload,
      };
      const line = shouldRedactImages(direction, payload)
        ? JSON.stringify(entry, imageDataReplacer)
        : JSON.stringify(entry);
      pending.push(`${line}\n`);
      if (!writing && flushTimer === null) {
        flushTimer = setImmediate(flushAsync);
        flushTimer.unref?.();
      }
    },
    close(): void {
      if (closed || fd === null) {
        return;
      }
      closed = true;
      if (flushTimer !== null) {
        clearImmediate(flushTimer);
        flushTimer = null;
      }
      if (!writing) {
        flushAndClose();
      }
    },
  };
}
