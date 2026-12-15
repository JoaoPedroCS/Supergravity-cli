import React from "react";
import { render, type Instance, type RenderOptions } from "ink";
import { createDefaultRemoteControl, type RemoteControlRunner } from "../acp/remote-control.js";
import type { BootstrappedEngine } from "../engine/bootstrap.js";
import type { SessionStore } from "../store/session-store.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { App } from "./App.js";
import type { InternalErrorChannel } from "./app/internal-errors.js";
import { INK_RENDER_OPTIONS } from "./ink-options.js";
import type { ThemeBackground } from "./semantic-colors.js";
import {
  createSmoothResizeStdout,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  type SmoothResizeController,
} from "./terminal.js";

export { INK_RENDER_OPTIONS };

export type TuiStdout = Pick<NodeJS.WriteStream, "write" | "columns" | "rows" | "isTTY" | "prependListener" | "off">;

export interface TuiController {
  /** Restores mouse reporting, auto-wrap, smooth resize wrapper, and unmounts Ink. */
  restoreTerminal(): void;
  /** Disposes UI-owned background probes (remote control). */
  dispose(): void;
}

export interface RunTuiOptions {
  engine: BootstrappedEngine;
  stdout: TuiStdout;
  alternateScreen: boolean;
  mouseEnabled: boolean;
  detectedBackground: ThemeBackground;
  internalErrors: InternalErrorChannel;
  /** Runs immediately before Ink mounts to hand off buffered OSC 11 input. */
  handoffInput?: () => void;
  /** Runs immediately before Ink mounts (e.g. erases the boot status line). */
  beforeMount?: () => void;
  /** Test seam for Ink's `render`. */
  render?: (node: React.ReactElement, options: RenderOptions) => Instance;
  /** Exposes terminal restoration and probe disposal handles to signal/fatal handlers. */
  onControllerReady?: (controller: TuiController) => void;
}

export interface RunTuiResult {
  exitCode?: number;
  resumeHint: string | null;
}

const RESUME_HINT_TITLE_MAX_CHARS = 60;
const dim = (text: string): string => `\u001b[2m${text}\u001b[22m`;

/** Dim line printed on the primary screen after exit when the session has a transcript. */
export function formatResumeHint(store: SessionStore): string | null {
  const session = store.getActiveSession();
  if (!session || session.entries.length === 0) {
    return null;
  }
  const { text } = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: session.firstPrompt,
    overrideTitle: store.getSessionLocalMeta(session.sessionId)?.title,
  });
  // agy titles are model-generated and unbounded, and this line reaches the shell's own screen.
  const chars = Array.from(stripTerminalControls(text));
  const title =
    chars.length > RESUME_HINT_TITLE_MAX_CHARS
      ? `${chars.slice(0, RESUME_HINT_TITLE_MAX_CHARS - 1).join("")}…`
      : chars.join("");
  return `${dim(`Session "${title}" saved · resume with: sgy, then /resume`)}\n`;
}

/**
 * Mount the interactive `<App />` over a bootstrapped engine, manage terminal modes
 * (alternate screen, mouse reporting, auto-wrap, smooth resize, Ctrl+Z suspend/resume),
 * and return the exit code and optional resume hint once Ink exits.
 */
export async function runTui(options: RunTuiOptions): Promise<RunTuiResult> {
  const { engine, stdout, alternateScreen, mouseEnabled, detectedBackground, internalErrors } = options;
  const renderApp = options.render ?? render;

  let inkInstance: Instance | null = null;
  let resizeController: SmoothResizeController | null = null;
  let remoteControl: RemoteControlRunner | null = null;
  let remoteControlDisposed = false;
  let mouseReportingActive = false;
  let autowrapDisabled = false;
  let terminalReleased = false;

  // Unmounting Ink leaves the alternate screen and shows the cursor again; it is
  // safe to call more than once. Also restore mouse reporting and auto-wrap.
  const restoreModes = (): void => {
    if (mouseReportingActive) {
      mouseReportingActive = false;
      try {
        stdout.write(DISABLE_SGR_MOUSE);
      } catch {
        // Ignore teardown write errors; best-effort restore.
      }
    }
    if (autowrapDisabled) {
      autowrapDisabled = false;
      try {
        stdout.write(ENABLE_AUTOWRAP);
      } catch {
        // Ignore teardown write errors; best-effort restore.
      }
    }
  };

  const restoreTerminal = (): void => {
    terminalReleased = true;
    if (resizeController) {
      resizeController.dispose();
      resizeController = null;
    }
    restoreModes();
    try {
      inkInstance?.unmount();
    } catch {
      // Ignore teardown errors; the terminal state is restored best-effort.
    }
  };

  const dispose = (): void => {
    if (remoteControlDisposed) return;
    remoteControlDisposed = true;
    remoteControl?.dispose();
  };

  // Ctrl+Z leaves and re-enters sgy's own modes around a suspend; never after exit began.
  let suspendedModes: { mouse: boolean; autowrap: boolean } | null = null;
  const terminalModes = {
    leave: (): void => {
      suspendedModes = { mouse: mouseReportingActive, autowrap: autowrapDisabled };
      restoreModes();
    },
    enter: (): void => {
      const modes = suspendedModes;
      suspendedModes = null;
      if (!modes || !inkInstance || terminalReleased) return;
      stdout.write((modes.autowrap ? DISABLE_AUTOWRAP : "") + (modes.mouse ? ENABLE_SGR_MOUSE : ""));
      autowrapDisabled = modes.autowrap;
      mouseReportingActive = modes.mouse;
    },
  };

  options.onControllerReady?.({ restoreTerminal, dispose });

  const rc = createDefaultRemoteControl();
  remoteControl = rc;

  const element = React.createElement(App, {
    store: engine.store,
    client: engine.client,
    workspaceRoot: engine.workspaceRoot,
    launchFolder: engine.launchFolder,
    mouseEnabled,
    quotaManager: engine.quotaManager,
    remoteControl: rc,
    localConfigStore: engine.localConfigStore,
    firstLaunch: engine.firstLaunch,
    openSessionsStore: engine.openSessionsStore,
    localHistoryStore: engine.localHistoryStore,
    launchAutoCompact: engine.launchAutoCompact,
    statsStore: engine.statsStore,
    appVersion: engine.appVersion,
    internalErrors,
    terminalModes,
    detectedBackground,
    ...(engine.startupWarning ? { startupWarning: engine.startupWarning } : {}),
    ...(engine.agyVersion ? { agyVersion: engine.agyVersion } : {}),
  });

  options.beforeMount?.();
  resizeController = createSmoothResizeStdout(stdout);
  options.handoffInput?.();
  inkInstance = renderApp(element, {
    ...INK_RENDER_OPTIONS,
    alternateScreen,
    stdout: resizeController.stdout,
  });
  resizeController.attach(inkInstance);
  stdout.write(DISABLE_AUTOWRAP);
  autowrapDisabled = true;
  if (mouseEnabled) {
    stdout.write(ENABLE_SGR_MOUSE);
    mouseReportingActive = true;
  }

  try {
    const exitResult = await inkInstance.waitUntilExit();
    return {
      ...(typeof exitResult === "number" ? { exitCode: exitResult } : {}),
      resumeHint: formatResumeHint(engine.store),
    };
  } finally {
    resizeController?.dispose();
    resizeController = null;
  }
}
