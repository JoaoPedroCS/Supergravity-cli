import type { McpBridgeEvent } from "../../src/acp/mcp-server.js";
import type { BackgroundTaskEvent } from "../../src/acp/orchestrator.js";
import { restoreSessionSettings } from "../../src/acp/session-settings.js";
import { bootstrapEngine, type BootstrappedEngine, type EngineTeardown } from "../../src/engine/bootstrap.js";
import type { BackgroundTaskSummary, SessionState } from "../../src/types/acp.js";
import { errorMessage } from "../../src/util/guards.js";
import {
  applyAndVerifySessionSettings,
  clampPositiveInt,
  isOutstandingChildStatus,
  matchesDriverEvent,
  resolveBounds,
  syncSessionSnapshot,
  verifyEffectiveMode,
  type DriverBlockedInput,
  type DriverCreateSessionOptions,
  type DriverEvent,
  type DriverEventName,
  type DriverEventPayload,
  type DriverPermissionPolicy,
  type DriverProcessTarget,
  type DriverResumeOptions,
  type DriverResumeResult,
  type DriverSendOptions,
  type DriverSessionSettings,
  type DriverStartResult,
  type DriverStopOptions,
  type DriverStopReason,
  type DriverTurnResult,
  type DriverWaitOptions,
  type ResolvedBounds,
  type SessionCursor,
  type SessionDriverOptions,
  type TurnAccumulator,
} from "./session-driver-types.js";
import { allocateSessionIsolation, SessionDriverError, type SessionIsolation } from "./session-isolation.js";
import {
  assertPromptProtocolInvariants,
  dispatchPermissionHead,
  finalizeTurnResult,
  seedScenarioConfig,
} from "./session-permission-policy.js";

export {
  allocateSessionIsolation,
  SessionDriverError,
  type DriverErrorCode,
  type SessionIsolation,
  type SessionIsolationCleanupOptions,
  type SessionIsolationOptions,
} from "./session-isolation.js";

export type {
  DriverBlockedInput,
  DriverBounds,
  DriverCreateSessionOptions,
  DriverEvent,
  DriverEventName,
  DriverOutputTarget,
  DriverPermissionDecision,
  DriverPermissionDecisionCallback,
  DriverPermissionPolicy,
  DriverPermissionProposal,
  DriverProcessTarget,
  DriverResumeOptions,
  DriverResumeResult,
  DriverSendOptions,
  DriverSessionSettings,
  DriverStartResult,
  DriverStopOptions,
  DriverStopReason,
  DriverTurnResult,
  DriverWaitOptions,
  SessionDriverOptions,
} from "./session-driver-types.js";

interface EventWaiter {
  names: ReadonlySet<DriverEventName>;
  sessionId?: string;
  taskId?: string;
  afterSeq: number;
  predicate?: (event: DriverEvent) => boolean;
  resolve: (event: DriverEvent) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function defaultSignals(): readonly NodeJS.Signals[] {
  return process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
}

export class SessionDriver {
  private readonly options: SessionDriverOptions;
  private readonly bounds: ResolvedBounds;
  private readonly listeners = new Set<(event: DriverEvent) => void>();
  private readonly waiters = new Set<EventWaiter>();
  private readonly events: DriverEvent[] = [];
  private readonly cursors = new Map<string, SessionCursor>();
  private readonly activeParentTurns = new Map<string, TurnAccumulator>();
  private readonly outstandingChildTasks = new Map<string, Set<string>>();
  private readonly expectedModes = new Map<string, string | undefined>();
  private readonly handledPermissions = new Set<string>();
  private readonly permissionTimers = new Set<ReturnType<typeof setTimeout>>();

  private _isolation: SessionIsolation | null = null;
  private _engine: BootstrappedEngine | null = null;
  private _sessionId: string | null = null;
  private _stopReason: DriverStopReason | null = null;
  private _blockedInput: DriverBlockedInput | null = null;

  private activeTeardown: EngineTeardown | null = null;
  private startupAbort: AbortController | null = null;
  private stopAbort = new AbortController();
  private engineUnsubs: Array<() => void> = [];
  private guardUnsubs: Array<() => void> = [];
  private stopPromise: Promise<void> | null = null;
  private started = false;
  private starting = false;
  private eventSeq = 0;
  private turnSeq = 0;

