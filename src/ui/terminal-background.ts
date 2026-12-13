import type { ThemeBackground } from "./semantic-colors.js";

export const OSC_11_QUERY = "\x1b]11;?\x07";
export const OSC_11_TIMEOUT_MS = 200;
export const OSC_11_MAX_BUFFER_BYTES = 1024;

// Matches OSC 11 reply `ESC ] 11 ; rgb:RR(RR)/GG(GG)/BB(BB) (BEL | ST)` in latin1 byte view.
const OSC_11_REPLY_RE = /\x1b\]11;rgb:([0-9a-f]{2,4})\/([0-9a-f]{2,4})\/([0-9a-f]{2,4})(?:\x07|\x1b\\)/i;
// Trailing incomplete OSC 11 reply prefix if timeout/cap cuts it off mid-sequence.
const PARTIAL_OSC_11_TAIL_RE = /\x1b\]11;[^\x07\x1b]*\x1b?$/;
const CTRL_C_BYTE = 0x03;

export interface TerminalBackgroundStdin {
  isTTY?: boolean;
  isRaw?: boolean;
  readableFlowing?: boolean | null;
  setRawMode?: (mode: boolean) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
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
  /** Invoked after stream state is restored if Ctrl+C (`0x03`) arrives in raw mode. */
  onCtrlC?: () => void;
}

/**
 * Fallback background detection from `COLORFGBG` (e.g. `15;0` dark, `0;15` or `0;7` light).
 * Returns `null` when unset or malformed.
 */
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

/** Parse a complete OSC 11 reply (`rgb:RRRR/GGGG/BBBB`, 2- or 4-digit hex, BEL or ST terminated). */
export function parseOsc11Reply(
  raw: string,
): { background: ThemeBackground; start: number; end: number } | null {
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

function stripPartialOsc11Tail(buf: Buffer): Buffer {
  const latin1 = buf.toString("latin1");
  const match = PARTIAL_OSC_11_TAIL_RE.exec(latin1);
  if (!match) return buf;
  return buf.subarray(0, match.index);
}

/**
 * Query the terminal's background color with `OSC 11 ?` before Ink mounts.
 *
 * - Skipped under `NO_COLOR`, `TERM=dumb`, `FORCE_COLOR=0`, or non-TTY streams.
 * - Saves and restores raw mode and stream pause state on success, timeout, cap,
 *   early signals (`signal`), stream end/error, and raw-mode Ctrl+C (`onCtrlC`).
 * - Hands any non-reply bytes (keys typed during startup) back via `stdin.unshift`.
 * - Falls back to `COLORFGBG`, then `"dark"`.
 */
export function detectTerminalBackground(
  options: DetectTerminalBackgroundOptions = {},
): Promise<ThemeBackground> {
  const env = options.env ?? process.env;
  const fallback: ThemeBackground = detectBackgroundFromColorFgBg(env) ?? "dark";
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const timeoutMs = options.timeoutMs ?? OSC_11_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? OSC_11_MAX_BUFFER_BYTES;

  if (
    env.NO_COLOR ||
    env.TERM === "dumb" ||
    env.FORCE_COLOR === "0" ||
    !stdin.isTTY ||
    !stdout.isTTY ||
    !stdin.on ||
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

    const finish = (
      result: ThemeBackground,
      leftover: Buffer | null,
      ctrlC = false,
    ): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      stdin.off?.("data", onData);
      stdin.off?.("end", onStreamEnd);
      stdin.off?.("error", onStreamEnd);
      options.signal?.removeEventListener("abort", onAbort);

      // Restore raw mode before pausing/unshifting so startup exits leave the terminal sane.
      if (typeof stdin.setRawMode === "function") {
        try {
          if (enteredRawMode || Boolean(stdin.isRaw) !== wasRaw) {
            stdin.setRawMode(wasRaw);
          }
        } catch {
          // Best-effort restore if the TTY closed mid-query.
        }
      }

      // Pause before unshift so leftover bytes stay queued for Ink instead of re-emitting immediately.
      if (!wasFlowing) {
        try {
          stdin.pause?.();
        } catch {
          // Ignore pause errors on closed streams.
        }
      }

      if (leftover && leftover.length > 0) {
        try {
          stdin.unshift?.(leftover);
        } catch {
          // Ignore unshift errors on non-unshiftable test doubles.
        }
      }

      if (ctrlC) {
        options.onCtrlC?.();
      }
      resolve(result);
    };

    const onAbort = (): void => {
      const combined = chunks.length > 0 ? stripPartialOsc11Tail(Buffer.concat(chunks)) : null;
      finish(fallback, combined);
    };

    const onStreamEnd = (): void => {
      const combined = chunks.length > 0 ? stripPartialOsc11Tail(Buffer.concat(chunks)) : null;
      finish(fallback, combined);
    };

    const onData = (rawChunk: unknown): void => {
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : typeof rawChunk === "string"
          ? Buffer.from(rawChunk, "utf8")
          : null;
      if (!chunk || chunk.length === 0) return;

      const ctrlCIndex = chunk.indexOf(CTRL_C_BYTE);
      if (ctrlCIndex !== -1) {
        // Restore raw mode cleanly before propagating Ctrl+C.
        finish(fallback, null, true);
        return;
      }

      const remaining = maxBufferBytes - totalBytes;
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
        finish(parsed.background, leftover);
        return;
      }

      if (totalBytes >= maxBufferBytes) {
        finish(fallback, stripPartialOsc11Tail(combined));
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

    const on = stdin.on;
    if (!on) {
      resolve(fallback);
      return;
    }
    on.call(stdin, "data", onData);
    on.call(stdin, "end", onStreamEnd);
    on.call(stdin, "error", onStreamEnd);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      const combined = chunks.length > 0 ? stripPartialOsc11Tail(Buffer.concat(chunks)) : null;
      finish(fallback, combined);
    }, timeoutMs);
    timer.unref?.();

    try {
      stdout.write(OSC_11_QUERY);
    } catch {
      finish(fallback, null);
    }
  });
}
