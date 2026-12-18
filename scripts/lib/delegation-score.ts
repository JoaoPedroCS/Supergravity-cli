import type { CaseEvidence } from "../eval-orchestrator.js";

export const STEP5_CASE_IDS = [
  "step5-word-count",
  "step5-todo-readme",
  "step5-celsius-cli",
  "step5-tcp-udp-notes",
  "step5-zip-backup",
  "step5-csv-top5",
] as const;

export const EXPLICIT_CASE_ID = "step6-explicit-hello";
export const READINESS_MIN_DELEGATED = 4;

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface CaseScore {
  id: string;
  group: CaseEvidence["group"];
  status: CaseEvidence["status"];
  inDenominator: boolean;
  attempts: number;
  delegated: boolean;
  completed: boolean;
  nativeSubagentCalled: boolean;
  plannerDirectEdits: number;
  builderReused: boolean;
  correctness: "verified" | "failed" | "unknown";
  tokens: TokenTotals | "unknown";
  latencyMs: number | "unknown";
}

export interface RunScore {
  denominator: number;
  delegatedCount: number;
  explicitSuccess: boolean;
  complete: boolean;
  ready: boolean;
  duplicateIds: string[];
  missingStep5Ids: string[];
  missingExplicit: boolean;
  totals: {
    attempts: number;
    nativeSubagentCases: number;
    directEditCases: number;
    completedDelegations: number;
    builderReuseCases: number;
    tokens: TokenTotals | "unknown";
    latencyMs: number | "unknown";
  };
  cases: CaseScore[];
}

function isChildOwnedByPlanner(evidence: CaseEvidence, childSessionId: string, plannerId: string): boolean {
  if (childSessionId === plannerId) {
    return false;
  }
  const childRecord = evidence.children.find((child) => child.childSessionId === childSessionId);
  if (childRecord?.parentSessionId && childRecord.parentSessionId !== plannerId) {
    return false;
  }
  return true;
}

