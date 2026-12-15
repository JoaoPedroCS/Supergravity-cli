#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as React from "react";
import type { Instance, RenderOptions } from "ink";
import { MINIMUM_AGY_VERSION, type checkAgyAvailability } from "./acp/agy-command.js";
import type { AcpClient } from "./acp/client.js";
import type { DebugLogFile } from "./acp/debug-log.js";
import type { QuotaManager } from "./acp/quota.js";
import { formatStartupError } from "./acp/startup-errors.js";
import type { LaunchFolders, resolveWorkspaceRoot, WorkspaceLookupOptions } from "./acp/workspace.js";
import { formatArgumentErrors, parseCliFlags, resolveCwdArg, type CliFlags } from "./cli-args.js";
import type { EngineClient, EngineTeardown } from "./engine/bootstrap.js";
import { releaseActiveEditor } from "./input/external-editor.js";
import { stopAllLocalCommands } from "./input/local-shell.js";
import { preloadProductionReact } from "./react-runtime.js";
import type { LocalConfigStore } from "./store/local-config.js";
import type { LocalHistoryStore } from "./store/local-history.js";
import type { LocalOpenSessionsStore } from "./store/local-open-sessions.js";
import type { LocalSessionMetaStore } from "./store/local-session-meta.js";
import type { LocalStatsStore } from "./store/local-stats.js";
import { resolveStateDir } from "./store/state-dir.js";
import { createInternalErrorChannel, describeRejection } from "./ui/app/internal-errors.js";
import { INK_RENDER_OPTIONS } from "./ui/ink-options.js";
import type { TuiController, TuiStdout } from "./ui/run-tui.js";
import type { detectTerminalBackground, TerminalBackgroundStdin } from "./ui/terminal-background.js";
import { errorMessage } from "./util/guards.js";

export { INK_RENDER_OPTIONS, parseCliFlags, type CliFlags };

