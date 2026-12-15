import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { errorMessage, isRecord } from "../util/guards.js";
import { compareSemver, extractVersion } from "../util/semver.js";

const DEFAULT_KILL_GRACE_MS = 2000;
const EXIT_DRAIN_IDLE_MS = 250;
/** Upper bound on waiting for `taskkill` before resolving a termination. */
const TASKKILL_TIMEOUT_MS = 3000;
/** Characters `cmd.exe` interprets even inside quotes; they can never reach a batch shim. */
const CMD_UNSAFE_ARG_RE = /[&|<>^%!"\r\n\0]/;
export const MINIMUM_AGY_VERSION = "1.5.0";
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

export function mergeEnv(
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
 * Whether a Windows PATH entry names one folder whatever the current drive and folder:
 * a drive letter plus separator (`C:\tools`) or a complete UNC share (`\\server\share`).
 * `C:tools`, `\tools`, `.` and `..` all depend on where sgy was started, so they never supply agy.
 */
export function isWindowsAbsoluteDir(dir: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(dir)) return true;
  const unc = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)/.exec(dir);
  return unc !== null && unc[1] !== "?" && unc[1] !== ".";
}

function agyNotFound(): Error {
  return Object.assign(
    new Error(
      "spawn agy ENOENT: no agy.exe, agy.com, agy.cmd or agy.bat in an absolute PATH folder (relative PATH entries are ignored)",
    ),
    { code: "ENOENT" },
  );
}

/**
 * Resolve how to spawn `agy` with `args` across platforms.
 * On Windows, looks for `.exe`/`.com`/`.cmd`/`.bat` in absolute `PATH` folders only, wraps batch
 * shims via `cmd.exe`, and throws an `ENOENT` error on a miss rather than spawning a bare name.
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
    .filter(isWindowsAbsoluteDir);

  for (const dir of dirs) {
    for (const ext of WINDOWS_AGY_EXTENSIONS) {
      const candidate = path.win32.join(dir, `agy${ext}`);
      if (!isRegularFile(candidate)) {
        continue;
      }
      if (ext === ".cmd" || ext === ".bat") {
        const comspec = getEnvCaseInsensitive(env, "ComSpec")?.trim() || "cmd.exe";
        if (/[%!"\r\n\0]/.test(candidate)) {
          throw new Error("The Windows batch shim path contains characters interpreted by cmd.exe");
        }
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
  throw agyNotFound();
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
  /** Optional abort signal to cancel the command and terminate the child. */
  signal?: AbortSignal;
}

export interface TerminationHandle {
  /** Abort and wait for bounded termination (SIGTERM -> SIGKILL / taskkill) of the subprocess. */
  stop(): Promise<void>;
  /** Synchronous last-resort termination for the process `exit` handler. */
  stopSync(): void;
}

export interface CheckAgyAvailabilityOptions {
  signal?: AbortSignal;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  onTermination?: (handle: TerminationHandle) => void;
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

export type AgyAvailabilityResult = { ok: true; version?: string } | { ok: false; error: string };

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

/**
 * Synchronous last-resort termination for a child process (e.g. from a process `exit` handler).
 * On Windows, terminates wrapped `.cmd`/`.bat` trees via `taskkill /T /F` before falling back to `kill()`.
 */
export function killChildProcessSync(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  force = false,
): void {
  if (hasChildExited(child)) return;
  if (platform === "win32" && wrappedChildren.has(child) && child.pid !== undefined) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 500,
        stdio: "ignore",
      });
      return;
    } catch {
      // Fall back to signaling the wrapper.
    }
  }
  try {
    child.kill(force || child.killed ? "SIGKILL" : "SIGTERM");
  } catch {
    // Already gone.
  }
}

function taskkillTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { timeout: TASKKILL_TIMEOUT_MS, windowsHide: true },
        (error) => resolve(!error),
      );
    } catch {
      resolve(false);
    }
  });
}

