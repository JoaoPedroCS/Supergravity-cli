import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  normalizeOrchestratorConfig,
  type OrchestratorConfig,
} from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import { isSessionBusy } from "../store/session-transitions.js";
import type { AvailableModel, PromptAttachments, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import {
  HYDROGEN_MODEL_RE,
  OrchestratorMcpServer,
  type DelegateTaskArgs,
  type DelegateTaskResult,
  type DelegateTaskToolOptions,
  type McpBridgeEvent,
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
import { applySessionSettings, type SessionSettingsClient } from "./session-settings.js";

export type { PlannerCacheStatus };

const MAX_SUMMARY_CHARS = 2000;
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
  now?: () => number;
  /** Bridge events, for the `--debug` log. A throwing sink is ignored. */
  onBridgeEvent?: (event: McpBridgeEvent) => void;
  /** The bridge token, as soon as a bridge exists, so the debug log can scrub it. */
  onBridgeSecret?: (secret: string) => void;
}

interface QueuedDelegation {
  parentSessionId: string;
  resolve: (acquired: boolean) => void;
}

interface ActiveDelegation {
  parentSessionId: string;
  childSessionId?: string;
  cancelled: boolean;
}

function truncateSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_SUMMARY_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

function extractChangedFiles(toolCalls: readonly ToolCallRecord[]): string[] {
  const files = new Set<string>();
  for (const tc of toolCalls) {
    for (const p of tc.diffPaths ?? []) {
      if (p) files.add(p);
    }
    for (const diff of tc.diffs ?? []) {
      if (diff.path) files.add(diff.path);
    }
    if (tc.kind === "edit" || tc.kind === "delete" || tc.kind === "move") {
      for (const loc of tc.locations) {
        if (loc) files.add(loc);
      }
    }
  }
  return [...files];
}

function inspectTurnFailure(toolCalls: readonly ToolCallRecord[]): string | null {
  let lastFailedTool: ToolCallRecord | null = null;
  let failingExecute: ToolCallRecord | null = null;

  for (const tc of toolCalls) {
    if (tc.status === "failed") {
      lastFailedTool = tc;
    }
    const isExecute = tc.kind === "execute" || tc.exitCode !== undefined;
    if (!isExecute) continue;

    if (tc.exitCode !== undefined && tc.exitCode !== 0) {
      failingExecute = tc;
    } else if (tc.status === "failed") {
      failingExecute = tc;
    } else if (tc.status === "completed" && (tc.exitCode === undefined || tc.exitCode === 0)) {
      failingExecute = null;
    }
  }

  if (failingExecute) {
    const label = failingExecute.title || failingExecute.name || "Command";
    const suffix = failingExecute.exitCode !== undefined ? ` (exit code ${failingExecute.exitCode})` : "";
    return `${label} failed${suffix}`;
  }
  if (lastFailedTool && lastFailedTool.kind !== "execute" && lastFailedTool.exitCode === undefined) {
    const label = lastFailedTool.title || lastFailedTool.name || "Tool call";
    return `${label} failed`;
  }
  return null;
}

function findLatestAssistantEntry(entries: readonly TranscriptEntry[], fromIndex: number): TranscriptEntry | undefined {
  for (let i = entries.length - 1; i >= fromIndex; i -= 1) {
    const entry = entries[i];
    if (entry && entry.role === "assistant") {
      return entry;
    }
  }
  return undefined;
}

function requireValidBuilderEffort(effort: DelegateTaskArgs["effort"], model: string | undefined): void {
  if (effort === "xhigh" && model && HYDROGEN_MODEL_RE.test(model)) {
    throw new Error("never use xhigh on hydrogen; escalate to neon (medium) instead");
  }
}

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
  private readonly queue: QueuedDelegation[] = [];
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
    this.links = new OrchestratorLinkTracker((sessionId, link) => this.store.setOrchestratorLink(sessionId, link));
    this.config = normalizeOrchestratorConfig(options.config ?? DEFAULT_ORCHESTRATOR_CONFIG);
    if (this.config.enabled) {
      this.ensureSweepTimer();
    }
  }

  getConfig(): OrchestratorConfig {
    return this.config;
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
    for (const delegation of this.activeDelegations) {
      if (delegation.childSessionId === sessionId) {
        delegation.cancelled = true;
      }
    }
    this.maybeReleaseIdleServer();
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
      while (this.queue.length > 0) {
        this.queue.shift()!.resolve(false);
      }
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
      if (delegation.childSessionId) {
        cancels.push(this.client.cancelTurn(delegation.childSessionId).catch(() => {}));
      }
    }
    if (cancels.length > 0) {
      await Promise.allSettled(cancels);
    }
  }

  async closeChildrenOf(parentSessionId: string): Promise<void> {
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
    while (this.queue.length > 0) {
      this.queue.shift()!.resolve(false);
    }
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
      onEvent: (event) => {
        this.links.onBridgeEvent(event);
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

  private acquireSlot(parentSessionId: string): Promise<boolean> {
    if (this.stopped || !this.config.enabled) return Promise.resolve(false);
    if (this.activeSlots < this.config.maxParallel) {
      this.activeSlots += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.queue.push({ parentSessionId, resolve });
    });
  }

  private releaseSlot(): void {
    this.activeSlots = Math.max(0, this.activeSlots - 1);
    this.drainQueue();
  }

  private drainQueue(): void {
    while (
      !this.stopped &&
      this.config.enabled &&
      this.activeSlots < this.config.maxParallel &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift()!;
      this.activeSlots += 1;
      next.resolve(true);
    }
  }

  private cancelQueuedForParent(parentSessionId: string): void {
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i]!.parentSessionId === parentSessionId) {
        const [removed] = this.queue.splice(i, 1);
        removed?.resolve(false);
      }
    }
  }

  private reusableForSeconds(): number {
    return Math.floor(computeSoftCutoffMs(this.config) / 1000);
  }

  private resolveBuilderEffort(effort: string | undefined, targetModel: string | undefined): string {
    const raw = effort ?? this.config.builder.effort ?? "medium";
    if ((raw === "xhigh" || raw === "max") && targetModel && HYDROGEN_MODEL_RE.test(targetModel)) {
      return "high";
    }
    return raw;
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

  private async handleDelegateTask(parentSessionId: string, args: DelegateTaskArgs): Promise<DelegateTaskResult> {
    if (!this.store.getSession(parentSessionId)) {
      return { status: "error", error: `Parent session not found: ${parentSessionId}` };
    }
    if (this.stopped || !this.config.enabled) {
      return { status: "error", error: "Custom Orchestrator is disabled" };
    }

    const acquired = await this.acquireSlot(parentSessionId);
    if (!acquired) {
      return {
        status: "cancelled",
        error: "Delegation cancelled while queued",
      };
    }

    const delegation: ActiveDelegation = {
      parentSessionId,
      cancelled: false,
    };
    this.activeDelegations.add(delegation);

    let record: BuilderRecord | null = null;
    let unregisteredBuilderId: string | undefined;
    let setupError = "";
    try {
      if (this.stopped || !this.config.enabled) {
        return { status: "cancelled", error: "Delegation cancelled while queued" };
      }
      const parent = this.store.getSession(parentSessionId);
      if (!parent || delegation.cancelled) {
        return { status: "cancelled", error: "Parent session is no longer active" };
      }

      let recycled = false;
      if (args.session_id) {
        const candidate = this.builders.get(args.session_id);
        if (this.canReuseBuilder(candidate, parentSessionId)) {
          record = candidate;
        } else {
          recycled = true;
        }
      }

      const childSession = record ? this.store.getSession(record.sessionId) : undefined;
      const currentModel = childSession?.modelId || record?.modelId || undefined;
      const targetModel = args.model ?? currentModel ?? this.config.builder.model;
      requireValidBuilderEffort(args.effort, targetModel);

      if (!record) {
        const childId = await this.client.createBuilderSession(parent.cwd);
        unregisteredBuilderId = childId;
        if (this.stopped || delegation.cancelled || !this.store.getSession(parentSessionId)) {
          return {
            status: "cancelled",
            session_id: childId,
            reusable_for_seconds: 0,
            summary: "",
            files_changed: [],
          };
        }
        const now = this.now();
        const effectiveModel = targetModel ?? this.store.getSession(childId)?.modelId;
        if (!targetModel) requireValidBuilderEffort(args.effort, effectiveModel);
        const targetEffort = this.resolveBuilderEffort(args.effort, effectiveModel);
        const targetMode = parent.modeId || undefined;

        const warnings = await applySessionSettings(
          this.client,
          this.store,
          childId,
          {
            ...(targetModel ? { modelId: targetModel } : {}),
            effort: targetEffort,
            ...(targetMode ? { modeId: targetMode } : {}),
          },
          { missingModel: "warn" },
        );

        if (this.stopped || delegation.cancelled || !this.store.getSession(parentSessionId)) {
          return {
            status: "cancelled",
            session_id: childId,
            reusable_for_seconds: 0,
            summary: "",
            files_changed: [],
          };
        }
        setupError = warnings.join(" · ");

        const createdSession = this.store.getSession(childId);
        record = {
          sessionId: childId,
          parentSessionId,
          modelId: createdSession?.modelId ?? targetModel ?? "",
          effort: createdSession?.thoughtLevel || targetEffort,
          turns: 0,
          consecutiveFailures: 0,
          lastActivityAt: now,
          cold: false,
          active: true,
        };
      } else {
        record.active = true;
        const updates: { modelId?: string; effort?: string; modeId?: string } = {};
        const currentEffort = childSession?.thoughtLevel || record.effort;
        if (args.model && args.model !== currentModel) {
          updates.modelId = args.model;
        }
        const effort = this.resolveBuilderEffort(args.effort ?? currentEffort, targetModel);
        if (effort !== currentEffort || updates.modelId) {
          updates.effort = effort;
        }
        if (parent.modeId && childSession && childSession.modeId !== parent.modeId) {
          updates.modeId = parent.modeId;
        }
        if (Object.keys(updates).length > 0) {
          const warnings = await applySessionSettings(this.client, this.store, record.sessionId, updates, {
            missingModel: "warn",
          });
          if (warnings.length > 0) setupError = warnings.join(" · ");
          const updated = this.store.getSession(record.sessionId);
          if (updated) {
            record.modelId = updated.modelId;
            record.effort = updated.thoughtLevel || record.effort;
          }
        }
      }

      delegation.childSessionId = record.sessionId;
      if (delegation.cancelled) {
        return {
          status: "cancelled",
          session_id: record.sessionId,
          reusable_for_seconds: 0,
          summary: "",
          files_changed: [],
        };
      }

      const childBeforePrompt = this.store.getSession(record.sessionId);
      requireValidBuilderEffort(args.effort, childBeforePrompt?.modelId);
      if (
        parent.modeId &&
        childBeforePrompt &&
        childBeforePrompt.availableModes.some((m) => m.id === parent.modeId) &&
        childBeforePrompt.modeId !== parent.modeId
      ) {
        setupError = `Failed to enforce parent permission mode "${parent.modeId}" on builder`;
      }
      if (setupError) {
        record.cold = true;
        return {
          status: "error",
          session_id: record.sessionId,
          reusable_for_seconds: 0,
          error: setupError,
        };
      }

      if (unregisteredBuilderId !== undefined) {
        this.store.setSessionRole(unregisteredBuilderId, "builder", parentSessionId);
        this.store.touchSessionActivity(unregisteredBuilderId, record.lastActivityAt);
        this.builders.set(unregisteredBuilderId, record);
        unregisteredBuilderId = undefined;
      }

      const prevEntryCount = this.store.getSession(record.sessionId)?.entries.length ?? 0;
      let promptError: string | null = null;
      try {
        await this.client.sendPrompt(record.sessionId, args.task);
      } catch (err) {
        promptError = errorMessage(err);
      }

      const completedAt = this.now();
      record.turns += 1;
      record.lastActivityAt = completedAt;
      this.store.touchSessionActivity(record.sessionId, completedAt);

      const afterSession = this.store.getSession(record.sessionId);
      const assistantEntry = afterSession ? findLatestAssistantEntry(afterSession.entries, prevEntryCount) : undefined;
      const summary = truncateSummary(assistantEntry?.text ?? "");
      const filesChanged = extractChangedFiles(assistantEntry?.toolCalls ?? []);

      if (
        delegation.cancelled ||
        afterSession?.status === "interrupted" ||
        !afterSession ||
        !this.builders.has(record.sessionId)
      ) {
        return {
          status: "cancelled",
          session_id: record.sessionId,
          reusable_for_seconds: 0,
          summary,
          files_changed: filesChanged,
        };
      }

      const turnFailure = promptError ?? inspectTurnFailure(assistantEntry?.toolCalls ?? []);

      if (turnFailure !== null) {
        record.consecutiveFailures += 1;
        if (record.consecutiveFailures >= this.config.maxConsecutiveBuilderFailures) {
          record.cold = true;
          return {
            status: "escalated",
            session_id: record.sessionId,
            reusable_for_seconds: 0,
            summary,
            files_changed: filesChanged,
            last_error: turnFailure,
            ...(recycled ? { recycled: true } : {}),
          };
        }
        return {
          status: promptError ? "error" : "completed",
          session_id: record.sessionId,
          reusable_for_seconds: this.reusableForSeconds(),
          summary,
          files_changed: filesChanged,
          last_error: turnFailure,
          ...(recycled ? { recycled: true } : {}),
        };
      }

      record.consecutiveFailures = 0;
      return {
        status: "completed",
        session_id: record.sessionId,
        reusable_for_seconds: this.reusableForSeconds(),
        summary,
        files_changed: filesChanged,
        ...(recycled ? { recycled: true } : {}),
      };
    } finally {
      if (record) {
        record.active = false;
      }
      this.activeDelegations.delete(delegation);
      this.releaseSlot();
      this.maybeReleaseIdleServer();
      if (unregisteredBuilderId !== undefined) {
        await this.closeBuilderSession(unregisteredBuilderId).catch(() => {});
        this.store.setSessionMetaBatch(unregisteredBuilderId, {
          modelId: undefined,
          thoughtLevel: undefined,
          modeId: undefined,
          role: undefined,
          parentSessionId: undefined,
        });
      }
    }
  }
}
