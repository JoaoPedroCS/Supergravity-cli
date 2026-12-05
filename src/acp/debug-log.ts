import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  return argv.includes("--debug") || env.ANTI_FRICTION_DEBUG === "1";
}

/**
 * Per-user state directory for debug logs: `$XDG_STATE_HOME/anti-friction`, falling
 * back to `~/.local/state/anti-friction`.
 */
export function debugLogDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome =
    env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
      ? env.XDG_STATE_HOME
      : path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(stateHome, "anti-friction");
}

function defaultDebugLogPath(env: NodeJS.ProcessEnv): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(debugLogDirectory(env), `debug-${stamp}-${process.pid}.jsonl`);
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
      });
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
