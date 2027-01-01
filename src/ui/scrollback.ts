import { useApp, type SuspendTerminal } from "ink";
import { useCallback, useRef } from "react";
import type { TranscriptEntry } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import { iterateTranscriptPlainLines, type TranscriptPlainLineOptions } from "./chat-virtual.js";
import type { TerminalModes } from "./terminal-suspend.js";

export const SCROLLBACK_MAX_BYTES = 1024 * 1024;
export const SCROLLBACK_OMISSION_NOTICE = "[… earlier transcript omitted; showing newest 1 MiB …]";
export const SCROLLBACK_RETURN_PROMPT =
  "— Scrollback view · scroll with your terminal · press Enter, q, or Esc to return —";

const WRITE_CHUNK_BYTES = 16_384;
const ABORT_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface ScrollbackStdout {
  isTTY?: boolean;
  write(chunk: string | Uint8Array, cb?: (err?: Error | null) => void): boolean;
  once?(event: "drain" | "error" | "close", listener: (...args: unknown[]) => void): unknown;
  off?(event: "drain" | "error" | "close", listener: (...args: unknown[]) => void): unknown;
}

export interface ScrollbackStdin {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  isPaused?(): boolean;
  pause?(): unknown;
  resume?(): unknown;
  unshift?(chunk: string | Uint8Array): unknown;
  listeners?(event: string): ReturnType<NodeJS.EventEmitter["listeners"]>;
  rawListeners?(event: string): ReturnType<NodeJS.EventEmitter["rawListeners"]>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  readableEnded?: boolean;
  destroyed?: boolean;
}

export interface ScrollbackSignalTarget {
  on(event: NodeJS.Signals, listener: () => void): unknown;
  off(event: NodeJS.Signals, listener: () => void): unknown;
}

export interface ScrollbackTerminalIo {
  stdout: ScrollbackStdout;
  stdin: ScrollbackStdin;
  alternateScreen: boolean;
  env?: NodeJS.ProcessEnv;
  isReleased?: () => boolean;
  onTeardown?: (abort: () => void) => () => void;
  signalTarget?: ScrollbackSignalTarget;
}

export type ScrollbackOutcome =
  | { kind: "ok" }
  | { kind: "unsupported"; message: string }
  | { kind: "busy"; message: string }
  | { kind: "failed"; message: string };

export interface ScrollbackSnapshot {
  text: string;
  truncated: boolean;
}

function tailUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let used = 0;
  let start = text.length;
  while (start > 0) {
    const unit = text.charCodeAt(start - 1);
    let step = 1;
    if (unit >= 0xdc00 && unit <= 0xdfff && start >= 2) {
      const high = text.charCodeAt(start - 2);
      if (high >= 0xd800 && high <= 0xdbff) {
        step = 2;
      }
    }
    const bytes = Buffer.byteLength(text.slice(start - step, start), "utf8");
    if (used + bytes > maxBytes) break;
    used += bytes;
    start -= step;
  }
  return text.slice(start);
}

export function buildScrollbackText(
  entries: readonly TranscriptEntry[],
  options: Omit<TranscriptPlainLineOptions, "reverse">,
  maxBytes = SCROLLBACK_MAX_BYTES,
): ScrollbackSnapshot | null {
  const visible = entries.filter((entry) => !entry.hidden);
  if (visible.length === 0) {
    return null;
  }

  const limit = Math.max(0, Math.floor(maxBytes));
  const noticeBytes = Buffer.byteLength(SCROLLBACK_OMISSION_NOTICE, "utf8");
  const keptReversed: string[] = [];
  let usedBytes = 0;
  let truncated = false;
  let sawContent = false;

  for (const line of iterateTranscriptPlainLines(visible, { ...options, reverse: true })) {
    if (!sawContent && line.length === 0) {
      continue;
    }
    sawContent = true;

    const lineBytes = Buffer.byteLength(line, "utf8");
    const sepBytes = keptReversed.length > 0 ? 1 : 0;
    if (usedBytes + sepBytes + lineBytes <= limit) {
      keptReversed.push(line);
      usedBytes += sepBytes + lineBytes;
      continue;
    }

    truncated = true;
    if (keptReversed.length === 0) {
      const room = Math.max(0, limit - noticeBytes - 1);
      const tail = tailUtf8Safe(line, room);
      if (tail.length > 0) {
        keptReversed.push(tail);
        usedBytes = Buffer.byteLength(tail, "utf8");
      }
    }
    break;
  }

  if (!sawContent) {
    return null;
  }

  if (truncated) {
    let lastPopped: string | undefined;
    while (keptReversed.length > 0 && usedBytes + 1 + noticeBytes > limit) {
      const removed = keptReversed.pop()!;
      lastPopped = removed;
      const removedBytes = Buffer.byteLength(removed, "utf8");
      usedBytes -= keptReversed.length > 0 ? removedBytes + 1 : removedBytes;
    }
    if (keptReversed.length === 0 && lastPopped !== undefined) {
      const room = Math.max(0, limit - noticeBytes - 1);
      const tail = tailUtf8Safe(lastPopped, room);
      if (tail.length > 0) {
        keptReversed.push(tail);
      }
    }
    keptReversed.push(SCROLLBACK_OMISSION_NOTICE);
  }

  return {
    text: keptReversed.reverse().join("\n"),
    truncated,
  };
}

