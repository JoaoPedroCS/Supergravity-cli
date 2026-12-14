#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as React from "react";
import type { Instance, RenderOptions } from "ink";
import type { AcpClient } from "./acp/client.js";
import { MINIMUM_AGY_VERSION, type checkAgyAvailability } from "./acp/agy-command.js";
import { formatStartupError } from "./acp/startup-errors.js";
import { createDebugLogger, isDebugEnabled, type DebugLogger } from "./acp/debug-log.js";
import { createInternalErrorChannel, describeRejection } from "./ui/app/internal-errors.js";
import { resolveLaunchFolders, resolveWorkspaceRoot, type LaunchFolders } from "./acp/workspace.js";
import { createLocalSessionMetaStore, type LocalSessionMetaStore } from "./store/local-session-meta.js";
import { createLocalOpenSessionsStore, type LocalOpenSessionsStore } from "./store/local-open-sessions.js";
import { DEFAULT_STATE_FLUSH_TIMEOUT_MS } from "./store/state-file.js";
import { migrateLegacyStateDir, resolveStateDir } from "./store/state-dir.js";
import { readCheckout } from "./acp/git-checkout.js";
import { SessionStore } from "./store/session-store.js";
import { resolveSessionDisplayTitle } from "./store/session-title.js";
import type { QuotaManager } from "./acp/quota.js";
import type { RemoteControlRunner } from "./acp/remote-control.js";
import { createLocalConfigStore, resolveOrchestratorConfig, type LocalConfigStore } from "./store/local-config.js";
import { createLocalHistoryStore, type LocalHistoryStore } from "./store/local-history.js";
import { createLocalStatsStore, type LocalStatsStore } from "./store/local-stats.js";
import { formatArgumentErrors, parseCliFlags, resolveCwdArg, type CliFlags } from "./cli-args.js";
import { preloadProductionReact } from "./react-runtime.js";

export { parseCliFlags, type CliFlags };
import { parseAutoCompactOverride } from "./store/auto-compact.js";
import type { AcpClientLike } from "./ui/App.js";
import type { detectTerminalBackground, TerminalBackgroundStdin } from "./ui/terminal-background.js";
import {
  createSmoothResizeStdout,
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  type SmoothResizeController,
} from "./ui/terminal.js";
import { errorMessage } from "./util/guards.js";
import { releaseActiveEditor } from "./input/external-editor.js";
import { stopAllLocalCommands } from "./input/local-shell.js";
import { stripTerminalControls } from "./util/terminal-text.js";

export interface MainDeps {
  checkAgyAvailability?: typeof checkAgyAvailability;
  /** Test seam: both folders are this root (the launch folder is not told apart from it). */
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
  /** Test seam: the session folder and the project root of a launch in `dir`. */
  resolveLaunchFolders?: (dir: string) => Promise<LaunchFolders>;
  createClient?: (
    options: ConstructorParameters<typeof AcpClient>[0],
  ) => AcpClientLike & Pick<AcpClient, "start" | "stop"> & Partial<Pick<AcpClient, "stopSync">>;
  stderr?: (message: string) => void;
  stdin?: TerminalBackgroundStdin;
  stdout?: Pick<NodeJS.WriteStream, "write" | "columns" | "rows" | "isTTY" | "prependListener" | "off">;
  detectTerminalBackground?: typeof detectTerminalBackground;
  render?: (node: React.ReactElement, options: RenderOptions) => Instance;
  localMetaStore?: LocalSessionMetaStore;
  openSessionsStore?: LocalOpenSessionsStore;
  localHistoryStore?: LocalHistoryStore;
  quotaManager?: QuotaManager;
  localConfigStore?: LocalConfigStore;
  statsStore?: LocalStatsStore;
}

/**
 * Ink render options: full-screen in the terminal's alternate screen buffer with the
 * cursor hidden. Ink restores the primary screen and the cursor whenever it unmounts.
 */
