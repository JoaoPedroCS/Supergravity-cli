import { spawn, type ChildProcess } from "node:child_process";
import { errorMessage } from "../util/guards.js";
import { compareSemver, extractVersion } from "../util/semver.js";

const DEFAULT_KILL_GRACE_MS = 2000;
/** Window after `exit` for stdio `close` before settling anyway (minimal mocks never hang). */
const EXIT_WITHOUT_CLOSE_MS = 25;
const MINIMUM_AGY_VERSION = "1.5.0";
const AVAILABILITY_TIMEOUT_MS = 10_000;

export interface AgyCommandOptions {
  /** Hard deadline; omitted means no timeout. */
  timeoutMs?: number;
  /**
   * `tail` keeps the last `maxBytes` bytes of each stream; `fail` settles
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
  | { kind: "spawn_error"; error: unknown; /** `spawn()` itself threw. */ sync?: true };

export type AgyAvailabilityResult =
  | { ok: true; version?: string }
  | { ok: false; error: string };

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/**
 * Send SIGTERM, then SIGKILL if the process is still alive after `graceMs`.
 * Resolves once the process exits/closes or right after SIGKILL.
 */
export function terminateChildProcess(child: ChildProcess, graceMs: number): Promise<void> {
  if (hasChildExited(child)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const onDone = (): void => {
      if (done) return;
      done = true;
      child.off("exit", onDone);
      child.off("close", onDone);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve();
    };
    child.once("exit", onDone);
    child.once("close", onDone);
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    if (hasChildExited(child)) {
      onDone();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!hasChildExited(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
      onDone();
    }, graceMs);
    timer.unref?.();
  });
}

function toBuffer(chunk: Buffer | string): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
}

function pushTailChunk(
  chunks: Buffer[],
  totalBytes: number,
  buf: Buffer,
  maxBytes: number,
): number {
  if (maxBytes <= 0) {
    chunks.length = 0;
    return 0;
  }
  if (buf.length >= maxBytes) {
    chunks.length = 0;
    chunks.push(buf.subarray(buf.length - maxBytes));
    return maxBytes;
  }
  chunks.push(buf);
  let nextTotal = totalBytes + buf.length;
  while (nextTotal > maxBytes && chunks.length > 0) {
    const excess = nextTotal - maxBytes;
    const head = chunks[0]!;
    if (head.length <= excess) {
      chunks.shift();
      nextTotal -= head.length;
    } else {
      chunks[0] = head.subarray(excess);
      nextTotal -= excess;
    }
  }
  return nextTotal;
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: "false",
  };

  let child: ChildProcess;
  try {
    child = spawnFn("agy", [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  } catch (error) {
    return {
      promise: Promise.resolve({ kind: "spawn_error", error, sync: true }),
      abort: () => {},
    };
  }

  let settle!: (result: AgyCommandResult) => void;
  const promise = new Promise<AgyCommandResult>((resolve) => {
    settle = resolve;
  });
  let settled = false;
  let exited = false;
  let terminating = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let exitFallbackTimer: NodeJS.Timeout | undefined;

  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let outBytes = 0;
  let errBytes = 0;

  const clearTimers = (): void => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
    timeoutTimer = undefined;
    exitFallbackTimer = undefined;
  };

  const onStdout = (chunk: Buffer | string): void => {
    const buf = toBuffer(chunk);
    if (onOverflow === "tail") {
      outBytes = pushTailChunk(outChunks, outBytes, buf, maxBytes);
      return;
    }
    outBytes += buf.length;
    if (outBytes > maxBytes) {
      stop({ kind: "overflow" });
      return;
    }
    outChunks.push(buf);
  };

  const onStderr = (chunk: Buffer | string): void => {
    const buf = toBuffer(chunk);
    if (onOverflow === "tail") {
      errBytes = pushTailChunk(errChunks, errBytes, buf, maxBytes);
      return;
    }
    errBytes += buf.length;
    if (errBytes > maxBytes) {
      stop({ kind: "overflow" });
      return;
    }
    errChunks.push(buf);
  };

  const detachStreams = (): void => {
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
  };

  const finish = (result: AgyCommandResult): void => {
    if (settled) return;
    settled = true;
    clearTimers();
    detachStreams();
    settle(result);
  };

  const stop = (result: AgyCommandResult): void => {
    finish(result);
    if (!exited && !terminating) {
      terminating = true;
      void terminateChildProcess(child, killGraceMs);
    }
  };

  if (options.timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => stop({ kind: "timeout" }), options.timeoutMs);
    timeoutTimer.unref?.();
  }

  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);

  const finalizeExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exited = true;
    finish({
      kind: "exit",
      code,
      signal,
      stdout: Buffer.concat(outChunks, outBytes).toString("utf8"),
      stderr: Buffer.concat(errChunks, errBytes).toString("utf8"),
    });
  };

  child.once("error", (error) => {
    exited = true;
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

/**
 * Verify that `agy` is installed and supports `agy acp` (Antigravity CLI v1.5.0+).
 */
export async function checkAgyAvailability(
  spawnFn: typeof spawn = spawn,
): Promise<AgyAvailabilityResult> {
  const result = await runAgyCommand(["acp", "--help"], {
    timeoutMs: AVAILABILITY_TIMEOUT_MS,
    output: { maxBytes: 4096, onOverflow: "tail" },
    spawnImpl: spawnFn,
  }).promise;

  if (result.kind === "spawn_error") {
    if (result.sync) {
      return {
        ok: false,
        error: `Unable to launch Antigravity CLI ('agy'): ${errorMessage(result.error)}. Install Antigravity CLI v${MINIMUM_AGY_VERSION}+ so 'agy acp' is available.`,
      };
    }
    return {
      ok: false,
      error: `Antigravity CLI ('agy') could not be executed (${errorMessage(result.error)}). Install Antigravity CLI v${MINIMUM_AGY_VERSION}+ and ensure 'agy' is on your PATH.`,
    };
  }
  if (result.kind !== "exit") {
    return { ok: false, error: "'agy acp --help' did not complete." };
  }

  const { code, signal, stdout, stderr } = result;
  if (code !== 0) {
    const reason =
      stderr.trim() || (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`);
    return {
      ok: false,
      error: `'agy acp --help' failed (${reason}). Supergravity requires Antigravity CLI (agy) v${MINIMUM_AGY_VERSION}+ with ACP support.`,
    };
  }

  const version = extractVersion(`${stdout}\n${stderr}`);
  if (version) {
    const cmp = compareSemver(version, MINIMUM_AGY_VERSION);
    if (cmp === null || cmp < 0) {
      return {
        ok: false,
        error: `Detected 'agy' v${version}, but Supergravity requires Antigravity CLI (agy) v${MINIMUM_AGY_VERSION}+ with ACP support.`,
      };
    }
  }
  return version ? { ok: true, version } : { ok: true };
}
