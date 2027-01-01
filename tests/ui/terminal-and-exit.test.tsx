import { Box, Text, render as inkRender, useApp, useInput } from "ink";
import { cleanup, render } from "ink-testing-library";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import React from "react";
import { act, createRef } from "react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { paceResizeStep } from "../../scripts/lib/pty-timing.js";
import { createXtermTerminal } from "../../scripts/lib/xterm-terminal.js";
import { INK_RENDER_OPTIONS } from "../../src/cli.js";
import { type AskQuestionPickerHandle } from "../../src/ui/AskQuestionPicker.js";
import { PromptInput, type PromptInputHandle } from "../../src/ui/PromptInput.js";
import { AnimationClock, animationsEnabled, useAnimationTick } from "../../src/ui/animation-clock.js";
import {
  buildScrollbackText,
  SCROLLBACK_OMISSION_NOTICE,
  SCROLLBACK_RETURN_PROMPT,
  showScrollback,
  type ScrollbackTerminalIo,
} from "../../src/ui/scrollback.js";
import { iterateTranscriptPlainLines } from "../../src/ui/chat-virtual.js";
import type { TranscriptEntry } from "../../src/types/acp.js";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";
import { useRedraw } from "../../src/ui/app/use-redraw.js";
import { useSuspendKey } from "../../src/ui/app/use-suspend-key.js";
import { AcpClient } from "../../src/acp/client.js";
import { FakeAgyServer } from "../helpers/fake-agy.js";
import { withPlatform } from "../helpers/env.js";
import {
  BEGIN_SYNC_OUTPUT,
  CURSOR_HOME,
  DEFAULT_RESIZE_THROTTLE_MS,
  DISABLE_AUTOWRAP,
  ENABLE_AUTOWRAP,
  END_SYNC_OUTPUT,
  RESIZE_SUBSCRIBE_SYMBOL,
  createSmoothResizeStdout,
  extractPrintableInput,
  extractSgrMouseClicks,
  extractSgrMousePointerEvents,
  extractSgrMouseWheelEvents,
  isDumbTerminal,
  isSgrMouseSequence,
  isTmux,
  supportsHyperlinks,
  supportsTruecolor,
  wrapTmuxPassthrough,
} from "../../src/ui/terminal.js";
import * as terminalCaps from "../../src/util/terminal-caps.js";
import {
  buildTerminalStatusSequence,
  formatOscProgress,
  formatTerminalStatusTitle,
  mapStatusToProgress,
  OSC_PROGRESS_CLEAR,
  RESTORE_WINDOW_TITLE,
  SAVE_WINDOW_TITLE,
} from "../../src/ui/app/use-terminal-status.js";
import { runTui, type TuiController } from "../../src/ui/run-tui.js";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import { absPath, sid } from "../helpers/ids.js";
import type { AcpClientLike } from "../../src/ui/App.js";
import type { TerminalModes } from "../../src/ui/terminal-suspend.js";
import { useTerminalSize } from "../../src/ui/text-layout.js";
import { subscribeSgrMouse } from "../../src/ui/mouse-events.js";
import { MODEL_CATALOG, VALID_EFFORT_LEVELS } from "../../src/domain/models.js";
import { getEffortLevelColor } from "../../src/ui/effort-catalog.js";
import { formatModeDisplay } from "../../src/ui/Footer.js";
import { buildCompactDiffPreview, buildPermissionDetailLines } from "../../src/ui/permission-details.js";
import {
  contrastRatio,
  parseHexRgb,
  resolveSemanticPalette,
  type SemanticPalette,
  type ThemeBackground,
} from "../../src/ui/semantic-colors.js";
import {
  getSessionPillForeground,
  resolveSessionColorInk,
  SESSION_ACCENT_COLORS,
} from "../../src/ui/session-colors.js";
import {
  detectBackgroundFromColorFgBg,
  detectTerminalBackground,
  OSC_11_QUERY,
  OSC_11_TIMEOUT_MS,
  parseOsc11Reply,
} from "../../src/ui/terminal-background.js";
import { resolveColorMode, resolveModelTheme } from "../../src/ui/theme.js";
import { resolveToolCallPillStyle } from "../../src/ui/ToolCallRow.js";
import { contextLevelColor, usageColor, type ContextLevel } from "../../src/ui/usage-color.js";
import { main } from "../../src/cli.js";
import { wsRoot } from "../helpers/ids.js";
import { DEFAULT_ANIMATION_INTERVAL_MS } from "../../src/ui/animation-clock.js";
import { createInMemoryConfigStore } from "../../src/store/local-config.js";

class FakeStdout extends EventEmitter {
  isTTY = true;
  columns = 80;
  rows = 24;
  readonly writes: string[] = [];
  write(data: string | Uint8Array): boolean {
    this.writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    return true;
  }
}

function fakeTty() {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const chunks: string[] = [];
  stdout.on("data", (c: Buffer) => chunks.push(c.toString()));
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  return {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as PassThrough & NodeJS.ReadStream,
    written: () => chunks.join(""),
    lastChunk: () => chunks.at(-1) ?? "",
  };
}

describe("createSmoothResizeStdout", () => {
  it("coalesces rapid resizes on a fixed cadence, suppresses unsynchronized clear writes, and repaints atomically inside BSU/ESU", () => {
    vi.useFakeTimers();
    try {
      expect(DISABLE_AUTOWRAP).toBe("\u001b[?7l");
      expect(ENABLE_AUTOWRAP).toBe("\u001b[?7h");
      expect(DEFAULT_RESIZE_THROTTLE_MS).toBeGreaterThan(0);

      const realStdout = new FakeStdout();
      const controller = createSmoothResizeStdout(realStdout as unknown as NodeJS.WriteStream, { throttleMs: 34 });
      const inkResizeListener = vi.fn();
      controller.stdout.on("resize", inkResizeListener);

      const reactResizeListener = vi.fn();
      const subscribe = (controller.stdout as unknown as Record<symbol, (fn: () => void) => () => void>)[
        RESIZE_SUBSCRIBE_SYMBOL
      ];
      if (!subscribe) throw new Error("Missing resize subscription");
      const unsubscribeReact = subscribe(reactResizeListener);

      const instance = {
        clear: vi.fn(() => {
          controller.stdout.write("\u001b[2K\u001b[1A");
        }),
      };
      controller.attach(instance);

      realStdout.columns = 100;
      realStdout.emit("resize");
      expect(controller.stdout.columns).toBe(80);
      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write("stale-80-col-frame");
      controller.stdout.write(END_SYNC_OUTPUT);
      expect(realStdout.writes).toEqual([]);

      vi.advanceTimersByTime(15);
      realStdout.columns = 90;
      realStdout.emit("resize");
      vi.advanceTimersByTime(15);
      realStdout.columns = 84;
      realStdout.emit("resize");

      expect(inkResizeListener).not.toHaveBeenCalled();
      expect(reactResizeListener).not.toHaveBeenCalled();
      expect(realStdout.writes).toEqual([]);

      vi.advanceTimersByTime(4);
      expect(controller.stdout.columns).toBe(84);
      expect(inkResizeListener).not.toHaveBeenCalled();
      expect(instance.clear).toHaveBeenCalledTimes(1);
      expect(reactResizeListener).toHaveBeenCalledTimes(1);
      expect(realStdout.writes).toEqual([]);

      const lines = Array.from({ length: 24 }, (_, i) => `row-${i}`);
      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write(lines.join("\n"));
      controller.stdout.write(END_SYNC_OUTPUT);

      expect(realStdout.writes).toHaveLength(1);
      const frame = realStdout.writes[0]!;
      expect(frame.startsWith(BEGIN_SYNC_OUTPUT)).toBe(true);
      expect(frame.endsWith(END_SYNC_OUTPUT)).toBe(true);
      expect(frame).toContain(CURSOR_HOME);
      expect(frame).toContain("row-0");
      expect(frame).toContain("row-23");

      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write("\u001b[1Aupdated");
      controller.stdout.write(END_SYNC_OUTPUT);
      expect(realStdout.writes).toHaveLength(2);
      expect(realStdout.writes[1]).toBe(`${BEGIN_SYNC_OUTPUT}\u001b[1Aupdated${END_SYNC_OUTPUT}`);

      realStdout.emit("resize");
      vi.advanceTimersByTime(100);
      expect(reactResizeListener).toHaveBeenCalledTimes(1);

      realStdout.columns = 70;
      realStdout.emit("resize");
      realStdout.columns = 84;
      realStdout.emit("resize");
      vi.advanceTimersByTime(34);
      expect(reactResizeListener).toHaveBeenCalledTimes(2);

      realStdout.rows = 40;
      realStdout.emit("resize");
      unsubscribeReact();
      controller.dispose();
      vi.advanceTimersByTime(100);
      expect(reactResizeListener).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drives a real Ink fullscreen app across shrink and grow drags with zero unsynchronized clears or stale frames", async () => {
    const rawChunks: string[] = [];
    const realStdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 100,
      rows: 30,
    });
    const terminal = createXtermTerminal({ cols: realStdout.columns, rows: realStdout.rows });
    const origWrite = realStdout.write.bind(realStdout);
    realStdout.write = ((chunk: unknown, ...args: unknown[]) => {
      const data = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      rawChunks.push(data);
      void terminal.write(data);
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
    }) as typeof realStdout.write;

    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    function ResizableDemo(): React.JSX.Element {
      const { columns, rows } = useTerminalSize();
      return (
        <Box flexDirection="column" width={columns} height={rows}>
          <Text>{`HEADER ${columns}x${rows}`}</Text>
          <Box flexGrow={1} />
          <Text>{`FOOTER ${columns}x${rows}`}</Text>
        </Box>
      );
    }

    const controller = createSmoothResizeStdout(realStdout as unknown as NodeJS.WriteStream, { throttleMs: 20 });
    const instance = inkRender(<ResizableDemo />, {
      ...INK_RENDER_OPTIONS,
      interactive: true,
      stdout: controller.stdout,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    });
    controller.attach(instance);

    const resize = (columns: number, rows: number) => {
      void terminal.resize(columns, rows);
      realStdout.columns = columns;
      realStdout.rows = rows;
      realStdout.emit("resize");
    };
    const waitForSize = (size: string) =>
      vi.waitFor(async () => {
        await terminal.drain();
        const { text } = terminal.snapshot();
        expect(text).toContain(`HEADER ${size}`);
        expect(text).toContain(`FOOTER ${size}`);
      });

    try {
      await waitForSize("100x30");
      rawChunks.length = 0;

      for (const [cols, rows] of [
        [95, 28],
        [88, 26],
        [80, 24],
      ] as const) {
        resize(cols, rows);
        await paceResizeStep(8);
      }

      await waitForSize("80x24");

      for (const [cols, rows] of [
        [92, 27],
        [104, 31],
        [110, 32],
      ] as const) {
        resize(cols, rows);
        await paceResizeStep(8);
      }

      await waitForSize("110x32");

      resize(110, 33);
      await waitForSize("110x33");

      const frameWrites = rawChunks.filter((c) => c.length > 0);
      expect(frameWrites.length).toBeGreaterThan(0);

      for (const chunk of frameWrites) {
        if (
          chunk.includes("\u001b[2J") ||
          chunk.includes("\u001b[2K") ||
          chunk.includes("\u001b[K") ||
          chunk.includes("\u001b[J")
        ) {
          expect(chunk.startsWith(BEGIN_SYNC_OUTPUT)).toBe(true);
          expect(chunk.endsWith(END_SYNC_OUTPUT)).toBe(true);
        }
        expect(chunk).not.toContain("\u001b[2J");
        expect(stripVTControlCharacters(chunk)).not.toContain("100x30");
      }
    } finally {
      controller.dispose();
      instance.unmount();
      await instance.waitUntilExit().catch(() => {});
      await terminal.drain();
      terminal.dispose();
    }
  });

  it("forceRepaint clears Ink silently, repaints unchanged dimensions, preserves queued resizes, and ignores calls after dispose", () => {
    vi.useFakeTimers();
    try {
      const realStdout = new FakeStdout();
      const controller = createSmoothResizeStdout(realStdout as unknown as NodeJS.WriteStream, { throttleMs: 34 });
      const listener = vi.fn();
      const subscribe = (controller.stdout as unknown as Record<symbol, (fn: () => void) => () => void>)[
        RESIZE_SUBSCRIBE_SYMBOL
      ];
      if (!subscribe) throw new Error("Missing resize subscription");
      subscribe(listener);

      const instance = {
        clear: vi.fn(() => {
          controller.stdout.write("\u001b[2K\u001b[1A");
        }),
      };
      controller.attach(instance);

      controller.forceRepaint();
      expect(instance.clear).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(realStdout.writes).toEqual([]);

      const lines = Array.from({ length: 24 }, (_, i) => `row-${i}`);
      controller.stdout.write(BEGIN_SYNC_OUTPUT);
      controller.stdout.write(lines.join("\n"));
      controller.stdout.write(END_SYNC_OUTPUT);

      expect(realStdout.writes).toHaveLength(1);
      expect(realStdout.writes[0]).toContain(CURSOR_HOME);
      expect(realStdout.writes[0]).toContain("row-0");
      expect(realStdout.writes[0]).toContain("row-23");

      realStdout.columns = 96;
      realStdout.emit("resize");
      controller.forceRepaint();
      expect(controller.stdout.columns).toBe(80);
      expect(instance.clear).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(34);
      expect(controller.stdout.columns).toBe(96);
      expect(instance.clear).toHaveBeenCalledTimes(3);
      expect(listener).toHaveBeenCalledTimes(3);

      controller.dispose();
      controller.forceRepaint();
      expect(instance.clear).toHaveBeenCalledTimes(3);
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the entire frame on idle Ctrl+L before and after resize without extra input", async () => {
    const rawChunks: string[] = [];
    const realStdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 80,
      rows: 20,
    });
    const terminal = createXtermTerminal({ cols: realStdout.columns, rows: realStdout.rows });
    const origWrite = realStdout.write.bind(realStdout);
    realStdout.write = ((chunk: unknown, ...args: unknown[]) => {
      const data = typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      rawChunks.push(data);
      void terminal.write(data);
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
    }) as typeof realStdout.write;

    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });

    const controller = createSmoothResizeStdout(realStdout as unknown as NodeJS.WriteStream, { throttleMs: 20 });
    const terminalModes = {
      leave: () => {},
      enter: () => {},
      repaint: () => controller.forceRepaint(),
    };

    function RedrawDemo(): React.JSX.Element {
      const { columns, rows } = useTerminalSize();
      useRedraw(terminalModes);
      return (
        <Box flexDirection="column" width={columns} height={rows}>
          <Text>{`HEADER ${columns}x${rows}`}</Text>
          <Box flexGrow={1} />
          <Text>{`FOOTER ${columns}x${rows}`}</Text>
        </Box>
      );
    }

    const instance = inkRender(<RedrawDemo />, {
      ...INK_RENDER_OPTIONS,
      interactive: true,
      stdout: controller.stdout,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    });
    controller.attach(instance);

    const waitForFrameText = (expected: string) =>
      vi.waitFor(async () => {
        await terminal.drain();
        const { text } = terminal.snapshot();
        expect(text).toContain(expected);
        expect(text).not.toContain("SCRAMBLED");
      });

    try {
      await waitForFrameText("HEADER 80x20");
      await waitForFrameText("FOOTER 80x20");

      await terminal.write("\u001b[1;1HSCRAMBLED-NOISE");
      await terminal.drain();
      expect(terminal.snapshot().text).toContain("SCRAMBLED");
      rawChunks.length = 0;

      await act(async () => {
        stdin.write("\u000c");
      });

      await waitForFrameText("HEADER 80x20");
      await waitForFrameText("FOOTER 80x20");
      expect(rawChunks.some((c) => c.includes(BEGIN_SYNC_OUTPUT) && c.includes(CURSOR_HOME))).toBe(true);
      expect(rawChunks.every((c) => !c.includes("\u001b[2J"))).toBe(true);

      await terminal.resize(64, 16);
      realStdout.columns = 64;
      realStdout.rows = 16;
      realStdout.emit("resize");
      await waitForFrameText("HEADER 64x16");
      await waitForFrameText("FOOTER 64x16");

      await terminal.write("\u001b[1;1HSCRAMBLED-POST-RESIZE");
      await terminal.drain();
      expect(terminal.snapshot().text).toContain("SCRAMBLED");
      rawChunks.length = 0;

      await act(async () => {
        stdin.write("\u000c");
      });

      await waitForFrameText("HEADER 64x16");
      await waitForFrameText("FOOTER 64x16");
      expect(rawChunks.some((c) => c.includes(BEGIN_SYNC_OUTPUT) && c.includes(CURSOR_HOME))).toBe(true);
      expect(rawChunks.every((c) => !c.includes("\u001b[2J"))).toBe(true);
    } finally {
      controller.dispose();
      instance.unmount();
      await instance.waitUntilExit().catch(() => {});
      await terminal.drain();
      terminal.dispose();
    }
  });
});