export const INK_RENDER_OPTIONS: RenderOptions = {
  alternateScreen: true,
  incrementalRendering: true,
  // Ctrl+C is handled by <App /> (double press) so it can clear input and exit with code 130.
  exitOnCtrlC: false,
  // Lets terminals that support it send Ctrl+Shift+C as `\x1b[99;6u` (distinct from Ctrl+C).
  kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
};

/** Conventional exit codes (128 + signal number) for SIGHUP, SIGINT (Ctrl+C) and SIGTERM. */
export const EXIT_CODE_SIGHUP = 129;
export const EXIT_CODE_SIGINT = 130;
export const EXIT_CODE_SIGTERM = 143;
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type ShutdownSignal = (typeof SHUTDOWN_SIGNALS)[number];
const EXIT_CODE_FOR_SIGNAL: Record<ShutdownSignal, number> = {
  SIGHUP: EXIT_CODE_SIGHUP,
  SIGINT: EXIT_CODE_SIGINT,
  SIGTERM: EXIT_CODE_SIGTERM,
};
/**
 * Hard cap on graceful teardown after a signal before forcing exit. Keep it under 10 s:
 * Windows ends the process about 10 s after its console window closes (SIGHUP).
 */
const SIGNAL_TEARDOWN_DEADLINE_MS = 5000;

/**
 * Format startup errors for stderr, ensuring auth failures (including `-32000`
 * from `session/new`) always include actionable `agy acp --login` instructions.
 */
export function formatCliStartupError(error: unknown): string {
  const detail = errorMessage(error);
  if (/agy\s+acp\s+--login/i.test(detail)) {
    return detail;
  }
  return formatStartupError(error).message;
}

const ERASE_LINE = "\r\u001b[2K";
const dim = (text: string): string => `\u001b[2m${text}\u001b[22m`;

function isFreshState(dir: string): boolean {
  try {
    return ["config.json", "history.json", "sessions.json", "open-sessions.json", "stats.jsonl"].every(
      (name) => !fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }),
    );
  } catch {
    return false;
  }
}

const NOT_A_TTY_ERROR = [
  "needs an interactive terminal (stdin and stdout must be a TTY).",
  "Run sgy directly in a terminal; piping into or out of it is not supported.",
  ...(process.platform === "win32" ? ["In Git Bash or mintty, run it as `winpty sgy`."] : []),
].join("\n");

/** Usage text printed for `-h` / `--help`. */
export function formatCliHelp(stateDir: string): string {
  return [
    "Supergravity - a terminal UI for Antigravity CLI (agy acp)",
    "",
    "Usage: sgy [options]",
    "",
    "Requires:",
    `  Antigravity CLI (agy) v${MINIMUM_AGY_VERSION} or newer on PATH, signed in with \`agy acp --login\``,
    "",
    "Options:",
    "  --isolated, --process-per-session  Run each session in its own agy process",
    "  --debug                            Write a JSON-RPC debug log",
    "  --no-mouse                         Disable mouse reporting (native selection, PgUp/PgDn scroll)",
    "  --cwd <dir>                        Open sessions in <dir> (default: the current folder)",
    "  -h, --help                         Show this help",
    "  -v, --version                      Show the version",
    "",
    "Environment:",
    "  NO_COLOR=1                         Disable colors",
    "  NODE_ENV=development               Run React's development build (slower)",
    "  SUPERGRAVITY_DEBUG=1               Same as --debug",
    "  SUPERGRAVITY_REDUCED_MOTION=1      Stop animations (also Settings > Config)",
    "  VISUAL, EDITOR                     Editor for Ctrl+G (default vi)",
    "  XDG_STATE_HOME                     Base directory for the state directory below",
    "                                     (%LOCALAPPDATA% on Windows)",
    "",
    "Files:",
    `  ${stateDir}`,
    "    config.json, sessions.json, open-sessions.json, history.json, stats.jsonl,",
    "    quota-cache.json and debug logs",
    "",
    "In the app:",
    "  ? shortcuts · / commands · Shift+drag selects text · Ctrl+C twice quits",
    "",
  ].join("\n");
}

