import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../../src/util/guards.js";
import { cleanTranscriptText, stripTerminalControls } from "../../src/util/terminal-text.js";
import { createHeadlessRedactor, type HeadlessRedactor } from "./headless-redaction.js";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IDLE_TIMEOUT_MS,
  MIN_IDLE_TIMEOUT_MS,
  PilotError,
  parseAssertCleanExitParams,
  parseCloseSessionParams,
  parseIntInRange,
  parseLaunchParams,
  parseReadDebugLogParams,
  parseResizeParams,
  parseSendKeysParams,
  parseSignalParams,
  parseSnapshotParams,
  parseWaitForIdleParams,
  parseWaitForTextParams,
  type PilotAssertCleanExitParams,
  type PilotCleanExitResult,
  type PilotCliTarget,
  type PilotCloseSessionParams,
  type PilotCloseSessionResult,
  type PilotDebugLogResult,
  type PilotDriverOptions,
  type PilotLaunchParams,
  type PilotLaunchResult,
  type PilotReadDebugLogParams,
  type PilotResizeParams,
  type PilotResizeResult,
  type PilotSendKeysParams,
  type PilotSendKeysResult,
  type PilotSessionSummary,
  type PilotSignalParams,
  type PilotSignalResult,
  type PilotSnapshotParams,
  type PilotSnapshotResult,
  type PilotWaitForIdleParams,
  type PilotWaitForTextParams,
} from "./pilot-protocol.js";
import { resolveProjectCliTarget, type TerminalAttrs } from "./pty-relay.js";
import { createPtySession, PtyTimeoutError, type PtySession } from "./pty-session.js";
import { takeUtf8Bytes } from "./session-driver-types.js";
import { allocateSessionIsolation, SessionDriverError, type SessionIsolation } from "./session-isolation.js";
import type { TerminalSnapshot } from "./xterm-terminal.js";

export {
  encodeKeyToken,
  PILOT_ERROR_CODES,
  PilotError,
  type PilotAssertCleanExitParams,
  type PilotCleanExitResult,
  type PilotCliTarget,
  type PilotCloseSessionParams,
  type PilotCloseSessionResult,
  type PilotDebugLogResult,
  type PilotDriverOptions,
  type PilotErrorCode,
  type PilotLaunchParams,
  type PilotLaunchResult,
  type PilotMethodName,
  type PilotReadDebugLogParams,
  type PilotResizeParams,
  type PilotResizeResult,
  type PilotSendKeysParams,
  type PilotSendKeysResult,
  type PilotSessionSummary,
  type PilotSignalParams,
  type PilotSignalResult,
  type PilotSnapshotParams,
  type PilotSnapshotResult,
  type PilotWaitForIdleParams,
  type PilotWaitForTextParams,
} from "./pilot-protocol.js";

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FAKE_AGY_BIN = path.resolve(DEFAULT_REPO_ROOT, "tests", "helpers", "fake-agy-bin.mjs");
const MAX_CLOSED_SESSION_HISTORY = 1000;
const TEARDOWN_GRACE_MS = 1500;
const TEARDOWN_KILL_WAIT_MS = 1000;
const DEBUG_LOG_FILE_RE = /^debug-[A-Za-z0-9_.-]+\.jsonl$/;

export interface PilotDriver {
  launch(params?: PilotLaunchParams): Promise<PilotLaunchResult>;
  sendKeys(params: PilotSendKeysParams): Promise<PilotSendKeysResult>;
  resize(params: PilotResizeParams): Promise<PilotResizeResult>;
  waitForText(params: PilotWaitForTextParams): Promise<PilotSnapshotResult>;
  waitForIdle(params: PilotWaitForIdleParams): Promise<PilotSnapshotResult>;
  snapshot(params: PilotSnapshotParams): Promise<PilotSnapshotResult>;
  readDebugLog(params: PilotReadDebugLogParams): Promise<PilotDebugLogResult>;
  signal(params: PilotSignalParams): Promise<PilotSignalResult>;
  assertCleanExit(params: PilotAssertCleanExitParams): Promise<PilotCleanExitResult>;
  closeSession(params: PilotCloseSessionParams): Promise<PilotCloseSessionResult>;
  listSessions(): PilotSessionSummary[];
  disposeAll(): Promise<void>;
  dispatch(method: string, params?: unknown): Promise<unknown>;
}

