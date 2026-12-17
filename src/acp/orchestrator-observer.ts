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
  lastSeq: number;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

interface TaskChildBinding {
  parentSessionId: PlannerSessionId;
  childSessionId: SessionId;
  terminal?: { status: BackgroundTaskStatus; seq: number };
}

function isTerminalTaskStatus(status: string): boolean {
  return status === "completed" || status === "error" || status === "cancelled" || status === "escalated";
}

function clampMaxEvents(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return DEFAULT_MAX_OBSERVED_EVENTS;
  }
  return Math.floor(value);
}

function pushBounded<T>(items: T[], item: T, limit: number): boolean {
  items.push(item);
  if (items.length > limit) {
    items.splice(0, items.length - limit);
    return true;
  }
  return false;
}

export class OrchestratorObserver {
  private readonly maxEvents: number;
  private baseResolveParentSession: ((slotId: SlotId) => PlannerSessionId | undefined) | undefined;
  private readonly sourceResolvers: Array<(slotId: SlotId) => PlannerSessionId | undefined> = [];
  private readonly listeners = new Set<(event: OrchestratorObservationEvent) => void>();
  private readonly attachedUnsubs: Array<() => void> = [];
  private readonly slotToParent = new Map<SlotId, PlannerSessionId>();
  private readonly taskToChild = new Map<TaskId, TaskChildBinding>();
  private readonly slots = new Map<SlotId, MutableSlot>();
  private readonly tasks = new Map<TaskId, MutableTask>();
  private readonly terminalTaskOrder: TaskId[] = [];
  private readonly disconnectedSlotOrder: SlotId[] = [];
  private readonly bridgeEvents: CorrelatedBridgeEvent[] = [];
  private readonly bridgeCalls: CorrelatedBridgeCall[] = [];
  private readonly taskEvents: BackgroundTaskEvent[] = [];
  private readonly emitQueue: OrchestratorObservationEvent[] = [];
  private emitting = false;
  private seq = 0;

  constructor(options: OrchestratorObserverOptions = {}) {
    this.maxEvents = clampMaxEvents(options.maxEvents);
    this.baseResolveParentSession = options.resolveParentSession;
  }

  attach(source: OrchestratorObservationSource): () => void {
    const sourceResolver = source.getSessionForSlot ? (slotId: SlotId) => source.getSessionForSlot!(slotId) : undefined;
    if (sourceResolver) {
      this.sourceResolvers.push(sourceResolver);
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
      if (sourceResolver) {
        const resolverIdx = this.sourceResolvers.indexOf(sourceResolver);
        if (resolverIdx !== -1) this.sourceResolvers.splice(resolverIdx, 1);
      }
      const unsubIdx = this.attachedUnsubs.indexOf(detach);
      if (unsubIdx !== -1) this.attachedUnsubs.splice(unsubIdx, 1);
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
    if (this.sourceResolvers.length === 0 && !this.baseResolveParentSession) return;
    for (const slotId of this.slots.keys()) {
      const resolved = this.resolveParentForSlot(slotId);
      if (resolved) this.slotToParent.set(slotId, resolved);
    }
  }

  recordBridgeEvent(event: McpBridgeEvent): CorrelatedBridgeEvent {
    const seq = ++this.seq;
    const slotId = "id" in event ? event.id : undefined;
    const directParent = "parentSessionId" in event ? event.parentSessionId : undefined;
    const parentSessionId =
      directParent ?? (slotId ? (this.slotToParent.get(slotId) ?? this.resolveParentForSlot(slotId)) : undefined);
    if (slotId && parentSessionId) {
      this.slotToParent.set(slotId, parentSessionId);
    }

    let evicted = false;
    const slot = slotId && (event.event === "connect" ? this.ensureSlot(slotId) : this.slots.get(slotId));
    if (slot) {
      if (event.event === "connect" && event.status === "ok") {
        slot.connected = true;
        if (slot.disconnected) {
          slot.disconnected = false;
          const idx = this.disconnectedSlotOrder.indexOf(slot.slotId);
          if (idx !== -1) this.disconnectedSlotOrder.splice(idx, 1);
        }
      } else if (event.event === "initialize") slot.initialized = true;
      else if (event.event === "tools/list") slot.listedTools = true;
      else if (event.event === "tools/call") slot.toolCalls += 1;
      else if (event.event === "disconnect") {
        if (!slot.disconnected) {
          slot.disconnected = true;
          this.disconnectedSlotOrder.push(slot.slotId);
          if (this.evictDisconnectedSlots()) evicted = true;
        }
      }
    }

    const taskId = event.event === "tools/call" ? event.taskId : undefined;
    const childSessionId =
      event.event === "tools/call"
        ? (event.childSessionId ?? this.resolveChildForTask(taskId, parentSessionId))
        : undefined;
    if (taskId && childSessionId && parentSessionId) {
      const owner = this.tasks.get(taskId)?.parentSessionId;
      if (!this.taskToChild.has(taskId) && (owner === undefined || owner === parentSessionId)) {
        this.taskToChild.set(taskId, { parentSessionId, childSessionId });
      }
    }

    const correlated: CorrelatedBridgeEvent = {
      ...event,
      seq,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(childSessionId ? { childSessionId } : {}),
    };
    if (pushBounded(this.bridgeEvents, correlated, this.maxEvents)) evicted = true;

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
      if (pushBounded(this.bridgeCalls, call, this.maxEvents)) evicted = true;
    }

    if (evicted) {
      this.pruneCorrelationMaps();
    }

    this.emit({ kind: "bridge", seq, event: correlated });
    return correlated;
  }

