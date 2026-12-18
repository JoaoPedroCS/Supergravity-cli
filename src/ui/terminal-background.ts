import type { ThemeBackground } from "./semantic-colors.js";

export const OSC_11_QUERY = "\x1b]11;?\x07";
export const OSC_11_TIMEOUT_MS = 200;
export const OSC_11_MAX_BUFFER_BYTES = 1024;

const OSC_11_REPLY_RE = /\x1b\]11;rgb:([0-9a-f]{2,4})\/([0-9a-f]{2,4})\/([0-9a-f]{2,4})(?:\x07|\x1b\\)/i;
const PARTIAL_OSC_11_RE = /^\x1b\]11;(?:r(?:gb?)?$|$|rgb:(?:[0-9a-f]{2,4}\/){0,2}[0-9a-f]{0,4})/i;
const MAX_REPLY_LENGTH = "\x1b]11;rgb:ffff/ffff/ffff\x1b\\".length;
const CTRL_C_BYTE = 0x03;

export interface TerminalBackgroundStdin {
  isTTY?: boolean;
  isRaw?: boolean;
  readableFlowing?: boolean | null;
  setRawMode?: (mode: boolean) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  read?: () => unknown;
  resume?: () => unknown;
  pause?: () => unknown;
  unshift?: (chunk: Buffer | string) => unknown;
}

export interface TerminalBackgroundStdout {
  isTTY?: boolean;
  write: (data: string) => unknown;
}

export interface DetectTerminalBackgroundOptions {
  stdin?: TerminalBackgroundStdin;
  stdout?: TerminalBackgroundStdout;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
  beforeInk?: (handoff: () => void) => void;
  onCtrlC?: () => void;
}

export function detectBackgroundFromColorFgBg(env: NodeJS.ProcessEnv = process.env): ThemeBackground | null {
  const raw = env.COLORFGBG?.trim();
  if (!raw) return null;
  const parts = raw.split(";").filter((part) => part.length > 0);
  const last = parts[parts.length - 1]?.trim();
  if (!last || !/^\d+$/.test(last)) return null;
  const bgIndex = Number(last);
  return bgIndex === 7 || bgIndex === 15 ? "light" : "dark";
}

function parseHexChannel(hex: string): number {
  const max = (1 << (hex.length * 4)) - 1;
  return max > 0 ? parseInt(hex, 16) / max : 0;
}