interface ManagedSession {
  readonly sessionId: string;
  readonly target: PilotCliTarget;
  readonly createdAt: number;
  readonly idleTimeoutMs: number;
  readonly session: PtySession;
  readonly isolation: SessionIsolation;
  readonly auxDir: string;
  readonly recordFile: string;
  readonly redactor: HeadlessRedactor;
  readonly abortController: AbortController;
  cols: number;
  rows: number;
  lastActivityAt: number;
  inFlight: number;
  tail: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  teardownPromise: Promise<void> | null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function removeDirQuiet(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5 });
  } catch {}
}

function readRecordedSpawnPids(recordFile: string): number[] {
  if (!fs.existsSync(recordFile)) return [];
  const pids = new Set<number>();
  try {
    const raw = fs.readFileSync(recordFile, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { event?: unknown; pid?: unknown };
        if (entry.event === "spawn" && typeof entry.pid === "number" && Number.isInteger(entry.pid) && entry.pid > 1) {
          pids.add(entry.pid);
        }
      } catch {}
    }
  } catch {}
  return [...pids];
}

function reapRecordedFakeAgys(recordFile: string): void {
  for (const pid of readRecordedSpawnPids(recordFile)) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}

function waitWithDeadline(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function redactSnapshot(
  sessionId: string,
  snap: TerminalSnapshot,
  redactor: HeadlessRedactor,
  outputBytes: number,
  extra?: { regionLines?: string[]; attrs?: TerminalAttrs | null },
): PilotSnapshotResult {
  const lines = snap.lines.map((line) => cleanTranscriptText(redactor.redactText(line)));
  const result: PilotSnapshotResult = {
    sessionId,
    cols: snap.cols,
    rows: snap.rows,
    bufferType: snap.bufferType,
    cursor: { ...snap.cursor },
    modes: { ...snap.modes },
    lines,
    text: lines.join("\n"),
    syncFrames: snap.syncFrames,
    bytesWritten: snap.bytesWritten,
    outputBytes,
  };
  if (extra?.regionLines !== undefined) {
    result.regionLines = extra.regionLines.map((line) => cleanTranscriptText(redactor.redactText(line)));
  }
  if (extra && "attrs" in extra) {
    result.attrs = extra.attrs;
  }
  return result;
}

function readBoundedRegularFile(filePath: string, maxBytes: number): { chunk: Buffer; truncated: boolean } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (error) {
    throw new PilotError("LOG_READ_FAILED", `Unable to open debug log safely: ${errorMessage(error)}`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new PilotError("LOG_READ_FAILED", "Refused to read non-regular debug log file");
    }
    const readSize = Math.min(stat.size, maxBytes + 1);
    const buf = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const n = fs.readSync(fd, buf, offset, readSize - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return {
      chunk: buf.subarray(0, Math.min(offset, maxBytes)),
      truncated: offset > maxBytes || stat.size > maxBytes,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
  }
}

function readOwnedDebugLogs(
  sessionId: string,
  isolation: SessionIsolation,
  redactor: HeadlessRedactor,
  maxBytes: number,
): PilotDebugLogResult {
  const stateDir = isolation.stateDir;
  const dirLstat = fs.lstatSync(stateDir, { throwIfNoEntry: false });
  if (!dirLstat) {
    return { sessionId, files: [], content: "", bytes: 0, truncated: false };
  }
  if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
    throw new PilotError("LOG_READ_FAILED", "Owned state directory is not a regular directory");
  }
  const realStateHome = fs.realpathSync(isolation.stateHome);
  const realStateDir = fs.realpathSync(stateDir);
  const relDir = path.relative(realStateHome, realStateDir);
  if (relDir.startsWith("..") || path.isAbsolute(relDir)) {
    throw new PilotError("LOG_READ_FAILED", "Owned state directory escapes private state home");
  }

  let names: string[];
  try {
    names = fs.readdirSync(realStateDir);
  } catch (error) {
    throw new PilotError("LOG_READ_FAILED", `Failed to list debug logs: ${errorMessage(error)}`);
  }

  const matching = names.filter((name) => DEBUG_LOG_FILE_RE.test(name)).sort();
  if (matching.length === 0) {
    return { sessionId, files: [], content: "", bytes: 0, truncated: false };
  }

  const verifiedPaths: Array<{ name: string; fullPath: string }> = [];
  for (const name of matching) {
    const candidate = path.join(realStateDir, name);
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new PilotError("LOG_READ_FAILED", `Refused to read non-regular debug log entry "${name}"`);
    }
    const realFile = fs.realpathSync(candidate);
    const relFile = path.relative(realStateDir, realFile);
    if (relFile.startsWith("..") || path.isAbsolute(relFile) || relFile !== name) {
      throw new PilotError("LOG_READ_FAILED", `Debug log entry "${name}" escapes owned state directory`);
    }
    verifiedPaths.push({ name, fullPath: realFile });
  }

  let remainingRaw = maxBytes + 1;
  let truncated = false;
  const rawChunks: string[] = [];
  const files: string[] = [];

  for (const item of verifiedPaths) {
    files.push(item.name);
    if (remainingRaw <= 0) {
      truncated = true;
      continue;
    }
    const readRes = readBoundedRegularFile(item.fullPath, remainingRaw);
    if (readRes.truncated) truncated = true;
    rawChunks.push(readRes.chunk.toString("utf8"));
    remainingRaw -= readRes.chunk.byteLength;
  }

  const sanitized = redactor.redactText(stripTerminalControls(rawChunks.join(""), { keepLayout: true }));
  const taken = takeUtf8Bytes(sanitized, maxBytes);
  return {
    sessionId,
    files,
    content: taken.slice,
    bytes: taken.bytes,
    truncated: truncated || taken.truncated,
  };
}

