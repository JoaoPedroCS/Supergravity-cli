import { isResumeCandidate } from "../store/resume-candidates.js";
import React from "react";
import { render, type Instance, type RenderOptions } from "ink";
import { createDefaultRemoteControl, type RemoteControlRunner } from "../acp/remote-control.js";
import type { InteractiveEngine } from "../engine/bootstrap.js";
import type { SessionStore } from "../store/session-store.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import { isDumbTerminal } from "../util/terminal-caps.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { App } from "./App.js";
import type { InternalErrorChannel } from "./app/internal-errors.js";
import { OSC_PROGRESS_CLEAR, RESTORE_WINDOW_TITLE, SAVE_WINDOW_TITLE } from "./app/use-terminal-status.js";
import { INK_RENDER_OPTIONS } from "./ink-options.js";
import type { ScrollbackStdin, ScrollbackTerminalIo } from "./scrollback.js";
import type { ThemeBackground } from "./semantic-colors.js";
import type { TerminalModes } from "./terminal-suspend.js";
import {
  createSmoothResizeStdout,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  type SmoothResizeController,
} from "./terminal.js";

export { INK_RENDER_OPTIONS };

export type TuiStdout = Pick<
  NodeJS.WriteStream,
  "write" | "columns" | "rows" | "isTTY" | "prependListener" | "once" | "off"
>;

export interface TuiController {
  restoreTerminal(): void;
  dispose(): void;
}

export interface RunTuiOptions {
  engine: InteractiveEngine;
  stdout: TuiStdout;
  stdin?: ScrollbackStdin;
  env?: NodeJS.ProcessEnv;
  alternateScreen: boolean;
  mouseEnabled: boolean;
  detectedBackground: ThemeBackground;
  internalErrors: InternalErrorChannel;
  handoffInput?: () => void;
  beforeMount?: () => void;
  render?: (node: React.ReactElement, options: RenderOptions) => Instance;
  onControllerReady?: (controller: TuiController) => void;
}

export interface RunTuiResult {
  exitCode?: number;
  resumeHint: string | null;
}

const RESUME_HINT_TITLE_MAX_CHARS = 60;
const dim = (text: string): string => `\u001b[2m${text}\u001b[22m`;

export function formatResumeHint(store: SessionStore): string | null {
  const session = store.getActiveSession();
  if (!session || session.entries.length === 0) {
    return null;
  }
  const meta = store.getSessionLocalMeta(session.sessionId);
  if (!isResumeCandidate(meta)) return null;
  const { text } = resolveSessionDisplayTitle({
    sessionId: session.sessionId,
    title: session.title,
    firstPrompt: session.firstPrompt,
    overrideTitle: meta?.title,
  });
  const chars = Array.from(stripTerminalControls(text));
  const title =
    chars.length > RESUME_HINT_TITLE_MAX_CHARS
      ? `${chars.slice(0, RESUME_HINT_TITLE_MAX_CHARS - 1).join("")}…`
      : chars.join("");
  return `${dim(`Session "${title}" saved · resume with: sgy ${/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(session.sessionId) ? "-r " + session.sessionId : "-c"}`)}\n`;
}

export async function runTui(options: RunTuiOptions): Promise<RunTuiResult> {
  const { engine, stdout, alternateScreen, mouseEnabled, detectedBackground, internalErrors } = options;
  const renderApp = options.render ?? render;

  let inkInstance: Instance | null = null;
  let resizeController: SmoothResizeController | null = null;
  let remoteControl: RemoteControlRunner | null = null;
  let remoteControlDisposed = false;
  let mouseReportingActive = false;
  let autowrapDisabled = false;
  let titleSaved = false;
  let progressActive = false;
  let terminalReleased = false;
  const teardownListeners = new Set<() => void>();
  const enterListeners = new Set<() => void>();
  const canEmitStatus = Boolean(stdout.isTTY) && !isDumbTerminal(options.env ?? process.env);

  const safeWrite = (data: string): boolean => {
    try {
      stdout.write(data);
      return true;
    } catch {
      return false;
    }
  };

  const clearStatusModes = (): void => {
    if (progressActive) {
      progressActive = false;
      safeWrite(OSC_PROGRESS_CLEAR);
    }
    if (titleSaved) {
      titleSaved = false;
      safeWrite(RESTORE_WINDOW_TITLE);
    }
  };

  const restoreModes = (): void => {
    clearStatusModes();
    if (mouseReportingActive) {
      mouseReportingActive = false;
      safeWrite(DISABLE_SGR_MOUSE);
    }
    if (autowrapDisabled) {
      autowrapDisabled = false;
      safeWrite(ENABLE_AUTOWRAP);
    }
  };

  const restoreTerminal = (): void => {
    terminalReleased = true;
    for (const listener of teardownListeners) {
      try {
        listener();
      } catch {}
    }
    teardownListeners.clear();
    if (resizeController) {
      resizeController.dispose();
      resizeController = null;
    }
    restoreModes();
    try {
      inkInstance?.unmount();
    } catch {}
  };

  const dispose = (): void => {
    if (remoteControlDisposed) return;
    remoteControlDisposed = true;
    remoteControl?.dispose();
  };

  let suspendedModes: { mouse: boolean; autowrap: boolean } | null = null;
  const terminalModes: TerminalModes = {
    leave: (): void => {
      suspendedModes = { mouse: mouseReportingActive, autowrap: autowrapDisabled };
      restoreModes();
    },
    enter: (): void => {
      const modes = suspendedModes;
      suspendedModes = null;
      if (!modes || !inkInstance || terminalReleased) return;
      safeWrite((modes.autowrap ? DISABLE_AUTOWRAP : "") + (modes.mouse ? ENABLE_SGR_MOUSE : ""));
      autowrapDisabled = modes.autowrap;
      mouseReportingActive = modes.mouse;
      for (const listener of enterListeners) {
        try {
          listener();
        } catch {}
      }
    },
    repaint: (): void => {
      if (terminalReleased) return;
      resizeController?.forceRepaint();
    },
    writeStatus: (sequence: string): boolean => {
      if (!canEmitStatus || terminalReleased || suspendedModes !== null) {
        return false;
      }
      if (!titleSaved) {
        titleSaved = true;
        if (!safeWrite(SAVE_WINDOW_TITLE)) {
          titleSaved = false;
          return false;
        }
      }
      progressActive = true;
      return safeWrite(sequence);
    },
    clearStatus: (): void => {
      clearStatusModes();
    },
    onEnter: (listener: () => void): (() => void) => {
      enterListeners.add(listener);
      return () => {
        enterListeners.delete(listener);
      };
    },
  };

  options.onControllerReady?.({ restoreTerminal, dispose });

  const rc = createDefaultRemoteControl();
  remoteControl = rc;

  const scrollbackIo: ScrollbackTerminalIo = {
    stdout,
    stdin: options.stdin ?? process.stdin,
    alternateScreen,
    ...(options.env ? { env: options.env } : {}),
    isReleased: () => terminalReleased,
    onTeardown: (abort) => {
      teardownListeners.add(abort);
      return () => {
        teardownListeners.delete(abort);
      };
    },
  };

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
    ...(engine.startup ? { startup: engine.startup } : {}),
    openSessionsStore: engine.openSessionsStore,
    localHistoryStore: engine.localHistoryStore,
    checkpointService: engine.checkpointService,
    launchAutoCompact: engine.launchAutoCompact,
    statsStore: engine.statsStore,
    appVersion: engine.appVersion,
    internalErrors,
    terminalModes,
    scrollbackIo,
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
    restoreModes();
    resizeController?.dispose();
    resizeController = null;
  }
}
