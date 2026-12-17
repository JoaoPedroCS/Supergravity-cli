import type { BuilderSessionId, PlannerSessionId, SessionId, TaskId } from "../domain/ids.js";
import type { BuilderRecord } from "./orchestrator.js";
import type { ActiveDelegation } from "./orchestrator-runner.js";
import type { BackgroundTaskRecord, OrchestratorTaskLimits, QueuedItem } from "./orchestrator-tasks.js";

export interface SlotGrant {
  readonly id: number;
  readonly parentSessionId: PlannerSessionId;
  readonly kind: "blocking" | "background";
  readonly taskId?: TaskId;
  delegation?: ActiveDelegation;
  released: boolean;
}

export type QueuedSlotRef = { kind: "blocking"; delegation: ActiveDelegation } | { kind: "background"; taskId: TaskId };

export interface QueueSnapshot<T extends QueuedSlotRef = QueuedSlotRef> {
  readonly total: number;
  readonly parentOrder: readonly PlannerSessionId[];
  readonly queuesByParent: ReadonlyMap<PlannerSessionId, readonly QueuedItem<T>[]>;
  readonly limits: Pick<OrchestratorTaskLimits, "maxQueuedPerParent" | "maxQueuedGlobal">;
}

export interface TaskRegistrySnapshot {
  readonly tasks: ReadonlyMap<TaskId, BackgroundTaskRecord>;
  readonly tasksByParent: ReadonlyMap<SessionId, readonly TaskId[]>;
  readonly terminalOrder: readonly TaskId[];
  readonly terminalByParent: ReadonlyMap<SessionId, readonly TaskId[]>;
  readonly limits: Pick<OrchestratorTaskLimits, "maxTerminalPerParent" | "maxTerminalGlobal">;
  readonly isCurrentGeneration: (parentSessionId: SessionId, epoch: number, generation: number) => boolean;
}

export interface OrchestratorInvariantSnapshot {
  readonly activeSlots: number;
  readonly activeGrants: ReadonlySet<SlotGrant>;
  readonly activeDelegations: ReadonlySet<ActiveDelegation>;
  readonly builders: ReadonlyMap<BuilderSessionId, BuilderRecord>;
  readonly queue: QueueSnapshot;
  readonly tasks: TaskRegistrySnapshot;
  readonly stopped: boolean;
}

function isTerminalStatus(status: BackgroundTaskRecord["status"]): boolean {
  return status === "completed" || status === "error" || status === "cancelled" || status === "escalated";
}

function checkGrants(
  snapshot: OrchestratorInvariantSnapshot,
  grantsByTask: Map<TaskId, SlotGrant>,
): string | undefined {
  if (!Number.isInteger(snapshot.activeSlots) || snapshot.activeSlots < 0) {
    return "Active slot count cannot be negative";
  }
  if (snapshot.activeSlots !== snapshot.activeGrants.size) {
    return "Active slot count does not match granted slots";
  }
  const seenDelegations = new Set<ActiveDelegation>();
  for (const grant of snapshot.activeGrants) {
    if (grant.released) return "Active grant was already marked released";
    if (!grant.delegation || !snapshot.activeDelegations.has(grant.delegation)) {
      return "Active grant has no matching delegation";
    }
    if (grant.delegation.grant !== grant) return "Active grant and delegation link disagree";
    if (grant.delegation.parentSessionId !== grant.parentSessionId) {
      return "Grant parent does not match delegation parent";
    }
    if (seenDelegations.has(grant.delegation)) return "Multiple active grants point to one delegation";
    seenDelegations.add(grant.delegation);
    if (grant.kind === "background") {
      if (!grant.taskId || grant.delegation.taskId !== grant.taskId) {
        return "Background grant is missing its task ID";
      }
      if (grantsByTask.has(grant.taskId)) return "Multiple active grants exist for one background task";
      grantsByTask.set(grant.taskId, grant);
    } else if (grant.taskId !== undefined || grant.delegation.taskId !== undefined) {
      return "Blocking grant cannot reference a background task";
    }
  }
}

