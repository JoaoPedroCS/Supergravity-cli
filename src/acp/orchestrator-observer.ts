import type { BuilderSessionId, PlannerSessionId, SessionId, SlotId, TaskId } from "../domain/ids.js";
import type { BackgroundTaskStatus } from "../types/acp.js";
import type { DelegateTaskMode, McpBridgeEvent, McpToolCallOutcome } from "./mcp-server.js";
import type { BackgroundTaskEvent } from "./orchestrator-tasks.js";

const DEFAULT_MAX_OBSERVED_EVENTS = 4096;

export type CorrelatedBridgeEvent = McpBridgeEvent & {
  seq: number;
  parentSessionId?: PlannerSessionId;
  taskId?: TaskId;
  childSessionId?: SessionId;
};

export interface CorrelatedBridgeCall {
  seq: number;
  connection: number;
  slotId: SlotId;
  parentSessionId?: PlannerSessionId;
  tool: string;
  argumentKeys: readonly string[];
  outcome: McpToolCallOutcome;
  status?: string;
  mode?: DelegateTaskMode;
  taskId?: TaskId;
  childSessionId?: SessionId;
}

export interface ObservedSlot {
  slotId: SlotId;
  parentSessionId?: PlannerSessionId;
  connected: boolean;
  initialized: boolean;
  listedTools: boolean;
  disconnected: boolean;
  toolCalls: number;
}

export interface CorrelatedTaskObservation {
  taskId: TaskId;
  parentSessionId: PlannerSessionId;
  childSessionId?: BuilderSessionId;
  status: BackgroundTaskStatus;
  transitions: readonly BackgroundTaskEvent["type"][];
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
  bridgeCalls: readonly CorrelatedBridgeCall[];
}

export interface CorrelatedChildObservation {
  childSessionId: SessionId;
  parentSessionId?: PlannerSessionId;
  taskIds: readonly TaskId[];
  bridgeCalls: readonly CorrelatedBridgeCall[];
  lastStatus?: string;
  lastOutcome?: McpToolCallOutcome;
}

export type OrchestratorObservationEvent =
  | { kind: "bridge"; seq: number; event: CorrelatedBridgeEvent }
  | { kind: "task"; seq: number; event: BackgroundTaskEvent };

export interface OrchestratorObservationSnapshot {
  readonly slots: readonly ObservedSlot[];
  readonly bridgeEvents: readonly CorrelatedBridgeEvent[];
  readonly bridgeCalls: readonly CorrelatedBridgeCall[];
  readonly taskEvents: readonly BackgroundTaskEvent[];
  readonly tasks: readonly CorrelatedTaskObservation[];
  readonly children: readonly CorrelatedChildObservation[];
}

export interface OrchestratorObservationSource {
  onBridgeEvent(listener: (event: McpBridgeEvent) => void): () => void;
  onBackgroundTaskEvent(listener: (event: BackgroundTaskEvent) => void): () => void;
  getSessionForSlot?(slotId: SlotId): PlannerSessionId | undefined;
}

export interface OrchestratorObserverOptions {
  maxEvents?: number;
  resolveParentSession?: (slotId: SlotId) => PlannerSessionId | undefined;
}

export interface BridgeCallFilter {
  parentSessionId?: SessionId;
  taskId?: TaskId;
  childSessionId?: SessionId;
  tool?: string;
}

interface MutableSlot {
  slotId: SlotId;
  connected: boolean;
  initialized: boolean;
  listedTools: boolean;
  disconnected: boolean;
  toolCalls: number;
}

interface MutableTask {
  taskId: TaskId;
  parentSessionId: PlannerSessionId;
  childSessionId?: BuilderSessionId;
  status: BackgroundTaskStatus;
  transitions: BackgroundTaskEvent["type"][];
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

function clampMaxEvents(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return DEFAULT_MAX_OBSERVED_EVENTS;
  }
  return Math.floor(value);
}

function pushBounded<T>(items: T[], item: T, limit: number): void {
  items.push(item);
  if (items.length > limit) {
    items.splice(0, items.length - limit);
  }
}

