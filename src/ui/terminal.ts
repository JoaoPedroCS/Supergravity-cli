import { stripTerminalControls } from "../util/terminal-text.js";

export const BEGIN_SYNC_OUTPUT = "\u001b[?2026h";
export const END_SYNC_OUTPUT = "\u001b[?2026l";
export const CURSOR_HOME = "\u001b[1;1H";
const HOME_AND_ERASE_DOWN = "\u001b[1;1H\u001b[J";
const LINE_RESET_AND_ERASE = "\u001b[1G\u001b[0m\u001b[K";
const RESET_AND_ERASE_DOWN = "\u001b[0m\u001b[J";
const HIDE_CURSOR = "\u001b[?25l";
export const DISABLE_AUTOWRAP = "\u001b[?7l";
export const ENABLE_AUTOWRAP = "\u001b[?7h";
export const DEFAULT_RESIZE_THROTTLE_MS = 34;
export const RESIZE_SUBSCRIBE_SYMBOL = Symbol("supergravity.resizeSubscribe");
export const ENABLE_SGR_MOUSE = "\u001b[?1000h\u001b[?1002h\u001b[?1006h";
export const DISABLE_SGR_MOUSE = "\u001b[?1002l\u001b[?1000l\u001b[?1006l";

const SGR_MOUSE_MULTI_RE = /^(?:(?:\u001b)?\[<\d+;\d+;\d+[Mm])+$/;
const SGR_MOUSE_GLOBAL_RE = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;

export function isSgrMouseSequence(input: string): boolean {
  return SGR_MOUSE_MULTI_RE.test(input);
}

export function extractPrintableInput(input: string): string {
  if (!input || isSgrMouseSequence(input)) {
    return "";
  }
  return stripTerminalControls(input);
}

export interface SgrMouseWheelEvent {
  dir: "up" | "down";
  x: number;
  y: number;
}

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

export function extractSgrMouseWheelEvents(chunk: string): Array<"up" | "down"> {
  return extractSgrMouseWheelEventsWithCoords(chunk).map((ev) => ev.dir);
}

export interface MouseClick {
  x: number;
  y: number;
}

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

export function extractSgrMousePointerEvents(chunk: string): SgrMousePointerEvent[] {
  if (!chunk.includes("\u001b[<")) {
    return [];
  }
  const events: SgrMousePointerEvent[] = [];
  for (const match of chunk.matchAll(SGR_MOUSE_GLOBAL_RE)) {
    const button = Number(match[1]);
    if ((button & 64) !== 0) {
      continue;
    }
    const x = Number(match[2]);
    const y = Number(match[3]);
    const kind: SgrMousePointerEvent["kind"] = match[4] === "m" ? "release" : (button & 32) !== 0 ? "drag" : "press";
    events.push({ kind, button, x, y });
  }
  return events;
}

const OSC8_TERM_PROGRAMS = /^(iTerm\.app|WezTerm|vscode|Hyper|ghostty|Alacritty|Tabby|WarpTerminal|rio)$/i;

export function supportsTruecolor(env: NodeJS.ProcessEnv = process.env): boolean {
  const colorterm = env.COLORTERM?.trim().toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return true;
  }
  if (env.WT_SESSION) {
    return true;
  }
  return env.TERM_PROGRAM?.trim() === "iTerm.app";
}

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
  if (env.WT_SESSION || env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || env.WEZTERM_EXECUTABLE) {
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
  throttleMs?: number;
}

export interface SmoothResizeController {
  stdout: NodeJS.WriteStream;
  attach(instance: { clear(): void }): void;
  forceRepaint(): void;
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
        realStdout.write(`${BEGIN_SYNC_OUTPUT}${formatFullRepaint(body, committedRows)}${END_SYNC_OUTPUT}`, ...rest),
      );
    }
    return Boolean(realStdout.write(`${BEGIN_SYNC_OUTPUT}${body}${END_SYNC_OUTPUT}`, ...rest));
  };

  const write = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (suppressWrites) {
      invokeTrailingCallback(rest);
      return true;
    }

    const str =
      typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : null;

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

  const triggerRepaint = (): void => {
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

  const flushResize = (): void => {
    timer = null;
    if (disposed || !sawResizeSinceCommit) {
      return;
    }
    sawResizeSinceCommit = false;
    committedColumns = realStdout.columns;
    committedRows = realStdout.rows;
    triggerRepaint();
  };

  const forceRepaint = (): void => {
    if (disposed) {
      return;
    }
    triggerRepaint();
  };

  const onRealResize = (): void => {
    if (realStdout.columns === lastObservedColumns && realStdout.rows === lastObservedRows) {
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
    forceRepaint,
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
