import crypto from "node:crypto";
import {
  requireTaskId,
  type BuilderSessionId,
  type PlannerSessionId,
  type SessionId,
  type TaskId,
} from "../domain/ids.js";
import type { BackgroundTaskStatus, BackgroundTaskSummary } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import type { DelegateTaskResult } from "./mcp-tools.js";

export interface OrchestratorTaskLimits {
  maxQueuedPerParent: number;
  maxQueuedGlobal: number;
  maxTerminalPerParent: number;
  maxTerminalGlobal: number;
  maxSummaryChars: number;
  maxErrorChars: number;
  maxFilesChanged: number;
  maxTaskPreviewChars: number;
}

export const DEFAULT_ORCHESTRATOR_TASK_LIMITS: OrchestratorTaskLimits = {
  maxQueuedPerParent: 8,
  maxQueuedGlobal: 32,
  maxTerminalPerParent: 32,
  maxTerminalGlobal: 128,
  maxSummaryChars: 2000,
  maxErrorChars: 1000,
  maxFilesChanged: 100,
  maxTaskPreviewChars: 120,
};

export interface QueueCapacityError extends DelegateTaskResult {
  status: "error";
  code: "queue_full";
  scope: "parent" | "global";
  limit: number;
  queued: number;
  error: string;
}

export interface QueuedItem<T> {
  parentSessionId: PlannerSessionId;
  taskId?: TaskId;
  payload: T;
}

export function resolveTaskLimits(overrides?: Partial<OrchestratorTaskLimits>): OrchestratorTaskLimits {
  if (!overrides) return DEFAULT_ORCHESTRATOR_TASK_LIMITS;
  const clamp = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
  return {
    maxQueuedPerParent: clamp(overrides.maxQueuedPerParent, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxQueuedPerParent),
    maxQueuedGlobal: clamp(overrides.maxQueuedGlobal, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxQueuedGlobal),
    maxTerminalPerParent: clamp(overrides.maxTerminalPerParent, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxTerminalPerParent),
    maxTerminalGlobal: clamp(overrides.maxTerminalGlobal, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxTerminalGlobal),
    maxSummaryChars: clamp(overrides.maxSummaryChars, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxSummaryChars),
    maxErrorChars: clamp(overrides.maxErrorChars, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxErrorChars),
    maxFilesChanged: clamp(overrides.maxFilesChanged, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxFilesChanged),
    maxTaskPreviewChars: clamp(overrides.maxTaskPreviewChars, DEFAULT_ORCHESTRATOR_TASK_LIMITS.maxTaskPreviewChars),
  };
}

export class FairBoundedQueue<T> {
  private readonly queuesByParent = new Map<PlannerSessionId, QueuedItem<T>[]>();
  private readonly parentOrder: PlannerSessionId[] = [];
  private total = 0;

  constructor(private readonly limits: Pick<OrchestratorTaskLimits, "maxQueuedPerParent" | "maxQueuedGlobal">) {}

  snapshot(): {
    readonly total: number;
    readonly parentOrder: readonly PlannerSessionId[];
    readonly queuesByParent: ReadonlyMap<PlannerSessionId, readonly QueuedItem<T>[]>;
    readonly limits: Pick<OrchestratorTaskLimits, "maxQueuedPerParent" | "maxQueuedGlobal">;
  } {
    return {
      total: this.total,
      parentOrder: this.parentOrder,
      queuesByParent: this.queuesByParent,
      limits: this.limits,
    };
  }

  size(): number {
    return this.total;
  }

  sizeForParent(parentSessionId: PlannerSessionId): number {
    return this.queuesByParent.get(parentSessionId)?.length ?? 0;
  }

  checkCapacity(parentSessionId: PlannerSessionId): { ok: true } | { ok: false; error: QueueCapacityError } {
    const parentCount = this.queuesByParent.get(parentSessionId)?.length ?? 0;
    if (parentCount >= this.limits.maxQueuedPerParent) {
      return {
        ok: false,
        error: {
          status: "error",
          code: "queue_full",
          scope: "parent",
          limit: this.limits.maxQueuedPerParent,
          queued: parentCount,
          error: `Queue limit reached for this session (${parentCount}/${this.limits.maxQueuedPerParent} queued tasks)`,
        },
      };
    }
    if (this.total >= this.limits.maxQueuedGlobal) {
      return {
        ok: false,
        error: {
          status: "error",
          code: "queue_full",
          scope: "global",
          limit: this.limits.maxQueuedGlobal,
          queued: this.total,
          error: `Global queue limit reached (${this.total}/${this.limits.maxQueuedGlobal} queued tasks)`,
        },
      };
    }
    return { ok: true };
  }

