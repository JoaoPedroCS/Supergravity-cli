import fs from "node:fs";
import path from "node:path";
import type { AbsolutePath, SessionId, WorkspaceRoot } from "../domain/ids.js";
import {
  checkAgyAvailability,
  mergeEnv,
  validateAgyVersion,
  type AgyAvailabilityResult,
  type TerminationHandle,
} from "../acp/agy-command.js";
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
import { createCheckpointService, type CheckpointService } from "../git/checkpoints.js";
import { parseAutoCompactOverride, type ParsedAutoCompactOverride } from "../store/auto-compact.js";
import { createLocalConfigStore, resolveOrchestratorConfig, type LocalConfigStore } from "../store/local-config.js";
import { createLocalHistoryStore, type LocalHistoryStore } from "../store/local-history.js";
import { createLocalOpenSessionsStore, type LocalOpenSessionsStore } from "../store/local-open-sessions.js";
import { createLocalSessionMetaStore, type LocalSessionMetaStore } from "../store/local-session-meta.js";
import { createLocalStatsStore, type LocalStatsStore } from "../store/local-stats.js";
import type { SessionDiagnostics } from "../store/session-invariants.js";
import { SessionStore } from "../store/session-store.js";
import { migrateLegacyStateDir, resolveStateDir } from "../store/state-dir.js";
import { DEFAULT_STATE_FLUSH_TIMEOUT_MS } from "../store/state-file.js";
import { errorMessage } from "../util/guards.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { launchSession, type StartupIntent } from "./launch-session.js";
import { formatSessionWarnings, newSessionDefaultsFromConfig } from "./new-session.js";

export type EngineBootstrapFlags = Pick<
  CliFlags,
  "isolated" | "debug" | "cwd" | "continue" | "resume" | "modelId" | "modeId" | "effort" | "prompt"
>;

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
  stop(): Promise<void>;
  stopSync(): void;
  hasAsyncWork?(): boolean;
}

export interface EngineBootstrapDiagnostics extends SessionDiagnostics {
  onInternalError?: (message: string) => void;
  onDebugLogger?: (logger: DebugLogFile) => void;
  onRedact?: (secret: string) => void;
  onBridgeEvent?: (event: McpBridgeEvent) => void;
  onTeardownReady?: (teardown: EngineTeardown) => void;
}

export interface EngineBootstrapDeps {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  launchDir?: string;
  appVersion?: string;
  signal?: AbortSignal;
  trackCheckouts?: boolean;
  checkAgyAvailability?: typeof checkAgyAvailability;
  resolveWorkspaceRoot?: typeof resolveWorkspaceRoot;
  resolveLaunchFolders?: (dir: string, options?: WorkspaceLookupOptions) => Promise<LaunchFolders>;
  createClient?: (options: ConstructorParameters<typeof AcpClient>[0]) => EngineClient;
  localMetaStore?: LocalSessionMetaStore;
  openSessionsStore?: LocalOpenSessionsStore;
  localHistoryStore?: LocalHistoryStore;
  quotaManager?: QuotaManager;
  localConfigStore?: LocalConfigStore;
  statsStore?: LocalStatsStore;
  checkpointService?: CheckpointService;
  diagnostics?: EngineBootstrapDiagnostics;
}

export interface BootstrappedEngine extends InteractiveEngine {
  sessionId: SessionId;
}
export interface InteractiveEngine extends EngineTeardown {
  startup?: StartupIntent;
  store: SessionStore;
  client: EngineClient;
  workspaceRoot: WorkspaceRoot;
  launchFolder: AbsolutePath;
  sessionId?: SessionId;
  warnings: string[];
  startupWarning?: string;
  quotaManager: QuotaManager;
  localConfigStore: LocalConfigStore;
  localMetaStore: LocalSessionMetaStore;
  openSessionsStore: LocalOpenSessionsStore;
  localHistoryStore: LocalHistoryStore;
  statsStore: LocalStatsStore;
  checkpointService: CheckpointService;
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
  drainRollback(): Promise<void>;
}

let cachedPackageVersion: string | undefined;

function sessionDiagnostics(logger: DebugLogFile, diagnostics?: EngineBootstrapDiagnostics): SessionDiagnostics {
  const notify = diagnostics?.onInternalError;
  if (diagnostics?.onInvariantViolation || !notify) return { onInvariantViolation: diagnostics?.onInvariantViolation };
  if (!logger.filePath) return { onInvariantViolation: null };
  return {
    onInvariantViolation(message) {
      logger.log("app", { event: "invariant_violation", message });
      notify(message);
    },
  };
}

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
  } catch {}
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