describe("terminal capabilities", () => {
  it.each([
    [{ COLORTERM: "truecolor" }, true, "truecolor", false, true],
    [{ COLORTERM: "24bit" }, true, "truecolor", false, true],
    [{ WT_SESSION: "1" }, true, "truecolor", true, true],
    [{ KITTY_WINDOW_ID: "1" }, true, "ansi16", true, true],
    [{ VTE_VERSION: "5000" }, true, "ansi16", true, true],
    [{ TERM_PROGRAM: "WezTerm" }, true, "ansi16", true, true],
    [{ FORCE_HYPERLINK: "1" }, true, "ansi16", true, true],
    [{ NO_HYPERLINKS: "1", WT_SESSION: "1" }, true, "truecolor", false, true],
    [{ TERM: "dumb", WT_SESSION: "1" }, true, "none", false, false],
    [{ NO_COLOR: "1", COLORTERM: "truecolor" }, true, "none", false, false],
    [{ NO_COLOR: "", COLORTERM: "truecolor" }, true, "truecolor", false, true],
    [{ NO_COLOR: "" }, true, "ansi16", false, true],
    [{ TERM: "dumb", COLORTERM: "truecolor" }, true, "none", false, false],
    [{}, true, "ansi16", false, true],
    [{ TERM: "xterm-256color" }, true, "ansi16", false, true],
    [{ TERM: "xterm-256color" }, false, "ansi16", false, false],
    [{ NO_COLOR: "1", TERM: "xterm-256color" }, true, "none", false, false],
    [{ TERM: "dumb" }, true, "none", false, false],
  ] as const)("%o (tty %s) -> %s, hyperlinks %s, animations %s", (env, tty, colorMode, hyperlinks, animations) => {
    expect(resolveColorMode(env)).toBe(colorMode);
    expect(supportsHyperlinks(env)).toBe(hyperlinks);
    expect(animationsEnabled(env, tty)).toBe(animations);
  });

  it("shares Level 0 terminal capability helpers and wraps tmux passthrough with doubled ESC", () => {
    expect(supportsTruecolor).toBe(terminalCaps.supportsTruecolor);
    expect(supportsHyperlinks).toBe(terminalCaps.supportsHyperlinks);
    expect(isTmux).toBe(terminalCaps.isTmux);
    expect(isDumbTerminal).toBe(terminalCaps.isDumbTerminal);
    expect(wrapTmuxPassthrough).toBe(terminalCaps.wrapTmuxPassthrough);

    expect(isTmux({})).toBe(false);
    expect(isTmux({ TMUX: "   " })).toBe(false);
    expect(isTmux({ TMUX: "/tmp/tmux-1000/default,1,0" })).toBe(true);
    expect(isDumbTerminal({ TERM: "dumb" })).toBe(true);
    expect(isDumbTerminal({ TERM: "xterm-256color" })).toBe(false);

    const osc = "\x1b]9;hi\x07";
    expect(wrapTmuxPassthrough(osc, {})).toBe(osc);
    expect(wrapTmuxPassthrough(osc, { TMUX: "/tmp/tmux,1,0" })).toBe(`\x1bPtmux;\x1b\x1b]9;hi\x07\x1b\\`);
    expect(wrapTmuxPassthrough("\x1b]0;a\x1b\\", { TMUX: "1" })).toBe("\x1bPtmux;\x1b\x1b]0;a\x1b\x1b\\\x1b\\");
  });
});

