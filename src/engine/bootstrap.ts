import fs from "node:fs";
import path from "node:path";
import { checkAgyAvailability } from "../acp/agy-command.js";
import { AcpClient } from "../acp/client.js";
import { createDebugLogger, isDebugEnabled, type DebugLogFile, type DebugLogger } from "../acp/debug-log.js";
import { readCheckout } from "../acp/git-checkout.js";
import { QuotaManager } from "../acp/quota.js";
import { resolveLaunchFolders, resolveWorkspaceRoot, type LaunchFolders } from "../acp/workspace.js";
import { resolveCwdArg, type CliFlags } from "../cli-args.js";
import { parseAutoCompactOverride, type ParsedAutoCompactOverride } from "../store/auto-compact.js";
import { createLocalConfigStore, resolveOrchestratorConfig, type LocalConfigStore } from "../store/local-config.js";
import { createLocalHistoryStore, type LocalHistoryStore } from "../store/local-history.js";
import { createLocalOpenSessionsStore, type LocalOpenSessionsStore } from "../store/local-open-sessions.js";
import { createLocalSessionMetaStore, type LocalSessionMetaStore } from "../store/local-session-meta.js";
import { createLocalStatsStore, type LocalStatsStore } from "../store/local-stats.js";
import { SessionStore } from "../store/session-store.js";
import { migrateLegacyStateDir, resolveStateDir } from "../store/state-dir.js";
import { DEFAULT_STATE_FLUSH_TIMEOUT_MS } from "../store/state-file.js";
import { errorMessage } from "../util/guards.js";
import { createSessionWithDefaults, formatSessionWarnings, newSessionDefaultsFromConfig } from "./new-session.js";

export type EngineBootstrapFlags = Pick<CliFlags, "isolated" | "debug" | "cwd">;

export type EngineClient = Pick<
  AcpClient,
  | "start"
  | "stop"
  | "createSession"
  | "listSessions"
  | "loadSession"
  | "reloadSession"
  | "forkSession"
  | "addDirectory"
  | "sendPrompt"
  | "cancelTurn"
  | "closeSession"
  | "setModel"
  | "setConfigOption"
  | "resolvePermission"
> &
  Partial<
    Pick<
      AcpClient,
      | "stopSync"
      | "supportsImagePrompts"
      | "logout"
      | "isLoggedOut"
      | "restart"
      | "updateOrchestratorConfig"
      | "orchestrator"
    >
  >;

export interface EngineTeardown {
  /** Idempotent asynchronous shutdown for probes, client, stores and logs. */
  stop(): Promise<void>;
  /** Idempotent synchronous last-resort fallback (e.g. fatal crash or process `exit`). */
  stopSync(): void;
}

export interface EngineBootstrapDiagnostics {
  /** Called as soon as the debug log file is created (before client start). */
  onDebugLogger?: (logger: DebugLogFile) => void;
  /** Called whenever a secret is registered on the client debug logger (e.g. bridge token). */
  onRedact?: (secret: string) => void;
  /** Called as soon as teardown handles exist, before fallible resource setup begins. */
  onTeardownReady?: (teardown: EngineTeardown) => void;
}

export interface EngineBootstrapDeps {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Already-resolved launch folder; defaults to resolving `flags.cwd` or `process.cwd()`. */
  launchDir?: string;
  /** Client version advertised in ACP `initialize`; defaults to `package.json`. */
  appVersion?: string;
  /** Optional abort signal to cancel startup and roll back any initialized resources. */
  signal?: AbortSignal;
  checkAgyAvailability?: typeof checkAgyAvailability;
  /** Test seam: both folders are this root (the launch folder is not told apart from it). */
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
  /** Test seam: the session folder and the project root of a launch in `dir`. */
  resolveLaunchFolders?: (dir: string) => Promise<LaunchFolders>;
  createClient?: (options: ConstructorParameters<typeof AcpClient>[0]) => EngineClient;
  localMetaStore?: LocalSessionMetaStore;
  openSessionsStore?: LocalOpenSessionsStore;
  localHistoryStore?: LocalHistoryStore;
  quotaManager?: QuotaManager;
  localConfigStore?: LocalConfigStore;
  statsStore?: LocalStatsStore;
  diagnostics?: EngineBootstrapDiagnostics;
}

export interface BootstrappedEngine extends EngineTeardown {
  store: SessionStore;
  client: EngineClient;
  /** The project root (the git toplevel): groups `/resume` and open-session rows. */
  workspaceRoot: string;
  /** Where new sessions open: the launch folder or `--cwd`. */
  launchFolder: string;
  /** Initial active session created during bootstrap. */
  sessionId: string;
  /** Individual non-fatal warnings from applying saved new-session defaults. */
  warnings: string[];
  /** Joined display string for `warnings`, or `undefined` when there were none. */
  startupWarning?: string;
  quotaManager: QuotaManager;
  localConfigStore: LocalConfigStore;
  localMetaStore: LocalSessionMetaStore;
  openSessionsStore: LocalOpenSessionsStore;
  localHistoryStore: LocalHistoryStore;
  statsStore: LocalStatsStore;
  debugLogger: DebugLogFile;
  firstLaunch: boolean;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  appVersion: string;
  agyVersion?: string;
}