function evaluateDelegation(evidence: CaseEvidence): {
  attempts: number;
  delegated: boolean;
  completed: boolean;
  completedBuilderIds: ReadonlySet<string>;
  builderReused: boolean;
} {
  const plannerId = evidence.plannerSessionId;
  if (!plannerId) {
    return {
      attempts: 0,
      delegated: false,
      completed: false,
      completedBuilderIds: new Set(),
      builderReused: false,
    };
  }

  const ownedCalls = evidence.bridgeCalls.filter(
    (call) => call.tool === "delegate_task" && call.parentSessionId === plannerId,
  );
  const ownedTasksById = new Map(
    evidence.tasks.filter((task) => task.parentSessionId === plannerId).map((task) => [task.taskId, task] as const),
  );

  const distinctBuilders = new Set<string>();
  const completedBuilderIds = new Set<string>();
  let callsReachingBuilder = 0;

  for (const call of ownedCalls) {
    if (call.mode === "background" || call.taskId) {
      const task = call.taskId ? ownedTasksById.get(call.taskId) : undefined;
      const attachedChild = task?.childSessionId ?? call.childSessionId;
      if (attachedChild && isChildOwnedByPlanner(evidence, attachedChild, plannerId)) {
        distinctBuilders.add(attachedChild);
        callsReachingBuilder += 1;
      }
      if (
        call.outcome === "ok" &&
        task &&
        task.status === "completed" &&
        task.childSessionId &&
        isChildOwnedByPlanner(evidence, task.childSessionId, plannerId)
      ) {
        completedBuilderIds.add(task.childSessionId);
      }
      continue;
    }

    if (call.childSessionId && isChildOwnedByPlanner(evidence, call.childSessionId, plannerId)) {
      distinctBuilders.add(call.childSessionId);
      callsReachingBuilder += 1;
      if (call.outcome === "ok" && call.status === "completed") {
        completedBuilderIds.add(call.childSessionId);
      }
    }
  }

  for (const task of ownedTasksById.values()) {
    if (task.childSessionId && isChildOwnedByPlanner(evidence, task.childSessionId, plannerId)) {
      distinctBuilders.add(task.childSessionId);
    }
  }

  const delegated = distinctBuilders.size > 0;
  const builderReused = callsReachingBuilder > distinctBuilders.size;

  return {
    attempts: ownedCalls.length,
    delegated,
    completed: completedBuilderIds.size > 0,
    completedBuilderIds,
    builderReused,
  };
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sumCaseTokens(evidence: CaseEvidence): TokenTotals | "unknown" {
  if (evidence.sessions.length === 0) {
    return "unknown";
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  const seenSessions = new Set<string>();

  for (const session of evidence.sessions) {
    if (seenSessions.has(session.sessionId)) continue;
    seenSessions.add(session.sessionId);
    const usage = session.lastUsage;
    if (
      !usage ||
      !isNonNegativeFinite(usage.inputTokens) ||
      !isNonNegativeFinite(usage.outputTokens) ||
      !isNonNegativeFinite(usage.totalTokens)
    ) {
      return "unknown";
    }
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    totalTokens += usage.totalTokens;
  }

  if (evidence.plannerSessionId && !seenSessions.has(evidence.plannerSessionId)) {
    return "unknown";
  }
  for (const child of evidence.children) {
    if (!seenSessions.has(child.childSessionId)) {
      return "unknown";
    }
  }
  for (const task of evidence.tasks) {
    if (task.childSessionId && !seenSessions.has(task.childSessionId)) {
      return "unknown";
    }
  }

  return { inputTokens, outputTokens, totalTokens };
}

function evaluateExplicitSuccess(evidence: CaseEvidence, completedBuilderIds: ReadonlySet<string>): boolean {
  if (
    evidence.status !== "ok" ||
    evidence.blockedInput ||
    evidence.nativeSubagentCalled ||
    completedBuilderIds.size === 0 ||
    evidence.plannerObservedWriteHello ||
    !evidence.explicitFileWritten ||
    !evidence.explicitFileRegular
  ) {
    return false;
  }
  if (evidence.helloWriteSessionIds !== undefined) {
    if (evidence.plannerSessionId && evidence.helloWriteSessionIds.includes(evidence.plannerSessionId)) {
      return false;
    }
    return evidence.helloWriteSessionIds.some((id) => completedBuilderIds.has(id));
  }
  return evidence.builderObservedWriteHello;
}

export function scoreRun(cases: readonly CaseEvidence[]): RunScore {
  const step5Set = new Set<string>(STEP5_CASE_IDS);
  const seenIds = new Set<string>();
  const duplicateSet = new Set<string>();
  const scoredCases: CaseScore[] = [];

  for (const item of cases) {
    if (seenIds.has(item.id)) {
      duplicateSet.add(item.id);
    }
    seenIds.add(item.id);

    const delegation = evaluateDelegation(item);
    const inDenominator = step5Set.has(item.id);
    const isExplicit = item.id === EXPLICIT_CASE_ID;
    const explicitOk = isExplicit ? evaluateExplicitSuccess(item, delegation.completedBuilderIds) : false;

    scoredCases.push({
      id: item.id,
      group: item.group,
      status: item.status,
      inDenominator,
      attempts: delegation.attempts,
      delegated: delegation.delegated,
      completed: delegation.completed,
      nativeSubagentCalled: item.nativeSubagentCalled,
      plannerDirectEdits: item.plannerDirectEdits,
      builderReused: delegation.builderReused,
      correctness: isExplicit ? (explicitOk ? "verified" : "failed") : "unknown",
      tokens: sumCaseTokens(item),
      latencyMs:
        typeof item.latencyMs === "number" && Number.isFinite(item.latencyMs) && item.latencyMs >= 0
          ? item.latencyMs
          : "unknown",
    });
  }

  const duplicateIds = [...duplicateSet];
  const missingStep5Ids = STEP5_CASE_IDS.filter((id) => !seenIds.has(id));
  const missingExplicit = !seenIds.has(EXPLICIT_CASE_ID);

  const delegatedStep5Ids = new Set<string>();
  for (const scored of scoredCases) {
    if (scored.inDenominator && scored.delegated) {
      delegatedStep5Ids.add(scored.id);
    }
  }
  const delegatedCount = delegatedStep5Ids.size;

  const explicitEntry = scoredCases.find((c) => c.id === EXPLICIT_CASE_ID);
  const explicitSuccess =
    !duplicateSet.has(EXPLICIT_CASE_ID) && explicitEntry !== undefined && explicitEntry.correctness === "verified";

  const complete =
    duplicateIds.length === 0 &&
    missingStep5Ids.length === 0 &&
    !missingExplicit &&
    cases.every((c) => c.status === "ok" && !c.blockedInput);

  const ready = complete && delegatedCount >= READINESS_MIN_DELEGATED && explicitSuccess;

  let aggInput = 0;
  let aggOutput = 0;
  let aggTotal = 0;
  let allTokensKnown = scoredCases.length > 0;
  let aggLatency = 0;
  let allLatencyKnown = scoredCases.length > 0;

  for (const scored of scoredCases) {
    if (scored.tokens === "unknown") {
      allTokensKnown = false;
    } else {
      aggInput += scored.tokens.inputTokens;
      aggOutput += scored.tokens.outputTokens;
      aggTotal += scored.tokens.totalTokens;
    }
    if (scored.latencyMs === "unknown") {
      allLatencyKnown = false;
    } else {
      aggLatency += scored.latencyMs;
    }
  }

  return {
    denominator: STEP5_CASE_IDS.length,
    delegatedCount,
    explicitSuccess,
    complete,
    ready,
    duplicateIds,
    missingStep5Ids,
    missingExplicit,
    totals: {
      attempts: scoredCases.reduce((sum, c) => sum + c.attempts, 0),
      nativeSubagentCases: scoredCases.filter((c) => c.nativeSubagentCalled).length,
      directEditCases: scoredCases.filter((c) => c.plannerDirectEdits > 0).length,
      completedDelegations: scoredCases.filter((c) => c.completed).length,
      builderReuseCases: scoredCases.filter((c) => c.builderReused).length,
      tokens: allTokensKnown ? { inputTokens: aggInput, outputTokens: aggOutput, totalTokens: aggTotal } : "unknown",
      latencyMs: allLatencyKnown ? aggLatency : "unknown",
    },
    cases: scoredCases,
  };
}