describe("terminal status reporting (OSC 0 title & OSC 9;4 progress)", () => {
  afterEach(async () => {
    await act(async () => cleanup());
  });

  it("maps every session status to sanitized, bounded OSC 0 titles and OSC 9;4 progress states", () => {
    expect(mapStatusToProgress("thinking")).toBe("running");
    expect(mapStatusToProgress("working")).toBe("running");
    expect(mapStatusToProgress("waiting_approval")).toBe("paused");
    expect(mapStatusToProgress("waiting_input")).toBe("paused");
    expect(mapStatusToProgress("error")).toBe("error");
    expect(mapStatusToProgress("idle")).toBe("clear");
    expect(mapStatusToProgress("done")).toBe("clear");
    expect(mapStatusToProgress("interrupted")).toBe("clear");
    expect(mapStatusToProgress(null)).toBe("clear");

    expect(formatOscProgress("running")).toBe("\u001b]9;4;3;0\u0007");
    expect(formatOscProgress("paused")).toBe("\u001b]9;4;4;100\u0007");
    expect(formatOscProgress("error")).toBe("\u001b]9;4;2;100\u0007");
    expect(formatOscProgress("clear")).toBe(OSC_PROGRESS_CLEAR);

    expect(formatTerminalStatusTitle("working", "Build\u001b]52;c;xx\u0007\nApp")).toBe("● sgy: Build App");
    expect(formatTerminalStatusTitle("waiting_approval", "Any")).toBe("◆ sgy: approval needed");
    expect(formatTerminalStatusTitle("waiting_input", "Any")).toBe("◆ sgy: input needed");
    expect(formatTerminalStatusTitle("error", "Crash")).toBe("✕ sgy: Crash");
    expect(formatTerminalStatusTitle("idle", "x".repeat(80))).toBe(`sgy: ${"x".repeat(59)}…`);
    expect(formatTerminalStatusTitle(null, undefined)).toBe("sgy");
    expect(buildTerminalStatusSequence("thinking", "Demo")).toBe("\u001b]0;● sgy: Demo\u0007\u001b]9;4;3;0\u0007");
  });

  function makeStubEngine(store: SessionStore) {
    const client = {
      isLoggedOut: () => false,
      supportsImagePrompts: () => false,
      sendPrompt: vi.fn(async () => {}),
      cancelTurn: vi.fn(async () => {}),
      createSession: vi.fn(async () => sid("s-new")),
      closeSession: vi.fn(async () => {}),
      loadSession: vi.fn(async () => {}),
      forkSession: vi.fn(async () => sid("s-fork")),
      setModel: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => {}),
      resolvePermission: vi.fn(),
    } as unknown as AcpClientLike;
    return {
      store,
      client,
      workspaceRoot: wsRoot("/workspace/app"),
      launchFolder: absPath("/workspace/app"),
      quotaManager: undefined,
      localConfigStore: createInMemoryConfigStore(),
      firstLaunch: false,
      openSessionsStore: undefined,
      localHistoryStore: undefined,
      launchAutoCompact: null,
      statsStore: undefined,
      appVersion: "0.11.0",
      startupWarning: undefined,
      agyVersion: "1.5.25",
    };
  }

  it("emits deduplicated status via injected stdout, suppresses while suspended/released, republishes on enter, restores idempotently, and survives write failures", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const session = { ...createSessionState(sid("s-1"), absPath("/workspace/app")), title: "Status Run" };
    store.upsertSession(session);
    store.setActiveSession(session.sessionId);

    const fakeStdout = new FakeStdout();
    let capturedModes: TerminalModes | undefined;
    let resolveExit!: (code?: number) => void;
    const waitUntilExit = () =>
      new Promise<number | undefined>((r) => {
        resolveExit = r;
      });
    let controller: TuiController | undefined;
    let unmounted = 0;

    const runPromise = runTui({
      engine: makeStubEngine(store) as never,
      stdout: fakeStdout as unknown as NodeJS.WriteStream,
      env: { TERM: "xterm-256color" },
      alternateScreen: true,
      mouseEnabled: true,
      detectedBackground: "dark",
      internalErrors: { subscribe: () => () => {} } as never,
      onControllerReady: (ctrl) => {
        controller = ctrl;
      },
      render: (node) => {
        capturedModes = (node.props as { terminalModes?: TerminalModes }).terminalModes;
        const mounted = render(node);
        return {
          clear: () => {},
          unmount: () => {
            unmounted += 1;
            mounted.unmount();
          },
          waitUntilExit,
        } as never;
      },
    });

    await vi.waitFor(() => expect(fakeStdout.writes).toContain(SAVE_WINDOW_TITLE));
    const statusWrites = () => fakeStdout.writes.filter((w) => w.includes("\u001b]0;"));
    expect(statusWrites()).toEqual([buildTerminalStatusSequence("idle", "Status Run")]);

    await act(async () => {
      store.upsertSession({ ...store.getSession(session.sessionId)!, status: "thinking" });
    });
    await vi.waitFor(() => expect(statusWrites()).toHaveLength(2));
    expect(statusWrites().at(-1)).toBe(buildTerminalStatusSequence("thinking", "Status Run"));

    const countBeforeSame = statusWrites().length;
    await act(async () => {
      store.upsertSession({ ...store.getSession(session.sessionId)!, status: "thinking" });
    });
    expect(statusWrites()).toHaveLength(countBeforeSame);

    capturedModes?.leave();
    expect(fakeStdout.writes.filter((w) => w === OSC_PROGRESS_CLEAR)).toHaveLength(1);
    expect(fakeStdout.writes.filter((w) => w === RESTORE_WINDOW_TITLE)).toHaveLength(1);

    expect(capturedModes?.writeStatus?.(buildTerminalStatusSequence("error", "Suspended"))).toBe(false);

    const beforeEnterCount = statusWrites().length;
    capturedModes?.enter();
    expect(statusWrites()).toHaveLength(beforeEnterCount + 1);
    expect(statusWrites().at(-1)).toBe(buildTerminalStatusSequence("thinking", "Status Run"));

    let throwNext = true;
    const origWrite = fakeStdout.write.bind(fakeStdout);
    fakeStdout.write = (data: string | Uint8Array) => {
      if (throwNext && String(data) === OSC_PROGRESS_CLEAR) {
        throwNext = false;
        throw new Error("EPIPE");
      }
      return origWrite(data);
    };

    controller?.restoreTerminal();
    controller?.restoreTerminal();
    expect(unmounted).toBe(2);
    expect(fakeStdout.writes).toContain(ENABLE_AUTOWRAP);
    expect(capturedModes?.writeStatus?.(buildTerminalStatusSequence("idle", "After release"))).toBe(false);

    const clearWritesAfterRestore = fakeStdout.writes.filter((w) => w === RESTORE_WINDOW_TITLE).length;
    expect(clearWritesAfterRestore).toBe(2);

    resolveExit(0);
    await runPromise;
  });

  it.each([
    ["redirected non-TTY stdout", { isTTY: false, env: { TERM: "xterm-256color" } }],
    ["TERM=dumb", { isTTY: true, env: { TERM: "dumb" } }],
  ])("emits no OSC 0 or OSC 9;4 sequences on %s", async (_label, cfg) => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const session = { ...createSessionState(sid("s-1"), absPath("/workspace/app")), title: "Quiet" };
    store.upsertSession(session);
    store.setActiveSession(session.sessionId);

    const fakeStdout = new FakeStdout();
    fakeStdout.isTTY = cfg.isTTY;
    let resolveExit!: (code?: number) => void;
    let controller: TuiController | undefined;

    const runPromise = runTui({
      engine: makeStubEngine(store) as never,
      stdout: fakeStdout as unknown as NodeJS.WriteStream,
      env: cfg.env,
      alternateScreen: true,
      mouseEnabled: false,
      detectedBackground: "dark",
      internalErrors: { subscribe: () => () => {} } as never,
      onControllerReady: (ctrl) => {
        controller = ctrl;
      },
      render: (node) => {
        const mounted = render(node);
        return {
          clear: () => {},
          unmount: () => mounted.unmount(),
          waitUntilExit: () =>
            new Promise<number | undefined>((r) => {
              resolveExit = r;
            }),
        } as never;
      },
    });

    await act(async () => {
      store.upsertSession({ ...store.getSession(session.sessionId)!, status: "working" });
    });
    controller?.restoreTerminal();
    resolveExit(0);
    await runPromise;

    const all = fakeStdout.writes.join("");
    expect(all).not.toContain(SAVE_WINDOW_TITLE);
    expect(all).not.toContain(RESTORE_WINDOW_TITLE);
    expect(all).not.toContain("\u001b]0;");
    expect(all).not.toContain("\u001b]9;4;");
  });
});

// Machado, Oliveira & Fernandes (2009) severity-1.0 dichromacy matrices in linear sRGB.
const MACHADO_PROTAN: readonly (readonly [number, number, number])[] = [
  [0.152286, 1.052583, -0.204868],
  [0.114503, 0.786281, 0.099216],
  [-0.003882, -0.048116, 1.051998],
];
const MACHADO_DEUTAN: readonly (readonly [number, number, number])[] = [
  [0.367322, 0.860646, -0.227968],
  [0.280085, 0.672501, 0.047413],
  [-0.01182, 0.04294, 0.968881],
];

