import fs from "node:fs";
import path from "node:path";
import { checkAgyAvailability, mergeEnv, type TerminationHandle } from "../acp/agy-command.js";
import type { AcpClient } from "../acp/client.js";
import { createDebugLogger, isDebugEnabled, type DebugLogFile, type DebugLogger } from "../acp/debug-log.js";
import type { McpBridgeEvent } from "../acp/mcp-server.js";
import { readCheckout } from "../acp/git-checkout.js";
import { QuotaManager } from "../acp/quota.js";
import {
  resolveLaunchFolders,
  resolveWorkspaceRoot,
  type LaunchFolders,
  type WorkspaceLookupOptions,
} from "../acp/workspace.js";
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
  /** Whether any asynchronous teardown work (active preflight probes, client or stores) is registered. */
  hasAsyncWork?(): boolean;
}

export interface EngineBootstrapDiagnostics {
  /** Called as soon as the debug log file is created (before client start). */
  onDebugLogger?: (logger: DebugLogFile) => void;
  /** Called whenever a secret is registered on the client debug logger (e.g. bridge token). */
  onRedact?: (secret: string) => void;
  /** Called whenever the orchestrator MCP bridge emits a lifecycle/tool event. */
  onBridgeEvent?: (event: McpBridgeEvent) => void;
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
  trackCheckouts?: boolean;
  checkAgyAvailability?: typeof checkAgyAvailability;
  /** Test seam: both folders are this root (the launch folder is not told apart from it). */
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
  /** Test seam: the session folder and the project root of a launch in `dir`. */
  resolveLaunchFolders?: (dir: string, options?: WorkspaceLookupOptions) => Promise<LaunchFolders>;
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

interface InternalEngineTeardown extends EngineTeardown {
  /** Internal rollback drain used by `bootstrapEngine` to clean up every acquired resource. */
  drainRollback(): Promise<void>;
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

function ignoreSync(fn: () => void): void {
  try {
    fn();
  } catch {
    // Isolate cleanup failures so later resources still dispose.
  }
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

function createEngineTeardown(
  resources: EngineResources,
  options: { preflightHandles: Set<TerminationHandle>; onExternalStop?: () => void },
): InternalEngineTeardown {
  const { preflightHandles, onExternalStop } = options;
  let syncStopped = false;
  let asyncStopDone = false;
  let stopPromise: Promise<void> | null = null;
  let quotaDisposed = false;
  let clientStopInitiated = false;
  let clientStopSyncAttempted = false;
  const disposedStateStores = new WeakSet<object>();
  let statsFlushed = false;
  let debugLoggerClosed = false;
  let storeDisposed = false;

  const stateStores = () =>
    [resources.localMetaStore, resources.openSessionsStore, resources.localHistoryStore].filter(
      (s): s is NonNullable<typeof s> => s !== undefined,
    );

  const stopPreflightAsync = async (): Promise<void> => {
    // A second signal runs stopSync while graceful termination is still pending.
    await Promise.allSettled(
      [...preflightHandles].map(async (handle) => {
        try {
          await handle.stop();
        } catch {
          ignoreSync(() => handle.stopSync());
        } finally {
          preflightHandles.delete(handle);
        }
      }),
    );
  };

  const stopPreflightSync = (): void => {
    const handles = [...preflightHandles];
    preflightHandles.clear();
    for (const handle of handles) {
      ignoreSync(() => handle.stopSync());
    }
  };

  const disposeQuota = (): void => {
    if (quotaDisposed || !resources.quotaManager) return;
    quotaDisposed = true;
    ignoreSync(() => resources.quotaManager!.dispose());
  };

  const stopClientSyncOnce = (): void => {
    if (clientStopSyncAttempted || !resources.client) return;
    clientStopSyncAttempted = true;
    ignoreSync(() => resources.client!.stopSync?.());
  };

  const flushStateStoresSync = (): void => {
    for (const stateStore of stateStores()) {
      if (disposedStateStores.has(stateStore)) continue;
      ignoreSync(() => {
        stateStore.flushSync?.();
      });
    }
  };

  const flushStateStoresAsync = async (): Promise<void> => {
    if (syncStopped) return;
    const pending = stateStores().filter((stateStore) => !disposedStateStores.has(stateStore));
    if (pending.length === 0) return;
    await Promise.allSettled(
      pending.map((stateStore) => {
        try {
          return Promise.resolve(stateStore.flush?.(DEFAULT_STATE_FLUSH_TIMEOUT_MS));
        } catch (error) {
          return Promise.reject(error);
        }
      }),
    );
  };

  const disposeStateStores = (): void => {
    for (const stateStore of stateStores()) {
      if (disposedStateStores.has(stateStore)) continue;
      disposedStateStores.add(stateStore);
      ignoreSync(() => {
        stateStore.dispose?.();
      });
    }
  };

  const flushStatsSync = (): void => {
    if (statsFlushed || !resources.statsStore) return;
    statsFlushed = true;
    ignoreSync(() => {
      resources.statsStore!.flushSync?.();
    });
  };

  const closeDebugLogger = (): void => {
    if (debugLoggerClosed || !resources.debugLogger) return;
    debugLoggerClosed = true;
    ignoreSync(() => {
      resources.debugLogger!.close();
    });
  };

  const disposeStore = (): void => {
    if (storeDisposed || !resources.store) return;
    storeDisposed = true;
    ignoreSync(() => {
      resources.store!.dispose();
    });
  };

  const runSyncDisposalPass = (): void => {
    stopPreflightSync();
    stopClientSyncOnce();
    disposeQuota();
    ignoreSync(() => resources.quotaManager?.stopProbesSync?.());
    flushStateStoresSync();
    disposeStateStores();
    flushStatsSync();
    closeDebugLogger();
    disposeStore();
  };

  const runAsyncDisposalPass = async (): Promise<void> => {
    if (preflightHandles.size > 0) {
      await stopPreflightAsync();
      if (syncStopped) return;
    }
    // Dispose probes first so a hanging client.stop() cannot keep background probes alive.
    disposeQuota();
    if (syncStopped) return;
    if (resources.client && !clientStopInitiated) {
      clientStopInitiated = true;
      try {
        await resources.client.stop();
      } catch {
        // Async stop failed (possibly before transport shutdown); attempt synchronous fallback once.
        stopClientSyncOnce();
      }
    }
    if (syncStopped) return;
    await Promise.allSettled([flushStateStoresAsync(), resources.quotaManager?.waitForProbes?.()]);
    if (syncStopped) return;
    disposeStateStores();
    flushStatsSync();
    closeDebugLogger();
    disposeStore();
  };

  const stopSync = (): void => {
    onExternalStop?.();
    // Still runs when async teardown started but has not finished (e.g. it hung).
    if (syncStopped || asyncStopDone) return;
    syncStopped = true;
    runSyncDisposalPass();
  };

  const stop = (): Promise<void> => {
    onExternalStop?.();
    if (syncStopped) return Promise.resolve();
    if (stopPromise) return stopPromise;
    const promise = runAsyncDisposalPass().then(() => {
      if (!syncStopped) asyncStopDone = true;
    });
    stopPromise = promise;
    return promise;
  };

  const drainRollback = async (): Promise<void> => {
    if (syncStopped) {
      runSyncDisposalPass();
      return;
    }
    if (stopPromise) {
      await stopPromise;
      if (syncStopped) {
        runSyncDisposalPass();
        return;
      }
    }
    await runAsyncDisposalPass();
    if (!syncStopped) asyncStopDone = true;
  };

  const hasAsyncWork = (): boolean =>
    preflightHandles.size > 0 ||
    resources.client !== undefined ||
    resources.quotaManager !== undefined ||
    resources.localMetaStore !== undefined ||
    resources.openSessionsStore !== undefined ||
    resources.localHistoryStore !== undefined ||
    resources.statsStore !== undefined ||
    resources.debugLogger !== undefined ||
    resources.store !== undefined;

  return { stop, stopSync, hasAsyncWork, drainRollback };
}

/**
 * Shared non-UI engine startup: checks `agy` availability and resolves launch/project folders
 * in parallel (while dynamically loading the default ACP client), migrates legacy state,
 * opens stores and debug logging, starts quota probing, constructs and starts the ACP client,
 * and creates and activates the initial session.
 *
 * Cancellation and teardown handles are registered before preflight begins, and every resource
 * is registered before the next fallible step, so a startup error or abort leaves no probes,
 * stores, logs or child processes behind.
 */
export async function bootstrapEngine(
  flags: EngineBootstrapFlags,
  deps: EngineBootstrapDeps = {},
): Promise<EngineBootstrapResult> {
  const env = deps.env ?? process.env;
  const childEnv = deps.env ? mergeEnv(process.env, deps.env, process.platform) : undefined;
  const signal = deps.signal;
  if (signal?.aborted) {
    throw abortErrorFor(signal);
  }
  const launchDir = resolveInitialLaunchDir(flags, deps.launchDir);

  const resources: EngineResources = {};
  const preflightHandles = new Set<TerminationHandle>();
  const cancelAbort = new AbortController();
  const preflightAbort = new AbortController();
  let bootstrapActive = true;
  let awaitingAsync = false;

  const isCancelled = (): boolean => cancelAbort.signal.aborted || Boolean(signal?.aborted);
  const cancelError = (): Error => (signal?.aborted ? abortErrorFor(signal) : abortErrorFor(cancelAbort.signal));
  const throwIfCancelled = (): void => {
    if (isCancelled()) throw cancelError();
  };

  const teardown = createEngineTeardown(resources, {
    preflightHandles,
    onExternalStop: () => {
      if (!bootstrapActive) return;
      if (!cancelAbort.signal.aborted) cancelAbort.abort("Engine bootstrap aborted");
      if (!preflightAbort.signal.aborted) preflightAbort.abort();
    },
  });

  const onAbort = (): void => {
    if (!cancelAbort.signal.aborted) cancelAbort.abort(signal?.reason);
    if (!preflightAbort.signal.aborted) preflightAbort.abort(signal?.reason);
    if (awaitingAsync) {
      void teardown.stop();
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const runAsyncStep = async <T>(fn: () => Promise<T>): Promise<T> => {
    awaitingAsync = true;
    try {
      return await fn();
    } finally {
      awaitingAsync = false;
    }
  };

  let clientModulePromise: Promise<typeof import("../acp/client.js")> | undefined;

  try {
    deps.diagnostics?.onTeardownReady?.({
      stop: teardown.stop,
      stopSync: teardown.stopSync,
      hasAsyncWork: teardown.hasAsyncWork,
    });
    throwIfCancelled();

    let availabilityHandle: TerminationHandle | undefined;
    const availabilityOptions = {
      signal: preflightAbort.signal,
      ...(childEnv ? { env: childEnv } : {}),
      onTermination: (handle: TerminationHandle) => {
        availabilityHandle = handle;
        preflightHandles.add(handle);
      },
    };
    const checkAvailability = deps.checkAgyAvailability ?? checkAgyAvailability;
    const availabilityPromise = checkAvailability(undefined, availabilityOptions).finally(() => {
      if (availabilityHandle && !preflightAbort.signal.aborted) {
        preflightHandles.delete(availabilityHandle);
      }
    });

    let folderHandle: TerminationHandle | undefined;
    const folderOptions: WorkspaceLookupOptions = {
      signal: preflightAbort.signal,
      onTermination: (handle: TerminationHandle) => {
        folderHandle = handle;
        preflightHandles.add(handle);
      },
    };
    const foldersPromise = (
      deps.resolveLaunchFolders
        ? deps.resolveLaunchFolders(launchDir, folderOptions)
        : deps.resolveWorkspaceRoot
          ? deps
              .resolveWorkspaceRoot(launchDir, undefined, folderOptions)
              .then((root) => ({ sessionFolder: root, projectRoot: root }))
          : resolveLaunchFolders(launchDir, undefined, folderOptions)
    ).finally(() => {
      if (folderHandle && !preflightAbort.signal.aborted) {
        preflightHandles.delete(folderHandle);
      }
    });

    // Load the default ACP client (and SDK) in parallel with preflight rather than before it.
    if (!deps.createClient) {
      clientModulePromise = import("../acp/client.js");
    }

    const preflight = await runAsyncStep(
      () =>
        new Promise<
          | { ok: false; error: string }
          | { ok: true; availability: { ok: true; version?: string }; folders: LaunchFolders }
        >((resolve, reject) => {
          let settled = false;
          let availabilityResult: Awaited<typeof availabilityPromise> | undefined;
          let foldersResult: LaunchFolders | undefined;

          const cleanup = (): void => {
            cancelAbort.signal.removeEventListener("abort", onCancel);
          };
          const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            cleanup();
            if (!preflightAbort.signal.aborted) preflightAbort.abort();
            reject(error);
          };
          const finishUnavailable = (error: string): void => {
            if (settled) return;
            settled = true;
            cleanup();
            if (!preflightAbort.signal.aborted) preflightAbort.abort();
            resolve({ ok: false, error });
          };
          const tryComplete = (): void => {
            if (settled || !availabilityResult || !foldersResult) return;
            settled = true;
            cleanup();
            if (!availabilityResult.ok) {
              resolve({ ok: false, error: availabilityResult.error });
              return;
            }
            resolve({ ok: true, availability: availabilityResult, folders: foldersResult });
          };
          const onCancel = (): void => {
            fail(cancelError());
          };
          if (isCancelled()) {
            onCancel();
            return;
          }
          cancelAbort.signal.addEventListener("abort", onCancel, { once: true });

          availabilityPromise.then((res) => {
            availabilityResult = res;
            if (!res.ok) {
              finishUnavailable(res.error);
              return;
            }
            tryComplete();
          }, fail);

          foldersPromise.then((res) => {
            foldersResult = res;
            tryComplete();
          }, fail);
        }),
    );

    throwIfCancelled();
    if (!preflight.ok) {
      clientModulePromise?.catch(() => {});
      await teardown.drainRollback();
      throwIfCancelled();
      return { ok: false, error: preflight.error };
    }

    const { availability, folders } = preflight;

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
    throwIfCancelled();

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
      readCheckout: deps.trackCheckouts === false ? undefined : readCheckout,
    });
    resources.store = store;

    const localConfigStore = deps.localConfigStore ?? createLocalConfigStore(path.join(stateDir, "config.json"));
    const quotaManager =
      deps.quotaManager ??
      new QuotaManager({
        configStore: localConfigStore,
        cacheFilePath: path.join(stateDir, "quota-cache.json"),
        ...(availability.version ? { agyVersion: availability.version } : {}),
        ...(childEnv ? { env: childEnv } : {}),
      });
    resources.quotaManager = quotaManager;
    throwIfCancelled();

    let createClient = deps.createClient;
    if (!createClient) {
      const clientMod = await runAsyncStep(() => clientModulePromise!);
      throwIfCancelled();
      createClient = (options: ConstructorParameters<typeof AcpClient>[0]) => new clientMod.AcpClient(options);
    }

    const config = localConfigStore.get();
    const launchAutoCompact = parseAutoCompactOverride(config.autoCompactOverride);
    const appVersion = deps.appVersion ?? readPackageVersion();
    const clientDebugLogger: DebugLogger = {
      get filePath() {
        return debugLogger.filePath;
      },
      log: (direction, payload) => {
        debugLogger.log(direction, payload);
        if (direction === "mcp") {
          deps.diagnostics?.onBridgeEvent?.(payload as McpBridgeEvent);
        }
      },
      redact: (secret) => {
        debugLogger.redact(secret);
        deps.diagnostics?.onRedact?.(secret);
      },
      close: () => debugLogger.close(),
    };
    const client = createClient({
      store,
      debugLogger: clientDebugLogger,
      isolated: flags.isolated,
      appVersion,
      orchestratorConfig: resolveOrchestratorConfig(config),
      ...(childEnv ? { env: childEnv } : {}),
      ...(launchAutoCompact ? { autoCompactOverride: launchAutoCompact } : {}),
    });
    resources.client = client;
    throwIfCancelled();

    // Probe quota in parallel with `agy acp` boot and session creation.
    quotaManager.start();
    throwIfCancelled();

    await runAsyncStep(() => client.start());
    throwIfCancelled();

    const { sessionId, warnings } = await runAsyncStep(() =>
      createSessionWithDefaults(
        client,
        store,
        folders.sessionFolder,
        newSessionDefaultsFromConfig(localConfigStore.get()),
        { signal: cancelAbort.signal },
      ),
    );
    throwIfCancelled();

    store.setActiveSession(sessionId);
    throwIfCancelled();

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
        hasAsyncWork: teardown.hasAsyncWork,
      },
    };
  } catch (error) {
    const abortedBeforeRollback = isCancelled();
    awaitingAsync = false;
    if (!preflightAbort.signal.aborted) preflightAbort.abort();
    clientModulePromise?.catch(() => {});
    await teardown.drainRollback();
    throw abortedBeforeRollback ? cancelError() : error;
  } finally {
    bootstrapActive = false;
    signal?.removeEventListener("abort", onAbort);
  }
}
