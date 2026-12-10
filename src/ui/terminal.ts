/** Begin Synchronized Output (DEC mode 2026). */
export const BEGIN_SYNC_OUTPUT = "\u001b[?2026h";
/** End Synchronized Output (DEC mode 2026). */
export const END_SYNC_OUTPUT = "\u001b[?2026l";
/** Move cursor to top-left (1,1). */
export const CURSOR_HOME = "\u001b[1;1H";
/** Move cursor to top-left (1,1) and erase down to the bottom of the screen. */
const HOME_AND_ERASE_DOWN = "\u001b[1;1H\u001b[J";
/** Move cursor to column 1, reset SGR attributes, and erase to end of line. */
const LINE_RESET_AND_ERASE = "\u001b[1G\u001b[0m\u001b[K";
/** Reset SGR attributes and erase from cursor to end of screen. */
const RESET_AND_ERASE_DOWN = "\u001b[0m\u001b[J";
/** Hide cursor sequence that Ink may emit ahead of its first frame. */
const HIDE_CURSOR = "\u001b[?25l";
/** Disable terminal line auto-wrap so resize clips instead of reflowing old rows. */
export const DISABLE_AUTOWRAP = "\u001b[?7l";
/** Restore terminal line auto-wrap on exit. */
export const ENABLE_AUTOWRAP = "\u001b[?7h";
/** Default throttle interval (ms) coalescing resize events (~30 fps, matching Ink's maxFps). */
export const DEFAULT_RESIZE_THROTTLE_MS = 34;
/** Symbol allowing `useTerminalSize` to subscribe to coalesced resize ticks without waking Ink's own handler. */
export const RESIZE_SUBSCRIBE_SYMBOL = Symbol("supergravity.resizeSubscribe");
/** Enable X10/SGR mouse reporting (wheel + button-event drag + clicks in SGR coordinate format). */
export const ENABLE_SGR_MOUSE = "\u001b[?1000h\u001b[?1002h\u001b[?1006h";
/** Disable SGR mouse reporting (every enabled mode paired on exit). */
export const DISABLE_SGR_MOUSE = "\u001b[?1002l\u001b[?1000l\u001b[?1006l";

const SGR_MOUSE_MULTI_RE = /^(?:(?:\u001b)?\[<\d+;\d+;\d+[Mm])+$/;
const SGR_MOUSE_GLOBAL_RE = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;
const ESCAPE_SEQUENCES_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][\s\S]*?(?:\u0007|\u001b\\)|[\x20-\x2f]*[\x30-\x7e])/g;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

/**
 * Return true if `input` consists solely of one or more SGR mouse event
 * sequences (with or without the leading ESC, which Ink's `useInput` strips).
 */
export function isSgrMouseSequence(input: string): boolean {
  return SGR_MOUSE_MULTI_RE.test(input);
}

/**
 * Extract printable characters from an Ink `useInput` string, dropping escape
 * sequences, Ink-stripped SGR mouse reports, and ASCII control characters.
 */
export function extractPrintableInput(input: string): string {
  if (!input || isSgrMouseSequence(input)) {
    return "";
  }
  return input.replace(ESCAPE_SEQUENCES_RE, "").replace(CONTROL_CHARS_RE, "");
}

export interface SgrMouseWheelEvent {
  dir: "up" | "down";
  x: number;
  y: number;
}

/**
 * Extract all SGR mouse wheel events with `1`-based `(x, y)` coordinates from a raw stdin chunk.
 * Ignores Shift-modified wheel events (used for native terminal selection), non-wheel mouse events,
 * and regular keyboard bytes.
 */
