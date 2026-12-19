import { createRequire } from "node:module";
import type { IModes, ITerminalInitOnlyOptions, ITerminalOptions, Terminal } from "@xterm/headless";

type HeadlessTerminalConstructor = new (options?: ITerminalOptions & ITerminalInitOnlyOptions) => Terminal;

// @xterm/headless ships CJS without an ESM exports map; load through createRequire so NodeNext ESM and tsx agree.
const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require("@xterm/headless") as {
  Terminal: HeadlessTerminalConstructor;
};

export interface XtermTerminalOptions {
  cols?: number;
  rows?: number;
  scrollback?: number;
}

export interface TerminalRegion {
  top: number;
  left: number;
  height: number;
  width: number;
}

export interface TerminalModes {
  wraparound: boolean;
  mouseTracking: IModes["mouseTrackingMode"];
  sgrMouse: boolean;
  bracketedPaste: boolean;
  synchronizedOutput: boolean;
}

export interface TerminalSnapshot {
  cols: number;
  rows: number;
  bufferType: "normal" | "alternate";
  cursor: {
    x: number;
    y: number;
    visible: boolean;
  };
  modes: TerminalModes;
  lines: string[];
  text: string;
  syncFrames: number;
  bytesWritten: number;
}

export interface XtermTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly sawAltScreen: boolean;
  readonly sawMouse: boolean;
  write(chunk: Uint8Array | string): Promise<void>;
  drain(): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  snapshot(): TerminalSnapshot;
  readRegion(region: TerminalRegion): string[];
  dispose(): void;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const DEFAULT_SCROLLBACK = 1000;

function normalizeDimension(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer, got ${value}`);
  }
  return value;
}

function clampRegion(
  region: TerminalRegion,
  cols: number,
  rows: number,
): { startRow: number; endRow: number; startCol: number; endCol: number } {
  const startRow = Math.max(0, Math.min(rows, Math.floor(region.top)));
  const endRow = Math.max(startRow, Math.min(rows, startRow + Math.max(0, Math.floor(region.height))));
  const startCol = Math.max(0, Math.min(cols, Math.floor(region.left)));
  const endCol = Math.max(startCol, Math.min(cols, startCol + Math.max(0, Math.floor(region.width))));
  return { startRow, endRow, startCol, endCol };
}

export function createXtermTerminal(options: XtermTerminalOptions = {}): XtermTerminal {
  const initialCols = normalizeDimension(options.cols ?? DEFAULT_COLS, "cols");
  const initialRows = normalizeDimension(options.rows ?? DEFAULT_ROWS, "rows");
  const scrollback = Math.max(0, Math.floor(options.scrollback ?? DEFAULT_SCROLLBACK));

  const terminal = new HeadlessTerminal({
    cols: initialCols,
    rows: initialRows,
    scrollback,
    allowProposedApi: true,
  });

  let cursorVisible = true;
  let sgrMouse = false;
  let inSyncFrame = false;
  let syncFrames = 0;
  let bytesWritten = 0;
  let sawAltScreen = false;
  let sawMouse = false;
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();

  const decSetDisposable = terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
    for (const param of params) {
      if (typeof param !== "number") continue;
      if (param === 25) cursorVisible = true;
      else if (param === 1006) {
        sgrMouse = true;
        sawMouse = true;
      } else if (param === 9 || param === 1000 || param === 1002 || param === 1003) {
        sawMouse = true;
      } else if (param === 47 || param === 1047 || param === 1049) {
        sawAltScreen = true;
      } else if (param === 2026) {
        inSyncFrame = true;
      }
    }
    return false;
  });

  const decResetDisposable = terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
    for (const param of params) {
      if (typeof param !== "number") continue;
      if (param === 25) cursorVisible = false;
      else if (param === 1006) sgrMouse = false;
      else if (param === 2026) {
        if (inSyncFrame) {
          inSyncFrame = false;
          syncFrames += 1;
        }
      }
    }
    return false;
  });

  const risDisposable = terminal.parser.registerEscHandler({ final: "c" }, () => {
    cursorVisible = true;
    sgrMouse = false;
    inSyncFrame = false;
    return false;
  });

  const enqueue = (task: () => Promise<void> | void): Promise<void> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  const write = (chunk: Uint8Array | string): Promise<void> => {
    const payload = chunk instanceof Uint8Array ? Uint8Array.from(chunk) : chunk;
    const byteLength = payload instanceof Uint8Array ? payload.byteLength : Buffer.byteLength(payload, "utf8");
    return enqueue(() => {
      if (disposed || byteLength === 0) return;
      return new Promise<void>((resolve) => {
        terminal.write(payload, () => {
          if (disposed) {
            resolve();
            return;
          }
          bytesWritten += byteLength;
          if (terminal.buffer.active.type === "alternate") sawAltScreen = true;
          if (terminal.modes.mouseTrackingMode !== "none") sawMouse = true;
          resolve();
        });
      });
    });
  };

  const drain = (): Promise<void> => enqueue(() => {});

  const resize = (cols: number, rows: number): Promise<void> => {
    const nextCols = normalizeDimension(cols, "cols");
    const nextRows = normalizeDimension(rows, "rows");
    return enqueue(() => {
      if (disposed) return;
      terminal.resize(nextCols, nextRows);
    });
  };

  const readRegion = (region: TerminalRegion): string[] => {
    const active = terminal.buffer.active;
    const { startRow, endRow, startCol, endCol } = clampRegion(region, terminal.cols, terminal.rows);
    const lines: string[] = [];
    for (let row = startRow; row < endRow; row += 1) {
      const line = active.getLine(active.viewportY + row);
      lines.push(line ? line.translateToString(true, startCol, endCol) : "");
    }
    return lines;
  };

  const snapshot = (): TerminalSnapshot => {
    const active = terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < terminal.rows; row += 1) {
      const line = active.getLine(active.viewportY + row);
      lines.push(line ? line.translateToString(true, 0, terminal.cols) : "");
    }
    return {
      cols: terminal.cols,
      rows: terminal.rows,
      bufferType: active.type,
      cursor: {
        x: active.cursorX,
        y: active.cursorY,
        visible: cursorVisible,
      },
      modes: {
        wraparound: terminal.modes.wraparoundMode,
        mouseTracking: terminal.modes.mouseTrackingMode,
        sgrMouse,
        bracketedPaste: terminal.modes.bracketedPasteMode,
        synchronizedOutput: terminal.modes.synchronizedOutputMode || inSyncFrame,
      },
      lines,
      text: lines.join("\n"),
      syncFrames,
      bytesWritten,
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    decSetDisposable.dispose();
    decResetDisposable.dispose();
    risDisposable.dispose();
    terminal.dispose();
  };

  return {
    get cols() {
      return terminal.cols;
    },
    get rows() {
      return terminal.rows;
    },
    get sawAltScreen() {
      return sawAltScreen;
    },
    get sawMouse() {
      return sawMouse;
    },
    write,
    drain,
    resize,
    snapshot,
    readRegion,
    dispose,
  };
}