function setupFakeAgyDir(auxDir: string): { binDir: string; recordFile: string } {
  const binDir = path.join(auxDir, "bin");
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(binDir, "agy.cmd"), `@echo off\r\n"${process.execPath}" "${FAKE_AGY_BIN}" %*\r\n`);
  } else {
    fs.symlinkSync(FAKE_AGY_BIN, path.join(binDir, "agy"));
  }
  return { binDir, recordFile: path.join(auxDir, "agy-record.jsonl") };
}

export function createPilotDriver(options: PilotDriverOptions = {}): PilotDriver {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const defaultIdleTimeoutMs =
    parseIntInRange(
      options.defaultIdleTimeoutMs,
      "defaultIdleTimeoutMs",
      MIN_IDLE_TIMEOUT_MS,
      MAX_IDLE_TIMEOUT_MS,
      DEFAULT_IDLE_TIMEOUT_MS,
    ) ?? DEFAULT_IDLE_TIMEOUT_MS;
  const initialSecrets = options.secrets ?? [];

  const sessions = new Map<string, ManagedSession>();
  const closedSessionIds = new Set<string>();
  let disposed = false;
  const activeLaunchControllers = new Set<AbortController>();
  const activeLaunches = new Set<Promise<unknown>>();

  const rememberClosed = (sessionId: string): void => {
    closedSessionIds.add(sessionId);
    if (closedSessionIds.size > MAX_CLOSED_SESSION_HISTORY) {
      const oldest = closedSessionIds.values().next().value;
      if (oldest !== undefined) closedSessionIds.delete(oldest);
    }
  };

  const clearIdleTimer = (entry: ManagedSession): void => {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  };

  const armIdleTimer = (entry: ManagedSession): void => {
    clearIdleTimer(entry);
    if (entry.closed) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.closed || entry.inFlight > 0) return;
      void teardownSession(entry).finally(() => {
        options.onSessionExpired?.(entry.sessionId);
      });
    }, entry.idleTimeoutMs);
    entry.idleTimer.unref?.();
  };

  const teardownSession = (entry: ManagedSession): Promise<void> => {
    if (entry.teardownPromise) return entry.teardownPromise;
    entry.closed = true;
    clearIdleTimer(entry);
    sessions.delete(entry.sessionId);
    rememberClosed(entry.sessionId);
    entry.abortController.abort(new PilotError("SESSION_CLOSED", `Session ${entry.sessionId} is closed`));

    entry.teardownPromise = (async () => {
      try {
        const relay = entry.session.relay;
        if (relay.child.exitCode === null && relay.child.signalCode === null) {
          try {
            await relay.signal("SIGTERM", 500);
          } catch {}
          const exitedGracefully = await waitWithDeadline(relay.exited, TEARDOWN_GRACE_MS);
          if (!exitedGracefully && relay.child.exitCode === null && relay.child.signalCode === null) {
            try {
              await relay.signal("SIGKILL", 500);
            } catch {}
            relay.dispose();
            await waitWithDeadline(relay.exited, TEARDOWN_KILL_WAIT_MS);
          }
        }
      } finally {
        reapRecordedFakeAgys(entry.recordFile);
        entry.session.dispose();
        await waitWithDeadline(entry.tail, 1000);
        removeDirQuiet(entry.auxDir);
        entry.isolation.cleanup();
      }
    })();

    return entry.teardownPromise;
  };

  const requireSession = (sessionId: string): ManagedSession => {
    const entry = sessions.get(sessionId);
    if (entry) {
      if (entry.closed) throw new PilotError("SESSION_CLOSED", `Session ${sessionId} is closed`);
      return entry;
    }
    if (closedSessionIds.has(sessionId)) {
      throw new PilotError("SESSION_CLOSED", `Session ${sessionId} is closed`);
    }
    throw new PilotError("UNKNOWN_SESSION", `Unknown session: ${sessionId}`);
  };

  const serialize = async <T>(entry: ManagedSession, fn: () => Promise<T>): Promise<T> => {
    const prev = entry.tail;
    let release!: () => void;
    entry.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      if (entry.closed) {
        throw new PilotError("SESSION_CLOSED", `Session ${entry.sessionId} is closed`);
      }
      entry.inFlight += 1;
      clearIdleTimer(entry);
      entry.lastActivityAt = Date.now();
      return await fn();
    } finally {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      entry.lastActivityAt = Date.now();
      if (!entry.closed && entry.inFlight === 0) {
        armIdleTimer(entry);
      }
      release();
    }
  };

  const launch = async (rawParams: unknown = {}): Promise<PilotLaunchResult> => {
    if (disposed) {
      throw new PilotError("SESSION_CLOSED", "Pilot driver has been disposed");
    }
    const parsed = parseLaunchParams(rawParams, defaultIdleTimeoutMs);

    const launchAbort = new AbortController();
    activeLaunchControllers.add(launchAbort);

    const runLaunch = async (): Promise<PilotLaunchResult> => {
      let resolvedTarget: ReturnType<typeof resolveProjectCliTarget>;
      try {
        resolvedTarget = resolveProjectCliTarget(parsed.target, repoRoot);
      } catch (error) {
        throw new PilotError("STARTUP_FAILED", errorMessage(error));
      }

      let isolation: SessionIsolation;
      try {
        isolation = allocateSessionIsolation({
          ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
          ...(options.baseEnv !== undefined ? { baseEnv: options.baseEnv } : {}),
        });
      } catch (error) {
        if (error instanceof SessionDriverError) {
          throw new PilotError("INVALID_PARAMS", error.message);
        }
        throw new PilotError("STARTUP_FAILED", errorMessage(error));
      }

      const auxDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-pilot-aux-"));
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(auxDir, 0o700);
        } catch {}
      }

      let session: PtySession | null = null;
      let recordFile = path.join(auxDir, "agy-record.jsonl");
      const redactor = createHeadlessRedactor(initialSecrets);

      try {
        if (disposed || launchAbort.signal.aborted) {
          throw new PilotError("SESSION_CLOSED", "Pilot driver has been disposed");
        }

        const fakeDir = setupFakeAgyDir(auxDir);
        recordFile = fakeDir.recordFile;

        fs.mkdirSync(isolation.stateDir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(isolation.stateDir, 0o700);
          } catch {}
        }
        if (parsed.writeDefaultConfig) {
          fs.writeFileSync(path.join(isolation.stateDir, "config.json"), "{}", { mode: 0o600 });
        }

        const env: NodeJS.ProcessEnv = { ...isolation.env };
        const existingPathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
        env[existingPathKey] = `${fakeDir.binDir}${path.delimiter}${env[existingPathKey] ?? ""}`;
        delete env.CI;
        delete env.GITHUB_ACTIONS;
        env.FAKE_AGY_RECORD_FILE = recordFile;
        if (!env.TERM || env.TERM === "dumb") env.TERM = "xterm-256color";
        Object.assign(env, parsed.fakeAgyEnv);
        if (parsed.term !== undefined) env.TERM = parsed.term;

        const cliArgs: string[] = [];
        if (parsed.debug) cliArgs.push("--debug");
        if (parsed.noMouse) cliArgs.push("--no-mouse");
        if (parsed.isolated) cliArgs.push("--isolated");

        session = createPtySession({
          command: process.execPath,
          args: [...resolvedTarget.nodeArgs, resolvedTarget.entry, ...cliArgs],
          env,
          cwd: isolation.workspaceDir,
          cols: parsed.cols,
          rows: parsed.rows,
          jobControl: parsed.jobControl,
          redactor,
        });

        const startupStart = Date.now();
        const startupAbort = new AbortController();
        let onLaunchAbort: (() => void) | undefined;
        const launchAborted = new Promise<never>((_, reject) => {
          onLaunchAbort = () => {
            const reason =
              launchAbort.signal.reason instanceof Error
                ? launchAbort.signal.reason
                : new PilotError("SESSION_CLOSED", "Pilot driver has been disposed");
            startupAbort.abort(reason);
            reject(reason);
          };
          if (launchAbort.signal.aborted) {
            onLaunchAbort();
          } else {
            launchAbort.signal.addEventListener("abort", onLaunchAbort, { once: true });
          }
        });
        void launchAborted.catch(() => {});

        const waitRendered = session.waitForText("Supergravity", {
          timeoutMs: parsed.startupTimeoutMs,
          allowStale: true,
          signal: startupAbort.signal,
        });
        const earlyExit = session.relay.exited.then((res) => {
          throw new Error(`CLI exited during startup (code=${res.code}, signal=${res.signal ?? "none"})`);
        });
        void waitRendered.catch(() => {});
        void earlyExit.catch(() => {});
        try {
          await Promise.race([waitRendered, earlyExit, launchAborted]);
          if (disposed || launchAbort.signal.aborted) {
            throw new PilotError("SESSION_CLOSED", "Pilot driver has been disposed");
          }
          const remainingStartupMs = Math.max(250, parsed.startupTimeoutMs - (Date.now() - startupStart));
          const waitRaw = session.waitForRawMode(remainingStartupMs);
          void waitRaw.catch(() => {});
          await Promise.race([waitRaw, launchAborted]);
        } finally {
          startupAbort.abort();
          if (onLaunchAbort) {
            launchAbort.signal.removeEventListener("abort", onLaunchAbort);
          }
        }

        if (disposed || launchAbort.signal.aborted) {
          throw new PilotError("SESSION_CLOSED", "Pilot driver has been disposed");
        }
      } catch (error) {
        let diagnostic = redactor.redactText(errorMessage(error));
        if (session) {
          const stderr = cleanTranscriptText(redactor.redactText(session.relay.getStderr())).trim();
          if (stderr.length > 0) {
            diagnostic = `${diagnostic} (stderr: ${takeUtf8Bytes(stderr, 1024).slice})`;
          }
          try {
            await session.relay.signal("SIGKILL", 300);
          } catch {}
          session.dispose();
          await waitWithDeadline(session.relay.exited, 500);
        }
        reapRecordedFakeAgys(recordFile);
        removeDirQuiet(auxDir);
        isolation.cleanup();
        if (error instanceof PilotError) throw error;
        throw new PilotError("STARTUP_FAILED", `Failed to launch CLI (${parsed.target}): ${diagnostic}`);
      }

      const sessionId = `pty_${crypto.randomBytes(12).toString("hex")}`;
      const now = Date.now();
      const entry: ManagedSession = {
        sessionId,
        target: parsed.target,
        createdAt: now,
        lastActivityAt: now,
        idleTimeoutMs: parsed.idleTimeoutMs,
        session,
        isolation,
        auxDir,
        recordFile,
        redactor,
        abortController: new AbortController(),
        cols: parsed.cols,
        rows: parsed.rows,
        inFlight: 0,
        tail: Promise.resolve(),
        idleTimer: null,
        closed: false,
        teardownPromise: null,
      };
      sessions.set(sessionId, entry);
      armIdleTimer(entry);

      return {
        sessionId,
        target: parsed.target,
        cols: parsed.cols,
        rows: parsed.rows,
        cwd: isolation.workspaceDir,
        stateDir: isolation.stateDir,
        createdAt: now,
      };
    };

    const promise = runLaunch();
    activeLaunches.add(promise);
    try {
      return await promise;
    } finally {
      activeLaunches.delete(promise);
      activeLaunchControllers.delete(launchAbort);
    }
  };

  const sendKeys = async (rawParams: unknown): Promise<PilotSendKeysResult> => {
    const { sessionId, payload } = parseSendKeysParams(rawParams);
    const entry = requireSession(sessionId);
    return serialize(entry, async () => {
      const mark = await entry.session.sendKeys(payload);
      return { sessionId, mark, outputBytes: mark.outputBytes, syncFrames: mark.syncFrames };
    });
  };

  const resize = async (rawParams: unknown): Promise<PilotResizeResult> => {
    const { sessionId, cols, rows } = parseResizeParams(rawParams);
    const entry = requireSession(sessionId);
    return serialize(entry, async () => {
      const mark = await entry.session.resize(cols, rows);
      entry.cols = cols;
      entry.rows = rows;
      return { sessionId, cols, rows, mark };
    });
  };

  const waitForText = async (rawParams: unknown): Promise<PilotSnapshotResult> => {
    const parsed = parseWaitForTextParams(rawParams);
    const entry = requireSession(parsed.sessionId);
    return serialize(entry, async () => {
      try {
        const snap = await entry.session.waitForText(parsed.pattern, {
          timeoutMs: parsed.timeoutMs,
          ...(parsed.afterMark !== undefined ? { afterMark: parsed.afterMark } : {}),
          ...(parsed.allowStale !== undefined ? { allowStale: parsed.allowStale } : {}),
          ...(parsed.region !== undefined ? { region: parsed.region } : {}),
          signal: entry.abortController.signal,
        });
        const regionLines = parsed.region ? await entry.session.readRegion(parsed.region) : undefined;
        return redactSnapshot(parsed.sessionId, snap, entry.redactor, entry.session.outputBytes, {
          ...(regionLines !== undefined ? { regionLines } : {}),
        });
      } catch (error) {
        if (error instanceof PilotError) throw error;
        if (error instanceof PtyTimeoutError) {
          throw new PilotError("TIMEOUT", entry.redactor.redactText(error.message));
        }
        throw new PilotError("INTERNAL_ERROR", entry.redactor.redactText(errorMessage(error)));
      }
    });
  };

  const waitForIdle = async (rawParams: unknown): Promise<PilotSnapshotResult> => {
    const parsed = parseWaitForIdleParams(rawParams);
    const entry = requireSession(parsed.sessionId);
    return serialize(entry, async () => {
      try {
        const snap = await entry.session.waitForIdle({
          timeoutMs: parsed.timeoutMs,
          ...(parsed.pattern !== undefined ? { text: parsed.pattern } : {}),
          ...(parsed.quietMs !== undefined ? { quietMs: parsed.quietMs } : {}),
          ...(parsed.stableMs !== undefined ? { stableMs: parsed.stableMs } : {}),
          ...(parsed.afterMark !== undefined ? { afterMark: parsed.afterMark } : {}),
          ...(parsed.allowStale !== undefined ? { allowStale: parsed.allowStale } : {}),
          ...(parsed.allowNoCondition ? { allowNoCondition: true } : {}),
          ...(parsed.region !== undefined ? { region: parsed.region } : {}),
          signal: entry.abortController.signal,
        });
        const regionLines = parsed.region ? await entry.session.readRegion(parsed.region) : undefined;
        return redactSnapshot(parsed.sessionId, snap, entry.redactor, entry.session.outputBytes, {
          ...(regionLines !== undefined ? { regionLines } : {}),
        });
      } catch (error) {
        if (error instanceof PilotError) throw error;
        if (error instanceof PtyTimeoutError) {
          throw new PilotError("TIMEOUT", entry.redactor.redactText(error.message));
        }
        throw new PilotError("INTERNAL_ERROR", entry.redactor.redactText(errorMessage(error)));
      }
    });
  };

  const snapshot = async (rawParams: unknown): Promise<PilotSnapshotResult> => {
    const { sessionId, region } = parseSnapshotParams(rawParams);
    const entry = requireSession(sessionId);
    return serialize(entry, async () => {
      const snap = await entry.session.snapshot();
      const regionLines = region ? await entry.session.readRegion(region) : undefined;
      let attrs: TerminalAttrs | null;
      try {
        attrs = await entry.session.readAttrs(2000);
      } catch {
        attrs = entry.session.relay.getFinalAttrs();
      }
      return redactSnapshot(sessionId, snap, entry.redactor, entry.session.outputBytes, {
        attrs,
        ...(regionLines !== undefined ? { regionLines } : {}),
      });
    });
  };

  const readDebugLog = async (rawParams: unknown): Promise<PilotDebugLogResult> => {
    const { sessionId, maxBytes } = parseReadDebugLogParams(rawParams);
    const entry = requireSession(sessionId);
    return serialize(entry, async () => readOwnedDebugLogs(sessionId, entry.isolation, entry.redactor, maxBytes));
  };

  const signal = async (rawParams: unknown): Promise<PilotSignalResult> => {
    const { sessionId, signal: sig } = parseSignalParams(rawParams);
    const entry = requireSession(sessionId);
    return serialize(entry, async () => {
      await entry.session.signal(sig);
      return { sessionId, signal: sig, ok: true };
    });
  };

  const assertCleanExit = async (rawParams: unknown): Promise<PilotCleanExitResult> => {
    const parsed = parseAssertCleanExitParams(rawParams);
    const entry = requireSession(parsed.sessionId);
    const report = await serialize(entry, async () => {
      const checkPids = readRecordedSpawnPids(entry.recordFile);
      try {
        return await entry.session.assertCleanExit({
          ...(parsed.expectedCode !== undefined ? { expectedCode: parsed.expectedCode } : {}),
          ...(parsed.expectedSignal !== undefined ? { expectedSignal: parsed.expectedSignal } : {}),
          ...(parsed.expectMouse !== undefined ? { expectMouse: parsed.expectMouse } : {}),
          ...(parsed.expectAltScreen !== undefined ? { expectAltScreen: parsed.expectAltScreen } : {}),
          expectCookedAttrs: parsed.checkAttrs,
          requireAttrs: parsed.checkAttrs,
          timeoutMs: parsed.timeoutMs,
          checkPids,
        });
      } catch (error) {
        if (error instanceof PilotError) throw error;
        const msg = entry.redactor.redactText(errorMessage(error));
        if (error instanceof PtyTimeoutError) {
          throw new PilotError("TIMEOUT", msg);
        }
        throw new PilotError("ASSERTION_FAILED", msg);
      }
    });

    const redacted = redactSnapshot(parsed.sessionId, report.snapshot, entry.redactor, entry.session.outputBytes, {
      attrs: report.attrs,
    });
    await teardownSession(entry);

    return {
      sessionId: parsed.sessionId,
      code: report.code,
      signal: report.signal,
      attrs: report.attrs,
      snapshot: redacted,
      sawAltScreen: report.sawAltScreen,
      sawMouse: report.sawMouse,
    };
  };

  const closeSession = async (rawParams: unknown): Promise<PilotCloseSessionResult> => {
    const { sessionId } = parseCloseSessionParams(rawParams);
    const entry = requireSession(sessionId);
    await teardownSession(entry);
    return { sessionId, closed: true };
  };

  const listSessions = (): PilotSessionSummary[] =>
    [...sessions.values()]
      .filter((entry) => !entry.closed)
      .map((entry) => ({
        sessionId: entry.sessionId,
        target: entry.target,
        cols: entry.cols,
        rows: entry.rows,
        cwd: entry.isolation.workspaceDir,
        stateDir: entry.isolation.stateDir,
        createdAt: entry.createdAt,
        lastActivityAt: entry.lastActivityAt,
      }));

  const disposeAll = async (): Promise<void> => {
    disposed = true;
    const abortReason = new PilotError("SESSION_CLOSED", "Pilot driver has been disposed");
    for (const controller of [...activeLaunchControllers]) {
      controller.abort(abortReason);
    }
    if (activeLaunches.size > 0) {
      await Promise.allSettled([...activeLaunches]);
    }
    const active = [...sessions.values()];
    await Promise.allSettled(active.map((entry) => teardownSession(entry)));
  };

  const dispatch = async (method: string, params?: unknown): Promise<unknown> => {
    switch (method) {
      case "launch":
        return launch(params ?? {});
      case "send_keys":
        return sendKeys(params);
      case "resize":
        return resize(params);
      case "wait_for_text":
        return waitForText(params);
      case "wait_for_idle":
        return waitForIdle(params);
      case "snapshot":
        return snapshot(params);
      case "read_debug_log":
        return readDebugLog(params);
      case "signal":
        return signal(params);
      case "assert_clean_exit":
        return assertCleanExit(params);
      case "close_session":
        return closeSession(params);
      default:
        throw new PilotError("INVALID_PARAMS", `Unknown method: ${method}`);
    }
  };

  return {
    launch,
    sendKeys,
    resize,
    waitForText,
    waitForIdle,
    snapshot,
    readDebugLog,
    signal,
    assertCleanExit,
    closeSession,
    listSessions,
    disposeAll,
    dispatch,
  };
}
