/** Erase the whole screen and move the cursor home. */
export const CLEAR_SCREEN = "\u001b[2J\u001b[H";
/** Disable terminal line auto-wrap so resize clips instead of reflowing old rows. */
export const DISABLE_AUTOWRAP = "\u001b[?7l";
/** Restore terminal line auto-wrap on exit. */
export const ENABLE_AUTOWRAP = "\u001b[?7h";
/** Default debounce interval (ms) before clearing and redrawing after a resize. */
export const DEFAULT_RESIZE_DEBOUNCE_MS = 50;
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
  write(data: string): unknown;
  prependListener(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

export interface ResizeClearOptions {
  /** Delay (ms) to wait for drag resizes to settle before clearing (default 50ms). */
  debounceMs?: number;
  /** Trigger a fresh render after the debounced clear. */
  onRedraw?: () => void;
}

/**
 * Debounce terminal resizes so rapid window drags coalesce into one full clear
 * (`\x1b[2J\x1b[H`) and redraw at the settled size. Returns a disposer.
 */
export function installResizeClear(
  stdout: ResizableStdout,
  instance: { clear(): void },
  options: ResizeClearOptions = {},
): () => void {
  const debounceMs = options.debounceMs ?? DEFAULT_RESIZE_DEBOUNCE_MS;
  let lastColumns = stdout.columns;
  let lastRows = stdout.rows;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    timer = null;
    stdout.write(CLEAR_SCREEN);
    // Reset Ink's frame bookkeeping so the next frame is drawn from the top.
    instance.clear();
    options.onRedraw?.();
  };

  const onResize = (): void => {
    if (stdout.columns === lastColumns && stdout.rows === lastRows) {
      return;
    }
    lastColumns = stdout.columns;
    lastRows = stdout.rows;
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (debounceMs <= 0) {
      flush();
      return;
    }
    timer = setTimeout(flush, debounceMs);
    timer.unref?.();
  };

  stdout.prependListener("resize", onResize);
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    stdout.off("resize", onResize);
  };
}
