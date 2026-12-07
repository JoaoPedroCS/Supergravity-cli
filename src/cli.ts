#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import React from "react";
import { render, type Instance, type RenderOptions } from "ink";
import { AcpClient, checkAgyAvailability } from "./acp/client.js";
import { createDebugLogger, isDebugEnabled } from "./acp/debug-log.js";
import { resolveWorkspaceRoot } from "./acp/workspace.js";
import {
  createLocalSessionMetaStore,
  resolveSessionsMetaPath,
  type LocalSessionMetaStore,
} from "./store/local-session-meta.js";
import {
  migrateLegacyStateDir,
  resolveQuotaCachePath,
  resolveStatsPath,
} from "./store/state-dir.js";
import { SessionStore } from "./store/session-store.js";
import { QuotaManager } from "./acp/quota.js";
import {
  createLocalConfigStore,
  resolveConfigPath,
  type LocalConfigStore,
} from "./store/local-config.js";
import {
  createLocalStatsStore,
  type LocalStatsStore,
} from "./store/local-stats.js";
import { App, type AcpClientLike } from "./ui/App.js";
import {
  DISABLE_AUTOWRAP,
  DISABLE_SGR_MOUSE,
  ENABLE_AUTOWRAP,
  ENABLE_SGR_MOUSE,
  installResizeClear,
} from "./ui/terminal.js";

export interface CliFlags {
  isolated: boolean;
  debug: boolean;
  noMouse: boolean;
  help: boolean;
  version: boolean;
}

export interface MainDeps {
  checkAgyAvailability?: typeof checkAgyAvailability;
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
  createClient?: (
    options: ConstructorParameters<typeof AcpClient>[0],
  ) => AcpClientLike &
    Pick<AcpClient, "start" | "stop"> &
    Partial<Pick<AcpClient, "stopSync">>;
  stderr?: (message: string) => void;
  stdout?: Pick<NodeJS.WriteStream, "write" | "columns" | "rows" | "prependListener" | "off">;
  render?: (node: React.ReactElement, options: RenderOptions) => Instance;
  localMetaStore?: LocalSessionMetaStore;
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
  // Ctrl+C is handled by <App /> (double press) so it can clear input and exit with code 130.
  exitOnCtrlC: false,
};

/** Conventional exit codes for termination by SIGINT (Ctrl+C) and SIGTERM. */
export const EXIT_CODE_SIGINT = 130;
export const EXIT_CODE_SIGTERM = 143;

const AUTH_ERROR_RE =
  /auth(?:entication)?\s*(?:required|failed|error)|unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|sign\s*in/i;

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

function isAuthStartupError(error: unknown, detail: string): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === -32000
  ) {
    return true;
  }
  return AUTH_ERROR_RE.test(detail);
}

/**
 * Format startup errors for stderr, ensuring auth failures (including `-32000`
 * from `session/new`) always include actionable `agy acp --login` instructions.
 */
export function formatCliStartupError(error: unknown): string {
  const detail = extractErrorMessage(error);
  if (/agy\s+acp\s+--login/i.test(detail)) {
    return detail;
  }
  if (isAuthStartupError(error, detail)) {
    return `Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again. (${detail})`;
  }
  return detail;
}

/**
 * Parse supported CLI flags (`--isolated`, `--debug`, `--no-mouse`) from `argv`.
 */
export function parseCliFlags(argv: string[]): CliFlags {
  return {
    isolated: argv.includes("--isolated"),
    debug: argv.includes("--debug"),
    noMouse: argv.includes("--no-mouse"),
    help: argv.includes("--help") || argv.includes("-h"),
    version: argv.includes("--version") || argv.includes("-v"),
  };
}

/** Usage text printed for `-h` / `--help`. */
export function formatCliHelp(): string {
  return [
    "Supergravity - a terminal UI for Antigravity CLI (agy acp)",
    "",
    "Usage: sgy [options]",
    "",
    "Options:",
    "  --isolated, --process-per-session  Run each session in its own agy process",
    "  --debug                            Write a JSON-RPC debug log (also SUPERGRAVITY_DEBUG=1)",
    "  --no-mouse                         Disable mouse reporting",
    "  -h, --help                         Show this help",
    "  -v, --version                      Show the version",
    "",
  ].join("\n");
}