  constructor(options: SessionDriverOptions = {}) {
    this.options = options;
    this.bounds = resolveBounds(options.bounds);
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  get isolation(): SessionIsolation | null {
    return this._isolation;
  }

  get engine(): BootstrappedEngine | null {
    return this._engine;
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  get stopReason(): DriverStopReason | null {
    return this._stopReason;
  }

  get permissionPolicy(): DriverPermissionPolicy {
    return this.options.onPermissionRequest ? "supervisor" : "fail_closed";
  }

  getBlockedInput(): DriverBlockedInput | null {
    return this._blockedInput;
  }

  subscribe(listener: (event: DriverEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getEvents(): readonly DriverEvent[] {
    return this.events;
  }

  getSession(sessionId?: string): SessionState | undefined {
    const target = sessionId ?? this._sessionId;
    if (!target || !this._engine) return undefined;
    return this._engine.store.getSession(target);
  }

  isParentTurnRunning(sessionId?: string): boolean {
    const target = sessionId ?? this._sessionId;
    return target ? this.activeParentTurns.has(target) : false;
  }

  getOutstandingChildTasks(parentSessionId?: string): BackgroundTaskSummary[] {
    const orch = this._engine?.client.orchestrator;
    if (!orch) return [];
    const tasks = parentSessionId !== undefined ? orch.getBackgroundTasks(parentSessionId) : orch.getBackgroundTasks();
    return tasks.filter((t) => isOutstandingChildStatus(t.status));
  }

  hasOutstandingChildWork(parentSessionId?: string): boolean {
    if (this.getOutstandingChildTasks(parentSessionId).length > 0) return true;
    if (parentSessionId !== undefined) {
      return (this.outstandingChildTasks.get(parentSessionId)?.size ?? 0) > 0;
    }
    for (const tasks of this.outstandingChildTasks.values()) {
      if (tasks.size > 0) return true;
    }
    return false;
  }

  async start(): Promise<DriverStartResult> {
    if (this.started || this.starting) {
      throw new SessionDriverError("INVALID_STATE", "SessionDriver has already been started");
    }
    this.starting = true;
    this._stopReason = null;
    this.stopPromise = null;
    this.stopAbort = new AbortController();

    try {
      if (!this._isolation) {
        this._isolation = allocateSessionIsolation({
          ...(this.options.cwd !== undefined ? { cwd: this.options.cwd } : {}),
          ...(this.options.cwdBase !== undefined ? { cwdBase: this.options.cwdBase } : {}),
          ...(this.options.stateHome !== undefined ? { stateHome: this.options.stateHome } : {}),
          ...(this.options.env !== undefined ? { baseEnv: this.options.env } : {}),
        });
      }
      this.installProcessGuards();
      return await this.bootEngine(this.options.settings);
    } catch (error) {
      this.starting = false;
      throw error;
    }
  }

  async restart(options?: { settings?: DriverSessionSettings }): Promise<DriverStartResult> {
    if (!this._isolation) {
      throw new SessionDriverError("NOT_STARTED", "SessionDriver must be started before restart()");
    }
    await this.stopEngineOnly();
    this.cursors.clear();
    this.activeParentTurns.clear();
    this.outstandingChildTasks.clear();
    this.expectedModes.clear();
    this.handledPermissions.clear();
    this._blockedInput = null;
    this.starting = true;
    this._stopReason = null;
    this.stopPromise = null;
    this.stopAbort = new AbortController();
    this.installProcessGuards();
    try {
      return await this.bootEngine(options?.settings);
    } catch (error) {
      this.starting = false;
      throw error;
    }
  }

  async createSession(options: DriverCreateSessionOptions = {}): Promise<string> {
    const engine = this.requireEngine();
    const targetCwd = options.cwd ?? engine.launchFolder;
    const createTask = (async () => {
      const role = options.settings?.role;
      const sid = await engine.client.createSession(targetCwd, role !== undefined ? { role } : undefined);
      this.syncAllSessions();
      await this.verifySettings(engine, sid, options.settings, { teardownOnFailure: false });
      this.expectedModes.set(sid, options.settings?.modeId);
      if (options.activate) {
        engine.store.setActiveSession(sid);
        this._sessionId = sid;
      }
      return sid;
    })();
    createTask.catch(() => {});
    return this.raceWithBound(createTask, this.bounds.waitTimeoutMs, "Creating session");
  }

  async closeSession(sessionId: string, options?: { timeoutMs?: number }): Promise<void> {
    const engine = this.requireEngine();
    const timeoutMs = clampPositiveInt(options?.timeoutMs, this.bounds.shutdownTimeoutMs);
    const closeTask = (async () => {
      await engine.client.closeSession(sessionId);
      engine.store.removeSession(sessionId);
      this.expectedModes.delete(sessionId);
      this.cursors.delete(sessionId);
      if (this._sessionId === sessionId) {
        this._sessionId = engine.store.getActiveSessionId();
      }
    })();
    closeTask.catch(() => {});
    await this.raceWithBound(closeTask, timeoutMs, `Closing session ${sessionId}`);
  }

  async send(text: string, options: DriverSendOptions = {}): Promise<DriverTurnResult> {
    const engine = this.requireEngine();
    const targetSessionId = options.sessionId ?? this._sessionId;
    if (!targetSessionId) {
      throw new SessionDriverError("NOT_STARTED", "No active session to send prompt to");
    }

    this.syncAllSessions();
    const invariantCheck = assertPromptProtocolInvariants({
      engine,
      sessionId: targetSessionId,
      text,
      stopSignal: this.stopAbort.signal,
      waitTimeoutMs: this.bounds.waitTimeoutMs,
      emit: (payload) => this.emit(payload),
    });
    if (invariantCheck) {
      await invariantCheck;
    }

    const requestedMode = options.modeId ?? this.expectedModes.get(targetSessionId);
    const modeReasons = await verifyEffectiveMode(engine, targetSessionId, requestedMode);
    if (modeReasons.length > 0) {
      this.emit({ type: "settings_rejected", sessionId: targetSessionId, reasons: modeReasons });
      throw new SessionDriverError("SETTINGS_REJECTED", modeReasons.join("; "), { reasons: modeReasons });
    }

    const sessionBeforeSend = engine.store.getSession(targetSessionId);
    const preSendEntryCount = sessionBeforeSend?.entries.length ?? 0;
    if (sessionBeforeSend?.status === "waiting_input") {
      engine.store.markAskQuestionAnswered(targetSessionId);
    }

    const turnId = ++this.turnSeq;
    const accumulator: TurnAccumulator = {
      turnId,
      output: "",
      capturedBytes: 0,
      totalBytes: 0,
      truncated: false,
    };
    this.activeParentTurns.set(targetSessionId, accumulator);

    const timeoutMs = clampPositiveInt(options.timeoutMs, this.bounds.waitTimeoutMs);
    const sendPromise = engine.client.sendPrompt(targetSessionId, text, options.attachments);
    sendPromise.catch(() => {});
    this.emit({ type: "turn_started", sessionId: targetSessionId, turnId });

    try {
      await this.raceWithBound(sendPromise, timeoutMs, `Prompt turn on ${targetSessionId}`);
    } catch (error) {
      this.activeParentTurns.delete(targetSessionId);
      this.syncAllSessions();
      if (error instanceof SessionDriverError) {
        throw error;
      }
      const message = errorMessage(error);
      this.emit({ type: "error", sessionId: targetSessionId, message });
      const status = engine.store.getSession(targetSessionId)?.status ?? "error";
      const outstandingChildTaskIds = this.getOutstandingChildTasks(targetSessionId).map((t) => t.taskId);
      this.emit({
        type: "turn_released",
        sessionId: targetSessionId,
        turnId,
        status,
        output: accumulator.output,
        outputTruncated: accumulator.truncated,
        error: message,
        ...(accumulator.blockedInput ? { blockedInput: accumulator.blockedInput } : {}),
        outstandingChildTaskIds,
      });
      throw error;
    }

    this.syncAllSessions();
    this.activeParentTurns.delete(targetSessionId);

    const session = engine.store.getSession(targetSessionId);
    const outstandingChildTaskIds = this.getOutstandingChildTasks(targetSessionId).map((t) => t.taskId);
    const result = finalizeTurnResult({
      sessionId: targetSessionId,
      session,
      accumulator,
      preSendEntryCount,
      outstandingChildTaskIds,
      onBlocked: (blocked, parentSessionId) => {
        this.recordBlockedInput(blocked, parentSessionId);
        this.emit({ type: "blocked_input", ...blocked });
      },
    });

    this.emit({
      type: "turn_released",
      sessionId: targetSessionId,
      turnId,
      status: result.status,
      ...(result.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
      output: result.output,
      outputTruncated: result.outputTruncated,
      ...(result.error ? { error: result.error } : {}),
      ...(result.blockedInput ? { blockedInput: result.blockedInput } : {}),
      outstandingChildTaskIds,
    });

    return result;
  }

  waitFor<N extends DriverEventName>(
    name: N | readonly N[],
    options: DriverWaitOptions<N> = {},
  ): Promise<Extract<DriverEvent, { type: N }>> {
    const names = new Set<DriverEventName>(Array.isArray(name) ? name : [name]);
    const afterSeq = options.afterSeq ?? 0;
    const predicate = options.predicate as ((event: DriverEvent) => boolean) | undefined;

    for (const event of this.events) {
      if (matchesDriverEvent(event, names, afterSeq, options.sessionId, options.taskId, predicate)) {
        return Promise.resolve(event as Extract<DriverEvent, { type: N }>);
      }
    }

    if (this._stopReason !== null && !names.has("stopped")) {
      return Promise.reject(new SessionDriverError("STOPPED", `SessionDriver already stopped (${this._stopReason})`));
    }

    const timeoutMs = clampPositiveInt(options.timeoutMs, this.bounds.waitTimeoutMs);
    return new Promise<Extract<DriverEvent, { type: N }>>((resolve, reject) => {
      const waiter: EventWaiter = {
        names,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        afterSeq,
        ...(predicate ? { predicate } : {}),
        resolve: (event) => resolve(event as Extract<DriverEvent, { type: N }>),
        reject,
      };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        const label = [...names].join("|");
        const err = new SessionDriverError(
          "WAIT_TIMEOUT",
          `Timed out waiting for event '${label}' after ${timeoutMs}ms`,
        );
        if (this.bounds.teardownOnTimeout) {
          void this.stop({ reason: "timeout", error: err.message }).finally(() => reject(err));
        } else {
          reject(err);
        }
      }, timeoutMs);
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
  }

  async resume(sessionId: string, options: DriverResumeOptions = {}): Promise<DriverResumeResult> {
    const engine = this.requireEngine();
    const targetCwd = options.cwd ?? engine.launchFolder;
    const timeoutMs = clampPositiveInt(options.timeoutMs, this.bounds.waitTimeoutMs);

    const loadTask = (async () => {
      await engine.client.loadSession(sessionId, targetCwd);
      let warnings: string[] = [];
      if (options.restoreSettings !== false) {
        const saved = engine.store.getSessionLocalMeta(sessionId);
        warnings = await restoreSessionSettings(engine.client, engine.store, sessionId, saved);
      }
      engine.store.setActiveSession(sessionId);
      this._sessionId = sessionId;
      this.syncAllSessions();
      await this.verifySettings(engine, sessionId, options.settings, { teardownOnFailure: false });
      const effectiveMode = options.settings?.modeId ?? (engine.store.getSession(sessionId)?.modeId || undefined);
      this.expectedModes.set(sessionId, effectiveMode);
      return warnings;
    })();
    loadTask.catch(() => {});

    const warnings = await this.raceWithBound(loadTask, timeoutMs, `Resuming session ${sessionId}`);
    this.emit({ type: "session_resumed", sessionId, cwd: targetCwd, warnings });
    return { sessionId, cwd: targetCwd, warnings };
  }

  async cancel(sessionId?: string, options?: { timeoutMs?: number }): Promise<void> {
    if (this.starting && this.startupAbort && !this.startupAbort.signal.aborted) {
      this.startupAbort.abort(new SessionDriverError("STOPPED", "Startup cancelled"));
      return;
    }
    const engine = this.requireEngine();
    const targetSessionId = sessionId ?? this._sessionId;
    if (!targetSessionId) {
      throw new SessionDriverError("NOT_STARTED", "No active session to cancel");
    }
    const activeTurn = this.activeParentTurns.get(targetSessionId);
    if (activeTurn) {
      activeTurn.cancelledByCaller = true;
    }
    const timeoutMs = clampPositiveInt(options?.timeoutMs, this.bounds.shutdownTimeoutMs);
    const cancelTask = engine.client.cancelTurn(targetSessionId);
    cancelTask.catch(() => {});
    await this.raceWithBound(cancelTask, timeoutMs, `Cancelling turn on ${targetSessionId}`);
    this.emit({ type: "cancelled", sessionId: targetSessionId });
  }

  stop(options: DriverStopOptions = {}): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const reason = options.reason ?? "stop";
    const keepState = options.keepState ?? this.options.preserveStateOnStop ?? false;
    const keepWorkspace = options.keepWorkspace ?? false;

    const promise = (async () => {
      if (!this.stopAbort.signal.aborted) {
        this.stopAbort.abort(new SessionDriverError("STOPPED", options.error ?? `SessionDriver stopped (${reason})`));
      }
      this.removeProcessGuards();
      await this.stopEngineOnly();
      this._isolation?.cleanup({ keepState, keepWorkspace });
      this._stopReason = reason;
      this.emit({ type: "stopped", reason, ...(options.error ? { error: options.error } : {}) });
      this.rejectRemainingWaiters(
        new SessionDriverError("STOPPED", options.error ?? `SessionDriver stopped (${reason})`),
      );
    })();
    this.stopPromise = promise;
    return promise;
  }

  cleanup(): void {
    this._isolation?.cleanup({ keepState: false, keepWorkspace: false });
  }

  private requireEngine(): BootstrappedEngine {
    if (!this._engine || !this.started) {
      throw new SessionDriverError("NOT_STARTED", "SessionDriver is not started");
    }
    return this._engine;
  }

  private async bootEngine(settings?: DriverSessionSettings): Promise<DriverStartResult> {
    const isolation = this._isolation!;
    seedScenarioConfig(isolation, settings);

    const startupAbort = new AbortController();
    this.startupAbort = startupAbort;
    let startupTimedOut = false;
    const startupTimer = setTimeout(() => {
      startupTimedOut = true;
      startupAbort.abort(
        new SessionDriverError("STARTUP_TIMEOUT", `Engine startup timed out after ${this.bounds.startupTimeoutMs}ms`),
      );
    }, this.bounds.startupTimeoutMs);
    startupTimer.unref?.();

    const externalDiagnostics = this.options.bootstrapDeps?.diagnostics;
    const bootPromise = bootstrapEngine(
      {
        isolated: this.options.isolated ?? false,
        debug: this.options.debug ?? false,
        cwd: undefined,
      },
      {
        ...this.options.bootstrapDeps,
        env: isolation.env,
        launchDir: isolation.workspaceDir,
        signal: startupAbort.signal,
        diagnostics: {
          ...externalDiagnostics,
          onRedact: (secret) => {
            this.options.onRedact?.(secret);
            externalDiagnostics?.onRedact?.(secret);
          },
          onBridgeEvent: (bridgeEvent) => {
            this.handleBridgeEvent(bridgeEvent);
            externalDiagnostics?.onBridgeEvent?.(bridgeEvent);
          },
          onTeardownReady: (teardown) => {
            this.activeTeardown = teardown;
            externalDiagnostics?.onTeardownReady?.(teardown);
          },
        },
      },
    );

    let result: Awaited<typeof bootPromise>;
    try {
      result = await bootPromise;
    } catch (error) {
      const driverError = startupTimedOut
        ? new SessionDriverError("STARTUP_TIMEOUT", `Engine startup timed out after ${this.bounds.startupTimeoutMs}ms`)
        : error instanceof SessionDriverError
          ? error
          : new SessionDriverError("STARTUP_FAILED", errorMessage(error));
      const stopReason: DriverStopReason = startupTimedOut ? "timeout" : "startup_failed";
      this.emit({ type: "error", code: driverError.code, message: driverError.message });
      await this.stop({ reason: stopReason, error: driverError.message });
      throw driverError;
    } finally {
      clearTimeout(startupTimer);
      this.startupAbort = null;
    }

    if (!result.ok) {
      const driverError = new SessionDriverError("STARTUP_FAILED", result.error);
      this.emit({ type: "error", code: driverError.code, message: driverError.message });
      await this.stop({ reason: "startup_failed", error: driverError.message });
      throw driverError;
    }

    const engine = result.engine;
    this._engine = engine;
    this.activeTeardown = engine;
    this._sessionId = engine.sessionId;

    // Subscribe BEFORE applying settings or starting any turn so no event is ever missed.
    this.attachEngineSubscriptions(engine);
    this.syncAllSessions();

    await this.verifySettings(engine, engine.sessionId, settings, { teardownOnFailure: true, emitApplied: false });
    this.expectedModes.set(engine.sessionId, settings?.modeId);

    this.started = true;
    this.starting = false;

    const effectiveSession = engine.store.getSession(engine.sessionId);
    const startResult: DriverStartResult = {
      sessionId: engine.sessionId,
      launchFolder: engine.launchFolder,
      workspaceRoot: engine.workspaceRoot,
      stateHome: isolation.stateHome,
      stateDir: isolation.stateDir,
      ...(engine.agyVersion ? { agyVersion: engine.agyVersion } : {}),
      ...(effectiveSession?.role ? { role: effectiveSession.role } : {}),
      ...(effectiveSession?.orchestratorLink ? { orchestratorLink: effectiveSession.orchestratorLink } : {}),
      warnings: engine.warnings,
    };
    this.emit({
      type: "started",
      sessionId: startResult.sessionId,
      launchFolder: startResult.launchFolder,
      workspaceRoot: startResult.workspaceRoot,
      stateHome: startResult.stateHome,
      ...(startResult.agyVersion ? { agyVersion: startResult.agyVersion } : {}),
      ...(startResult.role ? { role: startResult.role } : {}),
      ...(startResult.orchestratorLink ? { orchestratorLink: startResult.orchestratorLink } : {}),
      warnings: startResult.warnings,
    });
    if (effectiveSession) {
      this.emit({
        type: "settings_applied",
        sessionId: engine.sessionId,
        modelId: effectiveSession.modelId,
        effort: effectiveSession.thoughtLevel,
        modeId: effectiveSession.modeId,
        permissionPolicy: this.permissionPolicy,
        ...(effectiveSession.role ? { role: effectiveSession.role } : {}),
        ...(effectiveSession.orchestratorLink ? { orchestratorLink: effectiveSession.orchestratorLink } : {}),
      });
    }
    return startResult;
  }

  private async verifySettings(
    engine: BootstrappedEngine,
    sessionId: string,
    settings: DriverSessionSettings | undefined,
    options: { teardownOnFailure: boolean; emitApplied?: boolean },
  ): Promise<void> {
    const reasons = await applyAndVerifySessionSettings(engine, sessionId, settings);
    if (reasons.length > 0) {
      this.emit({ type: "settings_rejected", sessionId, reasons });
      const err = new SessionDriverError("SETTINGS_REJECTED", reasons.join("; "), { reasons });
      if (options.teardownOnFailure) {
        await this.stop({ reason: "settings_rejected", error: err.message });
      }
      throw err;
    }
    if (options.emitApplied !== false) {
      const effective = engine.store.getSession(sessionId);
      if (effective) {
        this.emit({
          type: "settings_applied",
          sessionId,
          modelId: effective.modelId,
          effort: effective.thoughtLevel,
          modeId: effective.modeId,
          permissionPolicy: this.permissionPolicy,
          ...(effective.role ? { role: effective.role } : {}),
          ...(effective.orchestratorLink ? { orchestratorLink: effective.orchestratorLink } : {}),
        });
      }
    }
  }

  private handleBridgeEvent(bridgeEvent: McpBridgeEvent): void {
    const id = "id" in bridgeEvent && typeof bridgeEvent.id === "string" ? bridgeEvent.id : undefined;
    const sessionId = id && this._engine?.store.getSession(id) ? id : undefined;
    this.emit({
      type: "bridge",
      ...(sessionId ? { sessionId } : {}),
      bridgeEvent,
    });
  }

  private attachEngineSubscriptions(engine: BootstrappedEngine): void {
    const sync = () => this.syncAllSessions();
    this.engineUnsubs.push(
      engine.store.subscribeActive(sync),
      engine.store.subscribeBadges(sync),
      engine.store.subscribeActivity(sync),
    );
    const orchestrator = engine.client.orchestrator;
    if (orchestrator) {
      for (const task of orchestrator.getBackgroundTasks()) {
        if (isOutstandingChildStatus(task.status)) {
          this.trackOutstandingChild(task.parentSessionId, task.taskId);
        }
      }
      this.engineUnsubs.push(orchestrator.onBackgroundTaskEvent((event) => this.handleBackgroundTaskEvent(event)));
    }
  }

  private detachEngineSubscriptions(): void {
    while (this.engineUnsubs.length > 0) {
      this.engineUnsubs.pop()!();
    }
  }

  private trackOutstandingChild(parentSessionId: string, taskId: string): void {
    let set = this.outstandingChildTasks.get(parentSessionId);
    if (!set) {
      set = new Set<string>();
      this.outstandingChildTasks.set(parentSessionId, set);
    }
    set.add(taskId);
  }

  private handleBackgroundTaskEvent(event: BackgroundTaskEvent): void {
    const { task } = event;
    const parentId = task.parentSessionId;
    if (event.type === "queued") {
      this.trackOutstandingChild(parentId, task.taskId);
      this.emit({
        type: "child_queued",
        sessionId: parentId,
        taskId: task.taskId,
        status: task.status,
        ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
      });
      return;
    }
    if (event.type === "running") {
      this.trackOutstandingChild(parentId, task.taskId);
      this.emit({
        type: "child_started",
        sessionId: parentId,
        taskId: task.taskId,
        status: task.status,
        ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
      });
      return;
    }
    const set = this.outstandingChildTasks.get(parentId);
    const hadOutstanding = (set?.size ?? 0) > 0;
    set?.delete(task.taskId);
    this.emit({
      type: "child_completed",
      sessionId: parentId,
      taskId: task.taskId,
      status: task.status,
      ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
      ...(task.error ? { error: task.error } : {}),
    });
    if (hadOutstanding && (set?.size ?? 0) === 0) {
      this.outstandingChildTasks.delete(parentId);
      this.emit({ type: "children_settled", sessionId: parentId });
    }
    this.syncAllSessions();
  }

  private syncAllSessions(): void {
    const engine = this._engine;
    if (!engine) return;
    for (const session of engine.store.listSessions()) {
      syncSessionSnapshot(
        session,
        this.cursors,
        this.activeParentTurns.get(session.sessionId),
        this.bounds.maxOutputBytes,
        (payload) => this.emit(payload),
      );
      const perm = session.pendingPermission;
      if (perm) {
        const key = `${session.sessionId}:${perm.requestId ?? perm.toolCallId}`;
        if (!this.handledPermissions.has(key)) {
          this.handledPermissions.add(key);
          const turnId =
            this.activeParentTurns.get(session.sessionId)?.turnId ??
            (session.parentSessionId ? this.activeParentTurns.get(session.parentSessionId)?.turnId : undefined);
          dispatchPermissionHead({
            engine,
            session,
            permission: perm,
            ...(turnId !== undefined ? { turnId } : {}),
            ...(this.options.onPermissionRequest ? { callback: this.options.onPermissionRequest } : {}),
            timeoutMs: this.bounds.permissionDecisionTimeoutMs,
            stopSignal: this.stopAbort.signal,
            timers: this.permissionTimers,
            isEngineCurrent: () => this._engine === engine,
            onBlocked: (blocked, parentSessionId) => {
              this.recordBlockedInput(blocked, parentSessionId);
              this.emit({ type: "blocked_input", ...blocked });
            },
          });
        }
      }
    }
  }

  private recordBlockedInput(blocked: DriverBlockedInput, parentSessionId?: string): void {
    this._blockedInput ??= blocked;
    const directTurn = this.activeParentTurns.get(blocked.sessionId);
    if (directTurn && !directTurn.blockedInput) {
      directTurn.blockedInput = blocked;
    }
    if (parentSessionId) {
      const parentTurn = this.activeParentTurns.get(parentSessionId);
      if (parentTurn && !parentTurn.blockedInput) {
        parentTurn.blockedInput = blocked;
      }
    }
  }

  private async raceWithBound<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onStopAbort: (() => void) | undefined;
    let timedOutError: SessionDriverError | null = null;
    let teardownPromise: Promise<void> | null = null;
    const stopSignal = this.stopAbort.signal;
    const stopError = (): Error =>
      stopSignal.reason instanceof Error
        ? stopSignal.reason
        : new SessionDriverError("STOPPED", "SessionDriver stopped");

    const boundPromise = new Promise<never>((_resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
        reject(error);
      };

      if (stopSignal.aborted) {
        fail(stopError());
        return;
      }
      onStopAbort = () => fail(stopError());
      stopSignal.addEventListener("abort", onStopAbort, { once: true });

      timer = setTimeout(() => {
        if (settled) return;
        if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
        const err = new SessionDriverError("WAIT_TIMEOUT", `${label} timed out after ${timeoutMs}ms`);
        timedOutError = err;
        if (this.bounds.teardownOnTimeout) {
          teardownPromise = this.stop({ reason: "timeout", error: err.message });
          void teardownPromise.finally(() => fail(err));
        } else {
          fail(err);
        }
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      const value = await Promise.race([promise, boundPromise]);
      if (timedOutError) {
        if (teardownPromise) await teardownPromise;
        throw timedOutError;
      }
      if (stopSignal.aborted) {
        throw stopError();
      }
      return value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onStopAbort) stopSignal.removeEventListener("abort", onStopAbort);
    }
  }

  private async stopEngineOnly(): Promise<void> {
    this.started = false;
    this.starting = false;
    for (const timer of this.permissionTimers) {
      clearTimeout(timer);
    }
    this.permissionTimers.clear();
    if (this.startupAbort && !this.startupAbort.signal.aborted) {
      this.startupAbort.abort(new SessionDriverError("STOPPED", "SessionDriver stopping"));
    }
    this.detachEngineSubscriptions();
    const teardown = this.activeTeardown ?? this._engine;
    this.activeTeardown = null;
    this._engine = null;
    this._sessionId = null;
    if (!teardown) return;

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopAsync = teardown.stop().catch(() => {
      teardown.stopSync();
    });
    try {
      await Promise.race([
        stopAsync,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, this.bounds.shutdownTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (timedOut) {
      teardown.stopSync();
    }
  }

  private installProcessGuards(): void {
    this.removeProcessGuards();
    const procTarget: DriverProcessTarget = this.options.processTarget ?? process;
    const signals = this.options.signals === false ? [] : (this.options.signals ?? defaultSignals());

    for (const sig of signals) {
      const handler = () => {
        void this.stop({ reason: "signal", error: `Received signal ${sig}` });
      };
      procTarget.on(sig, handler);
      this.guardUnsubs.push(() => procTarget.removeListener(sig, handler));
    }

    const onExit = () => {
      try {
        (this.activeTeardown ?? this._engine)?.stopSync();
      } catch {
        // Best-effort sync teardown on process exit.
      }
      this._isolation?.cleanup({ keepState: this.options.preserveStateOnStop ?? false });
    };
    procTarget.on("exit", onExit);
    this.guardUnsubs.push(() => procTarget.removeListener("exit", onExit));

    const out = this.options.outputStream;
    if (out) {
      const onBrokenStdout = (err?: unknown) => {
        const message = err ? `Output stream failed: ${errorMessage(err)}` : "Output stream closed";
        void this.stop({ reason: "broken_stdout", error: message });
      };
      out.on("error", onBrokenStdout);
      out.on("close", onBrokenStdout);
      this.guardUnsubs.push(() => {
        out.removeListener("error", onBrokenStdout);
        out.removeListener("close", onBrokenStdout);
      });
      if (out.destroyed || out.writableEnded) {
        onBrokenStdout();
      }
    }
  }

  private removeProcessGuards(): void {
    while (this.guardUnsubs.length > 0) {
      this.guardUnsubs.pop()!();
    }
  }

  private emit(payload: DriverEventPayload): void {
    const event = {
      ...payload,
      seq: ++this.eventSeq,
      ts: Date.now(),
    } as DriverEvent;

    this.events.push(event);
    if (this.events.length > this.bounds.maxEvents) {
      this.events.splice(0, this.events.length - this.bounds.maxEvents);
    }

    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Never allow an observer failure to break driver lifecycle or teardown.
      }
    }

    for (const waiter of [...this.waiters]) {
      if (matchesDriverEvent(event, waiter.names, waiter.afterSeq, waiter.sessionId, waiter.taskId, waiter.predicate)) {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(event);
      }
    }
  }

  private rejectRemainingWaiters(error: Error): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      waiter.reject(error);
    }
  }
}

export function createSessionDriver(options: SessionDriverOptions = {}): SessionDriver {
  return new SessionDriver(options);
}