const RESUME_HINT_TITLE_MAX_CHARS = 60;

/** Dim line printed on the primary screen after exit when the session has a transcript. */
function formatResumeHint(store: SessionStore): string | null {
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

/** Version from `package.json`, resolved relative to this module (src/ or dist/). */
export function getCliVersion(): string {
  if (!cliVersion) {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    cliVersion = (JSON.parse(raw) as { version: string }).version;
  }
  return cliVersion;
}

let cliVersion: string | undefined;

/**
 * Launch the Supergravity TUI, verifying `agy acp` availability, starting the
 * ACP client, registering signal cleanup, and rendering `<App />`.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  deps: MainDeps = {},
): Promise<void> {
  const startup: StartupGuard = {};
  try {
    await runMain(argv, env, deps, startup);
  } catch (error) {
    if (!startup.abort) throw error;
    startup.abort(error);
  }
}

/** Reports a setup error thrown while the "Starting agy acp…" line and early handlers are up. */
interface StartupGuard {
  abort?: (error: unknown) => void;
}

async function runMain(argv: string[], env: NodeJS.ProcessEnv, deps: MainDeps, startup: StartupGuard): Promise<void> {
  const flags = parseCliFlags(argv);
  const outStream = deps.stdout ?? process.stdout;
  let startingLineShown = false;
  const clearStartingLine = (): void => {
    if (startingLineShown) {
      startingLineShown = false;
      outStream.write(ERASE_LINE);
    }
  };
  const writeError = deps.stderr ?? ((msg: string) => console.error(msg));
  const logError = (message: string): void => {
    clearStartingLine();
    writeError(message);
  };
  /** Print `sgy: <message>` and set the exit code; the caller returns. */
  const fail = (message: string, code: 1 | 2): void => {
    logError(`sgy: ${message}`);
    process.exitCode = code;
  };
  const alternateScreen = env.TERM !== "dumb";
  const mouseEnabled = alternateScreen && !flags.noMouse;
  /**
   * After a hangup the terminal is gone, and a write to it can fail with EIO. Without an
   * `error` listener that failure would be an uncaught exception and exit 1.
   */
  const ignoreOutputErrors = (): void => {
    outStream.prependListener("error", () => {});
  };

  // Argument errors win over --help and --version, and happen before anything is written.
  // The current folder is read only when needed: --help and --version work in a removed one.
  let cwdFolder: string | undefined;
  const problems = [...flags.problems];
  if (flags.cwd !== undefined) {
    const cwd = resolveCwdArg(flags.cwd);
    if ("error" in cwd) problems.push(cwd.error);
    else cwdFolder = cwd.folder;
  }
  const argumentErrors = formatArgumentErrors({ unknown: flags.unknown, problems });
  if (argumentErrors !== null) {
    fail(argumentErrors, 2);
    return;
  }
  if (flags.help) {
    outStream.write(formatCliHelp(resolveStateDir(env)));
    return;
  }
  if (flags.version) {
    outStream.write(`sgy ${getCliVersion()}\n`);
    return;
  }
  const inStream = deps.stdin ?? process.stdin;
  if (!inStream.isTTY || !outStream.isTTY) {
    fail(NOT_A_TTY_ERROR, 2);
    return;
  }
  let launchDir: string;
  try {
    launchDir = cwdFolder ?? process.cwd();
  } catch {
    fail("the current folder no longer exists. cd into a folder, or pass --cwd <dir>", 1);
    return;
  }
  // NO_COLOR is honoured by the theme (colour mode "none"); chalk keeps its level so
  // bold, dim and inverse (the prompt caret, selection) still render.
  outStream.write(dim("Starting agy acp…"));
  startingLineShown = true;
  const backgroundAbort = new AbortController();
  // Until the full signal handlers are installed, a signal only has to erase the Starting line.
  const removeEarlySignalHandlers = (): void => {
    for (const signal of SHUTDOWN_SIGNALS) process.off(signal, handleEarlySignal);
  };
  function handleEarlySignal(signal: ShutdownSignal): void {
    backgroundAbort.abort();
    removeEarlySignalHandlers();
    if (signal === "SIGHUP") ignoreOutputErrors();
    clearStartingLine();
    process.exit(EXIT_CODE_FOR_SIGNAL[signal]);
  }
  for (const signal of SHUTDOWN_SIGNALS) process.on(signal, handleEarlySignal);

  // An unhandled rejection is reported (banner, debug log) and the app keeps running.
  // Registered before any asynchronous startup, so an early one is not lost either.
  const internalErrors = createInternalErrorChannel();
  let rejectionLogger: DebugLogger | null = null;
  const earlyRejections: Array<{ message: string; stack?: string }> = [];
  const handleRejection = (reason: unknown): void => {
    try {
      const described = describeRejection(reason);
      if (rejectionLogger) {
        rejectionLogger.log("app", { event: "unhandled_rejection", ...described });
      } else {
        earlyRejections.push(described);
        if (earlyRejections.length > 5) earlyRejections.shift();
      }
      internalErrors.report(described.message);
    } catch {
      // Reporting is best-effort: it must never throw from the process handler.
    }
  };
  process.on("unhandledRejection", handleRejection);
  const removeRejectionHandler = (): void => {
    process.off("unhandledRejection", handleRejection);
  };

  startup.abort = (error) => {
    backgroundAbort.abort();
    startup.abort = undefined;
    removeEarlySignalHandlers();
    removeRejectionHandler();
    fail(formatCliStartupError(error), 1);
  };

  // Before the first import of React or Ink: it picks their production builds, and unsets
  // NODE_ENV again before anything spawns (see react-runtime.ts).
  preloadProductionReact();

  let handoffInput: (() => void) | undefined;
  const backgroundOptions = {
    stdin: inStream,
    stdout: outStream,
    env,
    signal: backgroundAbort.signal,
    onCtrlC: () => handleEarlySignal("SIGINT"),
    beforeInk: (handoff: () => void) => {
      handoffInput = handoff;
    },
  };
  const [
    detectedBackground,
    availability,
    folders,
    reactModule,
    inkModule,
    clientModule,
    appModule,
    newSessionModule,
    quotaModule,
    remoteControlModule,
  ] = await Promise.all([
    deps.detectTerminalBackground
      ? deps.detectTerminalBackground(backgroundOptions)
      : import("./ui/terminal-background.js").then(({ detectTerminalBackground: detect }) => detect(backgroundOptions)),
    deps.checkAgyAvailability
      ? deps.checkAgyAvailability()
      : import("./acp/agy-command.js").then(({ checkAgyAvailability }) => checkAgyAvailability()),
    deps.resolveLaunchFolders
      ? deps.resolveLaunchFolders(launchDir)
      : deps.resolveWorkspaceRoot
        ? deps.resolveWorkspaceRoot(launchDir).then((root) => ({ sessionFolder: root, projectRoot: root }))
        : resolveLaunchFolders(launchDir),
    import("react"),
    import("ink"),
    import("./acp/client.js"),
    import("./ui/App.js"),
    import("./ui/new-session.js"),
    import("./acp/quota.js"),
    import("./acp/remote-control.js"),
  ]);
  const { sessionFolder, projectRoot: workspaceRoot } = folders;
  const ReactRuntime = reactModule.default;
  const { render } = inkModule;
  const { AcpClient } = clientModule;
  const { App } = appModule;
  const { createSessionWithDefaults, newSessionDefaultsFromConfig } = newSessionModule;
  const { QuotaManager } = quotaModule;
  const { createDefaultRemoteControl } = remoteControlModule;
  const createClient =
    deps.createClient ?? ((options: ConstructorParameters<typeof AcpClient>[0]) => new AcpClient(options));
  const renderApp = deps.render ?? render;

  if (!availability.ok) {
    startup.abort = undefined;
    removeEarlySignalHandlers();
    removeRejectionHandler();
    fail(availability.error, 1);
    return;
  }

  // Migrate before the debug logger / meta store create `supergravity/`.
  let migrationWarning: string | undefined;
  try {
    migrationWarning = migrateLegacyStateDir(env).warning;
  } catch (error) {
    migrationWarning = `State directory migration failed: ${errorMessage(error)}`;
  }
  const debugLogger = createDebugLogger({
    enabled: flags.debug || isDebugEnabled(argv, env),
    env,
  });
  if (debugLogger.filePath) {
    logError(`Supergravity debug log: ${debugLogger.filePath}`);
  }
  rejectionLogger = debugLogger;
  for (const described of earlyRejections.splice(0)) {
    debugLogger.log("app", { event: "unhandled_rejection", ...described });
  }
  if (migrationWarning) {
    debugLogger.log("out", {
      event: "state_migration_warning",
      message: migrationWarning,
    });
  }
  const stateDir = resolveStateDir(env);
  // Snapshot before session creation writes metadata. Legacy installs may
  // have used the defaults for years without ever writing config.json.
  const firstLaunch = !deps.localConfigStore && isFreshState(stateDir);
  const localMetaStore = deps.localMetaStore ?? createLocalSessionMetaStore(path.join(stateDir, "sessions.json"));
  const openSessionsStore =
    deps.openSessionsStore ?? createLocalOpenSessionsStore(path.join(stateDir, "open-sessions.json"));
  const localHistoryStore = deps.localHistoryStore ?? createLocalHistoryStore(path.join(stateDir, "history.json"));
  const statsStore = deps.statsStore ?? createLocalStatsStore(path.join(stateDir, "stats.jsonl"));
  const store = new SessionStore({
    localMetaStore,
    onTurnCompleted: (event) => statsStore.recordTurn(event),
    readCheckout: (cwd) => readCheckout(cwd),
  });
  const localConfigStore = deps.localConfigStore ?? createLocalConfigStore(path.join(stateDir, "config.json"));
  const quotaManager =
    deps.quotaManager ??
    new QuotaManager({
      configStore: localConfigStore,
      cacheFilePath: path.join(stateDir, "quota-cache.json"),
      ...(availability.version ? { agyVersion: availability.version } : {}),
    });
  const launchAutoCompact = parseAutoCompactOverride(localConfigStore.get().autoCompactOverride);
  const appVersion = getCliVersion();
  // Secrets the client registers (the bridge token) stay out of the banner too.
  const clientDebugLogger: DebugLogger = {
    get filePath() {
      return debugLogger.filePath;
    },
    log: (direction, payload) => debugLogger.log(direction, payload),
    redact: (secret) => {
      debugLogger.redact(secret);
      internalErrors.redact(secret);
    },
    close: () => debugLogger.close(),
  };
  const client = createClient({
    store,
    debugLogger: clientDebugLogger,
    isolated: flags.isolated,
    appVersion,
    orchestratorConfig: resolveOrchestratorConfig(localConfigStore.get()),
    ...(launchAutoCompact ? { autoCompactOverride: launchAutoCompact } : {}),
  });

  // A setup error from here on must also stop the client and the quota probes.
  const abortBeforeCleanup = startup.abort;
  if (abortBeforeCleanup) {
    startup.abort = (error) => {
      client.stopSync?.();
      quotaManager.dispose();
      abortBeforeCleanup(error);
    };
  }

  // Probe quota in parallel with `agy acp` boot and session creation.
  quotaManager.start();

  let inkInstance: Instance | null = null;
  let resizeController: SmoothResizeController | null = null;
  let remoteControl: RemoteControlRunner | null = null;
  let mouseReportingActive = false;
  let autowrapDisabled = false;
  let syncCleanedUp = false;
  let asyncCleanupDone = false;
  let cleanupPromise: Promise<void> | null = null;
  let signalCode: number | null = null;
  let resumeHint: string | null = null;

  const flushStatsSync = (): void => {
    try {
      statsStore.flushSync?.();
    } catch {
      // Ignore stats flush errors during teardown.
    }
  };

  const flushStateStoresSync = (): void => {
    for (const stateStore of [localMetaStore, openSessionsStore, localHistoryStore]) {
      try {
        stateStore.flushSync?.();
      } catch {
        // Ignore state flush errors during teardown.
      }
    }
  };

  const flushStateStoresAsync = async (): Promise<void> => {
    await Promise.allSettled([
      localMetaStore.flush?.(DEFAULT_STATE_FLUSH_TIMEOUT_MS),
      openSessionsStore.flush?.(DEFAULT_STATE_FLUSH_TIMEOUT_MS),
      localHistoryStore.flush?.(DEFAULT_STATE_FLUSH_TIMEOUT_MS),
    ]);
  };

  const disposeStateStores = (): void => {
    localMetaStore.dispose?.();
    openSessionsStore.dispose?.();
    localHistoryStore.dispose?.();
  };

  const cleanupSync = (): void => {
    // Still runs when async teardown started but has not finished (e.g. it hung).
    if (syncCleanedUp || asyncCleanupDone) {
      return;
    }
    syncCleanedUp = true;
    releaseActiveEditor();
    stopAllLocalCommands();
    client.stopSync?.();
    quotaManager.dispose();
    remoteControl?.dispose();
    flushStateStoresSync();
    disposeStateStores();
    flushStatsSync();
    debugLogger.close();
    store.dispose();
  };

  const cleanupAsync = (): Promise<void> => {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    if (syncCleanedUp) {
      return Promise.resolve();
    }
    cleanupPromise = (async () => {
      // Dispose first so a hanging client.stop() cannot keep background probes alive.
      releaseActiveEditor();
      stopAllLocalCommands();
      quotaManager.dispose();
      remoteControl?.dispose();
      try {
        await client.stop();
      } catch {
        // Ignore shutdown errors during teardown.
      }
      await flushStateStoresAsync();
      disposeStateStores();
      flushStatsSync();
      asyncCleanupDone = true;
      debugLogger.close();
      store.dispose();
    })();
    return cleanupPromise;
  };

  // Unmounting Ink leaves the alternate screen and shows the cursor again; it is
  // safe to call more than once. Also restore mouse reporting and auto-wrap.
  const restoreModes = (): void => {
    if (mouseReportingActive) {
      mouseReportingActive = false;
      try {
        outStream.write(DISABLE_SGR_MOUSE);
      } catch {
        // Ignore teardown write errors; best-effort restore.
      }
    }
    if (autowrapDisabled) {
      autowrapDisabled = false;
      try {
        outStream.write(ENABLE_AUTOWRAP);
      } catch {
        // Ignore teardown write errors; best-effort restore.
      }
    }
  };
  let terminalReleased = false;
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
      outStream.write((modes.autowrap ? DISABLE_AUTOWRAP : "") + (modes.mouse ? ENABLE_SGR_MOUSE : ""));
      autowrapDisabled = modes.autowrap;
      mouseReportingActive = modes.mouse;
    },
  };

  const handleSignal = (signal: ShutdownSignal): void => {
    const code = EXIT_CODE_FOR_SIGNAL[signal];
    if (signal === "SIGHUP") ignoreOutputErrors();
    // A signal before Ink mounts still has the Starting line on screen.
    clearStartingLine();
    restoreTerminal();
    if (signalCode !== null) {
      // Second signal: force exit; the `exit` handler still runs the synchronous cleanup.
      process.exit(signalCode);
    }
    signalCode = code;
    process.exitCode = code;
    const deadline = setTimeout(() => process.exit(code), SIGNAL_TEARDOWN_DEADLINE_MS);
    deadline.unref?.();
    void cleanupAsync().finally(() => {
      clearTimeout(deadline);
      process.exit(code);
    });
  };

  // The debug log's path again, on the primary screen after the final flush. Not after a
  // hangup: no one can read it. Synchronous, so it also works inside the `exit` handler.
  let debugPathPrinted = false;
  const printDebugPath = (): void => {
    if (debugPathPrinted || signalCode === EXIT_CODE_SIGHUP) return;
    debugPathPrinted = true;
    const [newest, older] = debugLogger.survivingPaths();
    if (!newest) return;
    try {
      fs.writeSync(2, `Supergravity debug log: ${newest}${older ? ` (older part: ${older})` : ""}\n`);
    } catch {
      // A closed stderr must not change the exit code.
    }
  };

  const handleFatal = (error: unknown): void => {
    restoreTerminal();
    logError(`sgy: crashed: ${formatCliStartupError(error)}`);
    cleanupSync();
    printDebugPath();
    process.exit(1);
  };

  const handleExit = (): void => {
    restoreTerminal();
    cleanupSync();
    printDebugPath();
  };

  startup.abort = undefined;
  removeEarlySignalHandlers();
  for (const signal of SHUTDOWN_SIGNALS) process.on(signal, handleSignal);
  process.on("uncaughtException", handleFatal);
  process.on("exit", handleExit);

  try {
    await client.start();
    const { sessionId, warnings } = await createSessionWithDefaults(
      client,
      store,
      sessionFolder,
      newSessionDefaultsFromConfig(localConfigStore.get()),
    );
    store.setActiveSession(sessionId);
    // A signal during startup owns shutdown: never mount Ink after it.
    if (signalCode !== null) return;

    const rc = createDefaultRemoteControl();
    remoteControl = rc;
    const makeAppElement = () =>
      ReactRuntime.createElement(App, {
        store,
        client,
        workspaceRoot,
        launchFolder: sessionFolder,
        mouseEnabled,
        quotaManager,
        remoteControl: rc,
        localConfigStore,
        firstLaunch,
        openSessionsStore,
        localHistoryStore,
        launchAutoCompact,
        statsStore,
        appVersion,
        internalErrors,
        terminalModes,
        detectedBackground,
        ...(warnings.length > 0 ? { startupWarning: warnings.join(" · ") } : {}),
        ...(availability.version ? { agyVersion: availability.version } : {}),
      });

    clearStartingLine();
    resizeController = createSmoothResizeStdout(outStream);
    handoffInput?.();
    inkInstance = renderApp(makeAppElement(), {
      ...INK_RENDER_OPTIONS,
      alternateScreen,
      stdout: resizeController.stdout,
    });
    resizeController.attach(inkInstance);
    outStream.write(DISABLE_AUTOWRAP);
    autowrapDisabled = true;
    if (mouseEnabled) {
      outStream.write(ENABLE_SGR_MOUSE);
      mouseReportingActive = true;
    }

    try {
      const exitResult = await inkInstance.waitUntilExit();
      if (typeof exitResult === "number") {
        process.exitCode = exitResult;
      }
      resumeHint = formatResumeHint(store);
    } finally {
      resizeController?.dispose();
      resizeController = null;
    }
  } catch (error) {
    // Stopping the client after a signal rejects the pending startup; that is not a failure.
    if (signalCode === null) fail(formatCliStartupError(error), 1);
  } finally {
    restoreTerminal();
    // Ink's exit can resolve while a hangup's teardown still runs; nobody can read the hint then.
    if (resumeHint && signalCode !== EXIT_CODE_SIGHUP) {
      outStream.write(resumeHint);
    }
    // While a signal's teardown runs, a second signal must still force the exit.
    if (signalCode !== null) await cleanupAsync();
    for (const signal of SHUTDOWN_SIGNALS) process.off(signal, handleSignal);
    process.off("uncaughtException", handleFatal);
    removeRejectionHandler();
    process.off("exit", handleExit);
    await cleanupAsync();
    printDebugPath();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function isDirectMainModule(): boolean {
  const entry = process.argv[1];
  try {
    // path.resolve reads the current folder for a relative entry, and it may be gone.
    return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

function startMain(): void {
  void main().catch((error) => {
    console.error(`sgy: ${formatCliStartupError(error)}`);
    process.exitCode = 1;
  });
}

if (isDirectMainModule() || isMainModule()) {
  startMain();
}
