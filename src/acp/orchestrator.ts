import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  normalizeOrchestratorConfig,
  type OrchestratorConfig,
} from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import { isSessionBusy } from "../store/session-transitions.js";
import type { AvailableModel, BackgroundTaskSummary, PromptAttachments } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import {
  OrchestratorMcpServer,
  type DelegateTaskArgs,
  type DelegateTaskResult,
  type DelegateTaskToolOptions,
  type McpBridgeEvent,
  type TaskCancelArgs,
  type TaskStatusArgs,
} from "./mcp-server.js";
import { OrchestratorLinkTracker, type OrchestratorLink } from "./orchestrator-links.js";
import {
  computeSoftCutoffMs,
  getBuilderWarmRemainingSeconds as computeBuilderWarmRemainingSeconds,
  getPlannerCacheStatus as computePlannerCacheStatus,
  sweepBuildersAndKeepalive,
  type PlannerCacheStatus,
  type PlannerKeepaliveState,
} from "./orchestrator-reaper.js";
import { executeBuilderDelegation, requireValidBuilderEffort, type ActiveDelegation } from "./orchestrator-runner.js";
import {
  BackgroundTaskRegistry,
  DEFAULT_ORCHESTRATOR_TASK_LIMITS,
  FairBoundedQueue,
  resolveTaskLimits,
  type BackgroundTaskEvent,
  type BackgroundTaskRecord,
  type OrchestratorTaskLimits,
  type QueuedItem,
  type TerminalTaskStatus,
} from "./orchestrator-tasks.js";
import type { SessionSettingsClient } from "./session-settings.js";

export type { BackgroundTaskEvent, BackgroundTaskSummary, OrchestratorTaskLimits, PlannerCacheStatus };
export { DEFAULT_ORCHESTRATOR_TASK_LIMITS };

const SWEEP_INTERVAL_MS = 15_000;

export interface BuilderRecord {
  sessionId: string;
  parentSessionId: string;
  modelId: string;
  effort: string;
  turns: number;
  consecutiveFailures: number;
  lastActivityAt: number;
  cold: boolean;
  active: boolean;
  /** Internal token for the currently executing turn; prevents a late unwind from clearing a reused Builder. */
  activeRunToken?: symbol;
}

export interface OrchestratorClientBridge extends SessionSettingsClient {
  createBuilderSession(cwd: string): Promise<string>;
  sendPrompt(sessionId: string, text: string, attachments?: PromptAttachments): Promise<void>;
  cancelTurn(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
}

export interface OrchestratorManagerOptions {
  store: SessionStore;
  client: OrchestratorClientBridge;
  config?: OrchestratorConfig;
  taskLimits?: Partial<OrchestratorTaskLimits>;
  now?: () => number;
  /** Bridge events, for the `--debug` log. A throwing sink is ignored. */
  onBridgeEvent?: (event: McpBridgeEvent) => void;
  /** The bridge token, as soon as a bridge exists, so the debug log can scrub it. */
  onBridgeSecret?: (secret: string) => void;
}

type QueuedSlotPayload =
  | { kind: "blocking"; resolve: (acquired: boolean) => void }
  | { kind: "background"; taskId: string; args: DelegateTaskArgs };

export class OrchestratorManager {
  private readonly store: SessionStore;
  private readonly client: OrchestratorClientBridge;
  private readonly now: () => number;
  private config: OrchestratorConfig;
  private mcpServer: OrchestratorMcpServer | null = null;
  private startPromise: Promise<OrchestratorMcpServer> | null = null;
  private readonly closingServers = new Set<Promise<void>>();
  private availableModelIds: string[] = [];
  private slotSeq = 0;
  private stopped = false;