/**
 * Send SIGTERM, then SIGKILL if the process is still alive after `graceMs`.
 * On Windows, uses `taskkill /T /F` for wrapped `.cmd`/`.bat` trees or stubborn processes.
 */
export async function terminateChildProcess(
  child: ChildProcess,
  graceMs: number,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (hasChildExited(child)) {
    return;
  }
  const pid = platform === "win32" ? child.pid : undefined;
  const wrapped = wrappedChildren.has(child);
  if (pid !== undefined && wrapped) {
    // Keep the wrapper alive until taskkill can find its descendants.
    if ((await taskkillTree(pid)) || hasChildExited(child)) return;
  }
  return new Promise<void>((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let taskkill: Promise<void> | undefined;
    const onDone = (): void => {
      if (done) return;
      done = true;
      child.off("exit", onDone);
      child.off("close", onDone);
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (taskkill) void taskkill.then(resolve);
      else resolve();
    };
    const forceKill = (): void => {
      if (hasChildExited(child)) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    child.once("exit", onDone);
    child.once("close", onDone);
    try {
      child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    if (done || hasChildExited(child)) {
      onDone();
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!hasChildExited(child)) {
        if (pid !== undefined && !wrapped) {
          taskkill = taskkillTree(pid).then((killed) => {
            if (!killed) forceKill();
          });
        } else {
          forceKill();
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

function pushTailChunk(chunks: Buffer[], totalBytes: number, buf: Buffer, maxBytes: number): number {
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
): { promise: Promise<AgyCommandResult>; abort(): void; stop(): Promise<void>; stopSync(): void } {
  if (options.signal?.aborted) {
    return {
      promise: Promise.resolve({ kind: "spawn_error", error: new Error("aborted") }),
      abort: () => {},
      stop: () => Promise.resolve(),
      stopSync: () => {},
    };
  }
  const spawnFn = options.spawnImpl ?? spawn;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const platform = options.platform ?? process.platform;
  const { maxBytes, onOverflow } = options.output;
  const env = mergeEnv(
    mergeEnv(process.env, options.env, platform),
    {
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      BROWSER: "false",
    },
    platform,
  );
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
      promise: Promise.resolve({ kind: "spawn_error", error }),
      abort: () => {},
      stop: () => Promise.resolve(),
      stopSync: () => {},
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
  let timeoutTimer: NodeJS.Timeout | undefined;
  let exitDrainTimer: NodeJS.Timeout | undefined;
  let terminationPromise: Promise<void> | null = null;

  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  let outBytes = 0;
  let errBytes = 0;

  const onStdout = (chunk: Buffer | string): void => {
    exitDrainTimer?.refresh();
    const buf = toBuffer(chunk);
    if (onOverflow === "tail") {
      outBytes = pushTailChunk(outChunks, outBytes, buf, maxBytes);
      return;
    }
    outBytes += buf.length;
    if (outBytes > maxBytes) {
      void stop({ kind: "overflow" });
      return;
    }
    outChunks.push(buf);
  };

  const onStderr = (chunk: Buffer | string): void => {
    exitDrainTimer?.refresh();
    const buf = toBuffer(chunk);
    if (onOverflow === "tail") {
      errBytes = pushTailChunk(errChunks, errBytes, buf, maxBytes);
      return;
    }
    errBytes += buf.length;
    if (errBytes > maxBytes) {
      void stop({ kind: "overflow" });
      return;
    }
    errChunks.push(buf);
  };

  const detachStreams = (): void => {
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
  };

  const destroyPipes = (): void => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  const ensureTerminated = (): Promise<void> => {
    if (exited || hasChildExited(child)) {
      destroyPipes();
      return Promise.resolve();
    }
    if (!terminationPromise) {
      terminationPromise = terminateChildProcess(child, killGraceMs, platform).finally(destroyPipes);
    }
    return terminationPromise;
  };

  const finish = (result: AgyCommandResult): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    clearTimeout(exitDrainTimer);
    detachStreams();
    options.signal?.removeEventListener("abort", onSignalAbort);
    settle(result);
  };

  const stop = (result: AgyCommandResult): Promise<void> => {
    finish(result);
    return ensureTerminated();
  };

  const stopAsync = (): Promise<void> => stop({ kind: "spawn_error", error: new Error("aborted") });

  const abort = (): void => {
    void stopAsync();
  };

  const stopSync = (): void => {
    finish({ kind: "spawn_error", error: new Error("aborted") });
    if (!exited && !hasChildExited(child)) {
      killChildProcessSync(child, platform);
    }
    destroyPipes();
  };

  const onSignalAbort = (): void => {
    abort();
  };

  const finishExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return;
    exited = true;
    finish({
      kind: "exit",
      code,
      signal,
      stdout: Buffer.concat(outChunks, outBytes).toString("utf8"),
      stderr: Buffer.concat(errChunks, errBytes).toString("utf8"),
    });
  };

  if (options.timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      void stop({ kind: "timeout" });
    }, options.timeoutMs);
    timeoutTimer.unref?.();
  }

  options.signal?.addEventListener("abort", onSignalAbort, { once: true });

  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);

  child.once("close", finishExit);
  child.once("error", (error) => {
    exited = true;
    finish({ kind: "spawn_error", error });
  });

  child.once("exit", (code, signal) => {
    exited = true;
    if (settled) return;
    // A background process can inherit these pipes after agy exits.
    exitDrainTimer = setTimeout(() => {
      finishExit(code, signal);
      destroyPipes();
    }, EXIT_DRAIN_IDLE_MS);
    exitDrainTimer.unref();
  });

  return {
    promise,
    abort,
    stop: stopAsync,
    stopSync,
  };
}

const SPAWN_PROBLEMS: Record<string, string> = {
  ENOENT: "was not found on PATH. Install it",
  EACCES: "is not executable. Fix its permissions",
};

function describeSpawnError(error: unknown): string {
  const code = isRecord(error) ? String(error.code) : "";
  const problem = SPAWN_PROBLEMS[code] ?? `could not be started: ${errorMessage(error)}. Reinstall it`;
  return `Antigravity CLI (agy) ${problem}, check it with \`agy --version\` (v${MINIMUM_AGY_VERSION} or newer), and start sgy again.`;
}

/**
 * Verify that `agy` is installed and supports `agy acp` (Antigravity CLI v1.5.0+).
 */
export async function checkAgyAvailability(
  spawnFn: typeof spawn = spawn,
  options: CheckAgyAvailabilityOptions = {},
): Promise<AgyAvailabilityResult> {
  const cmd = runAgyCommand(["acp", "--help"], {
    timeoutMs: AVAILABILITY_TIMEOUT_MS,
    output: { maxBytes: 4096, onOverflow: "tail" },
    spawnImpl: spawnFn,
    ...(options.env ? { env: options.env } : {}),
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  options.onTermination?.({
    stop: () => cmd.stop(),
    stopSync: () => cmd.stopSync(),
  });
  const result = await cmd.promise;
  if (options.signal?.aborted || result.kind === "timeout") {
    await cmd.stop();
  }

  if (result.kind === "spawn_error") {
    return { ok: false, error: describeSpawnError(result.error) };
  }
  if (result.kind !== "exit") {
    return { ok: false, error: "'agy acp --help' did not complete." };
  }

  const { code, signal, stdout, stderr } = result;
  if (code !== 0) {
    const reason = stderr.trim() || (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`);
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
        error: `Found agy v${version}, but Supergravity needs v${MINIMUM_AGY_VERSION} or newer.\n  Update agy, check it with \`agy --version\`, and start sgy again.`,
      };
    }
  }
  return version ? { ok: true, version } : { ok: true };
}