function checkQueue(
  snapshot: OrchestratorInvariantSnapshot,
  queuedBlocking: Set<ActiveDelegation>,
  queuedBackground: Map<TaskId, PlannerSessionId>,
): string | undefined {
  const { total, parentOrder, queuesByParent, limits } = snapshot.queue;
  if (!Number.isInteger(total) || total < 0) return "Queued task count cannot be negative";
  if (total > limits.maxQueuedGlobal) return "Global queue exceeds maxQueuedGlobal";

  const orderSet = new Set<PlannerSessionId>();
  for (const parentId of parentOrder) {
    if (orderSet.has(parentId)) return "Duplicate parent in queue round-robin order";
    if (!queuesByParent.has(parentId)) return "Queue round-robin order references an empty parent";
    orderSet.add(parentId);
  }
  if (orderSet.size !== queuesByParent.size) return "Queue round-robin order does not match queued parents";

  let counted = 0;
  for (const [parentId, items] of queuesByParent) {
    if (items.length === 0) return "Empty parent bucket left in queue";
    if (items.length > limits.maxQueuedPerParent) return "Parent queue exceeds maxQueuedPerParent";
    counted += items.length;
    for (const item of items) {
      if (item.parentSessionId !== parentId) return "Queued item parent does not match queue bucket";
      if (item.payload.kind === "blocking") {
        const del = item.payload.delegation;
        if (!snapshot.activeDelegations.has(del)) return "Queued blocking request has no active delegation";
        if (del.grant !== undefined) return "Queued blocking request already owns a slot grant";
        if (del.parentSessionId !== parentId) return "Queued blocking delegation parent mismatch";
        if (queuedBlocking.has(del)) return "Duplicate queued blocking delegation";
        queuedBlocking.add(del);
      } else {
        if (item.taskId !== item.payload.taskId) return "Queued background item task ID mismatch";
        if (queuedBackground.has(item.payload.taskId)) return "Duplicate queued background task";
        queuedBackground.set(item.payload.taskId, parentId);
      }
    }
  }
  if (counted !== total) return "Global queue total does not match sum of per-parent queues";
}

function checkDelegationsAndBuilders(
  snapshot: OrchestratorInvariantSnapshot,
  queuedBlocking: ReadonlySet<ActiveDelegation>,
  delegationsByTask: Map<TaskId, ActiveDelegation>,
): string | undefined {
  const delegationsByChild = new Map<BuilderSessionId, ActiveDelegation>();
  for (const delegation of snapshot.activeDelegations) {
    if (delegation.grant !== undefined) {
      if (!snapshot.activeGrants.has(delegation.grant)) {
        return "Delegation references a released or unknown slot grant";
      }
    } else if (delegation.taskId !== undefined || !queuedBlocking.has(delegation)) {
      return "Active delegation without a slot grant is not queued";
    }
    if (delegation.taskId !== undefined) {
      if (delegationsByTask.has(delegation.taskId)) return "Multiple active delegations exist for one task";
      delegationsByTask.set(delegation.taskId, delegation);
    }
    if (delegation.childSessionId !== undefined) {
      if (delegationsByChild.has(delegation.childSessionId)) {
        return "Multiple active delegations reference the same child Builder";
      }
      delegationsByChild.set(delegation.childSessionId, delegation);
    }
  }

  for (const [builderId, record] of snapshot.builders) {
    if (record.sessionId !== builderId) return "Builder map key does not match record sessionId";
    if (record.active && record.cold) return "Builder cannot be both active and cold";
    if (record.active) {
      if (record.activeRunToken === undefined) return "Active Builder is missing its run token";
      const del = delegationsByChild.get(builderId);
      if (!del || del.grant === undefined) return "Active Builder has no granted delegation";
    } else if (record.activeRunToken !== undefined) {
      return "Inactive Builder still holds a run token";
    }
  }
}