export type EngineBootstrapResult = { ok: true; engine: BootstrappedEngine } | { ok: false; error: string };

interface EngineResources {
  debugLogger?: DebugLogFile;
  localMetaStore?: LocalSessionMetaStore;
  openSessionsStore?: LocalOpenSessionsStore;
  localHistoryStore?: LocalHistoryStore;
  statsStore?: LocalStatsStore;
  store?: SessionStore;
  quotaManager?: QuotaManager;
  client?: EngineClient;
}

let cachedPackageVersion: string | undefined;

function readPackageVersion(): string {
  if (!cachedPackageVersion) {
    const raw = fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    cachedPackageVersion = (JSON.parse(raw) as { version: string }).version;
  }
  return cachedPackageVersion;
}

function isFreshState(dir: string): boolean {
  try {
    return ["config.json", "history.json", "sessions.json", "open-sessions.json", "stats.jsonl"].every(
      (name) => !fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }),
    );
  } catch {
    return false;
  }
}

function abortErrorFor(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(typeof signal.reason === "string" ? signal.reason : "Engine bootstrap aborted");
  error.name = "AbortError";
  return error;
}

function resolveInitialLaunchDir(flags: EngineBootstrapFlags, launchDir?: string): string {
  if (launchDir !== undefined) return launchDir;
  if (flags.cwd !== undefined) {
    const resolved = resolveCwdArg(flags.cwd);
    if ("error" in resolved) throw new Error(resolved.error);
    return resolved.folder;
  }
  return process.cwd();
}

function createEngineTeardown(resources: EngineResources): EngineTeardown {
  let syncStopped = false;
  let asyncStopDone = false;
  let stopPromise: Promise<void> | null = null;
  let quotaDisposed = false;
  let stateStoresDisposed = false;
  let statsFlushed = false;
  let debugLoggerClosed = false;
  let storeDisposed = false;

  const stateStores = () =>
    [resources.localMetaStore, resources.openSessionsStore, resources.localHistoryStore].filter(
      (s): s is NonNullable<typeof s> => s !== undefined,
    );

  const disposeQuota = (): void => {
    if (quotaDisposed || !resources.quotaManager) return;
    quotaDisposed = true;
    resources.quotaManager.dispose();
  };

  const flushStateStoresSync = (): void => {
    for (const stateStore of stateStores()) {
      try {
        stateStore.flushSync?.();
      } catch {
        // Ignore state flush errors during teardown.
      }
    }
  };

  const flushStateStoresAsync = async (): Promise<void> => {
    await Promise.allSettled(stateStores().map((stateStore) => stateStore.flush?.(DEFAULT_STATE_FLUSH_TIMEOUT_MS)));
  };

  const disposeStateStores = (): void => {
    if (stateStoresDisposed) return;
    stateStoresDisposed = true;
    for (const stateStore of stateStores()) {
      stateStore.dispose?.();
    }
  };

  const flushStatsSync = (): void => {
    if (statsFlushed || !resources.statsStore) return;
    statsFlushed = true;
    try {
      resources.statsStore.flushSync?.();
    } catch {
      // Ignore stats flush errors during teardown.
    }
  };

  const closeDebugLogger = (): void => {
    if (debugLoggerClosed || !resources.debugLogger) return;
    debugLoggerClosed = true;
    resources.debugLogger.close();
  };

  const disposeStore = (): void => {
    if (storeDisposed || !resources.store) return;
    storeDisposed = true;
    resources.store.dispose();
  };

  const stopSync = (): void => {
    // Still runs when async teardown started but has not finished (e.g. it hung).
    if (syncStopped || asyncStopDone) return;
    syncStopped = true;
    resources.client?.stopSync?.();
    disposeQuota();
    flushStateStoresSync();
    disposeStateStores();
    flushStatsSync();
    closeDebugLogger();
    disposeStore();
  };

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    if (syncStopped) return Promise.resolve();
    stopPromise = (async () => {
      // Dispose probes first so a hanging client.stop() cannot keep background probes alive.
      disposeQuota();
      if (resources.client) {
        try {
          await resources.client.stop();
        } catch {
          // Ignore shutdown errors during teardown.
        }
      }
      await flushStateStoresAsync();
      disposeStateStores();
      flushStatsSync();
      asyncStopDone = true;
      closeDebugLogger();
      disposeStore();
    })();
    return stopPromise;
  };

  return { stop, stopSync };
}

/**
 * Shared non-UI engine startup: checks `agy` availability and resolves launch/project folders
 * in parallel, migrates legacy state, opens stores and debug logging, starts quota probing,
 * constructs and starts the ACP client, and creates and activates the initial session.
 *
 * Every resource is registered for teardown before the next fallible step, so a startup error
 * or abort leaves no probes, stores, logs or child processes behind.
 */