export function isScrollbackSupported(io: ScrollbackTerminalIo | undefined): boolean {
  if (!io) return false;
  if (!io.alternateScreen) return false;
  if (!io.stdout.isTTY || !io.stdin.isTTY) return false;
  if (
    typeof io.stdin.on !== "function" ||
    typeof io.stdin.off !== "function" ||
    typeof io.stdin.resume !== "function" ||
    typeof io.stdin.pause !== "function"
  ) {
    return false;
  }
  const term = (io.env ?? process.env).TERM?.trim().toLowerCase();
  if (term === "dumb") return false;
  return true;
}

function nextUtf8ChunkEnd(bytes: Buffer, offset: number, maxBytes: number): number {
  let end = Math.min(bytes.length, offset + maxBytes);
  if (end >= bytes.length) return end;
  while (end > offset && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return end > offset ? end : Math.min(bytes.length, offset + maxBytes);
}

async function writeWithBackpressure(stdout: ScrollbackStdout, data: string, signal: AbortSignal): Promise<void> {
  const bytes = Buffer.from(data, "utf8");
  for (let offset = 0; offset < bytes.length; ) {
    if (signal.aborted) return;
    const end = nextUtf8ChunkEnd(bytes, offset, WRITE_CHUNK_BYTES);
    const chunk = bytes.subarray(offset, end);
    offset = end;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let writeReturned = false;
      let writeDone = false;
      let drained = false;
      let waitingForCallbackError = false;
      let errorAbsorberArmed = false;
      const armErrorAbsorb = (keepError: Error) => {
        if (errorAbsorberArmed || typeof stdout.once !== "function") return;
        errorAbsorberArmed = true;
        const absorb = (emitted: unknown) => {
          if (emitted !== keepError) {
            throw emitted;
          }
        };
        stdout.once("error", absorb);
        const detach = setImmediate(() => {
          stdout.off?.("error", absorb);
        });
        detach.unref?.();
      };
      const cleanup = (keepError?: Error, keepErrorUntilCallback = false) => {
        stdout.off?.("drain", onDrain);
        if (!keepErrorUntilCallback) {
          stdout.off?.("error", onError);
        }
        stdout.off?.("close", onClose);
        signal.removeEventListener("abort", onAbort);
        if (keepError) {
          armErrorAbsorb(keepError);
        }
      };
      const finish = (err?: Error | null, fromCallback = false, fromAbort = false) => {
        if (settled) return;
        settled = true;
        const keepErrorUntilCallback = fromAbort && !writeDone;
        waitingForCallbackError = keepErrorUntilCallback;
        cleanup(fromCallback && err ? err : undefined, keepErrorUntilCallback);
        if (err) reject(err);
        else resolve();
      };
      const maybeFinish = () => {
        if (writeReturned && writeDone && drained) finish();
      };
      const onDrain = () => {
        drained = true;
        maybeFinish();
      };
      const onError = (err: unknown) => {
        if (waitingForCallbackError) {
          waitingForCallbackError = false;
          return;
        }
        finish(err instanceof Error ? err : new Error(String(err)));
      };
      const onClose = () => finish(new Error("stdout closed while writing scrollback"));
      const onAbort = () => finish(undefined, false, true);

      stdout.once?.("error", onError);
      stdout.once?.("close", onClose);
      signal.addEventListener("abort", onAbort, { once: true });

      let canContinue: boolean;
      try {
        canContinue = stdout.write(chunk, (err) => {
          if (settled) {
            waitingForCallbackError = false;
            stdout.off?.("error", onError);
            if (err) armErrorAbsorb(err);
            return;
          }
          if (err) {
            finish(err, true);
            return;
          }
          writeDone = true;
          maybeFinish();
        });
      } catch (err) {
        waitingForCallbackError = false;
        stdout.off?.("error", onError);
        finish(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      writeReturned = true;
      if (canContinue || typeof stdout.once !== "function") {
        drained = true;
        maybeFinish();
      } else {
        stdout.once("drain", onDrain);
      }
    });
  }
}

const LEADING_CSI_RE = /^\u001b\[[0-?]*[ -/]*[@-~]/;
const LEADING_SS3_RE = /^\u001bO[@-~]/;

function consumedStringKeyLength(text: string): number {
  if (text.startsWith("\r\n")) return 2;
  if (text.charCodeAt(0) === 0x1b) {
    const csi = LEADING_CSI_RE.exec(text);
    if (csi) return csi[0].length;
    const ss3 = LEADING_SS3_RE.exec(text);
    if (ss3) return ss3[0].length;
    return 1;
  }
  if (text.length >= 2) {
    const high = text.charCodeAt(0);
    const low = text.charCodeAt(1);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) {
      return 2;
    }
  }
  return 1;
}

function consumedBufferKeyLength(buf: Uint8Array): number {
  const first = buf[0]!;
  if (first === 0x0d && buf.length >= 2 && buf[1] === 0x0a) return 2;
  if (first === 0x1b && buf.length >= 2) {
    if (buf[1] === 0x5b) {
      let i = 2;
      while (i < buf.length && buf[i]! >= 0x30 && buf[i]! <= 0x3f) i += 1;
      while (i < buf.length && buf[i]! >= 0x20 && buf[i]! <= 0x2f) i += 1;
      if (i < buf.length && buf[i]! >= 0x40 && buf[i]! <= 0x7e) return i + 1;
    } else if (buf[1] === 0x4f && buf.length >= 3 && buf[2]! >= 0x40 && buf[2]! <= 0x7e) {
      return 3;
    }
    return 1;
  }
  if (first >= 0xc0) {
    const expected = (first & 0xe0) === 0xc0 ? 2 : (first & 0xf0) === 0xe0 ? 3 : (first & 0xf8) === 0xf0 ? 4 : 1;
    if (expected > 1 && buf.length >= expected) {
      let valid = true;
      for (let i = 1; i < expected; i += 1) {
        if ((buf[i]! & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
      }
      if (valid) return expected;
    }
  }
  return 1;
}

function consumeOneReturnKey(chunk: unknown): { consumed: boolean; remainder?: string | Uint8Array } {
  if (typeof chunk === "string") {
    if (chunk.length === 0) return { consumed: false };
    const len = consumedStringKeyLength(chunk);
    return len < chunk.length ? { consumed: true, remainder: chunk.slice(len) } : { consumed: true };
  }
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
    if (chunk.length === 0) return { consumed: false };
    const len = consumedBufferKeyLength(chunk);
    return len < chunk.length ? { consumed: true, remainder: chunk.subarray(len) } : { consumed: true };
  }
  return { consumed: false };
}

interface SavedStdinListener {
  listener: (...args: unknown[]) => void;
  once: boolean;
}

function captureAndRemoveListeners(stdin: ScrollbackStdin, event: "data" | "readable"): SavedStdinListener[] {
  const entries = [...(stdin.rawListeners?.(event) ?? stdin.listeners?.(event) ?? [])];
  const saved: SavedStdinListener[] = [];
  for (const entry of entries) {
    const wrapped = entry as ((...args: unknown[]) => void) & { listener?: (...args: unknown[]) => void };
    const once = typeof wrapped.listener === "function";
    const listener = once ? wrapped.listener! : wrapped;
    saved.push({ listener, once });
    stdin.off?.(event, listener);
  }
  return saved;
}

function restoreListeners(
  stdin: ScrollbackStdin,
  event: "data" | "readable",
  saved: readonly SavedStdinListener[],
): void {
  const current = stdin.listeners?.(event) ?? [];
  for (const { listener, once } of saved) {
    if (current.includes(listener)) continue;
    if (once && typeof stdin.once === "function") {
      stdin.once(event, listener);
    } else {
      stdin.on?.(event, listener);
    }
  }
}

async function waitForReturnKey(stdin: ScrollbackStdin, signal: AbortSignal): Promise<void> {
  if (signal.aborted || stdin.readableEnded || stdin.destroyed) {
    return;
  }

  const priorDataListeners = captureAndRemoveListeners(stdin, "data");
  const priorReadableListeners = captureAndRemoveListeners(stdin, "readable");
  const wasRaw = Boolean(stdin.isRaw);
  const wasPaused = typeof stdin.isPaused === "function" ? stdin.isPaused() : true;

  let switchedRaw = false;
  if (typeof stdin.setRawMode === "function" && !wasRaw) {
    try {
      stdin.setRawMode(true);
      switchedRaw = true;
    } catch {}
  }

  try {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        stdin.off?.("data", onData);
        stdin.off?.("end", onEnd);
        stdin.off?.("close", onEnd);
        stdin.off?.("error", onEnd);
        signal.removeEventListener("abort", onEnd);
        resolve();
      };
      const onData = (chunk: unknown) => {
        const result = consumeOneReturnKey(chunk);
        if (!result.consumed) return;
        done();
        if (result.remainder !== undefined && typeof stdin.unshift === "function") {
          stdin.pause?.();
          stdin.unshift(result.remainder);
        }
      };
      const onEnd = () => done();

      if (signal.aborted || stdin.readableEnded || stdin.destroyed) {
        done();
        return;
      }

      stdin.on?.("data", onData);
      stdin.on?.("end", onEnd);
      stdin.on?.("close", onEnd);
      stdin.on?.("error", onEnd);
      signal.addEventListener("abort", onEnd, { once: true });
      stdin.resume?.();
    });
  } finally {
    if (switchedRaw && typeof stdin.setRawMode === "function") {
      try {
        stdin.setRawMode(wasRaw);
      } catch {}
    }
    restoreListeners(stdin, "data", priorDataListeners);
    restoreListeners(stdin, "readable", priorReadableListeners);
    if (wasPaused) {
      stdin.pause?.();
    } else {
      stdin.resume?.();
    }
  }
}