export function extractSgrMouseWheelEventsWithCoords(chunk: string): SgrMouseWheelEvent[] {
  if (!chunk.includes("\u001b[<")) {
    return [];
  }
  const events: SgrMouseWheelEvent[] = [];
  for (const match of chunk.matchAll(SGR_MOUSE_GLOBAL_RE)) {
    if (match[4] !== "M") {
      continue;
    }
    const button = Number(match[1]);
    // Ignore Shift-modified wheel events (bit 2 = 4) so native Shift+drag selection never scrolls.
    if ((button & 4) !== 0) {
      continue;
    }
    if ((button & 67) === 64) {
      events.push({ dir: "up", x: Number(match[2]), y: Number(match[3]) });
    } else if ((button & 67) === 65) {
      events.push({ dir: "down", x: Number(match[2]), y: Number(match[3]) });
    }
  }
  return events;
}

/**
 * Extract all SGR mouse wheel directions (`"up"` / `"down"`) from a raw stdin chunk.
 * Ignores Shift-modified wheel events, non-wheel mouse events, and regular keyboard bytes.
 */
export function extractSgrMouseWheelEvents(chunk: string): Array<"up" | "down"> {
  return extractSgrMouseWheelEventsWithCoords(chunk).map((ev) => ev.dir);
}

export interface MouseClick {
  x: number;
  y: number;
}

/**
 * Extract all SGR left-button mouse press coordinates (`1`-based `x`, `y`)
 * from a raw stdin chunk, ignoring wheel, drag, right/middle-click, release,
 * and non-mouse bytes.
 */
export function extractSgrMouseClicks(chunk: string): MouseClick[] {
  if (!chunk.includes("\u001b[<")) {
    return [];
  }
  const clicks: MouseClick[] = [];
  for (const match of chunk.matchAll(SGR_MOUSE_GLOBAL_RE)) {
    if (match[4] !== "M") {
      continue;
    }
    const button = Number(match[1]);
    // Bits 6 (64 = wheel), 5 (32 = motion/drag), and 0..1 (3 = button) must be 0 for a left press.
    if ((button & 99) === 0) {
      clicks.push({ x: Number(match[2]), y: Number(match[3]) });
    }
  }
  return clicks;
}

export interface SgrMousePointerEvent {
  kind: "press" | "drag" | "release";
  button: number;
  x: number;
  y: number;
}

/**
 * Extract all non-wheel SGR mouse pointer events (press, drag, release) with
 * `1`-based `x`, `y` coordinates from a raw stdin chunk.
 */
export function extractSgrMousePointerEvents(chunk: string): SgrMousePointerEvent[] {
  if (!chunk.includes("\u001b[<")) {
    return [];
  }
  const events: SgrMousePointerEvent[] = [];
  for (const match of chunk.matchAll(SGR_MOUSE_GLOBAL_RE)) {
    const button = Number(match[1]);
    // Bit 6 (64) encodes wheel events; ignore them here.
    if ((button & 64) !== 0) {
      continue;
    }
    const x = Number(match[2]);
    const y = Number(match[3]);
    const kind: SgrMousePointerEvent["kind"] =
      match[4] === "m" ? "release" : (button & 32) !== 0 ? "drag" : "press";
    events.push({ kind, button, x, y });
  }
  return events;
}

const OSC8_TERM_PROGRAMS = /^(iTerm\.app|WezTerm|vscode|Hyper|ghostty|Alacritty|Tabby|WarpTerminal|rio)$/i;

/**
 * Determine whether the current terminal environment advertises 24-bit truecolor support.
 */
export function supportsTruecolor(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const colorterm = env.COLORTERM?.trim().toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return true;
  }
  if (env.WT_SESSION) {
    return true;
  }
  return env.TERM_PROGRAM?.trim() === "iTerm.app";
}

/**
 * Best-effort check for whether the current terminal supports OSC 8 clickable hyperlinks.
 */
export function supportsHyperlinks(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NO_HYPERLINKS && env.NO_HYPERLINKS !== "0") {
    return false;
  }
  if (env.TERM === "dumb") {
    return false;
  }
  if (env.FORCE_HYPERLINK === "1") {
    return true;
  }
  if (
    env.WT_SESSION ||
    env.KITTY_WINDOW_ID ||
    env.KONSOLE_VERSION ||
    env.WEZTERM_EXECUTABLE
  ) {
    return true;
  }
  const vte = Number(env.VTE_VERSION);
  if (Number.isFinite(vte) && vte >= 5000) {
    return true;
  }
  if (env.TERM_PROGRAM && OSC8_TERM_PROGRAMS.test(env.TERM_PROGRAM)) {
    return true;
  }
  return false;
}