  private readonly builders = new Map<string, BuilderRecord>();
  private readonly keepaliveStates = new Map<string, PlannerKeepaliveState>();
  private readonly activeDelegations = new Set<ActiveDelegation>();
  private readonly limits: OrchestratorTaskLimits;
  private readonly queue: FairBoundedQueue<QueuedSlotPayload>;
  private readonly tasks: BackgroundTaskRegistry;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private activeSlots = 0;
  private readonly links: OrchestratorLinkTracker;
  private readonly onBridgeEvent: ((event: McpBridgeEvent) => void) | undefined;
  private readonly onBridgeSecret: ((secret: string) => void) | undefined;

  constructor(options: OrchestratorManagerOptions) {
    this.store = options.store;
    this.client = options.client;
    this.now = options.now ?? Date.now;
    this.onBridgeEvent = options.onBridgeEvent;
    this.onBridgeSecret = options.onBridgeSecret;
    this.limits = resolveTaskLimits(options.taskLimits);
    this.queue = new FairBoundedQueue<QueuedSlotPayload>(this.limits);
    this.tasks = new BackgroundTaskRegistry(this.limits, (parentSessionId, summaries) => {
      this.store.setBackgroundTasks(parentSessionId, summaries);
    });
    this.links = new OrchestratorLinkTracker((sessionId, link) => this.store.setOrchestratorLink(sessionId, link));
    this.config = normalizeOrchestratorConfig(options.config ?? DEFAULT_ORCHESTRATOR_CONFIG);
    if (this.config.enabled) {
      this.ensureSweepTimer();
    }
  }

  getConfig(): OrchestratorConfig {
    return this.config;
  }

  getTaskLimits(): OrchestratorTaskLimits {
    return this.limits;
  }

  getBackgroundTasks(parentSessionId?: string): BackgroundTaskSummary[] {
    return this.tasks.listSummaries(parentSessionId);
  }

  onBackgroundTaskEvent(listener: (event: BackgroundTaskEvent) => void): () => void {
    return this.tasks.subscribe(listener);
  }

  getBuilders(): BuilderRecord[] {
    return Array.from(this.builders.values(), (record) => ({ ...record }));
  }

  getBuildersForParent(parentSessionId: string): BuilderRecord[] {
    const out: BuilderRecord[] = [];
    for (const record of this.builders.values()) {
      if (record.parentSessionId === parentSessionId) {
        out.push({ ...record });
      }
    }
    return out;
  }

  getActiveBuilderCount(): number {
    return this.activeSlots;
  }

  isBuilderSession(sessionId: string): boolean {
    return (
      this.builders.has(sessionId) ||
      this.store.getSession(sessionId)?.role === "builder" ||
      this.store.getSessionLocalMeta(sessionId)?.role === "builder"
    );
  }

  isPlannerSession(sessionId: string): boolean {
    return (
      this.store.getSession(sessionId)?.role === "planner" ||
      this.store.getSessionLocalMeta(sessionId)?.role === "planner"
    );
  }

  async getMcpServersForNewSession(): Promise<{
    slotId: string | undefined;
    mcpServers: McpServerStdio[];
  }> {
    if (!this.config.enabled || this.stopped) {
      return { slotId: undefined, mcpServers: [] };
    }
    let server: OrchestratorMcpServer;
    try {
      server = await this.ensureServerStarted();
    } catch (err) {
      if (!this.config.enabled || this.stopped) {
        return { slotId: undefined, mcpServers: [] };
      }
      throw err;
    }
    if (!this.config.enabled || this.stopped || this.mcpServer !== server) {
      this.maybeReleaseIdleServer();
      return { slotId: undefined, mcpServers: [] };
    }
    this.slotSeq += 1;
    const slotId = `slot-${this.slotSeq}`;
    this.links.begin(slotId);
    return {
      slotId,
      mcpServers: [server.buildMcpServerEntry(slotId)],
    };
  }

  bindParentSession(slotId: string | undefined, sessionId: string): void {
    if (!slotId || !this.mcpServer) return;
    const replaced = this.links.bind(slotId, sessionId);
    if (replaced === null) return;
    for (const oldSlot of replaced) {
      this.mcpServer.unbindSession(oldSlot);
    }
    this.mcpServer.bindSession(slotId, sessionId);
  }

