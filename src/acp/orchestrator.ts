import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import {
  asBuilderSessionId,
  asPlannerSessionId,
  parseSessionId,
  requireSlotId,
  type AbsolutePath,
  type BuilderSessionId,
  type PlannerSessionId,
  type SessionId,
  type SlotId,
  type TaskId,
} from "../domain/ids.js";
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  normalizeOrchestratorConfig,
  type OrchestratorConfig,
} from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import { defaultSessionDiagnostics, type SessionDiagnostics } from "../store/session-invariants.js";
import type { AvailableModel, BackgroundTaskSummary, PromptAttachments } from "../types/acp.js";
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
import { orchestratorViolation, type SlotGrant } from "./orchestrator-invariants.js";
import {
  computeSoftCutoffMs,
  getBuilderWarmRemainingSeconds as computeBuilderWarmRemainingSeconds,
  getPlannerCacheStatus as computePlannerCacheStatus,
  sweepBuildersAndKeepalive,
  type PlannerCacheStatus,
  type PlannerKeepaliveState,
} from "./orchestrator-reaper.js";
import {
  canReuseBuilderRecord,
  executeBuilderDelegation,
  requireValidBuilderEffort,
  resolveKnownBuilderTargetModel,
  type ActiveDelegation,
} from "./orchestrator-runner.js";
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
  sessionId: BuilderSessionId;
  parentSessionId: PlannerSessionId;
  modelId: string;
  effort: string;
  turns: number;
  consecutiveFailures: number;
  lastActivityAt: number;
  cold: boolean;
  active: boolean;
  activeRunToken?: symbol;
}

export interface OrchestratorClientBridge extends SessionSettingsClient {
  createBuilderSession(cwd: AbsolutePath): Promise<BuilderSessionId>;
  sendPrompt(sessionId: SessionId, text: string, attachments?: PromptAttachments): Promise<void>;
  cancelTurn(sessionId: SessionId): Promise<void>;
  closeSession(sessionId: SessionId): Promise<void>;
}

export interface OrchestratorManagerOptions extends SessionDiagnostics {
  store: SessionStore;
  client: OrchestratorClientBridge;
  config?: OrchestratorConfig;
  taskLimits?: Partial<OrchestratorTaskLimits>;
  now?: () => number;
  onBridgeEvent?: (event: McpBridgeEvent) => void;
  onBridgeSecret?: (secret: string) => void;
}

type QueuedSlotPayload =
  | { kind: "blocking"; delegation: ActiveDelegation; resolve: (grant: SlotGrant | null) => void }
  | { kind: "background"; taskId: TaskId; args: DelegateTaskArgs };

export class OrchestratorManager {
  private readonly reportViolation: SessionDiagnostics["onInvariantViolation"];
  private reporting = false;
  private readonly store: SessionStore;
  private readonly client: OrchestratorClientBridge;
  private readonly now: () => number;
  private config: OrchestratorConfig;
  private mcpServer: OrchestratorMcpServer | null = null;
  private startPromise: Promise<OrchestratorMcpServer> | null = null;
  private readonly closingServers = new Set<Promise<void>>();
  private availableModelIds: string[] = [];
  private slotSeq = 0;
  private grantSeq = 0;
  private stopped = false;

  private readonly builders = new Map<BuilderSessionId, BuilderRecord>();
  private readonly keepaliveStates = new Map<PlannerSessionId, PlannerKeepaliveState>();
  private readonly activeDelegations = new Set<ActiveDelegation>();
  private readonly activeGrants = new Set<SlotGrant>();
  private readonly limits: OrchestratorTaskLimits;
  private readonly queue: FairBoundedQueue<QueuedSlotPayload>;
  private readonly tasks: BackgroundTaskRegistry;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private activeSlots = 0;
  private readonly links: OrchestratorLinkTracker;
  private readonly onBridgeEvent: ((event: McpBridgeEvent) => void) | undefined;
  private readonly onBridgeSecret: ((secret: string) => void) | undefined;