  enqueue(item: QueuedItem<T>): { ok: true } | { ok: false; error: QueueCapacityError } {
    const capacity = this.checkCapacity(item.parentSessionId);
    if (!capacity.ok) return capacity;

    const existing = this.queuesByParent.get(item.parentSessionId);
    if (existing) {
      existing.push(item);
    } else {
      this.queuesByParent.set(item.parentSessionId, [item]);
      this.parentOrder.push(item.parentSessionId);
    }
    this.total += 1;
    return { ok: true };
  }

  dequeue(): QueuedItem<T> | undefined {
    while (this.parentOrder.length > 0) {
      const parentId = this.parentOrder.shift()!;
      const list = this.queuesByParent.get(parentId);
      if (!list || list.length === 0) {
        this.queuesByParent.delete(parentId);
        continue;
      }
      const next = list.shift()!;
      this.total -= 1;
      if (list.length > 0) {
        this.parentOrder.push(parentId);
      } else {
        this.queuesByParent.delete(parentId);
      }
      return next;
    }
    return undefined;
  }

  removeByTaskId(taskId: TaskId): QueuedItem<T> | undefined {
    for (const [parentId, list] of this.queuesByParent) {
      const idx = list.findIndex((item) => item.taskId === taskId);
      if (idx === -1) continue;
      const [removed] = list.splice(idx, 1);
      this.total -= 1;
      if (list.length === 0) {
        this.queuesByParent.delete(parentId);
        const orderIdx = this.parentOrder.indexOf(parentId);
        if (orderIdx !== -1) this.parentOrder.splice(orderIdx, 1);
      }
      return removed;
    }
    return undefined;
  }

  removeForParent(parentSessionId: SessionId): QueuedItem<T>[] {
    let matchedKey: PlannerSessionId | undefined;
    for (const key of this.queuesByParent.keys()) {
      if (key === parentSessionId) {
        matchedKey = key;
        break;
      }
    }
    if (matchedKey === undefined) return [];
    const list = this.queuesByParent.get(matchedKey);
    if (!list) return [];
    this.queuesByParent.delete(matchedKey);
    const orderIdx = this.parentOrder.indexOf(matchedKey);
    if (orderIdx !== -1) this.parentOrder.splice(orderIdx, 1);
    this.total -= list.length;
    return list;
  }

  removeAll(): QueuedItem<T>[] {
    const out: QueuedItem<T>[] = [];
    for (const parentId of this.parentOrder) {
      const list = this.queuesByParent.get(parentId);
      if (list) out.push(...list);
    }
    this.queuesByParent.clear();
    this.parentOrder.length = 0;
    this.total = 0;
    return out;
  }
}

export function boundText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function buildTaskPreview(task: string, maxChars: number): string {
  const collapsed = stripTerminalControls(task).replace(/\s+/g, " ").trim();
  return boundText(collapsed, maxChars);
}

export function boundTerminalResult(
  taskId: TaskId,
  result: DelegateTaskResult,
  limits: Pick<OrchestratorTaskLimits, "maxSummaryChars" | "maxErrorChars" | "maxFilesChanged">,
): DelegateTaskResult {
  const bounded: DelegateTaskResult = {
    status: result.status,
    task_id: taskId,
  };
  if (typeof result.session_id === "string" && result.session_id.length > 0) {
    bounded.session_id = result.session_id;
  }
  if (typeof result.summary === "string") {
    bounded.summary = boundText(result.summary, limits.maxSummaryChars);
  }
  if (Array.isArray(result.files_changed)) {
    const files = result.files_changed.filter((f): f is string => typeof f === "string");
    if (files.length > limits.maxFilesChanged) {
      bounded.files_changed = files.slice(0, limits.maxFilesChanged);
      bounded.files_changed_omitted = files.length - limits.maxFilesChanged;
    } else {
      bounded.files_changed = files;
    }
  }
  if (typeof result.error === "string" && result.error.length > 0) {
    bounded.error = boundText(result.error, limits.maxErrorChars);
  }
  if (typeof result.last_error === "string" && result.last_error.length > 0) {
    bounded.last_error = boundText(result.last_error, limits.maxErrorChars);
  }
  if (result.recycled === true) {
    bounded.recycled = true;
  }
  return bounded;
}