function channelToLinear(s: number): number {
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function parseOsc11Reply(raw: string): { background: ThemeBackground; start: number; end: number } | null {
  const match = OSC_11_REPLY_RE.exec(raw);
  if (!match) return null;
  const r = channelToLinear(parseHexChannel(match[1]!));
  const g = channelToLinear(parseHexChannel(match[2]!));
  const b = channelToLinear(parseHexChannel(match[3]!));
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return {
    background: luminance < 0.5 ? "dark" : "light",
    start: match.index,
    end: match.index + match[0].length,
  };
}

function stripPendingReply(buf: Buffer): Buffer {
  const start = buf.indexOf("\x1b]11;");
  if (start < 0) return buf;
  const candidate = buf.subarray(start, start + MAX_REPLY_LENGTH).toString("latin1");
  const complete = OSC_11_REPLY_RE.exec(candidate);
  const reply = complete ?? PARTIAL_OSC_11_RE.exec(candidate);
  if (!reply || reply.index !== 0) return buf;
  let end = start + reply[0].length;
  if (!complete && end === buf.length - 1 && buf[end] === 0x1b) end++;
  return Buffer.concat([buf.subarray(0, start), buf.subarray(end)]);
}

export function detectTerminalBackground(options: DetectTerminalBackgroundOptions = {}): Promise<ThemeBackground> {
  const env = options.env ?? process.env;
  const fallback: ThemeBackground = detectBackgroundFromColorFgBg(env) ?? "dark";
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const timeoutMs = options.timeoutMs ?? OSC_11_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? OSC_11_MAX_BUFFER_BYTES;

  const on = stdin.on;
  if (
    env.NO_COLOR ||
    env.TERM === "dumb" ||
    env.FORCE_COLOR === "0" ||
    !stdin.isTTY ||
    !stdout.isTTY ||
    !on ||
    !stdin.off
  ) {
    return Promise.resolve(fallback);
  }

  if (options.signal?.aborted) {
    return Promise.resolve(fallback);
  }

  return new Promise<ThemeBackground>((resolve) => {
    const wasRaw = Boolean(stdin.isRaw);
    const wasFlowing = stdin.readableFlowing === true;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let enteredRawMode = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: ThemeBackground, leftover: Buffer | null, ctrlC = false, overflow?: Buffer): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      stdin.off?.("data", onData);
      stdin.off?.("end", finishWithFallback);
      stdin.off?.("error", finishWithFallback);
      options.signal?.removeEventListener("abort", finishWithFallback);

      if (typeof stdin.setRawMode === "function") {
        try {
          if (enteredRawMode || Boolean(stdin.isRaw) !== wasRaw) {
            stdin.setRawMode(wasRaw);
          }
        } catch {}
      }

      // Pause before unshift so leftover bytes stay queued for Ink instead of re-emitting immediately.
      if (!wasFlowing) {
        try {
          stdin.pause?.();
        } catch {}
      }

      try {
        // unshift prepends, so put the unread part of the chunk back first.
        if (overflow?.length) stdin.unshift?.(overflow);
        if (leftover?.length) stdin.unshift?.(leftover);
      } catch {}

      if (ctrlC) {
        options.onCtrlC?.();
      }
      resolve(result);
    };

    const fallbackWithInput = (input: Buffer, overflow?: Buffer): void => {
      if (!wasFlowing && stdin.read && stdin.unshift && options.beforeInk) {
        options.beforeInk(() => {
          const pending: Buffer[] = [];
          for (
            let chunk = stdin.read?.();
            (Buffer.isBuffer(chunk) || typeof chunk === "string") && chunk.length > 0;
            chunk = stdin.read?.()
          ) {
            pending.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          if (pending.length > 0) {
            const keys = stripPendingReply(Buffer.concat(pending));
            if (keys.length) stdin.unshift?.(keys);
          }
        });
        finish(fallback, input, false, overflow);
      } else {
        finish(fallback, stripPendingReply(overflow?.length ? Buffer.concat([input, overflow]) : input));
      }
    };

    const finishWithFallback = (): void => fallbackWithInput(Buffer.concat(chunks));

    const onData = (rawChunk: unknown): void => {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : typeof rawChunk === "string"
          ? Buffer.from(rawChunk, "utf8")
          : null;
      if (!chunk || chunk.length === 0) return;

      const ctrlCIndex = chunk.indexOf(CTRL_C_BYTE);
      if (ctrlCIndex !== -1) {
        finish(fallback, null, true);
        return;
      }

      const remaining = maxBufferBytes - totalBytes;
      const overflow = chunk.subarray(remaining);
      if (remaining > 0) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        totalBytes += slice.length;
      }

      const combined = Buffer.concat(chunks);
      const parsed = parseOsc11Reply(combined.toString("latin1"));
      if (parsed) {
        const before = combined.subarray(0, parsed.start);
        const after = combined.subarray(parsed.end);
        const leftover = Buffer.concat([before, after]);
        finish(parsed.background, leftover, false, overflow);
        return;
      }

      if (totalBytes >= maxBufferBytes) {
        fallbackWithInput(combined, overflow);
      }
    };

    try {
      if (typeof stdin.setRawMode === "function" && !wasRaw) {
        stdin.setRawMode(true);
        enteredRawMode = true;
      }
    } catch {
      resolve(fallback);
      return;
    }

    on.call(stdin, "data", onData);
    on.call(stdin, "end", finishWithFallback);
    on.call(stdin, "error", finishWithFallback);
    options.signal?.addEventListener("abort", finishWithFallback, { once: true });

    timer = setTimeout(finishWithFallback, timeoutMs);
    timer.unref?.();

    try {
      if (stdin.readableFlowing === false) stdin.resume?.();
      stdout.write(OSC_11_QUERY);
    } catch {
      finishWithFallback();
    }
  });
}
