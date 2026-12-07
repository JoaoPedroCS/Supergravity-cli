import { spawn, type ChildProcess } from "node:child_process";

const DEFAULT_KILL_GRACE_MS = 2000;
/** Window after `exit` for stdio `close` before settling anyway (minimal mocks never hang). */
const EXIT_WITHOUT_CLOSE_MS = 25;

export interface AgyCommandOptions {
  /** Hard deadline; omitted means no timeout. */
  timeoutMs?: number;
  /**
   * `tail` keeps the last `maxBytes` characters of each stream; `fail` settles
   * with `overflow` (and terminates the child) once a stream exceeds `maxBytes`.
   */
  output: { maxBytes: number; onOverflow: "tail" | "fail" };
  env?: NodeJS.ProcessEnv;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
  /** Delay between SIGTERM and SIGKILL (default 2000ms). */
  killGraceMs?: number;
}

export type AgyCommandResult =
  | {
      kind: "exit";
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }
  | { kind: "timeout" }
  | { kind: "overflow" }
  | { kind: "spawn_error"; error: unknown };

function appendTail(current: string, chunk: unknown, maxChars: number): string {
  const next = `${current}${String(chunk)}`;
  return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

/**
 * Run a bounded `agy <args>` subcommand with `stdio: ["ignore","pipe","pipe"]`.
 * Settles exactly once; on timeout, overflow or abort it sends SIGTERM and then
 * SIGKILL after the grace period.
 */
export function runAgyCommand(
  args: readonly string[],
  options: AgyCommandOptions,
): { promise: Promise<AgyCommandResult>; abort(): void } {
  const spawnFn = options.spawnImpl ?? spawn;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const { maxBytes, onOverflow } = options.output;

  let child: ChildProcess;
  try {
    child = spawnFn("agy", [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.env ? { env: options.env } : {}),
    });
  } catch (error) {
    return {
      promise: Promise.resolve({ kind: "spawn_error", error }),
      abort: () => {},
    };
  }

  let settle!: (result: AgyCommandResult) => void;
  const promise = new Promise<AgyCommandResult>((resolve) => {
    settle = resolve;
  });
  let settled = false;
  let exited = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let exitFallbackTimer: NodeJS.Timeout | undefined;

  const clearTimeoutTimer = (): void => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = undefined;
  };
  const clearAllTimers = (): void => {
    clearTimeoutTimer();
    if (killTimer) clearTimeout(killTimer);
    if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
    killTimer = undefined;
    exitFallbackTimer = undefined;
  };

  const finish = (result: AgyCommandResult): void => {
    if (settled) return;
    settled = true;
    clearTimeoutTimer();
    if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
    exitFallbackTimer = undefined;
    settle(result);
  };

  const terminate = (): void => {
    if (exited || killTimer) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    killTimer = setTimeout(() => {
      killTimer = undefined;
      if (exited) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, killGraceMs);
    killTimer.unref?.();
  };

  const stop = (result: AgyCommandResult): void => {
    finish(result);
    terminate();
  };

  if (options.timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => stop({ kind: "timeout" }), options.timeoutMs);
    timeoutTimer.unref?.();
  }

  let stdout = "";
  let stderr = "";
  let outBytes = 0;
  let errBytes = 0;
  child.stdout?.on("data", (chunk: Buffer | string) => {
    if (onOverflow === "tail") {
      stdout = appendTail(stdout, chunk, maxBytes);
      return;
    }
    outBytes += Buffer.byteLength(chunk);
    if (outBytes > maxBytes) return stop({ kind: "overflow" });
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    if (onOverflow === "tail") {
      stderr = appendTail(stderr, chunk, maxBytes);
      return;
    }
    errBytes += Buffer.byteLength(chunk);
    if (errBytes > maxBytes) return stop({ kind: "overflow" });
    stderr += chunk.toString();
  });

  const finalizeExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exited = true;
    clearAllTimers();
    finish({ kind: "exit", code, signal, stdout, stderr });
  };

  child.once("error", (error) => {
    exited = true;
    clearAllTimers();
    finish({ kind: "spawn_error", error });
  });

  child.once("close", (code, signal) => {
    finalizeExit(code, signal);
  });

  child.once("exit", (code, signal) => {
    if (
      (!child.stdout || child.stdout.readableEnded) &&
      (!child.stderr || child.stderr.readableEnded)
    ) {
      finalizeExit(code, signal);
      return;
    }
    // Allow a brief window for stdio streams / 'close' while ensuring minimal mocks never hang.
    exitFallbackTimer = setTimeout(() => {
      finalizeExit(code, signal);
    }, EXIT_WITHOUT_CLOSE_MS);
    exitFallbackTimer.unref?.();
  });

  return {
    promise,
    abort: () => stop({ kind: "spawn_error", error: new Error("aborted") }),
  };
}
