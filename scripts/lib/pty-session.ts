import { cleanTranscriptText } from "../../src/util/terminal-text.js";
import { createHeadlessRedactor, type HeadlessRedactor } from "./headless-redaction.js";
import {
  spawnPtyRelay,
  type PtyRelayExit,
  type PtyRelayOptions,
  type PtyRelayProcess,
  type RelaySignal,
  type TerminalAttrs,
} from "./pty-relay.js";
import { pollUntil, withControlDeadline } from "./pty-timing.js";
import {
  createXtermTerminal,
  type TerminalRegion,
  type TerminalSnapshot,
  type XtermTerminal,
} from "./xterm-terminal.js";

const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 10;
const DEFAULT_IDLE_QUIET_MS = 150;
const DEFAULT_NO_CONDITION_QUIET_MS = 200;
const DEFAULT_IDLE_STABLE_MS = 150;
const MAX_DIAGNOSTIC_LINES = 60;

export class PtyTimeoutError extends Error {
  readonly code = "TIMEOUT" as const;

  constructor(message: string) {
    super(message);
    this.name = "PtyTimeoutError";
  }
}

export interface PtyMark {
  outputBytes: number;
  syncFrames: number;
}

export interface CreatePtySessionOptions extends Omit<PtyRelayOptions, "onStdoutChunk"> {
  scrollback?: number;
  secrets?: readonly string[];
  redactor?: HeadlessRedactor;
  onStdoutChunk?: (chunk: Buffer) => void;
}

export interface WaitForTextOptions {
  timeoutMs?: number;
  intervalMs?: number;
  afterMark?: PtyMark;
  allowStale?: boolean;
  region?: TerminalRegion;
  signal?: AbortSignal;
}

export interface WaitForIdleOptions {
  timeoutMs?: number;
  quietMs?: number;
  stableMs?: number;
  intervalMs?: number;
  afterMark?: PtyMark;
  allowStale?: boolean;
  until?: (snapshot: TerminalSnapshot) => boolean;
  text?: string | RegExp;
  region?: TerminalRegion;
  allowNoCondition?: boolean;
  signal?: AbortSignal;
}

export interface RestorationCheckOptions {
  expectPrimaryBuffer?: boolean;
  expectVisibleCursor?: boolean;
  expectWraparound?: boolean;
  expectMouseOff?: boolean;
  expectSyncOff?: boolean;
  expectCookedAttrs?: boolean;
  requireAttrs?: boolean;
}

export interface RestorationCheckResult {
  ok: boolean;
  failures: string[];
}

export interface CleanExitOptions {
  expectedCode?: number;
  expectedSignal?: NodeJS.Signals | null;
  expectMouse?: boolean;
  expectAltScreen?: boolean;
  expectCookedAttrs?: boolean;
  requireAttrs?: boolean;
  timeoutMs?: number;
  checkPids?: readonly number[];
}

export interface CleanExitReport {
  code: number | null;
  signal: NodeJS.Signals | null;
  attrs: TerminalAttrs | null;
  snapshot: TerminalSnapshot;
  sawAltScreen: boolean;
  sawMouse: boolean;
}