export async function bootstrapEngine(
  flags: EngineBootstrapFlags,
  deps: EngineBootstrapDeps = {},
): Promise<EngineBootstrapResult> {
  const env = deps.env ?? process.env;
  const signal = deps.signal;
  if (signal?.aborted) {
    throw abortErrorFor(signal);
  }
  const launchDir = resolveInitialLaunchDir(flags, deps.launchDir);
  const checkAvailability = deps.checkAgyAvailability ?? checkAgyAvailability;
  const availabilityPromise = checkAvailability();
  const foldersPromise = deps.resolveLaunchFolders
    ? deps.resolveLaunchFolders(launchDir)
    : deps.resolveWorkspaceRoot
      ? deps.resolveWorkspaceRoot(launchDir).then((root) => ({ sessionFolder: root, projectRoot: root }))
      : resolveLaunchFolders(launchDir);

  const [availability, folders] = await Promise.all([availabilityPromise, foldersPromise]);
  if (signal?.aborted) {
    throw abortErrorFor(signal);
  }
  if (!availability.ok) {
    return { ok: false, error: availability.error };
  }

  const resources: EngineResources = {};
  const teardown = createEngineTeardown(resources);
  deps.diagnostics?.onTeardownReady?.(teardown);

  const onAbort = (): void => {
    void teardown.stop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    // Migrate before the debug logger / meta store create `supergravity/`.
    let migrationWarning: string | undefined;
    try {
      migrationWarning = migrateLegacyStateDir(env).warning;
    } catch (error) {
      migrationWarning = `State directory migration failed: ${errorMessage(error)}`;
    }

    const debugLogger = createDebugLogger({
      enabled: flags.debug || isDebugEnabled(deps.argv ? [...deps.argv] : [], env),
      env,
    });
    resources.debugLogger = debugLogger;
    deps.diagnostics?.onDebugLogger?.(debugLogger);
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
    resources.localMetaStore = localMetaStore;

    const openSessionsStore =
      deps.openSessionsStore ?? createLocalOpenSessionsStore(path.join(stateDir, "open-sessions.json"));
    resources.openSessionsStore = openSessionsStore;

    const localHistoryStore = deps.localHistoryStore ?? createLocalHistoryStore(path.join(stateDir, "history.json"));
    resources.localHistoryStore = localHistoryStore;

    const statsStore = deps.statsStore ?? createLocalStatsStore(path.join(stateDir, "stats.jsonl"));
    resources.statsStore = statsStore;

    const store = new SessionStore({
      localMetaStore,
      onTurnCompleted: (event) => statsStore.recordTurn(event),
      readCheckout: (cwd) => readCheckout(cwd),
    });
    resources.store = store;

    const localConfigStore = deps.localConfigStore ?? createLocalConfigStore(path.join(stateDir, "config.json"));
    const quotaManager =
      deps.quotaManager ??
      new QuotaManager({
        configStore: localConfigStore,
        cacheFilePath: path.join(stateDir, "quota-cache.json"),
        ...(availability.version ? { agyVersion: availability.version } : {}),
      });
    resources.quotaManager = quotaManager;

    const config = localConfigStore.get();
    const launchAutoCompact = parseAutoCompactOverride(config.autoCompactOverride);
    const appVersion = deps.appVersion ?? readPackageVersion();
    const clientDebugLogger: DebugLogger = {
      get filePath() {
        return debugLogger.filePath;
      },
      log: (direction, payload) => debugLogger.log(direction, payload),
      redact: (secret) => {
        debugLogger.redact(secret);
        deps.diagnostics?.onRedact?.(secret);
      },
      close: () => debugLogger.close(),
    };
    const createClient =
      deps.createClient ?? ((options: ConstructorParameters<typeof AcpClient>[0]) => new AcpClient(options));
    const client = createClient({
      store,
      debugLogger: clientDebugLogger,
      isolated: flags.isolated,
      appVersion,
      orchestratorConfig: resolveOrchestratorConfig(config),
      ...(launchAutoCompact ? { autoCompactOverride: launchAutoCompact } : {}),
    });
    resources.client = client;

    // Probe quota in parallel with `agy acp` boot and session creation.
    quotaManager.start();

    await client.start();
    const { sessionId, warnings } = await createSessionWithDefaults(
      client,
      store,
      folders.sessionFolder,
      newSessionDefaultsFromConfig(localConfigStore.get()),
    );
    store.setActiveSession(sessionId);

    if (signal?.aborted) {
      await teardown.stop();
      throw abortErrorFor(signal);
    }

    const startupWarning = formatSessionWarnings(warnings);
    return {
      ok: true,
      engine: {
        store,
        client,
        workspaceRoot: folders.projectRoot,
        launchFolder: folders.sessionFolder,
        sessionId,
        warnings,
        ...(startupWarning ? { startupWarning } : {}),
        quotaManager,
        localConfigStore,
        localMetaStore,
        openSessionsStore,
        localHistoryStore,
        statsStore,
        debugLogger,
        firstLaunch,
        launchAutoCompact,
        appVersion,
        ...(availability.version ? { agyVersion: availability.version } : {}),
        stop: teardown.stop,
        stopSync: teardown.stopSync,
      },
    };
  } catch (error) {
    await teardown.stop();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
