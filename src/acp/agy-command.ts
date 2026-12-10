import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../util/guards.js";
import { compareSemver, extractVersion } from "../util/semver.js";

const DEFAULT_KILL_GRACE_MS = 2000;
/**
 * Window after `exit` for stdio `close` before settling anyway (minimal mocks never hang).
 * Generous so large payloads (e.g. a ~1 MB `agy usage --json`) finish draining the pipes.
 */
const EXIT_WITHOUT_CLOSE_MS = 1000;
/** Upper bound on waiting for `taskkill` before resolving a termination. */
const TASKKILL_TIMEOUT_MS = 3000;
/** Characters `cmd.exe` interprets even inside quotes; they can never reach a batch shim. */
const CMD_UNSAFE_ARG_RE = /[&|<>^%!"\r\n\0]/;
const MINIMUM_AGY_VERSION = "1.5.0";
const AVAILABILITY_TIMEOUT_MS = 10_000;
const WINDOWS_AGY_EXTENSIONS = [".exe", ".com", ".cmd", ".bat"] as const;
const wrappedChildren = new WeakSet<ChildProcess>();

export interface ResolvedAgySpawn {
  cmd: string;
  args: string[];
  wrapped: boolean;
  windowsHide: boolean;
  /** Set when `args` is a single pre-quoted command line for `cmd.exe /s /c`. */
  windowsVerbatimArguments?: true;
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function mergeEnv(
  base: NodeJS.ProcessEnv,
  override: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (!override || platform !== "win32") {
    return { ...base, ...override };
  }
  const merged: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower && existing !== key) {
        delete merged[existing];
      }
    }
    merged[key] = value;
  }
  return merged;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function markWrappedChild(child: ChildProcess): void {
  wrappedChildren.add(child);
}

/**
 * Resolve how to spawn `agy` with `args` across platforms.
 * On Windows, resolves `.exe`/`.com`/`.cmd`/`.bat` on `PATH` and wraps batch shims via `cmd.exe`.
 */
export function resolveAgySpawn(
  args: readonly string[],
  { platform = process.platform, env = process.env }: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): ResolvedAgySpawn {
  if (platform !== "win32") {
    return { cmd: "agy", args: [...args], wrapped: false, windowsHide: false };
  }
  const pathValue = getEnvCaseInsensitive(env, "PATH") ?? "";
  const dirs = pathValue
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  for (const dir of dirs) {
    for (const ext of WINDOWS_AGY_EXTENSIONS) {
      const candidate = path.join(dir, `agy${ext}`);
      if (!isRegularFile(candidate)) {
        continue;
      }
      if (ext === ".cmd" || ext === ".bat") {
        const comspec = getEnvCaseInsensitive(env, "ComSpec")?.trim() || "cmd.exe";
        for (const arg of args) {
          if (CMD_UNSAFE_ARG_RE.test(arg)) {
            throw new Error(
              `Refusing to pass an argument with cmd.exe metacharacters to a Windows batch shim: ${JSON.stringify(arg)}`,
            );
          }
        }
        const commandLine = `"${[candidate, ...args].map((arg) => `"${arg}"`).join(" ")}"`;
        return {
          cmd: comspec,
          args: ["/d", "/s", "/c", commandLine],
          wrapped: true,
          windowsHide: true,
          windowsVerbatimArguments: true,
        };
      }
      return { cmd: candidate, args: [...args], wrapped: false, windowsHide: true };
    }
  }
  return { cmd: "agy", args: [...args], wrapped: false, windowsHide: true };
}

export interface AgyCommandOptions {
  /** Hard deadline; omitted means no timeout. */
  timeoutMs?: number;
  /**
   * `tail` keeps the last `maxBytes` bytes of each stream; `fail` settles
   * with `overflow` (and terminates the child) once a stream exceeds `maxBytes`.
   */
  output: { maxBytes: number; onOverflow: "tail" | "fail" };
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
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

/** Run `taskkill /T /F`; resolves when it finishes (or after a short cap), never rejects. */
function taskkillTree(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, TASKKILL_TIMEOUT_MS);
    timer.unref?.();
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Send SIGTERM, then SIGKILL if the process is still alive after `graceMs`.
 * On Windows, uses `taskkill /T /F` for wrapped `.cmd`/`.bat` trees or stubborn processes.
 */
export function terminateChildProcess(
  child: ChildProcess,
  graceMs: number,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (hasChildExited(child)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const taskkills: Promise<void>[] = [];
    const onDone = (): void => {
      if (done) return;
      done = true;
      child.off("exit", onDone);
      child.off("close", onDone);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      void Promise.all(taskkills).then(() => resolve());
    };
    child.once("exit", onDone);
    child.once("close", onDone);
    if (platform === "win32" && wrappedChildren.has(child) && child.pid != null) {
      taskkills.push(taskkillTree(child.pid));
    }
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
        if (platform === "win32" && child.pid != null) {
          taskkills.push(taskkillTree(child.pid));
        }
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
  const platform = options.platform ?? process.platform;
  const { maxBytes, onOverflow } = options.output;
  const env: NodeJS.ProcessEnv = {
    ...mergeEnv(process.env, options.env, platform),
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: "false",
  };
  let resolved: ResolvedAgySpawn;
  let child: ChildProcess;
  try {
    resolved = resolveAgySpawn(args, { platform, env });
    child = spawnFn(resolved.cmd, resolved.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
      ...(resolved.windowsHide ? { windowsHide: true } : {}),
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (error) {
    return {
      promise: Promise.resolve({ kind: "spawn_error", error, sync: true }),
      abort: () => {},
    };
  }
  if (resolved.wrapped) {
    markWrappedChild(child);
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
      void terminateChildProcess(child, killGraceMs, platform);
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
