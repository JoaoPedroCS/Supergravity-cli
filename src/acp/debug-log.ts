import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../store/state-dir.js";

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
    argv.includes("--debug") || env.SUPERGRAVITY_DEBUG === "1" ||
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

/**
 * Copy of a payload with inline base64 image data replaced by a length marker, so debug
 * logs stay small and never hold image bytes. The input is not mutated.
 */
export function redactDebugPayload(payload: unknown): unknown {
  const serialized = JSON.stringify(payload, imageDataReplacer);
  return serialized === undefined ? undefined : (JSON.parse(serialized) as unknown);
}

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
  const { O_WRONLY, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  let fd: number | null = fs.openSync(targetPath, O_WRONLY | O_CREAT | O_EXCL | O_APPEND, 0o600);

  return {
    filePath: targetPath,
    log(direction: DebugDirection, payload: unknown): void {
      if (fd === null) {
        return;
      }
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        direction,
        payload,
      }, imageDataReplacer);
      fs.writeSync(fd, `${line}\n`, null, "utf8");
    },
    close(): void {
      if (fd === null) {
        return;
      }
      fs.closeSync(fd);
      fd = null;
    },
  };
}