export type TerminalTaskStatus = "completed" | "error" | "cancelled" | "escalated";

export interface BackgroundTaskRecord {
  taskId: TaskId;
  parentSessionId: PlannerSessionId;
  parentEpoch: number;
  parentGeneration: number;
  status: BackgroundTaskStatus;
  taskPreview: string;
  childSessionId?: BuilderSessionId;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  settled: boolean;
  disposed: boolean;
  terminalNotifications: number;
  terminalResult?: DelegateTaskResult;
  error?: string;
}

export interface BackgroundTaskEvent {
  type: "queued" | "running" | "child_attached" | "terminal" | "disposed";
  task: BackgroundTaskSummary;
}

export function toTerminalTaskStatus(status: string): TerminalTaskStatus {
  if (status === "completed" || status === "cancelled" || status === "escalated" || status === "error") {
    return status;
  }
  return "error";
}

export function taskNotFoundResult(taskId: TaskId): DelegateTaskResult {
  return {
    status: "error",
    code: "task_not_found",
    task_id: taskId,
    error: "Task not found or no longer available",
  };
}

export function cancelledTaskResult(taskId: TaskId, childSessionId?: BuilderSessionId): DelegateTaskResult {
  return {
    status: "cancelled",
    task_id: taskId,
    ...(childSessionId ? { session_id: childSessionId } : {}),
    reusable_for_seconds: 0,
    summary: "",
    files_changed: [],
  };
}

export function formatTaskStatusResult(
  task: BackgroundTaskRecord,
  resolveReusableSeconds: (sessionId: unknown) => number,
): DelegateTaskResult {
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
  const reusableSeconds =
    task.status !== "cancelled" && task.status !== "escalated" ? resolveReusableSeconds(base.session_id) : 0;
  return {
    ...base,
    task_id: task.taskId,
    reusable_for_seconds: reusableSeconds,
    completed_at: task.completedAt,
  };
}