export interface PtySession {
  readonly relay: PtyRelayProcess;
  readonly terminal: XtermTerminal;
  readonly outputBytes: number;
  readonly lastStep: string;
  readonly lastInputMark: PtyMark | undefined;
  setStep(step: string): void;
  sendKeys(data: string | Uint8Array): Promise<PtyMark>;
  resize(cols: number, rows: number): Promise<PtyMark>;
  snapshot(): Promise<TerminalSnapshot>;
  readRegion(region: TerminalRegion): Promise<string[]>;
  waitForRawMode(timeoutMs?: number): Promise<void>;
  readAttrs(timeoutMs?: number): Promise<TerminalAttrs | null>;
  signal(sig: RelaySignal | number, timeoutMs?: number): Promise<void>;
  fg(): void;
  bg(): void;
  waitForText(pattern: string | RegExp, options?: WaitForTextOptions): Promise<TerminalSnapshot>;
  waitForIdle(options?: WaitForIdleOptions): Promise<TerminalSnapshot>;
  assertCleanExit(options?: CleanExitOptions): Promise<CleanExitReport>;
  formatDiagnostics(reason: string): Promise<string>;
  dispose(): void;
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

function matchesPattern(haystack: string, pattern: string | RegExp): boolean {
  if (typeof pattern === "string") {
    return haystack.includes(pattern);
  }
  if (pattern.global || pattern.sticky) {
    pattern.lastIndex = 0;
  }
  return pattern.test(haystack);
}

function hasPostInputProgress(snapshot: TerminalSnapshot, mark: PtyMark | undefined): boolean {
  if (!mark) return true;
  return snapshot.bytesWritten > mark.outputBytes || snapshot.syncFrames > mark.syncFrames;
}

export function checkTerminalRestoration(
  snapshot: TerminalSnapshot,
  attrs: TerminalAttrs | null,
  options: RestorationCheckOptions = {},
): RestorationCheckResult {
  const failures: string[] = [];
  if (options.expectPrimaryBuffer !== false && snapshot.bufferType !== "normal") {
    failures.push(`active buffer left on ${snapshot.bufferType} screen`);
  }
  if (options.expectVisibleCursor !== false && !snapshot.cursor.visible) {
    failures.push("cursor left hidden (DECTCEM off)");
  }
  if (options.expectWraparound !== false && !snapshot.modes.wraparound) {
    failures.push("autowrap left disabled (DECAWM off)");
  }
  if (options.expectMouseOff !== false) {
    if (snapshot.modes.mouseTracking !== "none") {
      failures.push(`mouse tracking left enabled (${snapshot.modes.mouseTracking})`);
    }
    if (snapshot.modes.sgrMouse) {
      failures.push("SGR mouse mode left enabled (?1006)");
    }
  }
  if (options.expectSyncOff !== false && snapshot.modes.synchronizedOutput) {
    failures.push("synchronized output left enabled (?2026)");
  }
  if (options.expectCookedAttrs !== false) {
    if (attrs === null) {
      if (options.requireAttrs) {
        failures.push("terminal attributes unavailable on exit");
      }
    } else {
      if (!attrs.echo) failures.push("terminal ECHO left disabled");
      if (!attrs.icanon) failures.push("terminal left in non-canonical/raw mode (ICANON off)");
      if (!attrs.isig) failures.push("terminal signal generation left disabled (ISIG off)");
    }
  }
  return { ok: failures.length === 0, failures };
}

export function createPtySession(options: CreatePtySessionOptions): PtySession {
  const cols = options.cols ?? 80;
  const rows = options.rows ?? 24;
  const redactor = options.redactor ?? createHeadlessRedactor(options.secrets);
  const terminal = createXtermTerminal({ cols, rows, scrollback: options.scrollback });

  let rawOutputBytes = 0;
  let lastInputMark: PtyMark | undefined;
  let userStep: string | undefined;
  let lastOp = "launch";
  let exitState: PtyRelayExit | undefined;

  const formatCurrentStep = (): string => {
    if (!userStep) return lastOp;
    return lastOp ? `${userStep} > ${lastOp}` : userStep;
  };

  const outputListeners = new Set<() => void>();
  const notifyOutput = (): void => {
    for (const wake of [...outputListeners]) {
      wake();
    }
  };
  const subscribeOutput = (wake: () => void): (() => void) => {
    outputListeners.add(wake);
    return () => {
      outputListeners.delete(wake);
    };
  };

  const relay = spawnPtyRelay({
    ...options,
    cols,
    rows,
    onStdoutChunk: (chunk) => {
      rawOutputBytes += chunk.byteLength;
      notifyOutput();
      void terminal.write(chunk).then(notifyOutput, notifyOutput);
      options.onStdoutChunk?.(chunk);
    },
  });

  void relay.exited.then((result) => {
    exitState = result;
    notifyOutput();
  });

  const sanitize = (text: string, keepLayout = false): string =>
    cleanTranscriptText(redactor.redactText(text), { keepLayout });

  const formatSnapshotDiagnostics = (reason: string, snap: TerminalSnapshot): string => {
    const safeReason = sanitize(reason, true);
    const safeStep = sanitize(formatCurrentStep());
    const controlTail = relay
      .getControlHistory()
      .slice(-12)
      .map((line) => sanitize(line));
    const screenLines = snap.lines.slice(0, MAX_DIAGNOSTIC_LINES).map((line, index) => {
      const num = String(index).padStart(2, "0");
      return `  ${num}: ${sanitize(line)}`;
    });
    const truncatedNote =
      snap.lines.length > MAX_DIAGNOSTIC_LINES
        ? [`  ... (${snap.lines.length - MAX_DIAGNOSTIC_LINES} more rows omitted)`]
        : [];
    const exitInfo = exitState ? `exited(code=${exitState.code},signal=${exitState.signal ?? "none"})` : "running";
    return [
      safeReason,
      `  size=${snap.cols}x${snap.rows} buffer=${snap.bufferType} state=${exitInfo}`,
      `  cursor=(x=${snap.cursor.x},y=${snap.cursor.y},visible=${snap.cursor.visible})`,
      `  modes=(wrap=${snap.modes.wraparound},mouse=${snap.modes.mouseTracking},sgrMouse=${snap.modes.sgrMouse},paste=${snap.modes.bracketedPaste},sync=${snap.modes.synchronizedOutput})`,
      `  bytes=(raw=${rawOutputBytes},parsed=${snap.bytesWritten}) syncFrames=${snap.syncFrames} lastStep=${safeStep}`,
      `  control=[${controlTail.join(", ")}]`,
      "  screen:",
      ...screenLines,
      ...truncatedNote,
    ].join("\n");
  };

  const formatDiagnostics = async (reason: string): Promise<string> => {
    await terminal.drain();
    return formatSnapshotDiagnostics(reason, terminal.snapshot());
  };

  const setStep = (step: string): void => {
    userStep = step;
    lastOp = "";
  };

  const sendKeys = async (data: string | Uint8Array): Promise<PtyMark> => {
    await terminal.drain();
    const snap = terminal.snapshot();
    const mark: PtyMark = { outputBytes: rawOutputBytes, syncFrames: snap.syncFrames };
    lastInputMark = mark;
    const byteLength = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
    lastOp = `sendKeys(${byteLength}B)`;
    relay.sendBytes(data);
    return mark;
  };

  const resize = async (nextCols: number, nextRows: number): Promise<PtyMark> => {
    await terminal.drain();
    const snap = terminal.snapshot();
    const mark: PtyMark = { outputBytes: rawOutputBytes, syncFrames: snap.syncFrames };
    lastInputMark = mark;
    lastOp = `resize(${nextCols}x${nextRows})`;
    await terminal.resize(nextCols, nextRows);
    await relay.resize(nextCols, nextRows);
    return mark;
  };

  const snapshot = async (): Promise<TerminalSnapshot> => {
    await terminal.drain();
    return terminal.snapshot();
  };

  const readRegion = async (region: TerminalRegion): Promise<string[]> => {
    await terminal.drain();
    return terminal.readRegion(region);
  };

  const waitForText = async (
    pattern: string | RegExp,
    waitOptions: WaitForTextOptions = {},
  ): Promise<TerminalSnapshot> => {
    const timeoutMs = waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const intervalMs = waitOptions.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const effectiveMark = waitOptions.allowStale ? undefined : (waitOptions.afterMark ?? lastInputMark);
    const patternLabel = typeof pattern === "string" ? JSON.stringify(pattern) : pattern.toString();
    lastOp = `waitForText(${patternLabel})`;

    return pollUntil(
      async () => {
        await terminal.drain();
        const snap = terminal.snapshot();
        if (snap.modes.synchronizedOutput) return undefined;
        if (!hasPostInputProgress(snap, effectiveMark)) return undefined;
        const haystack = waitOptions.region ? terminal.readRegion(waitOptions.region).join("\n") : snap.text;
        return matchesPattern(haystack, pattern) ? snap : undefined;
      },
      {
        timeoutMs,
        intervalMs,
        signal: waitOptions.signal,
        subscribe: subscribeOutput,
        onTimeout: () =>
          new PtyTimeoutError(
            formatSnapshotDiagnostics(
              `Timed out after ${timeoutMs} ms waiting for text ${patternLabel}`,
              terminal.snapshot(),
            ),
          ),
      },
    );
  };

  const waitForIdle = async (waitOptions: WaitForIdleOptions = {}): Promise<TerminalSnapshot> => {
    const hasCondition = waitOptions.until !== undefined || waitOptions.text !== undefined;
    if (!hasCondition && !waitOptions.allowNoCondition) {
      throw new Error(
        "waitForIdle requires a scenario-specific `until` or `text` condition (or explicit `allowNoCondition: true`)",
      );
    }

    const timeoutMs = waitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const intervalMs = waitOptions.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const quietMs = waitOptions.quietMs ?? (hasCondition ? DEFAULT_IDLE_QUIET_MS : DEFAULT_NO_CONDITION_QUIET_MS);
    const stableMs = waitOptions.stableMs ?? (hasCondition ? Math.max(DEFAULT_IDLE_STABLE_MS, quietMs) : undefined);
    const effectiveMark = waitOptions.allowStale ? undefined : (waitOptions.afterMark ?? lastInputMark);
    lastOp = "waitForIdle";

    await terminal.drain();
    const initialSnap = terminal.snapshot();
    const baseSyncFrames = effectiveMark ? effectiveMark.syncFrames : initialSnap.syncFrames;

    let lastBytes = initialSnap.bytesWritten;
    let lastBytesChangedAt = Date.now();
    let lastText = initialSnap.text;
    let lastTextChangedAt = Date.now();

    let pendingIdleWindowMs: number | undefined;

    return pollUntil(
      async () => {
        pendingIdleWindowMs = undefined;
        await terminal.drain();
        const now = Date.now();
        const snap = terminal.snapshot();

        if (snap.bytesWritten !== lastBytes) {
          lastBytes = snap.bytesWritten;
          lastBytesChangedAt = now;
        }
        if (snap.text !== lastText) {
          lastText = snap.text;
          lastTextChangedAt = now;
        }

        if (snap.modes.synchronizedOutput) return undefined;
        if (!hasPostInputProgress(snap, effectiveMark)) return undefined;

        if (waitOptions.text !== undefined) {
          const haystack = waitOptions.region ? terminal.readRegion(waitOptions.region).join("\n") : snap.text;
          if (!matchesPattern(haystack, waitOptions.text)) return undefined;
        }
        if (waitOptions.until !== undefined && !waitOptions.until(snap)) {
          return undefined;
        }

        // A completed DEC 2026 frame satisfies frame closure even while animations keep sending bytes.
        if (hasCondition && snap.syncFrames > baseSyncFrames) {
          return snap;
        }

        const quietElapsed = now - lastBytesChangedAt;
        const stableElapsed = stableMs !== undefined ? now - lastTextChangedAt : undefined;
        const quietReached = quietElapsed >= quietMs;
        const stableReached = stableMs !== undefined && stableElapsed !== undefined && stableElapsed >= stableMs;
        if (quietReached || stableReached) {
          return snap;
        }
        const quietRemaining = Math.max(1, quietMs - quietElapsed);
        const stableRemaining =
          stableMs !== undefined && stableElapsed !== undefined
            ? Math.max(1, stableMs - stableElapsed)
            : quietRemaining;
        pendingIdleWindowMs = Math.min(quietRemaining, stableRemaining);
        return undefined;
      },
      {
        timeoutMs,
        intervalMs,
        signal: waitOptions.signal,
        subscribe: subscribeOutput,
        nextDelayMs: (defaultMs) =>
          pendingIdleWindowMs !== undefined ? Math.min(defaultMs, pendingIdleWindowMs) : defaultMs,
        onTimeout: () =>
          new PtyTimeoutError(
            formatSnapshotDiagnostics(`Timed out after ${timeoutMs} ms waiting for terminal idle`, terminal.snapshot()),
          ),
      },
    );
  };

  const assertCleanExit = async (exitOptions: CleanExitOptions = {}): Promise<CleanExitReport> => {
    const timeoutMs = exitOptions.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const stepAtEntry = formatCurrentStep();
    lastOp = "assertCleanExit";

    let exit: PtyRelayExit;
    try {
      exit = await withControlDeadline(relay.exited, timeoutMs, `assertCleanExit (lastStep=${sanitize(stepAtEntry)})`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new PtyTimeoutError(await formatDiagnostics(reason));
    }
    await terminal.drain();
    const snap = terminal.snapshot();
    const attrs = exit.finalAttrs;

    const failures: string[] = [];
    if (exitOptions.expectedCode !== undefined && exit.code !== exitOptions.expectedCode) {
      failures.push(`expected exit code ${exitOptions.expectedCode}, got ${exit.code}`);
    }
    if (exitOptions.expectedSignal !== undefined && exit.signal !== exitOptions.expectedSignal) {
      failures.push(`expected exit signal ${exitOptions.expectedSignal ?? "null"}, got ${exit.signal ?? "null"}`);
    }

    const restoration = checkTerminalRestoration(snap, attrs, {
      expectCookedAttrs: exitOptions.expectCookedAttrs,
      requireAttrs: exitOptions.requireAttrs,
    });
    failures.push(...restoration.failures);

    if (exitOptions.expectMouse === true && !terminal.sawMouse) {
      failures.push("expected mouse tracking to be enabled during the session, but it was never enabled");
    } else if (exitOptions.expectMouse === false && terminal.sawMouse) {
      failures.push("expected mouse tracking to stay disabled, but mouse mode was enabled during the session");
    }

    if (exitOptions.expectAltScreen === true && !terminal.sawAltScreen) {
      failures.push("expected alternate screen to be entered during the session, but it was never entered");
    } else if (exitOptions.expectAltScreen === false && terminal.sawAltScreen) {
      failures.push("expected alternate screen to stay unused, but alternate screen was entered during the session");
    }

    const pids = exitOptions.checkPids ?? [];
    if (pids.length > 0) {
      const pidWaitMs = Math.max(250, Math.min(3000, deadline - Date.now()));
      try {
        await pollUntil(() => (pids.every((pid) => !isProcessAlive(pid)) ? true : undefined), {
          timeoutMs: pidWaitMs,
          intervalMs: DEFAULT_POLL_INTERVAL_MS,
          onTimeout: () => new Error("owned pids still alive"),
        });
      } catch {
        for (const pid of pids) {
          if (isProcessAlive(pid)) {
            failures.push(`owned process pid ${pid} is still alive after exit`);
          }
        }
      }
    }

    if (failures.length > 0) {
      const summary = `Clean exit verification failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`;
      throw new Error(formatSnapshotDiagnostics(summary, snap));
    }

    return {
      code: exit.code,
      signal: exit.signal,
      attrs,
      snapshot: snap,
      sawAltScreen: terminal.sawAltScreen,
      sawMouse: terminal.sawMouse,
    };
  };

  const dispose = (): void => {
    relay.dispose();
    terminal.dispose();
  };

  return {
    relay,
    terminal,
    get outputBytes() {
      return rawOutputBytes;
    },
    get lastStep() {
      return formatCurrentStep();
    },
    get lastInputMark() {
      return lastInputMark;
    },
    setStep,
    sendKeys,
    resize,
    snapshot,
    readRegion,
    waitForRawMode: (timeoutMs?: number) => {
      lastOp = "waitForRawMode";
      return relay.waitForRawMode(timeoutMs);
    },
    readAttrs: (timeoutMs?: number) => relay.readAttrs(timeoutMs),
    signal: async (sig: RelaySignal | number, timeoutMs?: number) => {
      lastOp = `signal(${sig})`;
      await relay.signal(sig, timeoutMs);
    },
    fg: () => {
      lastOp = "fg";
      relay.fg();
    },
    bg: () => {
      lastOp = "bg";
      relay.bg();
    },
    waitForText,
    waitForIdle,
    assertCleanExit,
    formatDiagnostics,
    dispose,
  };
}
