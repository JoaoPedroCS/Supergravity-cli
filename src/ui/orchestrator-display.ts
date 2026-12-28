import type { OrchestratorManager } from "../acp/orchestrator.js";
import { asPlannerSessionId } from "../domain/ids.js";
import { resolveModelDisplayName, resolveModelSpec } from "../domain/models.js";
import type { OrchestratorArtPair } from "../mascot/ModelArt.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import type { AvailableModel, SessionState, SessionStatus } from "../types/acp.js";
import type { OrchestratorFooterStatus } from "./Footer.js";
import { formatRemainingTtl, type LiveBuilderItem } from "./SubagentStrip.js";
import { sanitizeBackgroundText } from "./app/use-background-task-notices.js";

export function formatShortModelLabel(
  modelId: string | undefined,
  availableModels?: readonly AvailableModel[],
): string {
  if (!modelId) return "default";
  const spec = resolveModelSpec(modelId);
  if (spec.family !== "unknown") {
    return spec.tileLabel;
  }
  return availableModels && availableModels.length > 0 ? resolveModelDisplayName(modelId, availableModels) : modelId;
}

export function formatShortEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  return effort === "medium" ? "med" : effort;
}

export function formatModelWithEffort(
  modelId: string | undefined,
  effort: string | undefined,
  availableModels?: readonly AvailableModel[],
): string {
  const name = formatShortModelLabel(modelId, availableModels);
  const shortEffort = formatShortEffort(effort);
  return shortEffort ? `${name}(${shortEffort})` : name;
}

export function formatOrchestratorPairLabel(
  pair: OrchestratorArtPair,
  availableModels?: readonly AvailableModel[],
): string {
  return `${formatModelWithEffort(pair.plannerModelId, pair.plannerEffort, availableModels)} → ${formatModelWithEffort(
    pair.builderModelId,
    pair.builderEffort,
    availableModels,
  )}`;
}

export function buildOrchestratorArtPair(
  activeSession: Pick<SessionState, "role" | "modelId" | "thoughtLevel"> | null,
  config: OrchestratorConfig | undefined,
): OrchestratorArtPair | undefined {
  if (!activeSession || activeSession.role !== "planner") {
    return undefined;
  }
  return {
    plannerModelId: activeSession.modelId,
    ...(activeSession.thoughtLevel ? { plannerEffort: activeSession.thoughtLevel } : {}),
    builderModelId: config?.builder.model ?? activeSession.modelId,
    builderEffort: config?.builder.effort ?? "medium",
  };
}

export function buildOrchestratorFooterStatus(options: {
  config: OrchestratorConfig | undefined;
  activeSession: Pick<
    SessionState,
    "sessionId" | "role" | "modelId" | "thoughtLevel" | "availableModels" | "orchestratorLink"
  > | null;
  orchestrator: OrchestratorManager | undefined;
}): OrchestratorFooterStatus | undefined {
  const { config, activeSession, orchestrator } = options;
  const plannerId = activeSession ? asPlannerSessionId(activeSession.sessionId, activeSession.role) : null;
  if (!config?.enabled || !activeSession || plannerId === null) {
    return undefined;
  }
  const plannerModelId = activeSession.modelId || config.planner.model;
  const plannerEffort = (activeSession.thoughtLevel || undefined) ?? config.planner.effort;
  const builderModelId = config.builder.model ?? activeSession.modelId;
  const builderEffort = config.builder.effort ?? "medium";

  return {
    plannerLabel: formatModelWithEffort(plannerModelId, plannerEffort, activeSession.availableModels),
    builderLabel: formatModelWithEffort(builderModelId, builderEffort, activeSession.availableModels),
    activeBuilders: orchestrator ? orchestrator.getActiveBuilderCount() : 0,
    maxParallel: config.maxParallel,
    cacheStatus: orchestrator ? orchestrator.getPlannerCacheStatus(plannerId) : "cold",
    readiness:
      activeSession.orchestratorLink === "listed"
        ? "ready"
        : activeSession.orchestratorLink === undefined
          ? "not-attached"
          : "waiting",
  };
}

export function describeOrchestratorLink(
  session: Pick<SessionState, "role" | "orchestratorLink"> | null,
  enabled: boolean,
): string | null {
  if (!session || (session.role !== "planner" && session.orchestratorLink === undefined)) {
    return null;
  }
  if (!enabled) return "off";
  switch (session.orchestratorLink) {
    case "listed":
      return "delegate_task listed";
    case "connected":
      return "connected · tools not listed";
    case "attached":
      return "attached · waiting for agy";
    default:
      return "not attached";
  }
}

export function buildLiveBuilders(options: {
  activeSession: Pick<SessionState, "sessionId" | "role" | "backgroundTasks" | "availableModels"> | null;
  orchestrator: OrchestratorManager | undefined;
  store: SessionStore;
}): LiveBuilderItem[] {
  const { activeSession, orchestrator, store } = options;
  const plannerId = activeSession ? asPlannerSessionId(activeSession.sessionId, activeSession.role) : null;
  if (!activeSession || !orchestrator || plannerId === null) {
    return [];
  }
  const records = orchestrator.getBuildersForParent(plannerId);
  if (records.length === 0) {
    return [];
  }
  const runningPreviewByChild = new Map<string, string>();
  for (const task of activeSession.backgroundTasks ?? []) {
    if (task.status === "running" && task.childSessionId) {
      const preview = sanitizeBackgroundText(task.taskPreview, 80);
      if (preview) runningPreviewByChild.set(task.childSessionId, preview);
    }
  }
  return records.map((record) => {
    const childSession = store.getSession(record.sessionId);
    const modelId = childSession?.modelId || record.modelId;
    const rawEffort = childSession?.thoughtLevel || record.effort || undefined;
    const effort = formatShortEffort(rawEffort);
    const modelLabel = formatShortModelLabel(modelId, childSession?.availableModels ?? activeSession.availableModels);
    const status: SessionStatus = childSession?.status ?? (record.active ? "working" : "idle");
    const remainingSeconds = orchestrator.getBuilderWarmRemainingSeconds(record.sessionId);
    const taskPreview = runningPreviewByChild.get(record.sessionId);
    return {
      sessionId: record.sessionId,
      modelLabel,
      ...(effort ? { effort } : {}),
      status,
      active: record.active,
      cold: record.cold,
      remainingSeconds,
      ...(taskPreview ? { taskPreview } : {}),
    };
  });
}

export function buildBuilderTtlMap(orchestrator: OrchestratorManager | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!orchestrator) {
    return map;
  }
  for (const record of orchestrator.getBuilders()) {
    const remainingSeconds = orchestrator.getBuilderWarmRemainingSeconds(record.sessionId);
    map[record.sessionId] = formatRemainingTtl(remainingSeconds, record.cold);
  }
  return map;
}