type InteractiveResult = { ok: true; engine: InteractiveEngine } | { ok: false; error: string };
export function bootstrapEngine(
  flags: EngineBootstrapFlags & { resume?: never; continue?: never },
  deps?: EngineBootstrapDeps,
): Promise<EngineBootstrapResult>;
export function bootstrapEngine(flags: EngineBootstrapFlags, deps?: EngineBootstrapDeps): Promise<InteractiveResult>;
export async function bootstrapEngine(
  flags: EngineBootstrapFlags,
  deps: EngineBootstrapDeps = {},
): Promise<InteractiveResult> {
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

    const folderState: { failure: { error: unknown } | null } = { failure: null };
    const throwIfFolderFailed = (): void => {
      if (folderState.failure) throw folderState.failure.error;
    };
    const folderFailureListeners = new Set<(error: unknown) => void>();
    foldersPromise.then(
      () => {},
      (error: unknown) => {
        folderState.failure = { error };
        if (!preflightAbort.signal.aborted) preflightAbort.abort();
        for (const notify of folderFailureListeners) notify(error);
      },
    );

    if (!deps.createClient) {
      clientModulePromise = import("../acp/client.js");
      clientModulePromise.catch(() => {});
    }

    const awaitBranch = <T>(promise: Promise<T>, watchFolders = true): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          cancelAbort.signal.removeEventListener("abort", onCancel);
          if (watchFolders) folderFailureListeners.delete(onFolderFail);
        };
        const finishResolve = (value: T): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        };
        const finishReject = (error: unknown): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const onCancel = (): void => finishReject(cancelError());
        const onFolderFail = (error: unknown): void => finishReject(error);

        if (isCancelled()) {
          onCancel();
          return;
        }
        if (watchFolders && folderState.failure) {
          onFolderFail(folderState.failure.error);
          return;
        }
        cancelAbort.signal.addEventListener("abort", onCancel, { once: true });
        if (watchFolders) folderFailureListeners.add(onFolderFail);
        promise.then(finishResolve, finishReject);
      });

    const runFallbackHelp = async (): Promise<AgyAvailabilityResult> => {
      throwIfCancelled();
      throwIfFolderFailed();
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
      const promise = checkAvailability(undefined, availabilityOptions).finally(() => {
        if (availabilityHandle && !preflightAbort.signal.aborted) {
          preflightHandles.delete(availabilityHandle);
        }
      });
      return runAsyncStep(() => awaitBranch(promise));
    };

    const failUnavailable = async (error: string): Promise<EngineBootstrapResult> => {
      if (!preflightAbort.signal.aborted) preflightAbort.abort();
      await teardown.drainRollback();
      throwIfCancelled();
      return { ok: false, error: cleanTranscriptText(error, { keepLayout: true }) };
    };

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

    const storeDiagnostics = sessionDiagnostics(debugLogger, deps.diagnostics);
    const store = new SessionStore({
      ...storeDiagnostics,
      localMetaStore,
      onTurnCompleted: (event) => statsStore.recordTurn(event),
      readCheckout: deps.trackCheckouts === false ? undefined : readCheckout,
    });
    resources.store = store;

    const localConfigStore = deps.localConfigStore ?? createLocalConfigStore(path.join(stateDir, "config.json"));
    const checkpointService =
      deps.checkpointService ??
      createCheckpointService({
        isEnabled: () => localConfigStore.get().fileCheckpoints,
        stateDir,
        env: childEnv ?? env,
      });
    if (deps.quotaManager) {
      resources.quotaManager = deps.quotaManager;
    }
    throwIfCancelled();

    let createClient = deps.createClient;
    if (!createClient) {
      const clientMod = await runAsyncStep(() => awaitBranch(clientModulePromise!));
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
      ...storeDiagnostics,
      isolated: flags.isolated,
      appVersion,
      orchestratorConfig: resolveOrchestratorConfig(config),
      checkpointService,
      ...(childEnv ? { env: childEnv } : {}),
      ...(launchAutoCompact ? { autoCompactOverride: launchAutoCompact } : {}),
    });
    resources.client = client;
    throwIfCancelled();

    let resolvedVersion: string | undefined;
    try {
      await runAsyncStep(() => awaitBranch(client.start()));
    } catch (startError) {
      throwIfCancelled();
      throwIfFolderFailed();
      const availability = await runFallbackHelp();
      throwIfCancelled();
      if (!availability.ok) {
        return await failUnavailable(availability.error);
      }
      throw startError;
    }
    throwIfCancelled();
    throwIfFolderFailed();

    const versionCheck = validateAgyVersion(store.getAgentInfo()?.version);
    if (versionCheck.kind === "too_old") {
      return await failUnavailable(versionCheck.error);
    }
    if (versionCheck.kind === "supported") {
      resolvedVersion = versionCheck.version;
    } else {
      const availability = await runFallbackHelp();
      throwIfCancelled();
      if (!availability.ok) {
        return await failUnavailable(availability.error);
      }
      resolvedVersion = availability.version;
    }

    throwIfFolderFailed();
    const quotaManager =
      deps.quotaManager ??
      new QuotaManager({
        configStore: localConfigStore,
        cacheFilePath: path.join(stateDir, "quota-cache.json"),
        ...(resolvedVersion ? { agyVersion: resolvedVersion } : {}),
        ...(childEnv ? { env: childEnv } : {}),
      });
    resources.quotaManager = quotaManager;
    throwIfCancelled();

    quotaManager.start();
    throwIfCancelled();

    const folders = await runAsyncStep(() => awaitBranch(foldersPromise, false));
    throwIfCancelled();

    const { sessionId, warnings, startup } = await runAsyncStep(() =>
      launchSession(
        client,
        store,
        folders,
        openSessionsStore,
        flags,
        newSessionDefaultsFromConfig(localConfigStore.get()),
        cancelAbort.signal,
      ),
    );
    throwIfCancelled();
    if (sessionId) store.setActiveSession(sessionId);
    throwIfCancelled();
    const startupWarning = formatSessionWarnings(warnings);
    return {
      ok: true,
      engine: {
        store,
        client,
        workspaceRoot: folders.projectRoot,
        launchFolder: folders.sessionFolder,
        ...(sessionId ? { sessionId } : {}),
        ...(startup ? { startup } : {}),
        warnings,
        ...(startupWarning ? { startupWarning } : {}),
        quotaManager,
        localConfigStore,
        localMetaStore,
        openSessionsStore,
        localHistoryStore,
        statsStore,
        checkpointService,
        debugLogger,
        firstLaunch,
        launchAutoCompact,
        appVersion,
        ...(resolvedVersion ? { agyVersion: resolvedVersion } : {}),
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
