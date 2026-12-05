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
}

/**
 * Determine whether JSON-RPC debug logging is enabled via CLI flags or env.
 */
export function isDebugEnabled(argv: string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes("--debug") || env.ANTI_FRICTION_DEBUG === "1";
}

function defaultDebugLogPath(): string {
  return path.join(
    os.tmpdir(),
    `anti-friction-debug-${process.pid}-${Date.now()}.jsonl`,
  );
}

/**
 * Create an opt-in JSONL debug logger that enforces 0600 permissions when enabled.
 */
export function createDebugLogger(options: CreateDebugLoggerOptions): DebugLogger {
  if (!options.enabled) {
    return {
      filePath: null,
      log: () => {},
      close: () => {},
    };
  }

  const targetPath = options.filePath ?? defaultDebugLogPath();
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  let fd: number | null = fs.openSync(targetPath, "a", 0o600);
  // Explicitly chmod so permissions stay strictly 0600 regardless of process umask.
  fs.chmodSync(targetPath, 0o600);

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