function toSummary(record: BackgroundTaskRecord): BackgroundTaskSummary {
  return {
    taskId: record.taskId,
    parentSessionId: record.parentSessionId,
    status: record.status,
    taskPreview: record.taskPreview,
    ...(record.childSessionId ? { childSessionId: record.childSessionId } : {}),
    createdAt: record.createdAt,
    ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
    ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

export class BackgroundTaskRegistry {
  private taskSeq = 0;
  private globalEpoch = 1;
  private nextGeneration = 0;
  private readonly parentGenerations = new Map<SessionId, number>();
  private readonly tasks = new Map<TaskId, BackgroundTaskRecord>();
  private readonly tasksByParent = new Map<SessionId, TaskId[]>();
  private readonly terminalOrder: TaskId[] = [];
  private readonly terminalByParent = new Map<SessionId, TaskId[]>();
  private readonly listeners = new Set<(event: BackgroundTaskEvent) => void>();
  private readonly eventQueue: BackgroundTaskEvent[] = [];
  private emitting = false;

  constructor(
    private readonly limits: OrchestratorTaskLimits,
    private readonly publishParent: (
      parentSessionId: SessionId,
      tasks: readonly BackgroundTaskSummary[] | undefined,
    ) => void,
  ) {}

  getParentGeneration(parentSessionId: PlannerSessionId): { epoch: number; generation: number } {
    let generation = this.parentGenerations.get(parentSessionId);
    if (generation === undefined) {
      generation = ++this.nextGeneration;
      this.parentGenerations.set(parentSessionId, generation);
    }
    return { epoch: this.globalEpoch, generation };
  }

  isCurrentGeneration(parentSessionId: SessionId, epoch: number, generation: number): boolean {
    return epoch === this.globalEpoch && generation === this.parentGenerations.get(parentSessionId);
  }

  allocateTaskId(): TaskId {
    this.taskSeq += 1;
    return requireTaskId(`task-${this.taskSeq}-${crypto.randomBytes(4).toString("hex")}`, "taskId");
  }

  createTask(
    taskId: TaskId,
    parentSessionId: PlannerSessionId,
    taskText: string,
    initialStatus: "queued" | "running",
    now: number,
  ): BackgroundTaskRecord {
    const { epoch, generation } = this.getParentGeneration(parentSessionId);
    const record: BackgroundTaskRecord = {
      taskId,
      parentSessionId,
      parentEpoch: epoch,
      parentGeneration: generation,
      status: initialStatus,
      taskPreview: buildTaskPreview(taskText, this.limits.maxTaskPreviewChars),
      createdAt: now,
      ...(initialStatus === "running" ? { startedAt: now } : {}),
      settled: false,
      disposed: false,
      terminalNotifications: 0,
    };
    this.tasks.set(taskId, record);
    const parentList = this.tasksByParent.get(parentSessionId);
    if (parentList) parentList.push(taskId);
    else this.tasksByParent.set(parentSessionId, [taskId]);

    if (initialStatus === "queued") {
      this.publish(parentSessionId);
      if (this.getActiveTask(taskId)) this.emit({ type: "queued", task: toSummary(record) });
    }
    return record;
  }

  private getActiveTask(taskId: TaskId): BackgroundTaskRecord | undefined {
    const record = this.tasks.get(taskId);
    if (
      !record ||
      record.settled ||
      record.disposed ||
      !this.isCurrentGeneration(record.parentSessionId, record.parentEpoch, record.parentGeneration)
    ) {
      return undefined;
    }
    return record;
  }

  markRunning(taskId: TaskId, now: number): boolean {
    const record = this.getActiveTask(taskId);
    if (!record) return false;
    record.status = "running";
    record.startedAt ??= now;
    this.publish(record.parentSessionId);
    if (this.getActiveTask(taskId)) this.emit({ type: "running", task: toSummary(record) });
    return true;
  }

  attachChildSession(taskId: TaskId, childSessionId: BuilderSessionId): void {
    const record = this.getActiveTask(taskId);
    if (!record || record.childSessionId === childSessionId) return;
    record.childSessionId = childSessionId;
    this.publish(record.parentSessionId);
    if (this.getActiveTask(taskId)) this.emit({ type: "child_attached", task: toSummary(record) });
  }

  settleTask(taskId: TaskId, status: TerminalTaskStatus, result: DelegateTaskResult, now: number): boolean {
    const record = this.getActiveTask(taskId);
    if (!record) return false;

    const bounded = boundTerminalResult(taskId, { ...result, status }, this.limits);
    record.settled = true;
    record.status = status;
    record.completedAt = now;
    record.terminalResult = bounded;
    record.terminalNotifications += 1;
    const rawErr =
      typeof bounded.error === "string"
        ? bounded.error
        : typeof bounded.last_error === "string"
          ? bounded.last_error
          : undefined;
    if (rawErr) {
      record.error = stripTerminalControls(rawErr);
    }

    this.terminalOrder.push(taskId);
    const parentTerminal = this.terminalByParent.get(record.parentSessionId);
    if (parentTerminal) parentTerminal.push(taskId);
    else this.terminalByParent.set(record.parentSessionId, [taskId]);

    const affectedParents = new Set<SessionId>([record.parentSessionId]);
    this.evictOldestTerminal(record.parentSessionId, affectedParents);

    for (const parentId of affectedParents) {
      this.publish(parentId);
    }
    if (!record.disposed) {
      this.emit({ type: "terminal", task: toSummary(record) });
    }
    return true;
  }

  snapshot(): {
    readonly tasks: ReadonlyMap<TaskId, BackgroundTaskRecord>;
    readonly tasksByParent: ReadonlyMap<SessionId, readonly TaskId[]>;
    readonly terminalOrder: readonly TaskId[];
    readonly terminalByParent: ReadonlyMap<SessionId, readonly TaskId[]>;
    readonly limits: Pick<OrchestratorTaskLimits, "maxTerminalPerParent" | "maxTerminalGlobal">;
    readonly isCurrentGeneration: (parentSessionId: SessionId, epoch: number, generation: number) => boolean;
  } {
    return {
      tasks: this.tasks,
      tasksByParent: this.tasksByParent,
      terminalOrder: this.terminalOrder,
      terminalByParent: this.terminalByParent,
      limits: this.limits,
      isCurrentGeneration: (parentSessionId, epoch, generation) =>
        this.isCurrentGeneration(parentSessionId, epoch, generation),
    };
  }

  getTaskForParent(parentSessionId: PlannerSessionId, taskId: TaskId): BackgroundTaskRecord | undefined {
    const record = this.tasks.get(taskId);
    if (!record || record.disposed) return undefined;
    if (record.parentSessionId !== parentSessionId) return undefined;
    if (!this.isCurrentGeneration(parentSessionId, record.parentEpoch, record.parentGeneration)) return undefined;
    return record;
  }

  listSummaries(parentSessionId?: SessionId): BackgroundTaskSummary[] {
    if (parentSessionId !== undefined) {
      const ids = this.tasksByParent.get(parentSessionId);
      if (!ids || ids.length === 0) return [];
      const out: BackgroundTaskSummary[] = [];
      for (const id of ids) {
        const record = this.tasks.get(id);
        if (record && !record.disposed) out.push(toSummary(record));
      }
      return out;
    }
    const out: BackgroundTaskSummary[] = [];
    for (const record of this.tasks.values()) {
      if (!record.disposed) out.push(toSummary(record));
    }
    return out;
  }

  disposeParent(parentSessionId: SessionId): void {
    this.parentGenerations.delete(parentSessionId);

    const disposedActive: BackgroundTaskSummary[] = [];
    const ids = this.tasksByParent.get(parentSessionId);
    if (ids) {
      const removed = new Set(ids);
      for (const id of ids) {
        const record = this.tasks.get(id);
        if (record) {
          record.disposed = true;
          if (!record.settled) {
            disposedActive.push(toSummary(record));
          }
        }
        this.tasks.delete(id);
      }
      this.tasksByParent.delete(parentSessionId);
      this.terminalByParent.delete(parentSessionId);
      for (let i = this.terminalOrder.length - 1; i >= 0; i -= 1) {
        if (removed.has(this.terminalOrder[i]!)) {
          this.terminalOrder.splice(i, 1);
        }
      }
    }
    this.publishParent(parentSessionId, undefined);
    for (const task of disposedActive) {
      this.emit({ type: "disposed", task });
    }
  }

  disposeAll(): void {
    this.globalEpoch += 1;
    this.parentGenerations.clear();
    const affectedParents = new Set<SessionId>(this.tasksByParent.keys());
    const disposedActive: BackgroundTaskSummary[] = [];
    for (const record of this.tasks.values()) {
      record.disposed = true;
      if (!record.settled) {
        disposedActive.push(toSummary(record));
      }
    }
    this.tasks.clear();
    this.tasksByParent.clear();
    this.terminalOrder.length = 0;
    this.terminalByParent.clear();
    for (const parentId of affectedParents) {
      this.publishParent(parentId, undefined);
    }
    for (const task of disposedActive) {
      this.emit({ type: "disposed", task });
    }
  }

  subscribe(listener: (event: BackgroundTaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private evictOldestTerminal(parentSessionId: SessionId, affectedParents: Set<SessionId>): void {
    const parentTerminal = this.terminalByParent.get(parentSessionId);
    while (parentTerminal && parentTerminal.length > this.limits.maxTerminalPerParent) {
      const evictedId = parentTerminal.shift()!;
      this.removeEvictedTask(evictedId, affectedParents);
    }
    while (this.terminalOrder.length > this.limits.maxTerminalGlobal) {
      const evictedId = this.terminalOrder.shift()!;
      this.removeEvictedTask(evictedId, affectedParents);
    }
  }

  private removeEvictedTask(taskId: TaskId, affectedParents: Set<SessionId>): void {
    const record = this.tasks.get(taskId);
    if (!record) return;
    record.disposed = true;
    this.tasks.delete(taskId);
    affectedParents.add(record.parentSessionId);

    const parentTasks = this.tasksByParent.get(record.parentSessionId);
    if (parentTasks) {
      const idx = parentTasks.indexOf(taskId);
      if (idx !== -1) parentTasks.splice(idx, 1);
      if (parentTasks.length === 0) this.tasksByParent.delete(record.parentSessionId);
    }
    const parentTerminal = this.terminalByParent.get(record.parentSessionId);
    if (parentTerminal) {
      const idx = parentTerminal.indexOf(taskId);
      if (idx !== -1) parentTerminal.splice(idx, 1);
      if (parentTerminal.length === 0) this.terminalByParent.delete(record.parentSessionId);
    }
    const globalIdx = this.terminalOrder.indexOf(taskId);
    if (globalIdx !== -1) this.terminalOrder.splice(globalIdx, 1);
  }

  private publish(parentSessionId: SessionId): void {
    const summaries = this.listSummaries(parentSessionId);
    this.publishParent(parentSessionId, summaries.length > 0 ? summaries : undefined);
  }

  private emit(event: BackgroundTaskEvent): void {
    this.eventQueue.push(event);
    if (this.emitting) return;
    this.emitting = true;
    try {
      while (this.eventQueue.length > 0) {
        const next = this.eventQueue.shift()!;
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