/** Version from `package.json`, resolved relative to this module (src/ or dist/). */
export function getCliVersion(): string {
  const raw = fs.readFileSync(
    new URL("../package.json", import.meta.url),
    "utf8",
  );
  return (JSON.parse(raw) as { version: string }).version;
}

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
  const checkAvailability = deps.checkAgyAvailability ?? checkAgyAvailability;
  const resolveRoot = deps.resolveWorkspaceRoot ?? resolveWorkspaceRoot;
  const createClient =
    deps.createClient ??
    ((options: ConstructorParameters<typeof AcpClient>[0]) =>
      new AcpClient(options));
  const logError = deps.stderr ?? ((msg: string) => console.error(msg));
  const outStream = deps.stdout ?? process.stdout;
  const renderApp = deps.render ?? render;
  const mouseEnabled = !flags.noMouse;

  if (flags.help) {
    outStream.write(formatCliHelp());
    return;
  }
  if (flags.version) {
    outStream.write(`sgy ${getCliVersion()}\n`);
    return;
  }

  const [availability, workspaceRoot] = await Promise.all([
    checkAvailability(),
    resolveRoot(process.cwd()),
  ]);
  if (!availability.ok) {
    logError(availability.error);
    process.exitCode = 1;
    return;
  }

  // Migrate before the debug logger / meta store create `supergravity/`.
  let migrationWarning: string | undefined;
  try {
    migrationWarning = migrateLegacyStateDir(env).warning;
  } catch (error) {
    migrationWarning = `State directory migration failed: ${extractErrorMessage(error)}`;
  }
  const debugLogger = createDebugLogger({
    enabled: flags.debug || isDebugEnabled(argv, env),
    env,
  });
  if (debugLogger.filePath) {
    logError(`Supergravity debug log: ${debugLogger.filePath}`);
  }
  if (migrationWarning) {
    debugLogger.log("out", {
      event: "state_migration_warning",
      message: migrationWarning,
    });
  }
  const localMetaStore =
    deps.localMetaStore ??
    createLocalSessionMetaStore(resolveSessionsMetaPath(env));
  const statsStore =
    deps.statsStore ?? createLocalStatsStore(resolveStatsPath(env));
  const store = new SessionStore({
    localMetaStore,
    onTurnCompleted: (record) => {
      try {
        statsStore.recordTurn(record);
      } catch {
        // Stats persistence errors must never break turn completion.
      }
    },
  });
  const localConfigStore =
    deps.localConfigStore ?? createLocalConfigStore(resolveConfigPath(env));
  const quotaManager =
    deps.quotaManager ??
    new QuotaManager({
      configStore: localConfigStore,
      cacheFilePath: resolveQuotaCachePath(env),
      ...(availability.version ? { agyVersion: availability.version } : {}),
    });
  const autoCompactOverride = localConfigStore.get().autoCompactOverride;
  const client = createClient({
    store,
    debugLogger,
    isolated: flags.isolated,
    ...(autoCompactOverride !== undefined ? { autoCompactOverride } : {}),
  });

  // Probe quota in parallel with `agy acp` boot and session creation.
  quotaManager.start();

  let inkInstance: Instance | null = null;
  let mouseReportingActive = false;
  let autowrapDisabled = false;
  let cleanedUp = false;

  const cleanupSync = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    client.stopSync?.();
    quotaManager.dispose();
    debugLogger.close();
    store.dispose();
  };

  const cleanupAsync = async (): Promise<void> => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    // Dispose first so a hanging client.stop() cannot keep the quota probe alive.
    quotaManager.dispose();
    try {
      await client.stop();
    } catch {
      // Ignore shutdown errors during teardown.
    }
    debugLogger.close();
    store.dispose();
  };

  // Unmounting Ink leaves the alternate screen and shows the cursor again; it is
  // safe to call more than once. Also restore mouse reporting and auto-wrap.
  const restoreTerminal = (): void => {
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
    try {
      inkInstance?.unmount();
    } catch {
      // Ignore teardown errors; the terminal state is restored best-effort.
    }
  };

  const handleSignal = (signal: NodeJS.Signals): void => {
    restoreTerminal();
    const code = signal === "SIGINT" ? EXIT_CODE_SIGINT : EXIT_CODE_SIGTERM;
    void cleanupAsync().finally(() => {
      process.exit(code);
    });
  };

  const handleFatal = (error: unknown): void => {
    restoreTerminal();
    logError(`Supergravity crashed: ${formatCliStartupError(error)}`);
    cleanupSync();
    process.exit(1);
  };

  const handleExit = (): void => {
    restoreTerminal();
    cleanupSync();
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);
  process.on("uncaughtException", handleFatal);
  process.on("unhandledRejection", handleFatal);
  process.on("exit", handleExit);

  try {
    await client.start();
    const sessionId = await client.createSession(workspaceRoot);
    const savedDefault = localConfigStore.get().defaultEffort;
    if (savedDefault) {
      const createdSession = store.getSession(sessionId);
      const supportsSavedDefault =
        createdSession?.availableThoughtLevels.some(
          (level) => level.value === savedDefault,
        ) ?? false;
      if (supportsSavedDefault && createdSession?.thoughtLevel !== savedDefault) {
        await client
          .setConfigOption(sessionId, "thought_level", savedDefault)
          .catch(() => {});
      }
    }
    store.setActiveSession(sessionId);

    const appVersion = getCliVersion();
    const makeAppElement = () =>
      React.createElement(App, {
        store,
        client,
        workspaceRoot,
        mouseEnabled,
        quotaManager,
        localConfigStore,
        statsStore,
        appVersion,
        ...(availability.version ? { agyVersion: availability.version } : {}),
      });

    inkInstance = renderApp(makeAppElement(), INK_RENDER_OPTIONS);
    outStream.write(DISABLE_AUTOWRAP);
    autowrapDisabled = true;
    if (mouseEnabled) {
      outStream.write(ENABLE_SGR_MOUSE);
      mouseReportingActive = true;
    }
    const disposeResizeClear = installResizeClear(outStream, inkInstance, {
      onRedraw: () => {
        inkInstance?.rerender(makeAppElement());
      },
    });

    try {
      const exitResult = await inkInstance.waitUntilExit();
      if (typeof exitResult === "number") {
        process.exitCode = exitResult;
      }
    } finally {
      disposeResizeClear();
    }
  } catch (error) {
    logError(formatCliStartupError(error));
    process.exitCode = 1;
  } finally {
    restoreTerminal();
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
    process.off("uncaughtException", handleFatal);
    process.off("unhandledRejection", handleFatal);
    process.off("exit", handleExit);
    await cleanupAsync();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return (
      fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main().catch((error) => {
    console.error(formatCliStartupError(error));
    process.exitCode = 1;
  });
}