function simulatedDeltaE(hexA: string, hexB: string, matrix: readonly (readonly [number, number, number])[]): number {
  const toLab = (hex: string): readonly [number, number, number] => {
    const rgb = parseHexRgb(hex);
    if (!rgb) throw new Error(`Invalid hex: ${hex}`);
    const lin = rgb.map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    const sim = matrix.map((row) =>
      Math.max(0, Math.min(1, row[0]! * lin[0]! + row[1]! * lin[1]! + row[2]! * lin[2]!)),
    );
    const x = (0.4124564 * sim[0]! + 0.3575761 * sim[1]! + 0.1804375 * sim[2]!) / 0.95047;
    const y = (0.2126729 * sim[0]! + 0.7151522 * sim[1]! + 0.072175 * sim[2]!) / 1.0;
    const z = (0.0193339 * sim[0]! + 0.119192 * sim[1]! + 0.9503041 * sim[2]!) / 1.08883;
    const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(x);
    const fy = f(y);
    const fz = f(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  };
  const a = toLab(hexA);
  const b = toLab(hexB);
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

describe("palette contrast and colorblind distinguishability", () => {
  const TEXT_ROLES: ReadonlyArray<keyof SemanticPalette> = [
    "codeInline",
    "link",
    "filePath",
    "command",
    "toolEdit",
    "toolExecute",
    "toolRead",
    "toolSubagent",
    "toolOther",
    "diffAdd",
    "diffRemove",
    "statusSuccess",
    "statusWorking",
    "statusWarning",
    "statusInput",
    "statusError",
    "textMuted",
    "textFaint",
    "syntaxKeyword",
    "syntaxString",
    "syntaxNumber",
    "syntaxComment",
    "syntaxType",
    "syntaxFunction",
    "usageLow",
    "usageMid",
    "usageHigh",
    "heat0",
    "heat1",
    "heat2",
    "heat3",
    "heat4",
  ];
  const BORDER_ROLES: ReadonlyArray<keyof SemanticPalette> = ["border", "borderSubtle", "borderStrong"];

  it.each([
    ["dark", "dark", false],
    ["light", "light", false],
    ["dark-colorblind", "dark", true],
    ["light-colorblind", "light", true],
  ] as const)(
    "%s truecolor palette meets WCAG contrast on reference background, diff fills, and usage gradient",
    (_label, background: ThemeBackground, colorblind: boolean) => {
      const palette = resolveSemanticPalette({ colorMode: "truecolor", background, colorblind });
      const bg = palette.background!;
      expect(bg).toMatch(/^#[0-9A-F]{6}$/i);

      for (const role of TEXT_ROLES) {
        const fg = palette[role]!;
        expect(contrastRatio(fg, bg), `${role} (${fg}) on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const role of BORDER_ROLES) {
        const border = palette[role]!;
        expect(contrastRatio(border, bg), `${role} (${border}) on ${bg}`).toBeGreaterThanOrEqual(3.0);
      }
      expect(contrastRatio(palette.diffAdd!, palette.diffAddBg!)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.diffRemove!, palette.diffRemoveBg!)).toBeGreaterThanOrEqual(4.5);
      for (const role of [
        "syntaxKeyword",
        "syntaxString",
        "syntaxNumber",
        "syntaxComment",
        "syntaxType",
        "syntaxFunction",
        "textFaint",
      ] as const) {
        expect(
          contrastRatio(palette[role]!, palette.surfaceCode!),
          `${role} on surfaceCode (${palette.surfaceCode})`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      for (let pct = 0; pct <= 100; pct += 5) {
        const color = usageColor(pct, "truecolor", palette)!;
        expect(contrastRatio(color, bg), `usageColor(${pct}) = ${color} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const level of [1, 2, 3] as ContextLevel[]) {
        const color = contextLevelColor(level, "truecolor", palette)!;
        expect(contrastRatio(color, bg), `contextLevelColor(${level}) = ${color} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it("every catalog model accent meets 4.5:1 on light backgrounds across effort levels", () => {
    const modelIds = [
      ...MODEL_CATALOG.map((entry) => entry.officialModelId ?? entry.aliases?.[0] ?? entry.spec.family),
      "unknown-future-model",
    ];
    for (const modelId of modelIds) {
      for (const effort of [undefined, ...VALID_EFFORT_LEVELS]) {
        const theme = resolveModelTheme(modelId, effort, { colorMode: "truecolor", background: "light" });
        expect(contrastRatio(theme.accent!, "#FFFFFF"), `${modelId} (${effort ?? "default"})`).toBeGreaterThanOrEqual(
          4.5,
        );
        expect(contrastRatio(theme.baseAccent!, "#FFFFFF"), `${modelId} base`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(theme.dimAccent!, "#FFFFFF"), `${modelId} dim`).toBeGreaterThanOrEqual(4.5);
        if (effort) {
          expect(getEffortLevelColor(effort, modelId, theme)).toBe(theme.accent);
        }
        for (const stop of theme.shimmerPalette) {
          expect(contrastRatio(stop, "#FFFFFF"), `${modelId} shimmer ${stop}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("effort previews respect a live no-color theme", () => {
    const theme = resolveModelTheme("", undefined, { colorMode: "none" });
    expect(getEffortLevelColor("high", "unknown-future-model", theme)).toBeUndefined();
  });

  it("light session accents stay legible without changing pill fills or losing pill contrast", () => {
    for (const color of SESSION_ACCENT_COLORS) {
      const ink = resolveSessionColorInk(color, "truecolor", "light")!;
      expect(contrastRatio(ink, "#FFFFFF"), color).toBeGreaterThanOrEqual(4.5);
      const bg = resolveSessionColorInk(color, "truecolor", "light", "pill")!;
      expect(bg).toBe(resolveSessionColorInk(color, "truecolor", "dark", "pill"));
      const fg = getSessionPillForeground(color, "truecolor", "light");
      expect(contrastRatio(fg, bg), `${color} pill ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);

      const ansiLight = resolveSessionColorInk(color, "ansi16", "light")!;
      expect(ansiLight).not.toBe("white");
      expect(ansiLight.endsWith("Bright")).toBe(false);
    }
    const ansiLightPalette = resolveSemanticPalette({ colorMode: "ansi16", background: "light" });
    expect(ansiLightPalette.borderStrong).toBe("black");
    expect(ansiLightPalette.link).toBe("blue");
    for (const key of ["heat0", "heat1", "heat2", "heat3", "heat4"] as const) {
      expect(ansiLightPalette[key]?.endsWith("Bright")).toBe(false);
    }
    const nonePalette = resolveSemanticPalette({ colorMode: "none" });
    for (const key of ["heat0", "heat1", "heat2", "heat3", "heat4"] as const) {
      expect(nonePalette[key]).toBeUndefined();
    }
  });

  it.each([
    ["dark-colorblind", "dark"],
    ["light-colorblind", "light"],
  ] as const)(
    "%s stays distinguishable under Machado 2009 protanopia and deuteranopia",
    (_label, background: ThemeBackground) => {
      const palette = resolveSemanticPalette({ colorMode: "truecolor", background, colorblind: true });
      const pairs: ReadonlyArray<readonly [string, string, string]> = [
        ["diffAdd/diffRemove", palette.diffAdd!, palette.diffRemove!],
        ["statusSuccess/statusError", palette.statusSuccess!, palette.statusError!],
        ["statusWarning/statusError", palette.statusWarning!, palette.statusError!],
      ];
      for (const [pairName, a, b] of pairs) {
        expect(simulatedDeltaE(a, b, MACHADO_PROTAN), `${pairName} protanopia`).toBeGreaterThanOrEqual(20);
        expect(simulatedDeltaE(a, b, MACHADO_DEUTAN), `${pairName} deuteranopia`).toBeGreaterThanOrEqual(20);
      }
    },
  );

  it("direct callers honor the resolved semantic palette (diffs, tool pills, mode display)", () => {
    const lightCb = resolveSemanticPalette({ colorMode: "truecolor", background: "light", colorblind: true });
    const preview = buildCompactDiffPreview([{ path: "a.ts", oldText: "const x = 1;\n", newText: "const x = 2;\n" }], {
      maxLines: 10,
      colorMode: "truecolor",
      semantic: lightCb,
    });
    const removeSpan = preview.lines.flatMap((l) => l.spans ?? []).find((s) => s.backgroundColor);
    const addSpan = preview.lines
      .filter((l) => l.text.includes("+ const"))
      .flatMap((l) => l.spans ?? [])
      .find((s) => s.backgroundColor);
    expect(removeSpan?.backgroundColor).toBe(lightCb.diffRemoveBg);
    expect(addSpan?.backgroundColor).toBe(lightCb.diffAddBg);

    const permLines = buildPermissionDetailLines(
      { content: [{ kind: "diff", path: "a.ts", oldText: "foo\n", newText: "bar\n" }] },
      80,
      "truecolor",
      undefined,
      lightCb,
    );
    expect(permLines.some((l) => l.color === lightCb.diffAdd)).toBe(true);
    expect(permLines.some((l) => l.color === lightCb.diffRemove)).toBe(true);

    const pill = resolveToolCallPillStyle({ status: "failed", kind: "execute" }, "truecolor", lightCb);
    expect(pill.statusColor).toBe(lightCb.statusError);

    const mode = formatModeDisplay("accept-edits", [], { colorMode: "truecolor", semantic: lightCb });
    expect(mode.color).toBe(lightCb.statusSuccess);
  });
});

describe("terminal background detection (OSC 11 and COLORFGBG)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeFakeOscStreams(initialRaw = false) {
    const rawTransitions: boolean[] = [];
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: initialRaw,
      setRawMode(mode: boolean) {
        stdin.isRaw = mode;
        rawTransitions.push(mode);
        return stdin;
      },
    });
    const writes: string[] = [];
    const stdout = {
      isTTY: true,
      write(data: string) {
        writes.push(data);
        return true;
      },
    };
    const readBuffered = (): string => {
      const received: Buffer[] = [];
      for (let chunk = stdin.read(); chunk !== null; chunk = stdin.read()) {
        received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      }
      return Buffer.concat(received).toString("utf8");
    };
    return { stdin, stdout, writes, rawTransitions, readBuffered };
  }

  it.each([
    ["4-digit black BEL", ["\x1b]11;rgb:0000/0000/0000\x07"], "dark", ""],
    ["4-digit white BEL", ["\x1b]11;rgb:ffff/ffff/ffff\x07"], "light", ""],
    ["2-digit dark BEL", ["\x1b]11;rgb:0b/0f/17\x07"], "dark", ""],
    ["2-digit light BEL", ["\x1b]11;rgb:ff/ff/ff\x07"], "light", ""],
    ["4-digit light ST", ["\x1b]11;rgb:f0f0/f0f0/f0f0\x1b\\"], "light", ""],
    ["4-digit dark ST", ["\x1b]11;rgb:1010/1414/1c1c\x1b\\"], "dark", ""],
    ["split across chunks", ["\x1b]11;rg", "b:ffff/ff", "ff/ffff\x07"], "light", ""],
    ["typed keys before and after reply", ["hi", "\x1b]11;rgb:ffff/ffff/ffff\x07", "!"], "light", "hi!"],
    ["keys interleaved with split reply", ["a\x1b]11;rgb:0000/", "0000/0000\x07b"], "dark", "ab"],
  ] as const)("parses %s -> %s and hands back %j", async (_label, chunks, expected, expectedLeftover) => {
    const { stdin, stdout, writes, rawTransitions, readBuffered } = makeFakeOscStreams(false);
    const pending = detectTerminalBackground({ stdin, stdout, env: {} });
    expect(writes).toEqual([OSC_11_QUERY]);
    expect(stdin.isRaw).toBe(true);

    for (const chunk of chunks) {
      stdin.write(chunk);
    }

    expect(await pending).toBe(expected);
    expect(stdin.isRaw).toBe(false);
    expect(rawTransitions).toEqual([true, false]);
    expect(readBuffered()).toBe(expectedLeftover);
  });

  it.each([
    ["x\x1b]11;rgb:ffff/", "x"],
    ["x\x1b]11;rgb:ffff/typing\x1b[A", "xtyping\x1b[A"],
    ["x\x1b]11;unrelated", "x\x1b]11;unrelated"],
  ])("restores raw mode, falls back to COLORFGBG and returns keys on timeout for %j", async (input, keys) => {
    vi.useFakeTimers();
    const { stdin, stdout, rawTransitions, readBuffered } = makeFakeOscStreams(false);
    const pending = detectTerminalBackground({ stdin, stdout, env: { COLORFGBG: "0;15" } });

    stdin.write(input);
    vi.advanceTimersByTime(OSC_11_TIMEOUT_MS);

    expect(await pending).toBe("light");
    expect(stdin.isRaw).toBe(false);
    expect(rawTransitions).toEqual([true, false]);
    expect(readBuffered()).toBe(keys);
  });

  it.each([
    ["large paste", "a".repeat(31) + "🌞".repeat(100), "dark", "a".repeat(31) + "🌞".repeat(100)],
    ["reply followed by paste", "a\x1b]11;rgb:ff/ff/ff\x07" + "z".repeat(80), "light", "a" + "z".repeat(80)],
    ["reply crossing cap", "a".repeat(24) + "\x1b]11;rgb:ff/ff/ff\x07!", "dark", "a".repeat(24) + "!"],
  ])("bounds reply detection without losing input on %s", async (_, input, expected, keys) => {
    const { stdin, stdout, readBuffered } = makeFakeOscStreams();
    const pending = detectTerminalBackground({ stdin, stdout, env: {}, maxBufferBytes: 32 });
    stdin.write(input);
    expect(await pending).toBe(expected);
    expect(stdin.isRaw).toBe(false);
    expect(readBuffered()).toBe(keys);
  });

  it("reads a pre-paused raw stream and restores its state and listeners", async () => {
    const { stdin, stdout, readBuffered, rawTransitions } = makeFakeOscStreams(true);
    stdin.pause();
    const pending = detectTerminalBackground({ stdin, stdout, env: {} });
    stdin.write("a\x1b]11;rgb:ff/ff/ff\x07z");
    expect(await pending).toBe("light");
    expect(stdin.isPaused()).toBe(true);
    expect(rawTransitions).toEqual([]);
    for (const event of ["data", "end", "error"]) expect(stdin.listenerCount(event)).toBe(0);
    expect(readBuffered()).toBe("az");
  });

  it("handles raw-mode Ctrl+C by restoring raw mode before invoking onCtrlC", async () => {
    const { stdin, stdout } = makeFakeOscStreams(false);
    let rawAtCallback: boolean | undefined;
    const onCtrlC = vi.fn(() => {
      rawAtCallback = stdin.isRaw;
    });
    const pending = detectTerminalBackground({ stdin, stdout, env: {}, onCtrlC });
    expect(stdin.isRaw).toBe(true);

    stdin.write("\x03");
    expect(await pending).toBe("dark");
    expect(onCtrlC).toHaveBeenCalledTimes(1);
    expect(rawAtCallback).toBe(false);
    expect(stdin.isRaw).toBe(false);
  });

  it("restores raw mode when aborted by an early signal", async () => {
    const { stdin, stdout } = makeFakeOscStreams(false);
    const ac = new AbortController();
    const pending = detectTerminalBackground({ stdin, stdout, env: {}, signal: ac.signal });
    expect(stdin.isRaw).toBe(true);
    ac.abort();
    expect(await pending).toBe("dark");
    expect(stdin.isRaw).toBe(false);
  });

  it.each([
    [{ COLORFGBG: "15;0" }, "dark"],
    [{ COLORFGBG: "0;15" }, "light"],
    [{ COLORFGBG: "0;7" }, "light"],
    [{ COLORFGBG: "0;default;15" }, "light"],
    [{ COLORFGBG: "invalid" }, null],
    [{}, null],
  ] as const)("COLORFGBG %o -> %s", (env, expected) => {
    expect(detectBackgroundFromColorFgBg(env)).toBe(expected);
  });

  it.each([
    ["NO_COLOR=1", { NO_COLOR: "1", COLORFGBG: "0;15" }, true, "light"],
    ["TERM=dumb", { TERM: "dumb" }, true, "dark"],
    ["FORCE_COLOR=0", { FORCE_COLOR: "0" }, true, "dark"],
    ["non-TTY", { COLORFGBG: "0;15" }, false, "light"],
  ] as const)("skips OSC 11 under %s without writing or changing raw mode", async (_label, env, isTTY, expected) => {
    const { stdin, stdout, writes, rawTransitions } = makeFakeOscStreams(false);
    stdin.isTTY = isTTY;
    stdout.isTTY = isTTY;
    expect(await detectTerminalBackground({ stdin, stdout, env })).toBe(expected);
    expect(writes).toEqual([]);
    expect(rawTransitions).toEqual([]);
    expect(parseOsc11Reply("not-an-osc")).toBeNull();
  });
});

describe("SGR mouse decoding", () => {
  const press = (button: number, x: number, y: number) => ({ kind: "press", button, x, y });
  const drag = (button: number, x: number, y: number) => ({ kind: "drag", button, x, y });
  const release = (button: number, x: number, y: number) => ({ kind: "release", button, x, y });

  it.each([
    ["\x1b[<0;12;5M", [{ x: 12, y: 5 }], [press(0, 12, 5)], []],
    ["\x1b[<0;12;5m", [], [release(0, 12, 5)], []],
    ["\x1b[<32;10;3M", [], [drag(32, 10, 3)], []],
    ["\x1b[<2;12;5M", [], [press(2, 12, 5)], []],
    ["\x1b[<64;10;10M", [], [], ["up"]],
    ["\x1b[<65;10;10M", [], [], ["down"]],
    ["\x1b[<68;10;10M", [], [], []],
    ["\x1b[<69;10;10M", [], [], []],
    ["\x1b[<68;10;10M\x1b[<64;10;10M", [], [], ["up"]],
    ["\x1b[<64;5;3M\x1b[<65;5;3Mhello", [], [], ["up", "down"]],
    ["hello world", [], [], []],
    [
      "abc\x1b[<0;3;4M\x1b[<64;3;4M\x1b[<0;8;9M\x1b[<0;8;9m",
      [
        { x: 3, y: 4 },
        { x: 8, y: 9 },
      ],
      [press(0, 3, 4), press(0, 8, 9), release(0, 8, 9)],
      ["up"],
    ],
    [
      "\x1b[<0;5;3M\x1b[<64;5;3M\x1b[<32;10;3M\x1b[<0;10;3m",
      [{ x: 5, y: 3 }],
      [press(0, 5, 3), drag(32, 10, 3), release(0, 10, 3)],
      ["up"],
    ],
  ] as const)("%j", (chunk, clicks, pointer, wheel) => {
    expect(extractSgrMouseClicks(chunk)).toEqual(clicks);
    expect(extractSgrMousePointerEvents(chunk)).toEqual(pointer);
    expect(extractSgrMouseWheelEvents(chunk)).toEqual(wheel);
  });

  // Ink strips the leading ESC before useInput sees a sequence.
  it.each([
    ["[<0;10;5M", true],
    ["[<64;10;5M", true],
    ["[<32;10;3M", true],
    ["[<0;10;3m", true],
    ["[<32;10;3M[<0;10;3m", true],
    ["abc", false],
  ] as const)("isSgrMouseSequence(%j) -> %s", (input, expected) => {
    expect(isSgrMouseSequence(input)).toBe(expected);
  });

  it("subscribeSgrMouse shares one stdin listener and only decodes chunks that contain ESC", () => {
    const emitter = new EventEmitter();
    const received: string[] = [];
    const unsubscribers = [
      subscribeSgrMouse(emitter, (chunk) => received.push(chunk)),
      subscribeSgrMouse(emitter, () => {}),
      subscribeSgrMouse(emitter, () => {}),
    ];
    expect(emitter.listenerCount("data")).toBe(1);

    const plainBuf = Buffer.from("hello world");
    const toStringSpy = vi.spyOn(plainBuf, "toString");
    emitter.emit("data", plainBuf);
    emitter.emit("data", "plain string");
    expect(toStringSpy).not.toHaveBeenCalled();
    expect(received).toEqual([]);

    emitter.emit("data", Buffer.from("\u001b[<0;5;3M"));
    emitter.emit("data", "\u001b");
    expect(received).toEqual(["\u001b[<0;5;3M", "\u001b"]);

    for (const unsubscribe of unsubscribers) unsubscribe();
    expect(emitter.listenerCount("data")).toBe(0);
  });
});

describe("extractPrintableInput", () => {
  it.each([
    ["hello", "hello"],
    ["", ""],
    ["a\u0000b\u001fc\u007fd", "abcd"],
    ["\u001b[A", ""],
    ["hello\u001b[A", "hello"],
    ["[<0;10;5M", ""],
    ["\u001b[<32;10;5M", ""],
    [
      "left\u001b7middle\u001bc\u001b[31mgreen\u001b]8;;url\u0007link\u001b]8;;\u001b\\\u0000right",
      "leftmiddlegreenlinkright",
    ],
    ["ok\u0080\u0085\u009b31mred\u009d52;c;aGVsbG8=\u009c\u009fend", "okredend"],
    ["a\u001bPq#0;payload\u001b\\b\u0090payload\u009cc", "abc"],
  ])("%j -> %j", (input, expected) => {
    expect(extractPrintableInput(input)).toBe(expected);
  });
});

describe("AnimationClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shares one timer across two subscribers and stops when the last unsubscribes", () => {
    const clock = new AnimationClock();
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    const unsubA = clock.subscribe(listenerA);
    const unsubB = clock.subscribe(listenerB);

    expect(clock.getSubscriberCount()).toBe(2);
    expect(clock.isRunning()).toBe(true);

    vi.advanceTimersByTime(360);

    expect(clock.getTick()).toBe(3);
    expect(listenerA).toHaveBeenCalledTimes(3);
    expect(listenerB).toHaveBeenCalledTimes(3);

    unsubA();
    unsubA();
    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    unsubB();
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);

    vi.advanceTimersByTime(360);
    expect(clock.getTick()).toBe(3);
  });

  it("never starts a timer and keeps tick at 0 when disabled", () => {
    const clock = new AnimationClock({ enabled: false });
    const listener = vi.fn();

    expect(clock.isEnabled()).toBe(false);
    const unsub = clock.subscribe(listener);

    expect(clock.isRunning()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(clock.getTick()).toBe(0);
    expect(listener).not.toHaveBeenCalled();

    unsub();
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });
});

describe("useAnimationTick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function TickProbe({ active, clock }: { active: boolean; clock: AnimationClock }) {
    const tick = useAnimationTick(active, clock);
    return React.createElement(Text, null, `tick:${tick}`);
  }

  it("does not subscribe when inactive, subscribes when active, and stops on toggle or unmount", async () => {
    const clock = new AnimationClock({ enabled: true });
    let instance!: ReturnType<typeof render>;

    await act(async () => {
      instance = render(React.createElement(TickProbe, { active: false, clock }));
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(React.createElement(TickProbe, { active: true, clock }));
    });

    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:2");

    await act(async () => {
      instance.rerender(React.createElement(TickProbe, { active: false, clock }));
    });

    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      instance.rerender(React.createElement(TickProbe, { active: true, clock }));
    });
    expect(clock.getSubscriberCount()).toBe(1);
    expect(clock.isRunning()).toBe(true);

    await act(async () => {
      instance.unmount();
    });
    expect(clock.getSubscriberCount()).toBe(0);
    expect(clock.isRunning()).toBe(false);
  });

  it("resumes a component that rendered while animations were off", async () => {
    let reduced = true;
    const clock = new AnimationClock({ enabled: () => !reduced });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(TickProbe, { active: true, clock }));
    });
    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:0");

    await act(async () => {
      reduced = false;
      clock.sync();
    });
    await act(async () => {
      vi.advanceTimersByTime(240);
    });
    expect(instance.lastFrame()).toContain("tick:2");
  });
});

describe("Ctrl+Z suspend", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("on Windows shows a notice, leaves no mode and stops nothing", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const modes = { leave: vi.fn(), enter: vi.fn() };
    function Harness(): React.JSX.Element {
      const [notice, setNotice] = React.useState("no notice");
      useSuspendKey(modes, () => false, setNotice);
      return <Text>{notice}</Text>;
    }
    await withPlatform("win32", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(<Harness />);
      });
      await act(async () => {
        instance.stdin.write("\u001a");
      });
      await vi.waitFor(() => expect(instance.lastFrame()).toMatch(/Windows/));
      await act(async () => {
        cleanup();
      });
    });
    expect(kill).not.toHaveBeenCalled();
    expect(modes.leave).not.toHaveBeenCalled();
  });
});

describe("Ctrl+C: copy, clear, then double press to exit", () => {
  const NOTICE = "Press Ctrl+C again to exit";
  const CTRL_C = "\u0003";
  const KITTY_CTRL_C = "\u001b[99;5u";
  const KITTY_CTRL_SHIFT_C = "\u001b[99;6u";
  const WINDOW_MS = 2000;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Step = string | { advanceMs: number };
  const row = (
    name: string,
    opts: {
      overlay?: boolean;
      ask?: boolean;
      clearOther?: boolean;
      draft?: boolean;
      steps: Step[];
      cleared: number;
      clearedOther?: number;
      notice: boolean;
      exited: boolean;
    },
  ) => [name, opts] as const;

  it.each([
    row("an open overlay never clears the draft: the first press arms exit", {
      overlay: true,
      draft: true,
      steps: [CTRL_C],
      cleared: 0,
      notice: true,
      exited: false,
    }),
    row("with no overlay the first press clears a non-empty draft", {
      draft: true,
      steps: [CTRL_C],
      cleared: 1,
      notice: false,
      exited: false,
    }),
    row("Ctrl+Shift+C (kitty) never clears or arms", {
      draft: true,
      steps: [KITTY_CTRL_SHIFT_C],
      cleared: 0,
      notice: false,
      exited: false,
    }),
    row("ask_question open: the press clears typed Other text instead of the draft", {
      ask: true,
      clearOther: true,
      draft: true,
      steps: [CTRL_C],
      cleared: 0,
      clearedOther: 1,
      notice: false,
      exited: false,
    }),
    row("ask_question open with nothing typed: the press arms exit", {
      ask: true,
      clearOther: false,
      draft: true,
      steps: [CTRL_C],
      cleared: 0,
      clearedOther: 1,
      notice: true,
      exited: false,
    }),
    row("empty draft: a second press inside the window exits", {
      steps: [CTRL_C, { advanceMs: WINDOW_MS - 1 }, CTRL_C],
      cleared: 2,
      notice: false,
      exited: true,
    }),
    row("kitty-encoded Ctrl+C counts like \\x03", {
      steps: [KITTY_CTRL_C, KITTY_CTRL_C],
      cleared: 2,
      notice: false,
      exited: true,
    }),
    row("a second press after the window re-arms instead of exiting", {
      steps: [CTRL_C, { advanceMs: WINDOW_MS + 1 }, CTRL_C],
      cleared: 2,
      notice: true,
      exited: false,
    }),
    row("a re-armed window still exits on the next press inside it", {
      steps: [CTRL_C, { advanceMs: WINDOW_MS + 1 }, CTRL_C, { advanceMs: WINDOW_MS - 1 }, CTRL_C],
      cleared: 3,
      notice: false,
      exited: true,
    }),
  ])("%s", async (_name, opts) => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const clear = vi.fn(() => opts.draft === true);
    const copySelection = vi.fn(() => false);
    const clearOther = vi.fn(() => opts.clearOther === true);
    const promptRef = { current: { clear, copySelection } as unknown as PromptInputHandle };
    const askRef = { current: { clearOther } as unknown as AskQuestionPickerHandle };
    const app = { exited: false };
    function Harness(): React.JSX.Element {
      const { exitNotice } = useCtrlCExit({
        exitWindowMs: WINDOW_MS,
        overlayOpen: opts.overlay ?? false,
        askOpen: opts.ask ?? false,
        promptRef,
        askRef,
      });
      React.useEffect(
        () => () => {
          app.exited = true;
        },
        [],
      );
      return <Text>{exitNotice ?? "no notice"}</Text>;
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Harness />);
    });
    for (const step of opts.steps) {
      if (typeof step === "string") {
        await act(async () => {
          instance.stdin.write(step);
        });
      } else {
        now += step.advanceMs;
      }
    }
    expect(app.exited).toBe(opts.exited);
    expect(clear).toHaveBeenCalledTimes(opts.cleared);
    expect(clearOther).toHaveBeenCalledTimes(opts.clearedOther ?? 0);
    if (!opts.exited) {
      expect(instance.lastFrame()).toContain(opts.notice ? NOTICE : "no notice");
    }
    await act(async () => {
      cleanup();
    });
  });

  it("with a real PromptInput: copies a selection, clears the draft, then arms exit", async () => {
    const SHIFT_LEFT = "\u001b[1;2D";
    const RIGHT = "\u001b[C";
    const copied: string[] = [];
    const promptRef = createRef<PromptInputHandle>();
    const askRef = createRef<AskQuestionPickerHandle>();
    function Real(): React.JSX.Element {
      const { exitNotice } = useCtrlCExit({
        exitWindowMs: 1000,
        overlayOpen: false,
        askOpen: false,
        promptRef,
        askRef,
      });
      return (
        <>
          <PromptInput
            ref={promptRef}
            isTurnRunning={false}
            availableCommands={[]}
            onSubmit={vi.fn()}
            onCancel={vi.fn()}
            onOpenSwitcher={vi.fn()}
            imagesSupported
            onCopySelection={(text) => copied.push(text)}
          />
          <Text>{exitNotice ?? "no notice"}</Text>
        </>
      );
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Real />);
    });
    const type = async (text: string) => {
      await act(async () => {
        instance.stdin.write(text);
      });
    };

    await type("hello world");
    for (let i = 0; i < 5; i += 1) await type(SHIFT_LEFT);
    await type(CTRL_C);
    expect(copied).toEqual(["world"]);
    expect(instance.lastFrame()).toContain("hello world");
    expect(instance.lastFrame()).not.toContain(NOTICE);

    await type(RIGHT);
    await type(KITTY_CTRL_SHIFT_C);
    expect(copied).toEqual(["world"]);
    expect(instance.lastFrame()).toContain("hello world");
    expect(instance.lastFrame()).not.toContain(NOTICE);

    await type(KITTY_CTRL_C);
    expect(instance.lastFrame()).not.toContain("hello world");
    expect(instance.lastFrame()).not.toContain(NOTICE);
    await type(CTRL_C);
    expect(copied).toEqual(["world"]);
    expect(instance.lastFrame()).toContain(NOTICE);
    await act(async () => {
      cleanup();
    });
  });
});

describe("kitty keyboard negotiation", () => {
  const renderOptions = (tty: ReturnType<typeof fakeTty>) => ({
    ...INK_RENDER_OPTIONS,
    alternateScreen: false,
    interactive: true,
    stdout: tty.stdout,
    stdin: tty.stdin,
    patchConsole: false,
  });

  it("queries the terminal, enables the protocol on an answer, delivers CSI-u keys and pops it on exit", async () => {
    const tty = fakeTty();
    const copied: string[] = [];
    let instance!: ReturnType<typeof inkRender>;
    await act(async () => {
      instance = inkRender(
        <PromptInput
          isTurnRunning={false}
          availableCommands={[]}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          onOpenSwitcher={vi.fn()}
          onCopySelection={(text) => copied.push(text)}
        />,
        renderOptions(tty),
      );
    });
    await vi.waitFor(() => expect(tty.written()).toContain("\u001b[?u"));
    expect(tty.written()).not.toContain("\u001b[>1u");

    await act(async () => {
      tty.stdin.write("\u001b[?0u");
    });
    await vi.waitFor(() => expect(tty.written()).toContain("\u001b[>1u"));

    await act(async () => {
      tty.stdin.write("hello");
    });
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        tty.stdin.write("\u001b[1;2D");
      });
    }
    await act(async () => {
      tty.stdin.write("\u001b[99;6u");
    });
    await vi.waitFor(() => expect(copied).toEqual(["hello"]));

    await act(async () => {
      instance.unmount();
    });
    await vi.waitFor(() => expect(tty.written()).toContain("\u001b[<u"));
  });

  it("leaves the protocol off when the terminal never answers the query", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const tty = fakeTty();
    let instance!: ReturnType<typeof inkRender>;
    try {
      await act(async () => {
        instance = inkRender(<Text>x</Text>, renderOptions(tty));
      });
      expect(tty.written()).toContain("\u001b[?u");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(tty.written()).not.toContain("\u001b[>1u");
      await act(async () => {
        instance.unmount();
      });
      expect(tty.written()).not.toContain("\u001b[<u");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reduced motion", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["1", "true"])("disables animations when SUPERGRAVITY_REDUCED_MOTION=%s, keeping colors", (value) => {
    const env = { TERM: "xterm-256color", SUPERGRAVITY_REDUCED_MOTION: value };
    expect(animationsEnabled(env, true)).toBe(false);
    expect(resolveColorMode(env)).not.toBe("none");
  });

  it("freezes a running clock when reduced motion turns on and resumes when it turns off", () => {
    vi.useFakeTimers();
    let reduced = false;
    const clock = new AnimationClock({ enabled: () => !reduced });
    const unsub = clock.subscribe(() => {});
    vi.advanceTimersByTime(DEFAULT_ANIMATION_INTERVAL_MS);
    expect(clock.getTick()).toBe(1);

    reduced = true;
    clock.sync();
    vi.advanceTimersByTime(300);
    expect(clock.getTick()).toBe(1);
    expect(clock.isRunning()).toBe(false);

    reduced = false;
    clock.sync();
    vi.advanceTimersByTime(DEFAULT_ANIMATION_INTERVAL_MS);
    expect(clock.getTick()).toBe(2);
    unsub();
  });

  it("round-trips reducedMotion through config.json", () => {
    const store = createInMemoryConfigStore();
    expect(store.get().reducedMotion).toBeUndefined();
    expect(store.update({ reducedMotion: true }).reducedMotion).toBe(true);
    expect(store.update({ reducedMotion: false }).reducedMotion).toBe(false);
  });
});

describe("color mode from FORCE_COLOR", () => {
  it("stops animations under FORCE_COLOR=0", () => {
    expect(animationsEnabled({ TERM: "xterm-256color", FORCE_COLOR: "0" }, true)).toBe(false);
  });
});

describe("cli startup", () => {
  function fakeTtyOut(writes: string[]) {
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    stdout.write = ((chunk: string) => {
      writes.push(chunk);
      return true;
    }) as typeof stdout.write;
    return stdout;
  }

  it("keeps chalk's level under NO_COLOR so inverse and bold still render", async () => {
    const prevNoColor = process.env.NO_COLOR;
    const prevForce = process.env.FORCE_COLOR;
    const prevExitCode = process.exitCode;
    process.env.NO_COLOR = "1";
    delete process.env.FORCE_COLOR;
    const server = new FakeAgyServer({
      onInitialize: (msg, child) => child.respondError(msg.id!, -32603, "spawn failed"),
    });
    try {
      await main([], process.env, {
        createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
        checkAgyAvailability: async () => ({ ok: false, error: "agy missing" }) as never,
        resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
        stdin: { isTTY: true },
        stdout: fakeTtyOut([]) as never,
        stderr: () => {},
      });
      expect(process.env.FORCE_COLOR).toBeUndefined();
      expect(server.invariantErrors).toEqual([]);
    } finally {
      process.exitCode = prevExitCode;
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
      if (prevForce === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = prevForce;
    }
  });

  it("releases startup stdin when initialize or fallback help fails during OSC 11", async () => {
    const prevExitCode = process.exitCode;
    const writes: string[] = [];
    const errors: string[] = [];
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
    const initGate = Promise.withResolvers<void>();
    const server = new FakeAgyServer({
      onInitialize: (msg, child) => {
        void initGate.promise.then(() => child.respondError(msg.id!, -32000, "Authentication required"));
      },
    });
    try {
      await main(
        [],
        {},
        {
          stdin,
          stdout: Object.assign(fakeTtyOut(writes), {
            write: (chunk: string) => {
              writes.push(chunk);
              if (chunk.includes("\x1b]11;?")) {
                stdin.write("early");
                initGate.resolve();
              }
              return true;
            },
          }) as never,
          createClient: (options) => new AcpClient({ ...options, spawnFn: server.spawnFn, killGraceMs: 30 }),
          checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }) as never,
          resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
          stderr: (m) => errors.push(m),
        },
      );
      expect(errors.join("")).toContain("agy acp --login");
      expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
      expect(stdin.isPaused()).toBe(true);
      expect(stdin.listenerCount("data")).toBe(0);
      expect(stdin.read().toString()).toBe("early");
      expect(server.invariantErrors).toEqual([]);
    } finally {
      process.exitCode = prevExitCode;
    }
  });

  it("reports a setup error on its own line and removes the early signal handlers", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-startup-"));
    const notADir = path.join(tmp, "file");
    fs.writeFileSync(notADir, "x");
    const writes: string[] = [];
    const errors: string[] = [];
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const prevExitCode = process.exitCode;
    try {
      await expect(
        main(
          ["--debug"],
          { XDG_STATE_HOME: notADir },
          {
            checkAgyAvailability: async () => ({ ok: true, version: "1.5.25" }) as never,
            resolveWorkspaceRoot: async () => wsRoot("/workspace/app"),
            stdin: { isTTY: true },
            stdout: fakeTtyOut(writes) as never,
            stderr: (m) => errors.push(m),
            render: vi.fn() as never,
          },
        ),
      ).resolves.toBeUndefined();
      expect(writes.join("")).toContain("\r\u001b[2K");
      expect(errors.at(-1)).toMatch(/^sgy: /);
      expect(process.exitCode).toBe(1);
      expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
      expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
    } finally {
      process.exitCode = prevExitCode;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("scrollback dump", () => {
  const mkEntry = (id: string, role: "user" | "assistant", text: string, hidden?: boolean) => ({
    id,
    role,
    text,
    thought: "",
    toolCalls: [],
    steps: [],
    blocks: role === "assistant" && text.length > 0 ? [{ kind: "text" as const, text }] : [],
    ...(hidden ? { hidden } : {}),
  });

  it("snapshots non-hidden entries in chronological order, strips controls and hyperlinks, and bounds newest UTF-8 bytes", () => {
    expect(
      buildScrollbackText([mkEntry("h1", "assistant", "secret", true)], {
        width: 80,
        chatDetail: "detailed",
        fileIcons: "unicode",
      }),
    ).toBeNull();

    const many = Array.from({ length: 20 }, (_, i) =>
      mkEntry(
        `e-${i}`,
        i % 2 === 0 ? "user" : "assistant",
        i === 0
          ? "oldest-unmounted \u001b[31mred\u001b[0m \u001b]8;;https://example.com\u0007click\u001b]8;;\u0007"
          : `entry-${i}`,
      ),
    );
    many.push(mkEntry("hidden-entry", "assistant", "never-shown", true));

    const full = buildScrollbackText(many, {
      width: 80,
      chatDetail: "detailed",
      fileIcons: "unicode",
    });
    expect(full).not.toBeNull();
    expect(full!.truncated).toBe(false);
    expect(full!.text).toContain("oldest-unmounted red click");
    expect(full!.text).toContain("entry-19");
    expect(full!.text).not.toContain("\u001b");
    expect(full!.text).not.toContain("never-shown");
    expect(full!.text.indexOf("oldest-unmounted")).toBeLessThan(full!.text.indexOf("entry-19"));

    const boundedEntries = [
      mkEntry("old", "assistant", "A".repeat(400)),
      mkEntry("mid", "assistant", "middle-line"),
      mkEntry("new", "assistant", "🎉".repeat(8) + " newest-end"),
    ];
    const maxBytes = 120;
    const bounded = buildScrollbackText(
      boundedEntries,
      { width: 80, chatDetail: "detailed", fileIcons: "unicode" },
      maxBytes,
    );
    expect(bounded).not.toBeNull();
    expect(bounded!.truncated).toBe(true);
    expect(bounded!.text.startsWith(SCROLLBACK_OMISSION_NOTICE)).toBe(true);
    expect(bounded!.text).toContain("newest-end");
    expect(bounded!.text).not.toContain("AAAA");
    expect(Buffer.byteLength(bounded!.text, "utf8")).toBeLessThanOrEqual(maxBytes);
    expect(Buffer.from(bounded!.text, "utf8").toString("utf8")).toBe(bounded!.text);

    const hugeSingleLine = [mkEntry("huge", "assistant", "🚀".repeat(50))];
    const singleBounded = buildScrollbackText(
      hugeSingleLine,
      { width: 200, chatDetail: "detailed", fileIcons: "unicode" },
      100,
    );
    expect(singleBounded).not.toBeNull();
    expect(singleBounded!.truncated).toBe(true);
    expect(singleBounded!.text.startsWith(SCROLLBACK_OMISSION_NOTICE)).toBe(true);
    expect(Buffer.byteLength(singleBounded!.text, "utf8")).toBeLessThanOrEqual(100);
    expect(singleBounded!.text.includes("\uFFFD")).toBe(false);
    expect(singleBounded!.text).toContain("🚀");

    const hugeRules = [mkEntry("rules", "assistant", `${"---\n".repeat(140_000)}tail`)];
    const boundedRules = buildScrollbackText(
      hugeRules,
      { width: 80, chatDetail: "detailed", fileIcons: "unicode" },
      1024,
    );
    expect(boundedRules).not.toBeNull();
    expect(boundedRules!.truncated).toBe(true);
    expect(boundedRules!.text.startsWith(SCROLLBACK_OMISSION_NOTICE)).toBe(true);
    expect(boundedRules!.text.endsWith("tail")).toBe(true);
    expect(Buffer.byteLength(boundedRules!.text, "utf8")).toBeLessThanOrEqual(1024);

    const fullRules = buildScrollbackText(hugeRules, {
      width: 80,
      chatDetail: "detailed",
      fileIcons: "unicode",
    });
    expect(fullRules).not.toBeNull();
    expect(fullRules!.truncated).toBe(false);
    expect(fullRules!.text.endsWith("tail")).toBe(true);

    const richEntries: TranscriptEntry[] = [
      { id: "u1", role: "user", text: "Hello there", toolCalls: [], blocks: [], timestamp: 1_700_000_000_000 },
      { id: "s1", role: "system", text: "Notice line", toolCalls: [], blocks: [] },
      {
        id: "a1",
        role: "assistant",
        text: "Done",
        timestamp: 1_700_000_001_000,
        toolCalls: [
          {
            toolCallId: "tc-1",
            name: "read_file",
            title: "Read README.md",
            kind: "read",
            status: "completed",
            locations: ["README.md"],
          },
        ],
        blocks: [
          { kind: "thought", text: "Thinking line 1\nThinking line 2" },
          { kind: "tool_call", toolCallId: "tc-1" },
          {
            kind: "text",
            text: "```ts\nconst x = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nFinal text",
          },
          { kind: "steps", steps: [{ title: "Step one", status: "done" }] },
        ],
      },
    ];
    for (const width of [80, 18]) {
      for (const chatDetail of ["detailed", "minimal"] as const) {
        const forward = Array.from(
          iterateTranscriptPlainLines(richEntries, {
            width,
            chatDetail,
            fileIcons: "unicode",
            transcriptExpanded: true,
          }),
        );
        const reversed = Array.from(
          iterateTranscriptPlainLines(richEntries, {
            width,
            chatDetail,
            fileIcons: "unicode",
            transcriptExpanded: true,
            reverse: true,
          }),
        ).reverse();
        expect(reversed).toEqual(forward);
      }
    }

    const streamingMinimalEntry: TranscriptEntry = {
      id: "a-live",
      role: "assistant",
      text: "",
      toolCalls: [
        {
          toolCallId: "tc-live",
          name: "run_command",
          title: "Run build",
          kind: "execute",
          status: "in_progress",
          command: "npm run build",
          locations: [],
        },
      ],
      blocks: [{ kind: "tool_call", toolCallId: "tc-live" }],
    };
    const streamingMinimal = buildScrollbackText([streamingMinimalEntry], {
      width: 80,
      chatDetail: "minimal",
      fileIcons: "unicode",
      activeEntryId: "a-live",
    });
    expect(streamingMinimal).not.toBeNull();
    expect(streamingMinimal!.text).toContain("Working…");
    expect(streamingMinimal!.text).toContain("Run build");
    expect(
      Array.from(
        iterateTranscriptPlainLines([streamingMinimalEntry], {
          width: 80,
          chatDetail: "minimal",
          fileIcons: "unicode",
          activeEntryId: "a-live",
          reverse: true,
        }),
      ).reverse(),
    ).toEqual(
      Array.from(
        iterateTranscriptPlainLines([streamingMinimalEntry], {
          width: 80,
          chatDetail: "minimal",
          fileIcons: "unicode",
          activeEntryId: "a-live",
        }),
      ),
    );
  });

  function makeScrollbackHarness(overrides?: {
    alternateScreen?: boolean;
    stdoutIsTTY?: boolean;
    stdinIsTTY?: boolean;
    env?: NodeJS.ProcessEnv;
    backpressure?: boolean;
    writeError?: Error;
    initialRaw?: boolean;
    initialPaused?: boolean;
  }) {
    const events: string[] = [];
    const writes: string[] = [];
    let released = false;
    const teardownCallbacks = new Set<() => void>();
    const signalTarget = new EventEmitter();

    const stdout = Object.assign(new EventEmitter(), {
      isTTY: overrides?.stdoutIsTTY ?? true,
      write(chunk: string | Uint8Array, cb?: (err?: Error | null) => void): boolean {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
        writes.push(bytes.toString("utf8"));
        if (overrides?.writeError) {
          if (cb) {
            queueMicrotask(() => cb(overrides.writeError));
          } else {
            throw overrides.writeError;
          }
          return false;
        }
        if (overrides?.backpressure) {
          queueMicrotask(() => {
            cb?.(null);
            stdout.emit("drain");
          });
          return false;
        }
        cb?.(null);
        return true;
      },
    });

    let paused = overrides?.initialPaused ?? true;
    const rawTransitions: boolean[] = [];
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: overrides?.stdinIsTTY ?? true,
      isRaw: overrides?.initialRaw ?? false,
      readableEnded: false,
      destroyed: false,
      setRawMode(mode: boolean) {
        stdin.isRaw = mode;
        rawTransitions.push(mode);
        return stdin;
      },
      isPaused() {
        return paused;
      },
      pause() {
        paused = true;
        return stdin;
      },
      resume() {
        paused = false;
        return stdin;
      },
    });

    const terminalModes = {
      leave: vi.fn(() => {
        events.push("leave");
      }),
      enter: vi.fn(() => {
        events.push("enter");
      }),
      repaint: vi.fn(() => {
        events.push("repaint");
      }),
    };

    const suspendTerminal = vi.fn(async (cb?: () => void | Promise<void>) => {
      events.push("suspend:start");
      try {
        await cb?.();
      } finally {
        events.push("suspend:end");
      }
    });

    const io: ScrollbackTerminalIo = {
      stdout,
      stdin,
      alternateScreen: overrides?.alternateScreen ?? true,
      env: overrides?.env ?? { TERM: "xterm-256color" },
      isReleased: () => released,
      onTeardown: (cb) => {
        teardownCallbacks.add(cb);
        return () => teardownCallbacks.delete(cb);
      },
      signalTarget,
    };

    return {
      events,
      writes,
      stdout,
      stdin,
      rawTransitions,
      terminalModes,
      suspendTerminal,
      io,
      signalTarget,
      triggerTeardown: () => {
        released = true;
        for (const cb of teardownCallbacks) cb();
      },
    };
  }

  it("writes with backpressure, restores stdin mode and listeners before callback exits, does not forward return key, and repaints after resume", async () => {
    const h = makeScrollbackHarness({ backpressure: true, initialRaw: false, initialPaused: true });
    const leakedData = vi.fn();
    const onceData = vi.fn();
    const priorReadable = vi.fn();
    const onceReadable = vi.fn();
    h.stdin.on("data", leakedData);
    h.stdin.once("data", onceData);
    h.stdin.on("readable", priorReadable);
    h.stdin.once("readable", onceReadable);

    let listenersInsideAfterCallback: { data: number; readable: number; isRaw: boolean; isPaused: boolean } | null =
      null;
    const suspend = vi.fn(async (cb?: () => void | Promise<void>) => {
      h.events.push("suspend:start");
      try {
        await cb?.();
        listenersInsideAfterCallback = {
          data: h.stdin.listenerCount("data"),
          readable: h.stdin.listenerCount("readable"),
          isRaw: h.stdin.isRaw,
          isPaused: h.stdin.isPaused(),
        };
      } finally {
        h.events.push("suspend:end");
      }
    });

    const boundaryText = `${"a".repeat(16_382)}😀 tail`;
    const pending = showScrollback({
      text: boundaryText,
      suspendTerminal: suspend as never,
      terminalModes: h.terminalModes,
      io: h.io,
    });

    await vi.waitFor(() => {
      expect(h.writes.join("")).toContain(SCROLLBACK_RETURN_PROMPT);
      expect(h.stdin.isRaw).toBe(true);
    });
    expect(h.writes.length).toBeGreaterThanOrEqual(2);
    expect(h.writes.join("")).toContain("😀 tail");
    expect(h.writes.join("")).not.toContain("\uFFFD");
    expect(h.stdin.listenerCount("data")).toBe(1);
    h.stdin.emit("data", Buffer.from("q"));

    expect(await pending).toEqual({ kind: "ok" });
    expect(leakedData).not.toHaveBeenCalled();
    expect(onceData).not.toHaveBeenCalled();
    expect(listenersInsideAfterCallback).toEqual({
      data: 2,
      readable: 2,
      isRaw: false,
      isPaused: true,
    });
    expect(h.stdin.listeners("data")).toEqual([leakedData, onceData]);
    expect(h.stdin.listeners("readable")).toEqual([priorReadable, onceReadable]);
    h.stdin.emit("data", Buffer.from("a"));
    h.stdin.emit("data", Buffer.from("b"));
    h.stdin.emit("readable");
    h.stdin.emit("readable");
    expect(leakedData).toHaveBeenCalledTimes(2);
    expect(onceData).toHaveBeenCalledTimes(1);
    expect(priorReadable).toHaveBeenCalledTimes(2);
    expect(onceReadable).toHaveBeenCalledTimes(1);
    expect(h.rawTransitions).toEqual([true, false]);
    expect(h.events).toEqual(["suspend:start", "leave", "suspend:end", "enter", "repaint"]);
  });

  it("handles EOF, signals, teardown, write failure, nested suspension, and dumb/unsupported terminals without hanging", async () => {
    const dumb = makeScrollbackHarness({ env: { TERM: "dumb" } });
    expect(
      await showScrollback({
        text: "hi",
        suspendTerminal: dumb.suspendTerminal as never,
        terminalModes: dumb.terminalModes,
        io: dumb.io,
      }),
    ).toMatchObject({ kind: "unsupported" });
    expect(dumb.suspendTerminal).not.toHaveBeenCalled();

    const noAlt = makeScrollbackHarness({ alternateScreen: false });
    expect(
      await showScrollback({
        text: "hi",
        suspendTerminal: noAlt.suspendTerminal as never,
        terminalModes: noAlt.terminalModes,
        io: noAlt.io,
      }),
    ).toMatchObject({ kind: "unsupported" });

    const eof = makeScrollbackHarness();
    const eofPending = showScrollback({
      text: "eof-test",
      suspendTerminal: eof.suspendTerminal as never,
      terminalModes: eof.terminalModes,
      io: eof.io,
    });
    await vi.waitFor(() => expect(eof.stdin.isRaw).toBe(true));
    eof.stdin.emit("end");
    expect(await eofPending).toEqual({ kind: "ok" });
    expect(eof.terminalModes.enter).toHaveBeenCalledTimes(1);
    expect(eof.terminalModes.repaint).toHaveBeenCalledTimes(1);

    const teardown = makeScrollbackHarness();
    const teardownPending = showScrollback({
      text: "teardown-test",
      suspendTerminal: teardown.suspendTerminal as never,
      terminalModes: teardown.terminalModes,
      io: teardown.io,
    });
    await vi.waitFor(() => expect(teardown.stdin.isRaw).toBe(true));
    teardown.triggerTeardown();
    expect(await teardownPending).toEqual({ kind: "ok" });
    expect(teardown.terminalModes.enter).not.toHaveBeenCalled();
    expect(teardown.terminalModes.repaint).not.toHaveBeenCalled();

    const signaled = makeScrollbackHarness();
    const sigPending = showScrollback({
      text: "signal-test",
      suspendTerminal: signaled.suspendTerminal as never,
      terminalModes: signaled.terminalModes,
      io: signaled.io,
    });
    await vi.waitFor(() => expect(signaled.stdin.isRaw).toBe(true));
    signaled.signalTarget.emit("SIGTERM");
    expect(await sigPending).toEqual({ kind: "ok" });
    expect(signaled.terminalModes.enter).not.toHaveBeenCalled();
    expect(signaled.terminalModes.repaint).not.toHaveBeenCalled();
    expect(signaled.signalTarget.listenerCount("SIGTERM")).toBe(0);

    const failedWrite = makeScrollbackHarness({ writeError: new Error("EPIPE") });
    expect(
      await showScrollback({
        text: "write-fail",
        suspendTerminal: failedWrite.suspendTerminal as never,
        terminalModes: failedWrite.terminalModes,
        io: failedWrite.io,
      }),
    ).toEqual({ kind: "failed", message: "Failed to show scrollback: EPIPE" });
    expect(failedWrite.terminalModes.enter).toHaveBeenCalledTimes(1);
    expect(failedWrite.terminalModes.repaint).toHaveBeenCalledTimes(1);

    const asyncEioHarness = makeScrollbackHarness();
    const asyncEioStdout = Object.assign(
      new Writable({
        write(_chunk, _encoding, callback) {
          queueMicrotask(() => callback(new Error("EIO")));
        },
      }),
      { isTTY: true },
    );
    expect(
      await showScrollback({
        text: "async-eio",
        suspendTerminal: asyncEioHarness.suspendTerminal as never,
        terminalModes: asyncEioHarness.terminalModes,
        io: { ...asyncEioHarness.io, stdout: asyncEioStdout },
      }),
    ).toEqual({ kind: "failed", message: "Failed to show scrollback: EIO" });
    expect(asyncEioHarness.terminalModes.enter).toHaveBeenCalledTimes(1);
    expect(asyncEioHarness.terminalModes.repaint).toHaveBeenCalledTimes(1);

    const abortedWriteHarness = makeScrollbackHarness();
    let releaseHeldWrite: ((err?: Error | null) => void) | undefined;
    const heldStdout = Object.assign(
      new Writable({
        write(_chunk, _encoding, callback) {
          releaseHeldWrite = callback;
        },
      }),
      { isTTY: true },
    );
    const abortedWritePending = showScrollback({
      text: "aborted-eio",
      suspendTerminal: abortedWriteHarness.suspendTerminal as never,
      terminalModes: abortedWriteHarness.terminalModes,
      io: { ...abortedWriteHarness.io, stdout: heldStdout },
    });
    await vi.waitFor(() => expect(releaseHeldWrite).toBeDefined());
    abortedWriteHarness.signalTarget.emit("SIGTERM");
    expect(await abortedWritePending).toEqual({ kind: "ok" });
    releaseHeldWrite!(new Error("EIO"));
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(heldStdout.listenerCount("error")).toBe(0);
    expect(abortedWriteHarness.terminalModes.enter).not.toHaveBeenCalled();
    expect(abortedWriteHarness.terminalModes.repaint).not.toHaveBeenCalled();

    const nested = makeScrollbackHarness();
    const first = showScrollback({
      text: "first-open",
      suspendTerminal: nested.suspendTerminal as never,
      terminalModes: nested.terminalModes,
      io: nested.io,
    });
    await vi.waitFor(() => expect(nested.stdin.isRaw).toBe(true));
    expect(
      await showScrollback({
        text: "second-open",
        suspendTerminal: nested.suspendTerminal as never,
        terminalModes: nested.terminalModes,
        io: nested.io,
      }),
    ).toMatchObject({ kind: "busy" });
    nested.stdin.emit("data", Buffer.from("\r"));
    expect(await first).toEqual({ kind: "ok" });

    const externalSuspend = makeScrollbackHarness();
    const rejectingSuspend = vi.fn(async () => {
      throw new Error("The terminal is already suspended.");
    });
    expect(
      await showScrollback({
        text: "ext",
        suspendTerminal: rejectingSuspend as never,
        terminalModes: externalSuspend.terminalModes,
        io: externalSuspend.io,
      }),
    ).toMatchObject({ kind: "busy" });
    expect(externalSuspend.terminalModes.enter).not.toHaveBeenCalled();
    expect(externalSuspend.terminalModes.repaint).not.toHaveBeenCalled();
  });

  it("consumes only one return key and preserves trailing input for Ink across string and Buffer chunks", async () => {
    for (const [label, chunk, expectedRemainder, utf8] of [
      ["single ASCII key + draft (utf8)", "qnext draft", "next draft", true],
      ["single ASCII key + draft (Buffer)", Buffer.from("qnext draft"), "next draft", false],
      ["CRLF + draft (utf8)", "\r\nnext draft", "next draft", true],
      ["CRLF + draft (Buffer)", Buffer.from("\r\nnext draft"), "next draft", false],
      ["Kitty Enter CSI + draft", "\u001b[13unext draft", "next draft", true],
      ["Kitty Enter CSI + draft (Buffer)", Buffer.from("\u001b[13unext draft"), "next draft", false],
      ["standalone Esc + draft", "\u001bnext draft", "next draft", true],
      ["emoji + draft (utf8)", "😀next draft", "next draft", true],
      ["emoji + draft (Buffer)", Buffer.from("😀next draft"), "next draft", false],
    ] as const) {
      const h = makeScrollbackHarness();
      const streamStdin = Object.assign(new PassThrough(), {
        isTTY: true,
        isRaw: false,
        setRawMode(mode: boolean) {
          streamStdin.isRaw = mode;
          return streamStdin;
        },
      });
      if (utf8) streamStdin.setEncoding("utf8");
      streamStdin.pause();

      const pending = showScrollback({
        text: label,
        suspendTerminal: h.suspendTerminal as never,
        terminalModes: h.terminalModes,
        io: { ...h.io, stdin: streamStdin },
      });
      await vi.waitFor(() => expect(streamStdin.isRaw).toBe(true));
      streamStdin.write(chunk);
      expect(await pending).toEqual({ kind: "ok" });

      const chunks: string[] = [];
      streamStdin.setEncoding("utf8");
      streamStdin.on("readable", () => {
        let part: unknown;
        while ((part = streamStdin.read()) !== null) {
          chunks.push(String(part));
        }
      });
      await vi.waitFor(() => expect(chunks.join("")).toBe(expectedRemainder));
    }

    const inkStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) {
        inkStdin.isRaw = mode;
        return inkStdin;
      },
      ref() {
        return inkStdin;
      },
      unref() {
        return inkStdin;
      },
    });
    const inkStdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 80,
      rows: 24,
    });
    const received: string[] = [];
    let openScrollback: (() => Promise<unknown>) | undefined;
    function Harness() {
      const { suspendTerminal } = useApp();
      useInput((input) => {
        received.push(input);
      });
      openScrollback = () =>
        showScrollback({
          text: "scrollback body",
          suspendTerminal,
          terminalModes: { leave: () => {}, enter: () => {}, repaint: () => {} },
          io: { stdout: inkStdout, stdin: inkStdin, alternateScreen: true, env: { TERM: "xterm-256color" } },
        });
      return <Text>ready</Text>;
    }
    const inst = inkRender(<Harness />, {
      stdin: inkStdin as never,
      stdout: inkStdout as never,
      stderr: inkStdout as never,
      interactive: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      await vi.waitFor(() => expect(openScrollback).toBeDefined());
      const outcomePromise = openScrollback!();
      await vi.waitFor(() => expect(inkStdin.isRaw).toBe(true));
      inkStdin.write("qnext draft");
      expect(await outcomePromise).toEqual({ kind: "ok" });
      await vi.waitFor(() => expect(received.join("")).toBe("next draft"));
    } finally {
      inst.unmount();
    }
  });
});