function checkTasks(
  snapshot: OrchestratorInvariantSnapshot,
  queuedBackground: ReadonlyMap<TaskId, PlannerSessionId>,
  delegationsByTask: ReadonlyMap<TaskId, ActiveDelegation>,
  grantsByTask: ReadonlyMap<TaskId, SlotGrant>,
): string | undefined {
  const { tasks, tasksByParent, terminalOrder, terminalByParent, limits, isCurrentGeneration } = snapshot.tasks;

  let indexedTasks = 0;
  for (const [parentId, ids] of tasksByParent) {
    if (ids.length === 0) return "Empty parent task list left in registry";
    const seen = new Set<TaskId>();
    for (const id of ids) {
      if (seen.has(id)) return "Duplicate task ID in parent task list";
      seen.add(id);
      const record = tasks.get(id);
      if (!record || record.parentSessionId !== parentId) return "Parent task index references missing or foreign task";
    }
    indexedTasks += ids.length;
  }
  if (indexedTasks !== tasks.size) return "Task registry index does not match retained tasks";

  if (terminalOrder.length > limits.maxTerminalGlobal) return "Retained terminal tasks exceed maxTerminalGlobal";
  const terminalOrderSet = new Set<TaskId>();
  for (const id of terminalOrder) {
    if (terminalOrderSet.has(id)) return "Duplicate task ID in terminalOrder";
    const record = tasks.get(id);
    if (!record || !record.settled) return "terminalOrder references an unsettled or missing task";
    terminalOrderSet.add(id);
  }

  let terminalByParentCount = 0;
  for (const [parentId, ids] of terminalByParent) {
    if (ids.length === 0) return "Empty parent terminal task list left in registry";
    if (ids.length > limits.maxTerminalPerParent) return "Parent terminal tasks exceed maxTerminalPerParent";
    const seen = new Set<TaskId>();
    for (const id of ids) {
      if (seen.has(id)) return "Duplicate task ID in parent terminal list";
      seen.add(id);
      const record = tasks.get(id);
      if (!record || !record.settled || record.parentSessionId !== parentId) {
        return "Parent terminal index references invalid task";
      }
      if (!terminalOrderSet.has(id)) return "Parent terminal task is missing from terminalOrder";
    }
    terminalByParentCount += ids.length;
  }
  if (terminalByParentCount !== terminalOrder.length) return "Terminal task indices disagree";

  for (const [taskId, record] of tasks) {
    if (record.taskId !== taskId) return "Task map key does not match taskId";
    if (record.disposed) return "Disposed task remains in registry";
    if (!isCurrentGeneration(record.parentSessionId, record.parentEpoch, record.parentGeneration)) {
      return "Stale-generation task remains in registry";
    }
    const del = delegationsByTask.get(taskId);
    const grant = grantsByTask.get(taskId);
    if (isTerminalStatus(record.status)) {
      if (!record.settled) return "Terminal task is not marked settled";
      if (record.completedAt === undefined || !Number.isFinite(record.completedAt)) {
        return "Terminal task is missing completedAt";
      }
      if (!record.terminalResult || record.terminalResult.status !== record.status) {
        return "Terminal task is missing matching terminalResult";
      }
      if (record.terminalNotifications !== 1) {
        return "Terminal task must emit exactly one terminal notification";
      }
      if (queuedBackground.has(taskId)) return "Terminal task still exists in queue";
      if (!terminalOrderSet.has(taskId)) return "Terminal task is missing from terminalOrder";
      if (record.status !== "cancelled") {
        if (del || grant) return "Non-cancelled terminal task still has an active delegation or grant";
      } else {
        if (del && !del.cancelled) return "Cancelled task has an uncancelled active delegation";
        if (grant && !del) return "Cancelled task has a grant without a delegation";
      }
    } else if (record.status === "queued") {
      if (
        record.settled ||
        record.completedAt !== undefined ||
        record.terminalResult !== undefined ||
        record.terminalNotifications !== 0
      ) {
        return "Queued task has terminal fields set";
      }
      if (queuedBackground.get(taskId) !== record.parentSessionId) return "Queued task is missing from queue";
      if (del || grant) return "Queued task already has an active delegation or grant";
      if (terminalOrderSet.has(taskId)) return "Queued task is in terminalOrder";
    } else {
      if (
        record.settled ||
        record.completedAt !== undefined ||
        record.terminalResult !== undefined ||
        record.terminalNotifications !== 0
      ) {
        return "Running task has terminal fields set";
      }
      if (queuedBackground.has(taskId)) return "Running task still exists in queue";
      if (!del || !grant) return "Running task is missing its active delegation or slot grant";
      if (terminalOrderSet.has(taskId)) return "Running task is in terminalOrder";
    }
  }

  for (const [taskId, parentId] of queuedBackground) {
    const record = tasks.get(taskId);
    if (!record || record.status !== "queued" || record.parentSessionId !== parentId) {
      return "Queued background item has no matching queued task";
    }
  }

  for (const [taskId, del] of delegationsByTask) {
    if (tasks.has(taskId)) continue;
    const stale = !isCurrentGeneration(del.parentSessionId, del.parentEpoch, del.parentGeneration);
    if (!del.cancelled && !snapshot.stopped && !stale) {
      return "Active delegation references a missing task without cancellation";
    }
  }
}

export function orchestratorViolation(snapshot: OrchestratorInvariantSnapshot): string | undefined {
  const grantsByTask = new Map<TaskId, SlotGrant>();
  const queuedBlocking = new Set<ActiveDelegation>();
  const queuedBackground = new Map<TaskId, PlannerSessionId>();
  const delegationsByTask = new Map<TaskId, ActiveDelegation>();

  return (
    checkGrants(snapshot, grantsByTask) ??
    checkQueue(snapshot, queuedBlocking, queuedBackground) ??
    checkDelegationsAndBuilders(snapshot, queuedBlocking, delegationsByTask) ??
    checkTasks(snapshot, queuedBackground, delegationsByTask, grantsByTask)
  );
}