export interface MainDeps {
  checkAgyAvailability?: typeof checkAgyAvailability;
  /** Test seam: both folders are this root (the launch folder is not told apart from it). */
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
  /** Test seam: the session folder and the project root of a launch in `dir`. */
  resolveLaunchFolders?: (dir: string, options?: WorkspaceLookupOptions) => Promise<LaunchFolders>;
  createClient?: (options: ConstructorParameters<typeof AcpClient>[0]) => EngineClient;
  stderr?: (message: string) => void;
  stdin?: TerminalBackgroundStdin;
  stdout?: TuiStdout;
  detectTerminalBackground?: typeof detectTerminalBackground;
  render?: (node: React.ReactElement, options: RenderOptions) => Instance;
  localMetaStore?: LocalSessionMetaStore;
  openSessionsStore?: LocalOpenSessionsStore;
  localHistoryStore?: LocalHistoryStore;
  quotaManager?: QuotaManager;
  localConfigStore?: LocalConfigStore;
  statsStore?: LocalStatsStore;
}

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
  const bootstrapAbort = new AbortController();

  let engineTeardown: EngineTeardown | null = null;
  let tuiController: TuiController | null = null;
  const restoreTerminal = (): void => {
    tuiController?.restoreTerminal();
  };
  let debugLogger: DebugLogFile | null = null;
  let syncCleanedUp = false;
  let asyncCleanupDone = false;
  let cleanupPromise: Promise<void> | null = null;
  let signalCode: number | null = null;
  let resumeHint: string | null = null;
  let earlySignalHandlersInstalled = false;
  let fullHandlersInstalled = false;
  let debugPathPrinted = false;

  const printDebugPath = (): void => {
    if (debugPathPrinted || !debugLogger || signalCode === EXIT_CODE_SIGHUP) return;
    debugPathPrinted = true;
    const [newest, older] = debugLogger.survivingPaths();
    if (!newest) return;
    try {
      fs.writeSync(2, `Supergravity debug log: ${newest}${older ? ` (older part: ${older})` : ""}\n`);
    } catch {
      // A closed stderr must not change the exit code.
    }
  };

  const ignoreSync = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // Isolate cleanup failures so later resources still dispose.
    }
  };

  const cleanupSync = (): void => {
    // Still runs when async teardown started but has not finished (e.g. it hung).
    if (syncCleanedUp || asyncCleanupDone) return;
    syncCleanedUp = true;
    ignoreSync(releaseActiveEditor);
    ignoreSync(stopAllLocalCommands);
    ignoreSync(() => tuiController?.dispose());
    ignoreSync(() => engineTeardown?.stopSync());
  };

  const cleanupAsync = (): Promise<void> => {
    if (syncCleanedUp) return Promise.resolve();
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      // Dispose interactive probes before stopping the engine so a hanging client.stop() cannot keep them alive.
      ignoreSync(releaseActiveEditor);
      ignoreSync(stopAllLocalCommands);
      ignoreSync(() => tuiController?.dispose());
      if (syncCleanedUp) return;
      try {
        await engineTeardown?.stop();
      } catch {
        ignoreSync(() => engineTeardown?.stopSync());
      }
      if (syncCleanedUp) return;
      asyncCleanupDone = true;
    })();
    return cleanupPromise;
  };

  // An unhandled rejection is reported (banner, debug log) and the app keeps running.
  // Registered before any asynchronous startup, so an early one is not lost either.
  const internalErrors = createInternalErrorChannel();
  const earlyRejections: Array<{ message: string; stack?: string }> = [];
  const handleRejection = (reason: unknown): void => {
    try {
      const described = describeRejection(reason);
      if (debugLogger) {
        debugLogger.log("app", { event: "unhandled_rejection", ...described });
      } else {
        earlyRejections.push(described);
        if (earlyRejections.length > 5) earlyRejections.shift();
      }
      internalErrors.report(described.message);
    } catch {
      // Reporting is best-effort: it must never throw from the process handler.
    }
  };
  let rejectionHandlerInstalled = true;
  process.on("unhandledRejection", handleRejection);
  const removeRejectionHandler = (): void => {
    if (!rejectionHandlerInstalled) return;
    rejectionHandlerInstalled = false;
    process.off("unhandledRejection", handleRejection);
  };

  const removeEarlySignalHandlers = (): void => {
    if (!earlySignalHandlersInstalled) return;
    earlySignalHandlersInstalled = false;
    for (const signal of SHUTDOWN_SIGNALS) process.off(signal, handleEarlySignal);
  };

  function handleEarlySignal(signal: ShutdownSignal): void {
    const code = EXIT_CODE_FOR_SIGNAL[signal];
    signalCode = code;
    process.exitCode = code;
    backgroundAbort.abort();
    bootstrapAbort.abort();
    removeEarlySignalHandlers();
    removeRejectionHandler();
    if (signal === "SIGHUP") ignoreOutputErrors();
    clearStartingLine();
    process.exit(code);
  }

  const handleSignal = (signal: ShutdownSignal): void => {
    const code = EXIT_CODE_FOR_SIGNAL[signal];
    backgroundAbort.abort();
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
    const needsAsyncCleanup = tuiController !== null || (engineTeardown?.hasAsyncWork?.() ?? true);
    bootstrapAbort.abort();
    if (!needsAsyncCleanup) {
      cleanupSync();
      process.exit(code);
      return;
    }
    const deadline = setTimeout(() => process.exit(code), SIGNAL_TEARDOWN_DEADLINE_MS);
    deadline.unref?.();
    void cleanupAsync().finally(() => {
      clearTimeout(deadline);
      process.exit(code);
    });
  };

  const handleFatal = (error: unknown): void => {
    backgroundAbort.abort();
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

  const installFullHandlers = (teardown: EngineTeardown): void => {
    engineTeardown = teardown;
    removeEarlySignalHandlers();
    fullHandlersInstalled = true;
    for (const signal of SHUTDOWN_SIGNALS) process.on(signal, handleSignal);
    process.on("uncaughtException", handleFatal);
    process.on("exit", handleExit);
  };

  const removeFullHandlers = (): void => {
    if (!fullHandlersInstalled) return;
    fullHandlersInstalled = false;
    for (const signal of SHUTDOWN_SIGNALS) process.off(signal, handleSignal);
    process.off("uncaughtException", handleFatal);
    process.off("exit", handleExit);
  };

  earlySignalHandlersInstalled = true;
  for (const signal of SHUTDOWN_SIGNALS) process.on(signal, handleEarlySignal);

  // Before the first import of React or Ink: it picks their production builds, and unsets
  // NODE_ENV again before anything spawns (see react-runtime.ts).
  preloadProductionReact();

  let handoffInput: (() => void) | undefined;
  const backgroundOptions = {
    stdin: inStream,
    stdout: outStream,
    env,
    signal: backgroundAbort.signal,
    onCtrlC: () => (fullHandlersInstalled ? handleSignal("SIGINT") : handleEarlySignal("SIGINT")),
    beforeInk: (handoff: () => void) => {
      handoffInput = handoff;
    },
  };

  const bootPromise = import("./engine/bootstrap.js").then(({ bootstrapEngine }) =>
    bootstrapEngine(flags, {
      argv,
      env,
      launchDir,
      appVersion: getCliVersion(),
      signal: bootstrapAbort.signal,
      ...(deps.checkAgyAvailability ? { checkAgyAvailability: deps.checkAgyAvailability } : {}),
      ...(deps.resolveLaunchFolders ? { resolveLaunchFolders: deps.resolveLaunchFolders } : {}),
      ...(deps.resolveWorkspaceRoot ? { resolveWorkspaceRoot: deps.resolveWorkspaceRoot } : {}),
      ...(deps.createClient ? { createClient: deps.createClient } : {}),
      ...(deps.localMetaStore ? { localMetaStore: deps.localMetaStore } : {}),
      ...(deps.openSessionsStore ? { openSessionsStore: deps.openSessionsStore } : {}),
      ...(deps.localHistoryStore ? { localHistoryStore: deps.localHistoryStore } : {}),
      ...(deps.quotaManager ? { quotaManager: deps.quotaManager } : {}),
      ...(deps.localConfigStore ? { localConfigStore: deps.localConfigStore } : {}),
      ...(deps.statsStore ? { statsStore: deps.statsStore } : {}),
      diagnostics: {
        onTeardownReady: installFullHandlers,
        onDebugLogger: (logger) => {
          debugLogger = logger;
          if (logger.filePath) {
            logError(`Supergravity debug log: ${logger.filePath}`);
          }
          for (const described of earlyRejections.splice(0)) {
            logger.log("app", { event: "unhandled_rejection", ...described });
          }
        },
        onRedact: (secret) => internalErrors.redact(secret),
      },
    }),
  );

  try {
    const [tuiModule, detectedBackground, bootResult] = await Promise.all([
      import("./ui/run-tui.js"),
      deps.detectTerminalBackground
        ? deps.detectTerminalBackground(backgroundOptions)
        : import("./ui/terminal-background.js").then(({ detectTerminalBackground: detect }) =>
            detect(backgroundOptions),
          ),
      bootPromise.then((result) => {
        if (!result.ok) backgroundAbort.abort();
        return result;
      }),
    ]);

    if (!bootResult.ok) {
      if (signalCode === null) fail(bootResult.error, 1);
      return;
    }

    // A signal during startup owns shutdown: never mount Ink after it.
    if (signalCode !== null) return;

    const tuiResult = await tuiModule.runTui({
      engine: bootResult.engine,
      stdout: outStream,
      alternateScreen,
      mouseEnabled,
      detectedBackground,
      internalErrors,
      ...(handoffInput ? { handoffInput } : {}),
      beforeMount: clearStartingLine,
      ...(deps.render ? { render: deps.render } : {}),
      onControllerReady: (controller) => {
        tuiController = controller;
      },
    });

    if (typeof tuiResult.exitCode === "number") {
      process.exitCode = tuiResult.exitCode;
    }
    resumeHint = tuiResult.resumeHint;
  } catch (error) {
    backgroundAbort.abort();
    bootstrapAbort.abort();
    await bootPromise.catch(() => {});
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
    removeEarlySignalHandlers();
    removeFullHandlers();
    removeRejectionHandler();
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
