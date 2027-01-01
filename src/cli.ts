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
import type { runDoctor } from "./engine/doctor.js";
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
  runDoctor?: typeof runDoctor;
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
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
 * Keep below 10 s: Windows kills the process ~10 s after its console window closes (SIGHUP).
 */
const SIGNAL_TEARDOWN_DEADLINE_MS = 5000;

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

export function formatCliHelp(stateDir: string): string {
  return [
    "Supergravity - a terminal UI for Antigravity CLI (agy acp)",
    "",
    "Usage: sgy [options] [--] [prompt]",
    "       sgy doctor [options]",
    "",
    "Commands:",
    "  doctor                             Check agy, git, clipboard, editor, state dir, and terminal",
    "",
    "Requires:",
    `  Antigravity CLI (agy) v${MINIMUM_AGY_VERSION} or newer on PATH, signed in with \`agy acp --login\``,
    "",
    "Options:",
    "  -c, --continue                      Continue the newest session in this workspace",
    "  -r, --resume [query]                Resume by ID or search, or open the picker",
    "  --model <id> --effort <level> --mode <id>   Override session settings",
    "  --                                  Treat the next argument as literal prompt text",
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

export function getCliVersion(): string {
  if (!cliVersion) {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    cliVersion = (JSON.parse(raw) as { version: string }).version;
  }
  return cliVersion;
}

let cliVersion: string | undefined;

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
  const fail = (message: string, code: 1 | 2): void => {
    logError(`sgy: ${message}`);
    process.exitCode = code;
  };
  const alternateScreen = env.TERM !== "dumb";
  const mouseEnabled = alternateScreen && !flags.noMouse;
  /** After SIGHUP the terminal is gone and writes fail with EIO; without a listener that throws uncaught. */
  const ignoreOutputErrors = (): void => {
    outStream.prependListener("error", () => {});
  };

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
  if (flags.doctor) {
    const { formatDoctorReport, runDoctor: defaultRunDoctor } = await import("./engine/doctor.js");
    let doctorCwd: string | undefined = cwdFolder;
    if (doctorCwd === undefined) {
      try {
        doctorCwd = process.cwd();
      } catch {
        doctorCwd = undefined;
      }
    }
    const run = deps.runDoctor ?? defaultRunDoctor;
    const report = await run({ env, ...(doctorCwd ? { cwd: doctorCwd } : {}) });
    outStream.write(`${formatDoctorReport(report)}\n`);
    if (!report.ok) {
      process.exitCode = 1;
    }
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
    } catch {}
  };

  const ignoreSync = (fn: () => void): void => {
    try {
      fn();
    } catch {}
  };

  const cleanupSync = (): void => {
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
    } catch {}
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
    clearStartingLine();
    restoreTerminal();
    if (signalCode !== null) {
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
    const finish = (): void => {
      clearTimeout(deadline);
      process.exit(code);
    };
    void cleanupAsync().then(finish, finish);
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

  // Must run before any React or Ink import so they latch production builds without leaking NODE_ENV to children.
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
        onInternalError: internalErrors.report,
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

    if (signalCode !== null) return;

    const tuiResult = await tuiModule.runTui({
      engine: bootResult.engine,
      stdout: outStream,
      stdin: inStream,
      env,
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
    if (signalCode === null) fail(formatCliStartupError(error), 1);
  } finally {
    restoreTerminal();
    if (resumeHint && signalCode !== EXIT_CODE_SIGHUP) {
      outStream.write(resumeHint);
    }
    // Keep signal handlers installed during signal teardown so a second signal still forces exit.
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