  recordTaskEvent(event: BackgroundTaskEvent): void {
    const seq = ++this.seq;
    const { task } = event;
    const existing = this.tasks.get(task.taskId);
    let becameTerminal = false;
    if (event.type === "disposed") {
      this.tasks.delete(task.taskId);
      this.taskToChild.delete(task.taskId);
    } else if (existing) {
      const alreadyTerminal = isTerminalTaskStatus(existing.status);
      if (!alreadyTerminal) {
        const regressedToQueued = existing.status === "running" && task.status === "queued";
        if (!regressedToQueued) {
          existing.status = task.status;
          existing.transitions.push(event.type);
          existing.lastSeq = seq;
        }
        if (isTerminalTaskStatus(existing.status)) {
          becameTerminal = true;
        }
      }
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
        lastSeq: seq,
        createdAt: task.createdAt,
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
        ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
        ...(task.error !== undefined ? { error: task.error } : {}),
      });
      becameTerminal = isTerminalTaskStatus(task.status);
    }
    if (event.type !== "disposed" && task.childSessionId) {
      this.taskToChild.set(task.taskId, {
        parentSessionId: task.parentSessionId,
        childSessionId: task.childSessionId,
      });
    }
    let evicted = pushBounded(this.taskEvents, { type: event.type, task: { ...task } }, this.maxEvents);
    if (becameTerminal) {
      this.terminalTaskOrder.push(task.taskId);
      if (this.evictTerminalTasks()) evicted = true;
    }
    if (evicted) {
      this.pruneCorrelationMaps();
    }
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
    const calls = this.resolveBridgeCalls().filter(
      (call) => call.taskId === taskId && call.parentSessionId === task.parentSessionId,
    );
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
      const childSessionId = event.childSessionId ?? this.resolveChildForTask(event.taskId, parentSessionId);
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
      if (!this.getOwnedTask(call.taskId, call.parentSessionId)) continue;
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
    this.terminalTaskOrder.length = 0;
    this.disconnectedSlotOrder.length = 0;
    this.bridgeEvents.length = 0;
    this.bridgeCalls.length = 0;
    this.taskEvents.length = 0;
    this.emitQueue.length = 0;
    this.seq = 0;
  }

  dispose(): void {
    while (this.attachedUnsubs.length > 0) {
      this.attachedUnsubs.pop()!();
    }
    this.sourceResolvers.length = 0;
    this.baseResolveParentSession = undefined;
    this.listeners.clear();
  }

  private resolveParentForSlot(slotId: SlotId): PlannerSessionId | undefined {
    for (let i = this.sourceResolvers.length - 1; i >= 0; i -= 1) {
      const resolved = this.sourceResolvers[i]!(slotId);
      if (resolved !== undefined) return resolved;
    }
    return this.baseResolveParentSession?.(slotId);
  }

  private getOwnedTask(taskId: TaskId, parentSessionId: PlannerSessionId | undefined): MutableTask | undefined {
    if (!parentSessionId) return undefined;
    const task = this.tasks.get(taskId);
    return task && task.parentSessionId === parentSessionId ? task : undefined;
  }

  private resolveChildForTask(
    taskId: TaskId | undefined,
    parentSessionId: PlannerSessionId | undefined,
  ): SessionId | undefined {
    if (!taskId || !parentSessionId) return undefined;
    const task = this.tasks.get(taskId);
    if (task) {
      if (task.parentSessionId !== parentSessionId) return undefined;
      if (task.childSessionId) return task.childSessionId;
    }
    const mapped = this.taskToChild.get(taskId);
    if (!mapped || mapped.parentSessionId !== parentSessionId) return undefined;
    return mapped.childSessionId;
  }

  private evictTerminalTasks(): boolean {
    let evicted = false;
    while (this.terminalTaskOrder.length > this.maxEvents) {
      const oldest = this.terminalTaskOrder.shift()!;
      const task = this.tasks.get(oldest);
      if (task && isTerminalTaskStatus(task.status)) {
        const binding = this.taskToChild.get(oldest);
        if (binding) binding.terminal = { status: task.status, seq: task.lastSeq };
        this.tasks.delete(oldest);
        evicted = true;
      }
    }
    return evicted;
  }

  private evictDisconnectedSlots(): boolean {
    let evicted = false;
    while (this.disconnectedSlotOrder.length > this.maxEvents) {
      const oldest = this.disconnectedSlotOrder.shift()!;
      const slot = this.slots.get(oldest);
      if (slot?.disconnected) {
        this.slots.delete(oldest);
        evicted = true;
      }
    }
    return evicted;
  }

  private pruneCorrelationMaps(): void {
    const referencedTasks = new Set<TaskId>();
    const referencedSlots = new Set<SlotId>();
    for (const event of this.bridgeEvents) {
      if (event.taskId) referencedTasks.add(event.taskId);
      if ("id" in event && event.id) referencedSlots.add(event.id);
    }
    for (const call of this.bridgeCalls) {
      if (call.taskId) referencedTasks.add(call.taskId);
      referencedSlots.add(call.slotId);
    }
    for (const taskId of this.taskToChild.keys()) {
      if (!this.tasks.has(taskId) && !referencedTasks.has(taskId)) {
        this.taskToChild.delete(taskId);
      }
    }
    for (const slotId of this.slotToParent.keys()) {
      if (!this.slots.has(slotId) && !referencedSlots.has(slotId)) {
        this.slotToParent.delete(slotId);
      }
    }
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
      const childSessionId = call.childSessionId ?? this.resolveChildForTask(call.taskId, parentSessionId);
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
        lastStatusSeq: number;
        lastOutcome?: McpToolCallOutcome;
      }
    >();
    const ensureChild = (childSessionId: SessionId) => {
      let entry = byChild.get(childSessionId);
      if (!entry) {
        entry = { childSessionId, taskIds: new Set(), bridgeCalls: [], lastStatusSeq: -1 };
        byChild.set(childSessionId, entry);
      }
      return entry;
    };

    for (const task of this.tasks.values()) {
      if (!task.childSessionId) continue;
      const entry = ensureChild(task.childSessionId);
      entry.parentSessionId ??= task.parentSessionId;
      entry.taskIds.add(task.taskId);
      if (task.lastSeq >= entry.lastStatusSeq) {
        entry.lastStatus = task.status;
        entry.lastStatusSeq = task.lastSeq;
      }
    }

    for (const call of bridgeCalls) {
      if (!call.childSessionId) continue;
      const entry = ensureChild(call.childSessionId);
      if (call.parentSessionId) entry.parentSessionId ??= call.parentSessionId;
      if (call.taskId) entry.taskIds.add(call.taskId);
      entry.bridgeCalls.push(call);
      const binding = call.taskId ? this.taskToChild.get(call.taskId) : undefined;
      const terminal = binding?.parentSessionId === call.parentSessionId ? binding?.terminal : undefined;
      if (terminal && terminal.seq > entry.lastStatusSeq) {
        entry.lastStatus = terminal.status;
        entry.lastStatusSeq = terminal.seq;
      }
      if (call.status && call.seq >= entry.lastStatusSeq) {
        const ownedTask = call.taskId ? this.getOwnedTask(call.taskId, call.parentSessionId) : undefined;
        const staleBgSubmission =
          call.tool === "delegate_task" &&
          call.mode === "background" &&
          (terminal || (ownedTask && isTerminalTaskStatus(ownedTask.status))) &&
          !isTerminalTaskStatus(call.status);
        if (!staleBgSubmission) {
          entry.lastStatus = call.status;
          entry.lastStatusSeq = call.seq;
        }
      }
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
    this.emitQueue.push(event);
    if (this.emitting) return;
    this.emitting = true;
    try {
      while (this.emitQueue.length > 0) {
        const next = this.emitQueue.shift()!;
        for (const listener of [...this.listeners]) {
          if (!this.listeners.has(listener)) continue;
          try {
            listener(next);
          } catch {}
        }
      }
    } finally {
      this.emitting = false;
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