  /** How far this session's bridge got with agy; undefined when it was never attached. */
  getLink(sessionId: string): OrchestratorLink | undefined {
    return this.links.get(sessionId);
  }

  /** agy exited: every shim went with it. */
  resetLinks(): void {
    this.mcpServer?.clearSessionBindings();
    this.links.reset();
    this.maybeReleaseIdleServer();
  }

  registerParentSession(sessionId: string): void {
    if (this.config.enabled || this.links.get(sessionId) !== undefined) {
      this.store.setSessionRole(sessionId, "planner");
    }
  }

  /** Revoke a session's MCP attachment slots without discarding its builder records. */
  detachSession(sessionId: string): void {
    this.mcpServer?.unbindSession(sessionId);
    this.links.drop(sessionId);
    this.maybeReleaseIdleServer();
  }

  unbindSession(sessionId: string): void {
    this.mcpServer?.unbindSession(sessionId);
    this.links.drop(sessionId);
    this.builders.delete(sessionId);
    this.keepaliveStates.delete(sessionId);
    this.tasks.disposeParent(sessionId);
    for (const delegation of this.activeDelegations) {
      if (delegation.childSessionId === sessionId) {
        delegation.cancelled = true;
      }
    }
    this.maybeReleaseIdleServer();
  }

  /** Dispose background tasks and cancel running/queued children after a parent reload replaces runtime state. */
  async resetParentSession(parentSessionId: string): Promise<void> {
    this.tasks.disposeParent(parentSessionId);
    await this.cancelChildrenOf(parentSessionId);
  }

  noteRealPromptActivity(sessionId: string): void {
    const state = this.keepaliveStates.get(sessionId);
    if (state) {
      state.attempts = 0;
      delete state.lastAttemptAt;
    }
  }

  getPlannerCacheStatus(plannerSessionId: string): PlannerCacheStatus {
    return computePlannerCacheStatus(this.store, this.config, this.now, plannerSessionId);
  }

  getBuilderWarmRemainingSeconds(builderSessionId: string): number {
    return computeBuilderWarmRemainingSeconds(this.store, this.builders, this.config, this.now, builderSessionId);
  }

  async sweep(): Promise<void> {
    if (this.stopped) return;
    await sweepBuildersAndKeepalive({
      store: this.store,
      builders: this.builders,
      keepaliveStates: this.keepaliveStates,
      config: this.config,
      now: this.now,
      closeBuilderSession: (sessionId) => this.closeBuilderSession(sessionId),
      sendKeepalivePrompt: (sessionId, text, attachments) => this.client.sendPrompt(sessionId, text, attachments),
    });
  }

  updateConfig(config: OrchestratorConfig): void {
    const next = normalizeOrchestratorConfig(config);
    this.config = next;

    if (!next.enabled) {
      this.clearSweepTimer();
      this.settleCancelledQueuedItems(this.queue.removeAll(), "Delegation cancelled while queued");
      this.maybeReleaseIdleServer();
      return;
    }

    if (!this.stopped) {
      this.ensureSweepTimer();
    }
    if (this.mcpServer) {
      this.mcpServer.updateToolOptions(this.buildToolOptions());
    } else if (!this.stopped) {
      void this.ensureServerStarted().catch(() => {});
    }
    this.drainQueue();
  }

  updateAvailableModels(models: readonly AvailableModel[]): void {
    const ids = [...new Set(models.map((m) => m.modelId).filter((id) => id.length > 0))];
    if (ids.length === 0) return;
    this.availableModelIds = ids;
    this.mcpServer?.updateToolOptions({ availableModels: ids });
  }