export class OrchestratorObserver {
  private readonly maxEvents: number;
  private resolveParentSession: ((slotId: SlotId) => PlannerSessionId | undefined) | undefined;
  private readonly listeners = new Set<(event: OrchestratorObservationEvent) => void>();
  private readonly attachedUnsubs: Array<() => void> = [];
  private readonly slotToParent = new Map<SlotId, PlannerSessionId>();
  private readonly taskToChild = new Map<TaskId, SessionId>();
  private readonly slots = new Map<SlotId, MutableSlot>();
  private readonly tasks = new Map<TaskId, MutableTask>();
  private readonly bridgeEvents: CorrelatedBridgeEvent[] = [];
  private readonly bridgeCalls: CorrelatedBridgeCall[] = [];
  private readonly taskEvents: BackgroundTaskEvent[] = [];
  private seq = 0;

  constructor(options: OrchestratorObserverOptions = {}) {
    this.maxEvents = clampMaxEvents(options.maxEvents);
    this.resolveParentSession = options.resolveParentSession;
  }

  attach(source: OrchestratorObservationSource): () => void {
    if (source.getSessionForSlot) {
      const priorResolver = this.resolveParentSession;
      this.resolveParentSession = (slotId) => source.getSessionForSlot!(slotId) ?? priorResolver?.(slotId);
    }
    const offBridge = source.onBridgeEvent((event) => {
      this.recordBridgeEvent(event);
    });
    const offTask = source.onBackgroundTaskEvent((event) => {
      this.recordTaskEvent(event);
    });
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      this.syncSlotBindings();
      offBridge();
      offTask();
    };
    this.attachedUnsubs.push(detach);
    return detach;
  }

  subscribe(listener: (event: OrchestratorObservationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  syncSlotBindings(): void {
    if (!this.resolveParentSession) return;
    for (const slotId of this.slots.keys()) {
      const resolved = this.resolveParentSession(slotId);
      if (resolved) this.slotToParent.set(slotId, resolved);
    }
  }

  recordBridgeEvent(event: McpBridgeEvent): CorrelatedBridgeEvent {
    const seq = ++this.seq;
    const slotId = "id" in event ? event.id : undefined;
    const directParent = "parentSessionId" in event ? event.parentSessionId : undefined;
    const parentSessionId =
      directParent ?? (slotId ? (this.slotToParent.get(slotId) ?? this.resolveParentSession?.(slotId)) : undefined);
    if (slotId && parentSessionId) {
      this.slotToParent.set(slotId, parentSessionId);
    }

    if (slotId) {
      const slot = this.ensureSlot(slotId);
      if (event.event === "connect" && event.status === "ok") slot.connected = true;
      else if (event.event === "initialize") slot.initialized = true;
      else if (event.event === "tools/list") slot.listedTools = true;
      else if (event.event === "tools/call") slot.toolCalls += 1;
      else if (event.event === "disconnect") slot.disconnected = true;
    }

    const taskId = event.event === "tools/call" ? event.taskId : undefined;
    const childSessionId =
      event.event === "tools/call"
        ? (event.childSessionId ?? (taskId ? this.taskToChild.get(taskId) : undefined))
        : undefined;
    if (taskId && childSessionId) {
      this.taskToChild.set(taskId, childSessionId);
    }

    const correlated: CorrelatedBridgeEvent = {
      ...event,
      seq,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(childSessionId ? { childSessionId } : {}),
    };
    pushBounded(this.bridgeEvents, correlated, this.maxEvents);

    if (event.event === "tools/call") {
      const call: CorrelatedBridgeCall = {
        seq,
        connection: event.connection,
        slotId: event.id,
        ...(parentSessionId ? { parentSessionId } : {}),
        tool: event.tool,
        argumentKeys: [...event.argumentKeys],
        outcome: event.outcome,
        ...(event.status ? { status: event.status } : {}),
        ...(event.mode ? { mode: event.mode } : {}),
        ...(taskId ? { taskId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
      };
      pushBounded(this.bridgeCalls, call, this.maxEvents);
    }

    this.emit({ kind: "bridge", seq, event: correlated });
    return correlated;
  }

  recordTaskEvent(event: BackgroundTaskEvent): void {
    const seq = ++this.seq;
    const { task } = event;
    const existing = this.tasks.get(task.taskId);
    if (existing) {
      existing.status = task.status;
      existing.transitions.push(event.type);
      if (task.childSessionId) existing.childSessionId = task.childSessionId;
      if (task.startedAt !== undefined) existing.startedAt = task.startedAt;
      if (task.completedAt !== undefined) existing.completedAt = task.completedAt;
      if (task.error !== undefined) existing.error = task.error;
    } else {
      this.tasks.set(task.taskId, {
        taskId: task.taskId,
        parentSessionId: task.parentSessionId,
        ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
        status: task.status,
        transitions: [event.type],
        createdAt: task.createdAt,
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
        ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
        ...(task.error !== undefined ? { error: task.error } : {}),
      });
    }
    if (task.childSessionId) {
      this.taskToChild.set(task.taskId, task.childSessionId);
    }
    pushBounded(this.taskEvents, { type: event.type, task: { ...task } }, this.maxEvents);
    this.emit({ kind: "task", seq, event: { type: event.type, task: { ...task } } });
  }

  getBridgeCalls(filter: BridgeCallFilter = {}): CorrelatedBridgeCall[] {
    this.syncSlotBindings();
    const resolved = this.resolveBridgeCalls();
    return resolved.filter((call) => {
      if (filter.parentSessionId !== undefined && call.parentSessionId !== filter.parentSessionId) return false;
      if (filter.taskId !== undefined && call.taskId !== filter.taskId) return false;
      if (filter.childSessionId !== undefined && call.childSessionId !== filter.childSessionId) return false;
      if (filter.tool !== undefined && call.tool !== filter.tool) return false;
      return true;
    });
  }

  getTask(taskId: TaskId): CorrelatedTaskObservation | undefined {
    this.syncSlotBindings();
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    const calls = this.resolveBridgeCalls().filter((call) => call.taskId === taskId);
    return this.buildTaskObservation(task, calls);
  }

  getChild(childSessionId: SessionId): CorrelatedChildObservation | undefined {
    this.syncSlotBindings();
    return this.buildChildObservations(this.resolveBridgeCalls()).find(
      (child) => child.childSessionId === childSessionId,
    );
  }

  snapshot(): OrchestratorObservationSnapshot {
    this.syncSlotBindings();
    const bridgeCalls = this.resolveBridgeCalls();
    const bridgeEvents = this.bridgeEvents.map((event) => {
      const slotId = "id" in event ? event.id : undefined;
      const parentSessionId = event.parentSessionId ?? (slotId ? this.slotToParent.get(slotId) : undefined);
      const childSessionId = event.childSessionId ?? (event.taskId ? this.taskToChild.get(event.taskId) : undefined);
      return {
        ...event,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
      };
    });
    const slots: ObservedSlot[] = [];
    for (const slot of this.slots.values()) {
      const parentSessionId = this.slotToParent.get(slot.slotId);
      slots.push({
        ...slot,
        ...(parentSessionId ? { parentSessionId } : {}),
      });
    }
    const callsByTask = new Map<TaskId, CorrelatedBridgeCall[]>();
    for (const call of bridgeCalls) {
      if (!call.taskId) continue;
      const list = callsByTask.get(call.taskId);
      if (list) list.push(call);
      else callsByTask.set(call.taskId, [call]);
    }
    const tasks: CorrelatedTaskObservation[] = [];
    for (const task of this.tasks.values()) {
      tasks.push(this.buildTaskObservation(task, callsByTask.get(task.taskId) ?? []));
    }
    return {
      slots,
      bridgeEvents,
      bridgeCalls,
      taskEvents: this.taskEvents.map((event) => ({ type: event.type, task: { ...event.task } })),
      tasks,
      children: this.buildChildObservations(bridgeCalls),
    };
  }

  reset(): void {
    this.slotToParent.clear();
    this.taskToChild.clear();
    this.slots.clear();
    this.tasks.clear();
    this.bridgeEvents.length = 0;
    this.bridgeCalls.length = 0;
    this.taskEvents.length = 0;
    this.seq = 0;
  }

  dispose(): void {
    while (this.attachedUnsubs.length > 0) {
      this.attachedUnsubs.pop()!();
    }
    this.listeners.clear();
  }

  private ensureSlot(slotId: SlotId): MutableSlot {
    let slot = this.slots.get(slotId);
    if (!slot) {
      slot = {
        slotId,
        connected: false,
        initialized: false,
        listedTools: false,
        disconnected: false,
        toolCalls: 0,
      };
      this.slots.set(slotId, slot);
    }
    return slot;
  }

  private resolveBridgeCalls(): CorrelatedBridgeCall[] {
    return this.bridgeCalls.map((call) => {
      const parentSessionId = call.parentSessionId ?? this.slotToParent.get(call.slotId);
      const childSessionId = call.childSessionId ?? (call.taskId ? this.taskToChild.get(call.taskId) : undefined);
      return {
        ...call,
        argumentKeys: [...call.argumentKeys],
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(childSessionId ? { childSessionId } : {}),
      };
    });
  }

  private buildTaskObservation(task: MutableTask, calls: readonly CorrelatedBridgeCall[]): CorrelatedTaskObservation {
    return {
      taskId: task.taskId,
      parentSessionId: task.parentSessionId,
      ...(task.childSessionId ? { childSessionId: task.childSessionId } : {}),
      status: task.status,
      transitions: [...task.transitions],
      createdAt: task.createdAt,
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
      ...(task.error !== undefined ? { error: task.error } : {}),
      bridgeCalls: calls,
    };
  }

  private buildChildObservations(bridgeCalls: readonly CorrelatedBridgeCall[]): CorrelatedChildObservation[] {
    const byChild = new Map<
      SessionId,
      {
        childSessionId: SessionId;
        parentSessionId?: PlannerSessionId;
        taskIds: Set<TaskId>;
        bridgeCalls: CorrelatedBridgeCall[];
        lastStatus?: string;
        lastOutcome?: McpToolCallOutcome;
      }
    >();
    const ensureChild = (childSessionId: SessionId) => {
      let entry = byChild.get(childSessionId);
      if (!entry) {
        entry = { childSessionId, taskIds: new Set(), bridgeCalls: [] };
        byChild.set(childSessionId, entry);
      }
      return entry;
    };

    for (const task of this.tasks.values()) {
      if (!task.childSessionId) continue;
      const entry = ensureChild(task.childSessionId);
      entry.parentSessionId ??= task.parentSessionId;
      entry.taskIds.add(task.taskId);
      entry.lastStatus = task.status;
    }

    for (const call of bridgeCalls) {
      if (!call.childSessionId) continue;
      const entry = ensureChild(call.childSessionId);
      if (call.parentSessionId) entry.parentSessionId ??= call.parentSessionId;
      if (call.taskId) entry.taskIds.add(call.taskId);
      entry.bridgeCalls.push(call);
      if (call.status) entry.lastStatus = call.status;
      entry.lastOutcome = call.outcome;
    }

    return Array.from(byChild.values(), (entry) => ({
      childSessionId: entry.childSessionId,
      ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
      taskIds: [...entry.taskIds],
      bridgeCalls: entry.bridgeCalls,
      ...(entry.lastStatus ? { lastStatus: entry.lastStatus } : {}),
      ...(entry.lastOutcome ? { lastOutcome: entry.lastOutcome } : {}),
    }));
  }

  private emit(event: OrchestratorObservationEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {}
    }
  }
}

export function createOrchestratorObserver(
  source?: OrchestratorObservationSource,
  options: OrchestratorObserverOptions = {},
): OrchestratorObserver {
  const observer = new OrchestratorObserver(options);
  if (source) {
    observer.attach(source);
  }
  return observer;
}