export interface ResizableStdout {
  columns?: number;
  rows?: number;
  write(data: string | Uint8Array, ...args: unknown[]): unknown;
  prependListener(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

export interface SmoothResizeStdoutOptions {
  /** Fixed-cadence coalescing window (ms) for rapid resize events (default 34ms ≈ 30 fps). */
  throttleMs?: number;
}

export interface SmoothResizeController {
  /** Proxy stdout stream to pass to Ink's `render(..., { stdout })`. */
  stdout: NodeJS.WriteStream;
  /** Bind the Ink instance once `render()` returns so resizes reset incremental state cleanly. */
  attach(instance: { clear(): void }): void;
  /** Stop listening to resizes and cancel any pending resize timer. */
  dispose(): void;
}

const RESIZE_EVENT_METHODS = new Set<string | symbol>([
  "on",
  "addListener",
  "prependListener",
  "once",
  "prependOnceListener",
  "off",
  "removeListener",
]);

function formatFullRepaint(body: string, rows: number | undefined): string {
  let prefix = "";
  let frame = body;
  if (frame.startsWith(HIDE_CURSOR)) {
    prefix = HIDE_CURSOR;
    frame = frame.slice(HIDE_CURSOR.length);
  }
  if (frame.startsWith(HOME_AND_ERASE_DOWN)) {
    frame = frame.slice(HOME_AND_ERASE_DOWN.length);
  }
  const lines = frame.split("\n");
  if (rows !== undefined && rows > 0 && lines.length >= rows && !frame.endsWith("\n")) {
    return `${prefix}${CURSOR_HOME}${lines.map((line) => `${LINE_RESET_AND_ERASE}${line}`).join("\n")}`;
  }
  return `${prefix}${CURSOR_HOME}${RESET_AND_ERASE_DOWN}${frame}`;
}

/**
 * Wrap `realStdout` for Ink so terminal resizes repaint smoothly without flicker:
 * - Suppresses Ink's raw `"resize"` listener (which emits unsynchronized `log.clear()`
 *   and renders a stale React tree before `useTerminalSize()` updates).
 * - Coalesces rapid drag resizes on a fixed cadence (~30 fps) and keeps reported
 *   dimensions aligned until each flush.
 * - Coalesces every DEC 2026 synchronized update (`BSU..ESU`) into a single `write()`
 *   syscall, and turns resize frames into atomic home-anchored repaints inside `BSU..ESU`.
 */
export function createSmoothResizeStdout(
  realStdout: ResizableStdout,
  options: SmoothResizeStdoutOptions = {},
): SmoothResizeController {
  const throttleMs = options.throttleMs ?? DEFAULT_RESIZE_THROTTLE_MS;
  let committedColumns = realStdout.columns;
  let committedRows = realStdout.rows;
  let lastObservedColumns = realStdout.columns;
  let lastObservedRows = realStdout.rows;
  let sawResizeSinceCommit = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inkInstance: { clear(): void } | null = null;
  let suppressWrites = false;
  let pendingFullRepaint = false;
  let inSyncBatch = false;
  let syncChunks: string[] = [];
  let disposed = false;
  const resizeListeners = new Set<() => void>();

  const invokeTrailingCallback = (rest: unknown[]): void => {
    const maybeCb = rest[rest.length - 1];
    if (typeof maybeCb === "function") {
      queueMicrotask(maybeCb as () => void);
    }
  };

  const flushSyncBody = (body: string, rest: unknown[]): boolean => {
    if (sawResizeSinceCommit && inkInstance) {
      invokeTrailingCallback(rest);
      return true;
    }
    if (pendingFullRepaint && body.length > 0) {
      pendingFullRepaint = false;
      return Boolean(
        realStdout.write(
          `${BEGIN_SYNC_OUTPUT}${formatFullRepaint(body, committedRows)}${END_SYNC_OUTPUT}`,
          ...rest,
        ),
      );
    }
    return Boolean(
      realStdout.write(`${BEGIN_SYNC_OUTPUT}${body}${END_SYNC_OUTPUT}`, ...rest),
    );
  };

  const write = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (suppressWrites) {
      invokeTrailingCallback(rest);
      return true;
    }

    const str =
      typeof chunk === "string"
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk).toString("utf8")
          : null;

    if (str !== null) {
      if (!inSyncBatch && str === BEGIN_SYNC_OUTPUT) {
        inSyncBatch = true;
        syncChunks = [];
        return true;
      }
      if (!inSyncBatch && str.startsWith(BEGIN_SYNC_OUTPUT) && str.endsWith(END_SYNC_OUTPUT)) {
        const body = str.slice(BEGIN_SYNC_OUTPUT.length, -END_SYNC_OUTPUT.length);
        return flushSyncBody(body, rest);
      }
      if (inSyncBatch) {
        if (str === END_SYNC_OUTPUT) {
          inSyncBatch = false;
          const body = syncChunks.join("");
          syncChunks = [];
          return flushSyncBody(body, rest);
        }
        if (str.endsWith(END_SYNC_OUTPUT)) {
          inSyncBatch = false;
          syncChunks.push(str.slice(0, -END_SYNC_OUTPUT.length));
          const body = syncChunks.join("");
          syncChunks = [];
          return flushSyncBody(body, rest);
        }
        syncChunks.push(str);
        return true;
      }
    }

    return Boolean(realStdout.write(chunk as string | Uint8Array, ...rest));
  };