  constructor(options: OrchestratorManagerOptions) {
    const { onInvariantViolation = defaultSessionDiagnostics.onInvariantViolation } = options;
    this.reportViolation = onInvariantViolation;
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

  assertInvariants(): void {
    const message = this.findViolation();
    if (message) throw new Error(message);
  }

  private findViolation(): string | undefined {
    return orchestratorViolation({
      activeSlots: this.activeSlots,
      activeGrants: this.activeGrants,
      activeDelegations: this.activeDelegations,
      builders: this.builders,
      queue: this.queue.snapshot(),
      tasks: this.tasks.snapshot(),
      stopped: this.stopped,
    });
  }

  private reportViolationMessage(message: string): void {
    if (!this.reportViolation || this.reporting) return;
    this.reporting = true;
    try {
      this.reportViolation(message);
    } finally {
      this.reporting = false;
    }
  }

  private checkInvariants(): void {
    if (!this.reportViolation || this.reporting) return;
    const message = this.findViolation();
    if (message) this.reportViolationMessage(message);
  }

  getConfig(): OrchestratorConfig {
    return this.config;
  }

  getTaskLimits(): OrchestratorTaskLimits {
    return this.limits;
  }

  getBackgroundTasks(parentSessionId?: SessionId): BackgroundTaskSummary[] {
    return this.tasks.listSummaries(parentSessionId);
  }

  onBackgroundTaskEvent(listener: (event: BackgroundTaskEvent) => void): () => void {
    return this.tasks.subscribe(listener);
  }

  getBuilders(): BuilderRecord[] {
    return Array.from(this.builders.values(), (record) => ({ ...record }));
  }

  getBuildersForParent(parentSessionId: PlannerSessionId): BuilderRecord[] {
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

  resolveBuilderSessionId(sessionId: SessionId): BuilderSessionId | null {
    const session = this.store.getSession(sessionId);
    if (session) {
      return asBuilderSessionId(session.sessionId, session.role);
    }
    const meta = this.store.getSessionLocalMeta(sessionId);
    return asBuilderSessionId(sessionId, meta?.role);
  }

  resolvePlannerSessionId(sessionId: SessionId): PlannerSessionId | null {
    const session = this.store.getSession(sessionId);
    if (session) {
      return asPlannerSessionId(session.sessionId, session.role);
    }
    const meta = this.store.getSessionLocalMeta(sessionId);
    return asPlannerSessionId(sessionId, meta?.role);
  }

  isBuilderSession(sessionId: SessionId): boolean {
    if (this.resolveBuilderSessionId(sessionId) !== null) return true;
    for (const key of this.builders.keys()) {
      if (key === sessionId) return true;
    }
    return false;
  }

  isPlannerSession(sessionId: SessionId): boolean {
    return this.resolvePlannerSessionId(sessionId) !== null;
  }

  async getMcpServersForNewSession(): Promise<{
    slotId: SlotId | undefined;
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
    const slotId = requireSlotId(`slot-${this.slotSeq}`, "slotId");
    this.links.begin(slotId);
    return {
      slotId,
      mcpServers: [server.buildMcpServerEntry(slotId)],
    };
  }

  bindParentSession(slotId: SlotId | undefined, sessionId: PlannerSessionId): void {
    if (!slotId || !this.mcpServer) return;
    const replaced = this.links.bind(slotId, sessionId);
    if (replaced === null) return;
    for (const oldSlot of replaced) {
      this.mcpServer.unbindSlot(oldSlot);
    }
    this.mcpServer.bindSession(slotId, sessionId);
  }

  getLink(sessionId: SessionId): OrchestratorLink | undefined {
    return this.links.get(sessionId);
  }

  resetLinks(): void {
    this.mcpServer?.clearSessionBindings();
    this.links.reset();
    this.maybeReleaseIdleServer();
  }

  registerParentSession(sessionId: PlannerSessionId): void {
    if (this.config.enabled || this.links.get(sessionId) !== undefined) {
      this.store.setSessionRole(sessionId, "planner");
    }
  }

  detachSession(sessionId: SessionId): void {
    this.mcpServer?.unbindSession(sessionId);
    this.links.dropSession(sessionId);
    this.maybeReleaseIdleServer();
  }

  unbindSlot(slotId: SlotId): void {
    this.mcpServer?.unbindSlot(slotId);
    this.links.dropSlot(slotId);
    this.maybeReleaseIdleServer();
  }

  unbindSession(sessionId: SessionId): void {
    this.mcpServer?.unbindSession(sessionId);
    this.links.dropSession(sessionId);
    for (const builderId of this.builders.keys()) {
      if (builderId === sessionId) {
        this.builders.delete(builderId);
        break;
      }
    }
    for (const plannerId of this.keepaliveStates.keys()) {
      if (plannerId === sessionId) {
        this.keepaliveStates.delete(plannerId);
        break;
      }
    }
    this.tasks.disposeParent(sessionId);
    this.cancelQueuedForParent(sessionId);
    for (const delegation of this.activeDelegations) {
      if (delegation.childSessionId === sessionId || delegation.parentSessionId === sessionId) {
        delegation.cancelled = true;
      }
    }
    this.maybeReleaseIdleServer();
    this.checkInvariants();
  }

  async resetParentSession(parentSessionId: SessionId): Promise<void> {
    this.tasks.disposeParent(parentSessionId);
    await this.cancelChildrenOf(parentSessionId);
  }

  noteRealPromptActivity(sessionId: SessionId): void {
    for (const [plannerId, state] of this.keepaliveStates) {
      if (plannerId === sessionId) {
        state.attempts = 0;
        delete state.lastAttemptAt;
        break;
      }
    }
  }

  getPlannerCacheStatus(plannerSessionId: PlannerSessionId): PlannerCacheStatus {
    return computePlannerCacheStatus(this.store, this.config, this.now, plannerSessionId);
  }

  getBuilderWarmRemainingSeconds(builderSessionId: BuilderSessionId): number {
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
      this.checkInvariants();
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

  async cancelChildrenOf(parentSessionId: SessionId): Promise<void> {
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
    this.checkInvariants();
  }

  async closeChildrenOf(parentSessionId: SessionId): Promise<void> {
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
    this.checkInvariants();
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
      } catch {}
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

  private async closeBuilderSession(sessionId: BuilderSessionId): Promise<void> {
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
        } catch {}
      },
      onTokenIssued: (token) => {
        try {
          this.onBridgeSecret?.(token);
        } catch {}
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

  private issueGrant(
    parentSessionId: PlannerSessionId,
    kind: "blocking" | "background",
    delegation: ActiveDelegation,
    taskId?: TaskId,
  ): SlotGrant {
    if (this.stopped || !this.config.enabled) {
      this.reportViolationMessage("Cannot issue a slot grant while stopped or disabled");
    } else if (this.activeSlots >= this.config.maxParallel) {
      this.reportViolationMessage("Cannot issue a slot grant at or above maxParallel");
    }
    const grant: SlotGrant = {
      id: ++this.grantSeq,
      parentSessionId,
      kind,
      ...(taskId ? { taskId } : {}),
      delegation,
      released: false,
    };
    delegation.grant = grant;
    this.activeGrants.add(grant);
    this.activeSlots += 1;
    return grant;
  }

  private releaseGrantWithoutDrain(grant: SlotGrant): void {
    if (grant.released || !this.activeGrants.has(grant)) {
      this.reportViolationMessage("Slot grant released more than once");
      return;
    }
    if (this.activeSlots <= 0) {
      this.reportViolationMessage("Active slot count cannot be negative");
    }
    grant.released = true;
    if (grant.delegation?.grant === grant) {
      delete grant.delegation.grant;
    }
    this.activeGrants.delete(grant);
    this.activeSlots = Math.max(0, this.activeSlots - 1);
  }

  private settleCancelledQueuedItems(items: QueuedItem<QueuedSlotPayload>[], reason: string): void {
    for (const item of items) {
      if (item.payload.kind === "blocking") {
        item.payload.delegation.cancelled = true;
        this.activeDelegations.delete(item.payload.delegation);
        item.payload.resolve(null);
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
    parentSessionId: PlannerSessionId,
    delegation: ActiveDelegation,
  ): Promise<{ ok: true; grant: SlotGrant } | { ok: false; result: DelegateTaskResult }> {
    if (this.stopped || !this.config.enabled) {
      return Promise.resolve({
        ok: false,
        result: { status: "cancelled", error: "Delegation cancelled while queued" },
      });
    }
    if (this.activeSlots < this.config.maxParallel) {
      this.activeDelegations.add(delegation);
      const grant = this.issueGrant(parentSessionId, "blocking", delegation);
      this.checkInvariants();
      return Promise.resolve({ ok: true, grant });
    }
    let resolveWaiter!: (grant: SlotGrant | null) => void;
    const waitPromise = new Promise<SlotGrant | null>((resolve) => {
      resolveWaiter = resolve;
    });
    const enqueued = this.queue.enqueue({
      parentSessionId,
      payload: { kind: "blocking", delegation, resolve: resolveWaiter },
    });
    if (!enqueued.ok) {
      return Promise.resolve({ ok: false, result: enqueued.error });
    }
    this.activeDelegations.add(delegation);
    this.checkInvariants();
    return waitPromise.then((grant) =>
      grant
        ? { ok: true, grant }
        : { ok: false, result: { status: "cancelled", error: "Delegation cancelled while queued" } },
    );
  }

  private drainQueue(): void {
    while (!this.stopped && this.config.enabled && this.activeSlots < this.config.maxParallel) {
      const next = this.queue.dequeue();
      if (!next) break;
      if (next.payload.kind === "blocking") {
        const grant = this.issueGrant(next.parentSessionId, "blocking", next.payload.delegation);
        next.payload.resolve(grant);
        continue;
      }
      const task = this.tasks.getTaskForParent(next.parentSessionId, next.payload.taskId);
      if (!task || task.settled || task.disposed) {
        continue;
      }
      const parent = this.store.getSession(next.parentSessionId);
      if (!parent || asPlannerSessionId(parent.sessionId, parent.role) === null) {
        this.tasks.settleTask(
          task.taskId,
          "cancelled",
          { status: "cancelled", task_id: task.taskId, error: "Parent session is no longer active" },
          this.now(),
        );
        continue;
      }
      const delegation: ActiveDelegation = {
        parentSessionId: task.parentSessionId,
        cancelled: false,
        taskId: task.taskId,
        parentEpoch: task.parentEpoch,
        parentGeneration: task.parentGeneration,
      };
      const grant = this.issueGrant(task.parentSessionId, "background", delegation, task.taskId);
      this.activeDelegations.add(delegation);
      this.tasks.markRunning(task.taskId, this.now());
      void this.runBackgroundDelegation(task, next.payload.args, delegation, grant);
    }
    this.checkInvariants();
  }

  private cancelQueuedForParent(parentSessionId: SessionId): void {
    this.settleCancelledQueuedItems(this.queue.removeForParent(parentSessionId), "Delegation cancelled while queued");
  }

  private reusableForSeconds(): number {
    return Math.floor(computeSoftCutoffMs(this.config) / 1000);
  }

  private canReuseBuilder(
    record: BuilderRecord | undefined,
    parentSessionId: PlannerSessionId,
  ): record is BuilderRecord {
    return canReuseBuilderRecord(record, parentSessionId, this.store, this.config, this.now);
  }

  private resolveKnownTargetModel(parentSessionId: PlannerSessionId, args: DelegateTaskArgs): string | undefined {
    return resolveKnownBuilderTargetModel(parentSessionId, args, this.builders, this.store, this.config, this.now);
  }

  private async handleDelegateTask(
    rawParentSessionId: PlannerSessionId,
    args: DelegateTaskArgs,
  ): Promise<DelegateTaskResult> {
    const parentSession = this.store.getSession(rawParentSessionId);
    if (!parentSession) {
      return { status: "error", error: `Parent session not found: ${rawParentSessionId}` };
    }
    const parentSessionId = asPlannerSessionId(parentSession.sessionId, parentSession.role);
    if (parentSessionId === null) {
      return { status: "error", error: `Parent session is no longer a planner: ${rawParentSessionId}` };
    }
    if (this.stopped || !this.config.enabled) {
      return { status: "error", error: "Custom Orchestrator is disabled" };
    }

    requireValidBuilderEffort(args.effort, this.resolveKnownTargetModel(parentSessionId, args));

    if (args.mode === "background") {
      return this.startBackgroundDelegation(parentSessionId, args);
    }

    const { epoch, generation } = this.tasks.getParentGeneration(parentSessionId);
    const delegation: ActiveDelegation = {
      parentSessionId,
      parentEpoch: epoch,
      parentGeneration: generation,
      cancelled: false,
    };
    const slot = await this.acquireBlockingSlot(parentSessionId, delegation);
    if (!slot.ok) {
      this.activeDelegations.delete(delegation);
      this.maybeReleaseIdleServer();
      this.checkInvariants();
      return slot.result;
    }

    return this.runDelegation(delegation, args, slot.grant);
  }

  private startBackgroundDelegation(parentSessionId: PlannerSessionId, args: DelegateTaskArgs): DelegateTaskResult {
    const now = this.now();
    const taskId = this.tasks.allocateTaskId();
    if (this.activeSlots < this.config.maxParallel) {
      const task = this.tasks.createTask(taskId, parentSessionId, args.task, "running", now);
      const delegation: ActiveDelegation = {
        parentSessionId: task.parentSessionId,
        cancelled: false,
        taskId: task.taskId,
        parentEpoch: task.parentEpoch,
        parentGeneration: task.parentGeneration,
      };
      const grant = this.issueGrant(parentSessionId, "background", delegation, task.taskId);
      this.activeDelegations.add(delegation);
      this.tasks.markRunning(task.taskId, now);
      void this.runBackgroundDelegation(task, args, delegation, grant);
      this.checkInvariants();
      return {
        status: "running",
        task_id: task.taskId,
      };
    }

    const enqueued = this.queue.enqueue({
      parentSessionId,
      taskId,
      payload: { kind: "background", taskId, args },
    });
    if (!enqueued.ok) return enqueued.error;
    this.tasks.createTask(taskId, parentSessionId, args.task, "queued", now);
    this.checkInvariants();
    return { status: "queued", task_id: taskId };
  }

  private async runBackgroundDelegation(
    task: BackgroundTaskRecord,
    args: DelegateTaskArgs,
    delegation: ActiveDelegation,
    grant: SlotGrant,
  ): Promise<void> {
    try {
      await this.runDelegation(delegation, args, grant, (result) => {
        const terminalStatus: TerminalTaskStatus =
          result.status === "completed" ||
          result.status === "cancelled" ||
          result.status === "escalated" ||
          result.status === "error"
            ? result.status
            : "error";
        this.tasks.settleTask(task.taskId, terminalStatus, result, this.now());
      });
    } catch {}
  }

  private handleTaskStatus(rawParentSessionId: PlannerSessionId, args: TaskStatusArgs): DelegateTaskResult {
    const parentSession = this.store.getSession(rawParentSessionId);
    const parentSessionId = parentSession ? asPlannerSessionId(parentSession.sessionId, parentSession.role) : null;
    const task = parentSessionId ? this.tasks.getTaskForParent(parentSessionId, args.task_id) : undefined;
    if (!parentSessionId || !task) {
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
    const parsedBaseSession = parseSessionId(base.session_id);
    const baseSession = parsedBaseSession ? this.store.getSession(parsedBaseSession) : undefined;
    const baseBuilderId = baseSession ? asBuilderSessionId(baseSession.sessionId, baseSession.role) : null;
    if (
      baseBuilderId !== null &&
      task.status !== "cancelled" &&
      task.status !== "escalated" &&
      this.canReuseBuilder(this.builders.get(baseBuilderId), parentSessionId)
    ) {
      reusableSeconds = this.getBuilderWarmRemainingSeconds(baseBuilderId);
    }
    return {
      ...base,
      task_id: task.taskId,
      reusable_for_seconds: reusableSeconds,
      completed_at: task.completedAt,
    };
  }

  private async handleTaskCancel(
    rawParentSessionId: PlannerSessionId,
    args: TaskCancelArgs,
  ): Promise<DelegateTaskResult> {
    const parentSession = this.store.getSession(rawParentSessionId);
    const parentSessionId = parentSession ? asPlannerSessionId(parentSession.sessionId, parentSession.role) : null;
    const task = parentSessionId ? this.tasks.getTaskForParent(parentSessionId, args.task_id) : undefined;
    if (!parentSessionId || !task) {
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
      this.checkInvariants();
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
    this.checkInvariants();
    if (childId) {
      await this.client.cancelTurn(childId).catch(() => {});
    }
    return {
      status: "cancelled",
      task_id: task.taskId,
      ...(childId ? { session_id: childId } : {}),
      cancelled: true,
    };
  }

  private async runDelegation(
    delegation: ActiveDelegation,
    args: DelegateTaskArgs,
    grant: SlotGrant,
    onSettled?: (result: DelegateTaskResult) => void,
  ): Promise<DelegateTaskResult> {
    const { parentSessionId } = delegation;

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
      onFinally: (result) => {
        this.activeDelegations.delete(delegation);
        this.releaseGrantWithoutDrain(grant);
        onSettled?.(result ?? { status: "error", error: "Delegation ended without a result" });
        this.drainQueue();
        this.maybeReleaseIdleServer();
        this.checkInvariants();
      },
    });
  }
}