  async cancelChildrenOf(parentSessionId: string): Promise<void> {
    this.cancelQueuedForParent(parentSessionId);
    const cancels: Promise<void>[] = [];
    for (const delegation of this.activeDelegations) {
      if (delegation.parentSessionId !== parentSessionId) continue;
      delegation.cancelled = true;
      if (delegation.taskId) {
        this.tasks.settleTask(
          delegation.taskId,
          "cancelled",
          {
            status: "cancelled",
            task_id: delegation.taskId,
            ...(delegation.childSessionId ? { session_id: delegation.childSessionId } : {}),
            reusable_for_seconds: 0,
            summary: "",
            files_changed: [],
          },
          this.now(),
        );
      }
      if (delegation.childSessionId) {
        cancels.push(this.client.cancelTurn(delegation.childSessionId).catch(() => {}));
      }
    }
    if (cancels.length > 0) {
      await Promise.allSettled(cancels);
    }
  }

  async closeChildrenOf(parentSessionId: string): Promise<void> {
    this.tasks.disposeParent(parentSessionId);
    await this.cancelChildrenOf(parentSessionId);
    const children: BuilderRecord[] = [];
    for (const record of this.builders.values()) {
      if (record.parentSessionId === parentSessionId) {
        children.push(record);
      }
    }
    for (const child of children) {
      this.builders.delete(child.sessionId);
    }
    if (children.length > 0) {
      await Promise.allSettled(
        children.map((child) =>
          this.client
            .closeSession(child.sessionId)
            .catch(() => {})
            .finally(() => {
              this.store.removeSession(child.sessionId);
            }),
        ),
      );
    }
  }

  cancelAllDelegations(): void {
    this.tasks.disposeAll();
    this.settleCancelledQueuedItems(this.queue.removeAll(), "Delegation cancelled while queued");
    for (const delegation of this.activeDelegations) {
      delegation.cancelled = true;
    }
  }

  resume(): void {
    this.stopped = false;
    if (this.config.enabled) this.ensureSweepTimer();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearSweepTimer();
    this.cancelAllDelegations();
    this.builders.clear();
    this.keepaliveStates.clear();
    this.links.reset();

    const pending = this.startPromise;
    this.startPromise = null;
    if (pending) {
      try {
        const started = await pending;
        await started.close();
      } catch {
        // Ignore startup errors during teardown.
      }
    }
    const server = this.mcpServer;
    this.mcpServer = null;
    if (server) {
      await server.close();
    }
    if (this.closingServers.size > 0) {
      await Promise.allSettled([...this.closingServers]);
    }
  }

  private hasLiveBridgeNeeds(): boolean {
    return this.links.hasLiveSlots() || this.activeDelegations.size > 0;
  }

  private closeServerInBackground(server: OrchestratorMcpServer): void {
    const closing = server.close().catch(() => {});
    this.closingServers.add(closing);
    void closing.finally(() => {
      this.closingServers.delete(closing);
    });
  }