const activeScrollbacks = new WeakSet<ScrollbackTerminalIo>();

export interface ShowScrollbackOptions {
  text: string;
  suspendTerminal: SuspendTerminal;
  terminalModes: TerminalModes | undefined;
  io: ScrollbackTerminalIo | undefined;
}

export async function showScrollback({
  text,
  suspendTerminal,
  terminalModes,
  io,
}: ShowScrollbackOptions): Promise<ScrollbackOutcome> {
  if (!isScrollbackSupported(io)) {
    return { kind: "unsupported", message: "Scrollback view isn't supported on this terminal" };
  }
  const activeIo = io!;
  if (activeIo.isReleased?.()) {
    return { kind: "unsupported", message: "Terminal is already closed" };
  }
  if (activeScrollbacks.has(activeIo)) {
    return { kind: "busy", message: "Scrollback view is already open" };
  }

  activeScrollbacks.add(activeIo);
  const abortController = new AbortController();
  let tornDown = false;
  let leftModes = false;

  const triggerTeardown = () => {
    tornDown = true;
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };

  const signalTarget = activeIo.signalTarget ?? process;
  for (const sig of ABORT_SIGNALS) {
    signalTarget.on(sig, triggerTeardown);
  }
  const unsubscribeTeardown = activeIo.onTeardown?.(triggerTeardown);

  try {
    await suspendTerminal(async () => {
      terminalModes?.leave();
      leftModes = true;
      if (abortController.signal.aborted || activeIo.isReleased?.()) {
        return;
      }
      const payload = `\n${text}\n\n${SCROLLBACK_RETURN_PROMPT}\n`;
      await writeWithBackpressure(activeIo.stdout, payload, abortController.signal);
      if (abortController.signal.aborted || activeIo.isReleased?.()) {
        return;
      }
      await waitForReturnKey(activeIo.stdin, abortController.signal);
    });
    return { kind: "ok" };
  } catch (error) {
    const message = errorMessage(error);
    if (!leftModes && /already suspended/i.test(message)) {
      return { kind: "busy", message: "Terminal is already suspended" };
    }
    return { kind: "failed", message: `Failed to show scrollback: ${message}` };
  } finally {
    unsubscribeTeardown?.();
    for (const sig of ABORT_SIGNALS) {
      signalTarget.off(sig, triggerTeardown);
    }
    activeScrollbacks.delete(activeIo);
    if (leftModes && !tornDown && !activeIo.isReleased?.()) {
      terminalModes?.enter();
      terminalModes?.repaint?.();
    }
  }
}

export function useScrollback(
  terminalModes: TerminalModes | undefined,
  io: ScrollbackTerminalIo | undefined,
  onNotice: (message: string) => void,
  onError: (message: string) => void,
): ((text: string) => void) | undefined {
  const { suspendTerminal } = useApp();
  const busyRef = useRef(false);
  const latestRef = useRef({ onNotice, onError });
  latestRef.current = { onNotice, onError };

  const open = useCallback(
    (text: string): void => {
      if (busyRef.current) {
        latestRef.current.onNotice("Scrollback view is already open");
        return;
      }
      busyRef.current = true;
      const release = (): void => {
        busyRef.current = false;
      };
      void showScrollback({ text, suspendTerminal, terminalModes, io })
        .then((outcome) => {
          if (outcome.kind === "unsupported" || outcome.kind === "busy") {
            latestRef.current.onNotice(outcome.message);
          } else if (outcome.kind === "failed") {
            latestRef.current.onError(outcome.message);
          }
        })
        .catch((error: unknown) => {
          latestRef.current.onError(error instanceof Error ? error.message : String(error));
        })
        .then(release, release);
    },
    [suspendTerminal, terminalModes, io],
  );

  return io ? open : undefined;
}