  const subscribeResize = (listener: () => void): (() => void) => {
    resizeListeners.add(listener);
    return () => {
      resizeListeners.delete(listener);
    };
  };

  const proxy = new Proxy(realStdout as unknown as NodeJS.WriteStream, {
    get(target, prop) {
      if (prop === "columns") {
        return committedColumns;
      }
      if (prop === "rows") {
        return committedRows;
      }
      if (prop === "write") {
        return write;
      }
      if (prop === RESIZE_SUBSCRIBE_SYMBOL) {
        return subscribeResize;
      }
      if (RESIZE_EVENT_METHODS.has(prop)) {
        const method = Reflect.get(target, prop, target);
        if (typeof method === "function") {
          return (event: unknown, ...args: unknown[]) => {
            if (event === "resize") {
              return proxy;
            }
            return Reflect.apply(method, target, [event, ...args]);
          };
        }
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const flushResize = (): void => {
    timer = null;
    if (disposed || !sawResizeSinceCommit) {
      return;
    }
    sawResizeSinceCommit = false;
    committedColumns = realStdout.columns;
    committedRows = realStdout.rows;

    if (inkInstance) {
      suppressWrites = true;
      try {
        inkInstance.clear();
      } finally {
        suppressWrites = false;
      }
      pendingFullRepaint = true;
    }

    for (const listener of resizeListeners) {
      listener();
    }
  };

  const onRealResize = (): void => {
    if (
      realStdout.columns === lastObservedColumns &&
      realStdout.rows === lastObservedRows
    ) {
      return;
    }
    lastObservedColumns = realStdout.columns;
    lastObservedRows = realStdout.rows;
    sawResizeSinceCommit = true;
    if (throttleMs <= 0) {
      flushResize();
      return;
    }
    if (timer === null) {
      timer = setTimeout(flushResize, throttleMs);
      timer.unref?.();
    }
  };

  realStdout.prependListener("resize", onRealResize);

  return {
    stdout: proxy,
    attach(instance: { clear(): void }): void {
      inkInstance = instance;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      inSyncBatch = false;
      syncChunks = [];
      pendingFullRepaint = false;
      resizeListeners.clear();
      realStdout.off("resize", onRealResize);
    },
  };
}