  private maybeReleaseIdleServer(): void {
    if (this.config.enabled && !this.stopped) return;
    if (this.hasLiveBridgeNeeds()) return;
    if (!this.mcpServer) return;
    const srv = this.mcpServer;
    this.mcpServer = null;
    this.closeServerInBackground(srv);
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer !== null || this.stopped) return;
    this.sweepTimer = setInterval(() => {
      void this.sweep();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  private clearSweepTimer(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private async closeBuilderSession(sessionId: string): Promise<void> {
    this.builders.delete(sessionId);
    try {
      await this.client.closeSession(sessionId);
    } finally {
      this.store.removeSession(sessionId);
    }
  }

  private buildToolOptions(): DelegateTaskToolOptions {
    return {
      builderModel: this.config.builder.model ?? "default",
      builderEffort: this.config.builder.effort ?? "medium",
      maxParallel: this.config.maxParallel,
      availableModels: this.availableModelIds,
    };
  }

  private async ensureServerStarted(): Promise<OrchestratorMcpServer> {
    if (this.mcpServer) return this.mcpServer;
    if (this.startPromise) return this.startPromise;

    const server = new OrchestratorMcpServer({
      toolOptions: this.buildToolOptions(),
      onDelegateTask: (parentSessionId, args) => this.handleDelegateTask(parentSessionId, args),
      onTaskStatus: (parentSessionId, args) => this.handleTaskStatus(parentSessionId, args),
      onTaskCancel: (parentSessionId, args) => this.handleTaskCancel(parentSessionId, args),
      onEvent: (event) => {
        if (this.mcpServer === server) this.links.onBridgeEvent(event);
        try {
          this.onBridgeEvent?.(event);
        } catch {
          // The debug log never touches the bridge.
        }
      },
      onTokenIssued: (token) => {
        try {
          this.onBridgeSecret?.(token);
        } catch {
          // The debug log never touches the bridge.
        }
      },
    });

    const promise = server.start().then(() => {
      if (this.stopped || (!this.config.enabled && !this.hasLiveBridgeNeeds())) {
        this.closeServerInBackground(server);
        throw new Error("Orchestrator MCP server stopped before startup completed");
      }
      this.mcpServer = server;
      server.updateToolOptions(this.buildToolOptions());
      return server;
    });
    this.startPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private settleCancelledQueuedItems(items: QueuedItem<QueuedSlotPayload>[], reason: string): void {
    for (const item of items) {
      if (item.payload.kind === "blocking") {
        item.payload.resolve(false);
      } else {
        this.tasks.settleTask(
          item.payload.taskId,
          "cancelled",
          { status: "cancelled", task_id: item.payload.taskId, error: reason },
          this.now(),
        );
      }
    }
  }

  private acquireBlockingSlot(
    parentSessionId: string,
  ): Promise<{ ok: true } | { ok: false; result: DelegateTaskResult }> {
    if (this.stopped || !this.config.enabled) {
      return Promise.resolve({
        ok: false,
        result: { status: "cancelled", error: "Delegation cancelled while queued" },
      });
    }
    if (this.activeSlots < this.config.maxParallel) {
      this.activeSlots += 1;
      return Promise.resolve({ ok: true });
    }
    let resolveWaiter!: (acquired: boolean) => void;
    const waitPromise = new Promise<boolean>((resolve) => {
      resolveWaiter = resolve;
    });
    const enqueued = this.queue.enqueue({
      parentSessionId,
      payload: { kind: "blocking", resolve: resolveWaiter },
    });
    if (!enqueued.ok) {
      return Promise.resolve({ ok: false, result: enqueued.error });
    }
    return waitPromise.then((acquired) =>
      acquired
        ? { ok: true }
        : { ok: false, result: { status: "cancelled", error: "Delegation cancelled while queued" } },
    );
  }

  private releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    this.drainQueue();
  }

  private drainQueue(): void {
    while (!this.stopped && this.config.enabled && this.activeSlots < this.config.maxParallel) {
      const next = this.queue.dequeue();
      if (!next) break;
      if (next.payload.kind === "blocking") {
        this.activeSlots += 1;
        next.payload.resolve(true);
        continue;
      }
      const task = this.tasks.getTaskForParent(next.parentSessionId, next.payload.taskId);
      if (!task || task.settled || task.disposed || !this.store.getSession(next.parentSessionId)) {
        continue;
      }
      this.activeSlots += 1;
      this.tasks.markRunning(task.taskId, this.now());
      void this.runBackgroundDelegation(task, next.payload.args);
    }
  }

  private cancelQueuedForParent(parentSessionId: string): void {
    this.settleCancelledQueuedItems(this.queue.removeForParent(parentSessionId), "Delegation cancelled while queued");
  }

  private reusableForSeconds(): number {
    return Math.floor(computeSoftCutoffMs(this.config) / 1000);
  }

  private canReuseBuilder(record: BuilderRecord | undefined, parentSessionId: string): record is BuilderRecord {
    if (!record) return false;
    if (record.parentSessionId !== parentSessionId) return false;
    if (record.cold || record.active) return false;
    const session = this.store.getSession(record.sessionId);
    if (!session || isSessionBusy(session.status) || session.pendingPermission !== null) return false;
    if (record.turns >= this.config.maxBuilderTurnsBeforeRecycle) {
      record.cold = true;
      return false;
    }
    const idleMs = this.now() - record.lastActivityAt;
    if (idleMs >= computeSoftCutoffMs(this.config)) {
      record.cold = true;
      return false;
    }
    return true;
  }

  private resolveKnownTargetModel(parentSessionId: string, args: DelegateTaskArgs): string | undefined {
    const candidate = args.session_id ? this.builders.get(args.session_id) : undefined;
    const reusable = this.canReuseBuilder(candidate, parentSessionId) ? candidate : undefined;
    const childSession = reusable ? this.store.getSession(reusable.sessionId) : undefined;
    const currentModel = childSession?.modelId || reusable?.modelId || undefined;
    return args.model ?? currentModel ?? this.config.builder.model;
  }

  private async handleDelegateTask(parentSessionId: string, args: DelegateTaskArgs): Promise<DelegateTaskResult> {
    if (!this.store.getSession(parentSessionId)) {
      return { status: "error", error: `Parent session not found: ${parentSessionId}` };
    }
    if (this.stopped || !this.config.enabled) {
      return { status: "error", error: "Custom Orchestrator is disabled" };
    }

    requireValidBuilderEffort(args.effort, this.resolveKnownTargetModel(parentSessionId, args));

    if (args.mode === "background") {
      return this.startBackgroundDelegation(parentSessionId, args);
    }

    // Keep the grant cancellable even after dequeue and before the await resumes.
    const { epoch, generation } = this.tasks.getParentGeneration(parentSessionId);
    const delegation: ActiveDelegation = {
      parentSessionId,
      parentEpoch: epoch,
      parentGeneration: generation,
      cancelled: false,
    };
    this.activeDelegations.add(delegation);
    const slot = await this.acquireBlockingSlot(parentSessionId);
    if (!slot.ok) {
      this.activeDelegations.delete(delegation);
      this.maybeReleaseIdleServer();
      return slot.result;
    }

    return this.runDelegation(delegation, args);
  }

  private startBackgroundDelegation(parentSessionId: string, args: DelegateTaskArgs): DelegateTaskResult {
    const now = this.now();
    if (this.activeSlots < this.config.maxParallel) {
      this.activeSlots += 1;
      const task = this.tasks.createTask(parentSessionId, args.task, "running", now);
      void this.runBackgroundDelegation(task, args);
      return {
        status: "running",
        task_id: task.taskId,
      };
    }

    const capacity = this.queue.checkCapacity(parentSessionId);
    if (!capacity.ok) {
      return capacity.error;
    }

    const task = this.tasks.createTask(parentSessionId, args.task, "queued", now);
    this.queue.enqueue({
      parentSessionId,
      taskId: task.taskId,
      payload: { kind: "background", taskId: task.taskId, args },
    });
    return {
      status: "queued",
      task_id: task.taskId,
    };
  }

  private async runBackgroundDelegation(task: BackgroundTaskRecord, args: DelegateTaskArgs): Promise<void> {
    let result: DelegateTaskResult;
    try {
      const delegation: ActiveDelegation = {
        parentSessionId: task.parentSessionId,
        cancelled: false,
        taskId: task.taskId,
        parentEpoch: task.parentEpoch,
        parentGeneration: task.parentGeneration,
      };
      this.activeDelegations.add(delegation);
      result = await this.runDelegation(delegation, args);
    } catch (err) {
      result = { status: "error", error: errorMessage(err) };
    }
    const terminalStatus: TerminalTaskStatus =
      result.status === "completed" ||
      result.status === "cancelled" ||
      result.status === "escalated" ||
      result.status === "error"
        ? result.status
        : "error";
    this.tasks.settleTask(task.taskId, terminalStatus, result, this.now());
  }

  private handleTaskStatus(parentSessionId: string, args: TaskStatusArgs): DelegateTaskResult {
    const task = this.tasks.getTaskForParent(parentSessionId, args.task_id);
    if (!task) {
      return {
        status: "error",
        code: "task_not_found",
        task_id: args.task_id,
        error: "Task not found or no longer available",
      };
    }
    if (task.status === "queued") {
      return {
        status: "queued",
        task_id: task.taskId,
        created_at: task.createdAt,
      };
    }
    if (task.status === "running") {
      return {
        status: "running",
        task_id: task.taskId,
        ...(task.childSessionId ? { session_id: task.childSessionId } : {}),
        started_at: task.startedAt,
      };
    }
    const base = task.terminalResult ?? { status: task.status, task_id: task.taskId };
    let reusableSeconds = 0;
    if (
      typeof base.session_id === "string" &&
      task.status !== "cancelled" &&
      task.status !== "escalated" &&
      this.canReuseBuilder(this.builders.get(base.session_id), parentSessionId)
    ) {
      reusableSeconds = this.getBuilderWarmRemainingSeconds(base.session_id);
    }
    return {
      ...base,
      task_id: task.taskId,
      reusable_for_seconds: reusableSeconds,
      completed_at: task.completedAt,
    };
  }

  private async handleTaskCancel(parentSessionId: string, args: TaskCancelArgs): Promise<DelegateTaskResult> {
    const task = this.tasks.getTaskForParent(parentSessionId, args.task_id);
    if (!task) {
      return {
        status: "error",
        code: "task_not_found",
        task_id: args.task_id,
        error: "Task not found or no longer available",
      };
    }
    if (task.settled) {
      return {
        status: task.status,
        task_id: task.taskId,
        cancelled: false,
        already_finished: true,
      };
    }
    if (task.status === "queued") {
      this.queue.removeByTaskId(task.taskId);
      this.tasks.settleTask(
        task.taskId,
        "cancelled",
        { status: "cancelled", task_id: task.taskId, error: "Task cancelled while queued" },
        this.now(),
      );
      return {
        status: "cancelled",
        task_id: task.taskId,
        cancelled: true,
      };
    }

    let childId = task.childSessionId;
    for (const delegation of this.activeDelegations) {
      if (delegation.taskId !== task.taskId) continue;
      delegation.cancelled = true;
      childId ??= delegation.childSessionId;
    }
    this.tasks.settleTask(
      task.taskId,
      "cancelled",
      {
        status: "cancelled",
        task_id: task.taskId,
        ...(childId ? { session_id: childId } : {}),
        reusable_for_seconds: 0,
        summary: "",
        files_changed: [],
      },
      this.now(),
    );
    if (childId) {
      await this.client.cancelTurn(childId).catch(() => {});
    }
    return {
      status: "cancelled",
      task_id: task.taskId,
      cancelled: true,
    };
  }

  private async runDelegation(delegation: ActiveDelegation, args: DelegateTaskArgs): Promise<DelegateTaskResult> {
    const { parentSessionId } = delegation;
    let slotReleased = false;
    const releaseSlotOnce = () => {
      if (slotReleased) return;
      slotReleased = true;
      this.releaseSlot();
    };

    return executeBuilderDelegation(parentSessionId, args, delegation, {
      store: this.store,
      client: this.client,
      builders: this.builders,
      getConfig: () => this.config,
      isStopped: () => this.stopped,
      now: this.now,
      maxSummaryChars: this.limits.maxSummaryChars,
      reusableForSeconds: () => this.reusableForSeconds(),
      canReuseBuilder: (candidate, pid) => this.canReuseBuilder(candidate, pid),
      isStaleParent: () =>
        !this.tasks.isCurrentGeneration(parentSessionId, delegation.parentEpoch, delegation.parentGeneration),
      onAttachChildSession: (childSessionId) => {
        if (delegation.taskId) {
          this.tasks.attachChildSession(delegation.taskId, childSessionId);
        }
      },
      closeBuilderSession: (sessionId) => this.closeBuilderSession(sessionId),
      onFinally: () => {
        this.activeDelegations.delete(delegation);
        releaseSlotOnce();
        this.maybeReleaseIdleServer();
      },
    });
  }
}
